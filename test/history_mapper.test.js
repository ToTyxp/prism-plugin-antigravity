"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { EventEmitter } = require("events");
const { createTranscriptWatcher } = require("../src/transcript_watcher");
const {
  stripUserRequestEnvelope, extractSidecarUserMessage, parseTranscriptFile, buildTurnsFromSteps, deriveLatestTurnState,
  checkTranscriptVisibility, mapAcpReplayToTurns,
} = require("../src/history_mapper");

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prism-antigravity-history-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, file: path.join(dir, "transcript.jsonl"), fullPath: path.join(dir, "transcript_full.jsonl") };
}

function jsonl(...records) {
  return records.map((step) => JSON.stringify(step) + "\n").join("");
}

function user(index, content) {
  return { step_index: index, type: "USER_INPUT", content };
}

function planner(index, content, status = "DONE") {
  return { step_index: index, type: "PLANNER_RESPONSE", content, status };
}

function sidecar(index, content, sender = "prism-antigravity-bridge/bridge", created_at = "2026-11-27T10:27:39Z") {
  return { step_index: index, type: "SYSTEM_MESSAGE", source: "SYSTEM", created_at, content:
    `The following is a <SYSTEM_MESSAGE> not actually sent by the user...\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=${created_at} sender=${sender} priority=MESSAGE_PRIORITY_HIGH content=${content}\n</SYSTEM_MESSAGE>` };
}

function assertWireFields(turn) {
  const ids = new Set();
  function checkRecord(record) {
    assert.ok(record.ID.startsWith(turn.turn_id + ":"));
    assert.ok(!ids.has(record.ID), record.ID);
    ids.add(record.ID);
    assert.ok(["running", "completed", "failed"].includes(record.Status));
    assert.equal(new Date(record.CreatedAt).toISOString(), record.CreatedAt);
  }
  for (const message of turn.messages) {
    checkRecord(message);
    assert.equal(typeof message.Content, "string");
    assert.ok(["user", "assistant"].includes(message.Role));
    assert.ok(["text", "progress"].includes(message.Type));
    assert.equal(new Date(message.UpdatedAt).toISOString(), message.UpdatedAt);
    assert.equal(Object.hasOwn(message, "Progress"), message.Type === "progress");
    if (message.Progress) {
      const progress = message.Progress;
      assert.equal(progress.Status, message.Status);
      assert.equal(progress.StartedAt, message.CreatedAt);
      assert.equal(progress.CompletedAt, message.Status === "running" ? undefined : message.UpdatedAt);
      for (const step of progress.Steps) {
        checkRecord(step);
        assert.ok(["assistant_text", "tool", "tool_result", "status"].includes(step.Kind));
        assert.ok(step.Title);
        assert.equal(typeof step.Detail, "string");
        if (step.Kind === "tool" || step.Kind === "tool_result") assert.ok(step.CallID);
      }
    }
  }
}

test("only an outer, newline-delimited USER_REQUEST envelope is stripped", () => {
  assert.equal(stripUserRequestEnvelope("  <USER_REQUEST>\r\n  第一行\n第二行 \r\n</USER_REQUEST> "), "第一行\n第二行");
  assert.equal(stripUserRequestEnvelope("<USER_REQUEST>\n</USER_REQUEST>"), "");
  assert.equal(stripUserRequestEnvelope("  plain text "), "plain text");
  for (const text of ["x <USER_REQUEST>\na\n</USER_REQUEST>", "<USER_REQUEST>abc</USER_REQUEST>", "<USER_REQUEST>\na"]) {
    assert.equal(stripUserRequestEnvelope(text), text);
  }
});

test("user request trailers leave the prompt and its inner tags intact", () => {
  const prompt = "Read this XML:\n<USER_REQUEST>\nnested request\n</USER_REQUEST>\n<note>keep me</note>";
  const request = `<USER_REQUEST>\r\n${prompt}\r\n</USER_REQUEST>`;
  const metadata = "\n<ADDITIONAL_METADATA>\nThe current local time is: 12:00\n</ADDITIONAL_METADATA>";
  const settings = "\n<USER_SETTINGS_CHANGE>\nnew settings\n</USER_SETTINGS_CHANGE>\n";
  assert.equal(stripUserRequestEnvelope(request + metadata + settings), prompt);
  assert.equal(stripUserRequestEnvelope(request + settings), prompt);
  assert.equal(stripUserRequestEnvelope(request + metadata + " extra text"), (request + metadata + " extra text"));
  assert.equal(stripUserRequestEnvelope(request + "\n<ADDITIONAL_METADATA>unfinished"), request + "\n<ADDITIONAL_METADATA>unfinished");
  assert.equal(stripUserRequestEnvelope(metadata), metadata.trim());
});

test("only allowed sidecar message envelopes become user turns", () => {
  const allowed = sidecar(2, "  hello\n<example>world</example>  ", "Prism_Antigravity-Bridge/bridge");
  const ordinary = sidecar(3, "system reminder", "system");
  const hook = { type: "SYSTEM_MESSAGE", content: "<SYSTEM_MESSAGE>\n[PreInvocation] check\n</SYSTEM_MESSAGE>" };
  const subagent = sidecar(4, "a subagent update", "agent/child");
  const spoofed = { type: "SYSTEM_MESSAGE", content:
    "<SYSTEM_MESSAGE>\n[Message] content=log sender=prism-antigravity-bridge content=ignored\n</SYSTEM_MESSAGE>" };
  const wrappedHook = { ...hook, content: `<SYSTEM_MESSAGE>\n[PreInvocation] ${allowed.content}\n</SYSTEM_MESSAGE>` };
  assert.equal(extractSidecarUserMessage(allowed), "hello\n<example>world</example>");
  for (const step of [ordinary, hook, subagent, spoofed, wrappedHook, sidecar(5, " "), user(6, allowed.content),
    sidecar(7, "lookalike", "prism-antigravity-bridgebot")]) {
    assert.equal(extractSidecarUserMessage(step), "");
  }
  const custom = sidecar(8, "custom", "companion");
  for (const allowedSenders of [["companion"], new Set(["companion"]), /companion/g, (sender) => sender === "companion"]) {
    assert.equal(extractSidecarUserMessage(custom, { allowedSenders }), "custom");
    assert.equal(extractSidecarUserMessage(custom, { allowedSenders }), "custom");
    assert.equal(extractSidecarUserMessage(allowed, { allowedSenders }), "");
  }
  const steps = [user(1, "Desktop"), allowed, ordinary, hook, subagent, planner(9, "answer")];
  assert.deepEqual(buildTurnsFromSteps(steps).map((turn) => turn.messages.map((message) => message.Content)), [
    ["Desktop"], ["hello\n<example>world</example>", "已处理 1s", "answer"],
  ]);
  assert.equal(buildTurnsFromSteps([custom], { allowedSidecarSenders: ["companion"] })[0].messages[0].Content, "custom");
});

test("the byte offset and physical line count cover only complete lines in the opened inode", (t) => {
  const { file } = fixture(t);
  assert.deepEqual(parseTranscriptFile(file), { exists: false, steps: [], byteOffset: 0, lineCount: 0, inode: null });
  const first = user(4, "中文");
  const second = planner(5, "回答");
  const prefix = jsonl(first) + "\n";
  const rest = Buffer.from(jsonl(second));
  const split = rest.indexOf("答") + 1;
  fs.writeFileSync(file, Buffer.concat([Buffer.from(prefix), rest.subarray(0, split)]));
  assert.deepEqual(parseTranscriptFile(file), {
    exists: true, steps: [first], byteOffset: Buffer.byteLength(prefix), lineCount: 2, inode: fs.statSync(file).ino,
  });
  fs.appendFileSync(file, rest.subarray(split));
  assert.deepEqual(parseTranscriptFile(file).steps, [first, second]);
});

test("truncated steps hydrate by step index or physical line and wait for complete full records", (t) => {
  const { file, fullPath } = fixture(t);
  const compact = { ...user(8, "…"), truncated_fields: ["content"] };
  const byLine = { type: "PLANNER_RESPONSE", truncated_fields: ["thinking"] };
  const unmatched = { ...planner(12, "short"), truncated_fields: ["content"] };
  fs.writeFileSync(file, jsonl(compact, byLine, unmatched));
  assert.deepEqual(parseTranscriptFile(file, { fullPath }).steps, [compact, byLine, unmatched]);
  const fullUser = user(8, "<USER_REQUEST>\nvisible-marker\n</USER_REQUEST>");
  const fullPlanner = { type: "PLANNER_RESPONSE", thinking: "完整思路" };
  fs.writeFileSync(fullPath, jsonl(user(1, "unrelated"), fullPlanner, fullUser) + JSON.stringify(planner(12, "complete")));
  assert.deepEqual(parseTranscriptFile(file, { fullPath }).steps, [fullUser, fullPlanner, unmatched]);
  fs.appendFileSync(fullPath, "\n");
  assert.deepEqual(parseTranscriptFile(file, { fullPath }).steps[2], planner(12, "complete"));
  const { visible, evidence } = checkTranscriptVisibility(file, "visible-marker", { fullPath });
  assert.equal(visible, true);
  assert.match(evidence, /step_index=8/);
});

test("a newer full-file version cannot complete a compact step before its newline", (t) => {
  const { file, fullPath } = fixture(t);
  const anchor = user(1, "request");
  const running = planner(2, "in progress", "RUNNING");
  const completed = planner(2, "finished");
  const compact = (step) => ({ ...step, content: "…", truncated_fields: ["content"] });
  fs.writeFileSync(file, jsonl(anchor, compact(running)) + JSON.stringify(compact(completed)));
  fs.writeFileSync(fullPath, jsonl(anchor, running, completed));
  assert.deepEqual(parseTranscriptFile(file, { fullPath }).steps, [anchor, running]);
  fs.appendFileSync(file, "\n");
  assert.deepEqual(parseTranscriptFile(file, { fullPath }).steps, [anchor, running, completed]);
});

test("full-file hydration distinguishes compact anchors that reuse an index", (t) => {
  const { file, fullPath } = fixture(t);
  const earlier = { ...user(12, "first request"), created_at: "2026-11-27T10:27:38Z" };
  const later = { ...user(12, "second request"), created_at: "2026-11-27T10:27:39Z" };
  const compact = (step) => ({ ...step, content: "…", truncated_fields: ["content"] });
  fs.writeFileSync(file, jsonl(compact(earlier), compact(later)));
  fs.writeFileSync(fullPath, jsonl({ type: "SYSTEM_MESSAGE" }, earlier, later));
  assert.deepEqual(parseTranscriptFile(file, { fullPath }).steps, [earlier, later]);

  fs.writeFileSync(file, jsonl({ ...compact(earlier), created_at: undefined }));
  assert.deepEqual(parseTranscriptFile(file, { fullPath }).steps[0].truncated_fields, ["content"]);
});

test("visibility looks only at user input, including USER_EXPLICIT entries", (t) => {
  const { file } = fixture(t);
  fs.writeFileSync(file, jsonl(
    { ...user(0, "hidden"), type: "SYSTEM_MESSAGE", source: "USER_EXPLICIT" },
    { step_index: 1, source: "USER_EXPLICIT", content: "the requested marker" },
    planner(2, "assistant-only"),
  ));
  assert.equal(checkTranscriptVisibility(file, "requested").visible, true);
  for (const marker of ["hidden", "assistant-only", "absent", ""]) {
    assert.equal(checkTranscriptVisibility(file, marker).visible, false);
  }
});

test("visibility uses the newest eligible anchor and rounds the lower timestamp bound down", (t) => {
  const { file } = fixture(t);
  const sinceMs = Date.parse("2026-11-27T10:27:39.900Z");
  fs.writeFileSync(file, jsonl(
    { ...user(1, "shared old-only"), created_at: "2026-11-27T10:27:38Z" },
    { ...user(2, "shared"), created_at: "2026-11-27T10:27:39Z" },
    sidecar(3, "shared sidecar"), sidecar(4, "shared hidden", "system"),
    sidecar(5, "shared custom", "companion"),
    { ...user(6, "no timestamp"), created_at: "unknown" },
  ));
  const visibility = (marker, options) => checkTranscriptVisibility(file, marker, { sinceMs, ...options });
  assert.match(visibility("shared").evidence, /step_index=3$/);
  assert.match(visibility("shared", { allowedSidecarSenders: ["companion"] }).evidence, /step_index=5$/);
  assert.match(visibility("shared", { allowedSidecarSenders: [] }).evidence, /step_index=2$/);
  assert.equal(visibility("old-only").visible, false);
  assert.equal(visibility("hidden").visible, false);
  assert.equal(visibility("no timestamp").visible, true);
});

test("running and terminal projections share an anchor and keep tool calls in chronological order", () => {
  const entries = [
    planner(1, "before the first user"),
    { ...user(7, " <USER_REQUEST>\nquestion\n</USER_REQUEST> "), timestamp: "2026-01-01T10:00:00Z" },
    { ...planner(8, "checking"), thinking: "think", tool_calls: [{ id: "c1", name: "read", args: { file: "a" } }] },
    { step_index: 9, type: "GENERIC", tool_call_id: "c1", content: "the result" },
    planner(10, "part", "IN_PROGRESS"),
    { step_index: 11, type: "SYSTEM_MESSAGE", source: "USER_EXPLICIT", content: "hidden" },
  ];
  const options = { sessionId: "session" };
  const [running] = buildTurnsFromSteps(entries, options);
  assertWireFields(running);
  assert.equal(running.turn_id, "turn-7");
  assert.equal(running.order_key, "0000000007");
  assert.deepEqual(running.messages.map((m) => [m.Role, m.Type, m.Content]), [
    ["user", "text", "question"], ["assistant", "progress", "part"],
  ]);
  const progress = running.messages[1].Progress;
  assert.equal(running.messages[1].Status, "running");
  assert.equal(progress.Status, "running");
  assert.equal(progress.StartedAt, "2026-01-01T10:00:00.000Z");
  assert.equal(Object.hasOwn(progress, "CompletedAt"), false);
  assert.deepEqual(progress.Steps.map((s) => [s.Kind, s.Title, s.Detail, s.Status]), [
    ["status", "Thinking", "think", "completed"], ["assistant_text", "Assistant", "checking", "completed"],
    ["tool", "read", '{"file":"a"}', "completed"], ["tool_result", "Tool result", "the result", "completed"],
    ["assistant_text", "Assistant", "part", "running"],
  ]);
  assert.deepEqual(progress.Steps.slice(2, 4).map((s) => s.CallID), ["c1", "c1"]);

  const final = { ...planner(10, "answer"), completed_at: "2026-01-01T10:01:03Z" };
  const turns = buildTurnsFromSteps([...entries, final], options);
  assert.equal(turns.length, 1);
  const [done] = turns;
  assertWireFields(done);
  assert.equal(done.turn_id, running.turn_id);
  assert.deepEqual(done.messages.map((m) => m.ID), ["turn-7:user", "turn-7:progress", "turn-7:assistant"]);
  assert.deepEqual(running.messages.map((m) => m.ID), done.messages.slice(0, 2).map((m) => m.ID));
  assert.deepEqual(done.messages.map((m) => [m.Type, m.Content]), [
    ["text", "question"], ["progress", "已处理 1m 3s"], ["text", "answer"],
  ]);
  assert.equal(done.messages[1].Status, "completed");
  assert.equal(done.messages[2].Status, "completed");
  assert.equal(done.messages[2].Role, "assistant");
  assert.equal(done.messages[1].Progress.Status, "completed");
  assert.equal(done.messages[1].Progress.CompletedAt, "2026-01-01T10:01:03.000Z");
  assert.deepEqual(done.messages[1].Progress.Steps, progress.Steps.slice(0, -1));
});

test("an active run affects only the latest user turn and failures show available error text", () => {
  const entries = [
    { ...user(0, "old"), type: "OTHER", source: "USER_EXPLICIT" }, planner(1, "old answer"),
    user(2, "new"),
  ];
  const lengths = (turns) => turns.map((turn) => turn.messages.length);
  assert.deepEqual(lengths(buildTurnsFromSteps(entries)), [3, 1]);
  for (const status of ["active", "waiting_approval"]) {
    const turns = buildTurnsFromSteps(entries, { activeRun: { status, currentVisibleText: "pending" } });
    assert.deepEqual(lengths(turns), [3, 2]);
    assert.equal(turns[1].messages[1].Content, "pending");
  }
  for (const binding of [{ turn_id: "turn-0" }, { sessionId: "another-session" }]) {
    assert.deepEqual(lengths(buildTurnsFromSteps(entries, { sessionId: "s", activeRun: { status: "active", ...binding } })), [3, 1]);
  }
  const failure = (reply) => buildTurnsFromSteps([...entries, reply]).at(-1).messages;
  assert.deepEqual(failure(planner(3, "", "FAILED")).map((m) => [m.Role, m.Type, m.Status, m.Content]), [
    ["user", "text", "completed", "new"], ["assistant", "progress", "failed", "已处理 1s"],
  ]);
  assert.deepEqual(failure(planner(3, "partial answer", "FAILED")).map((m) => m.Status), ["completed", "failed", "failed"]);
  const explicitError = failure({ ...planner(3, "", "CANCELLED"), error: { message: "Cancelled by the user" } }).at(-1);
  assert.deepEqual([explicitError.Type, explicitError.Status, explicitError.Content], ["text", "failed", "Cancelled by the user"]);
});

test("a failed empty response keeps earlier assistant text and tool output in progress", () => {
  const [turn] = buildTurnsFromSteps([
    user("0042", "request"),
    { ...planner(43, ""), tool_calls: [{ id: "c", name: "read", input: "file" }] },
    { step_index: 44, type: "GENERIC", call_id: "c", output: "file contents" },
    planner(45, "checking the result"), planner(46, "", "FAILED"),
  ]);
  assert.equal(turn.turn_id, "turn-0042");
  assert.equal(turn.order_key, "0000000042");
  assertWireFields(turn);
  assert.deepEqual(turn.messages.map((m) => m.Type), ["text", "progress"]);
  assert.equal(turn.messages[1].Status, "failed");
  assert.deepEqual(turn.messages[1].Progress.Steps.map((s) => [s.Kind, s.Detail]), [
    ["tool", "file"], ["tool_result", "file contents"], ["assistant_text", "checking the result"],
  ]);
});

test("reused and wrapped indexes preserve file order and update reply slots within their own turn", () => {
  const first = { ...user(486, "same question"), created_at: "2026-11-27T09:30:31Z" };
  const second = { ...first, created_at: "2026-11-27T09:30:32Z" };
  const steps = [
    first, planner(487, "first answer"), second, planner(487, "draft", "RUNNING"), null,
    { ...second, content: "same  question" }, planner(487, "second answer"),
    { ...second, content: "different question" }, planner(487, "third answer"),
    user(0, "wrap"), planner(1, "after wrap"), user(2, "next"),
    user(490, "beyond the earlier indexes"), planner(487, "a later turn reused the reply index"),
  ];
  const turns = buildTurnsFromSteps(steps);
  assert.deepEqual(turns.map((turn) => turn.turn_id), [
    "turn-486", "turn-486-occ-2", "turn-486-occ-3", "turn-0-occ-1", "turn-2", "turn-490",
  ]);
  assert.deepEqual(turns.slice(0, 4).map((turn) => [turn.messages[0].Content, turn.messages.at(-1).Content]), [
    ["same question", "first answer"], ["same  question", "second answer"], ["different question", "third answer"],
    ["wrap", "after wrap"],
  ]);
  assert.equal(turns[0].order_key, "0000000486");
  assert.equal(turns.at(-1).order_key, "0000000490");
  assert.equal(turns.at(-1).messages.at(-1).Content, "a later turn reused the reply index");
  const keys = turns.map((turn) => turn.order_key);
  assert.deepEqual(keys, keys.toSorted());
  assert.equal(new Set(keys).size, turns.length);
  turns.forEach(assertWireFields);
});

test("Desktop tool activity with DONE steps stays running until a later final answer", () => {
  const entries = [user(10, "check it"), planner(11, "I'll check"),
    { ...planner(12, ""), tool_calls: [{ id: "c1", name: "read" }] }];
  const toolResult = { step_index: 13, type: "GENERIC", status: "DONE", tool_call_id: "c1", content: "result" };
  for (const replies of [entries, [...entries, toolResult], [user(10, "check it"), toolResult]]) {
    const [turn] = buildTurnsFromSteps(replies);
    assertWireFields(turn);
    assert.deepEqual(turn.messages.map((message) => message.Type), ["text", "progress"]);
    assert.equal(turn.messages[1].Status, "running");
    assert.equal(turn.messages[1].Progress.CompletedAt, undefined);
    assert.equal(turn.messages[1].Content, replies.includes(entries[1]) ? "I'll check" : "");
  }
  const [completed] = buildTurnsFromSteps([...entries, toolResult, planner(14, "done!")]);
  assert.equal(completed.messages[1].Progress.Status, "completed");
  assert.equal(completed.messages[2].Content, "done!");
  const [closed] = buildTurnsFromSteps([...entries, { ...toolResult, status: "RUNNING" }, user(15, "next")]);
  assert.equal(closed.messages[1].Progress.Status, "completed");
  assert.deepEqual(closed.messages.map((message) => message.Type), ["text", "progress"]);
});

test("active-run matching tolerates whole-second disk timestamps and rejects older finished prompts", () => {
  const run = { status: "running", promptText: "repeat", preview: "ACP preview", startedAt: "2026-11-27T09:30:32.900Z" };
  const old = { ...user(1, "repeat"), created_at: "2026-11-27T09:30:31Z" };
  const current = { ...user(3, "repeat"), created_at: "2026-11-27T09:30:32Z" };
  assert.equal(buildTurnsFromSteps([old, planner(2, "previous answer")], { activeRun: run })[0].messages[2].Content,
    "previous answer");
  const [turn] = buildTurnsFromSteps([current, planner(4, "first on-disk chunk")], { activeRun: run });
  assert.equal(turn.messages[1].Content, "ACP preview");
  assert.equal(turn.messages[1].Status, "running");
});

test("progress retains the newest steps and reports the omitted count", () => {
  const activity = Array.from({ length: 64 }, (_, i) => ({ ...planner(i + 1, ""), thinking: `thought ${i + 1}` }));
  const steps = [user(0, "request"), ...activity, planner(65, "answer")];
  const sample = (options) => buildTurnsFromSteps(steps, options)[0].messages[1].Progress.Steps;
  assert.equal(sample().length, 60);
  const [notice, ...recent] = sample({ maxProgressSteps: 3 });
  assert.deepEqual([notice.Kind, notice.Title, notice.Detail, notice.Status],
    ["status", "Earlier steps omitted", "Omitted 62 earlier steps", "completed"]);
  assert.deepEqual(recent.map((step) => step.Detail), ["thought 63", "thought 64"]);
  assert.equal(sample({ maxProgressSteps: 1 })[0].Detail, "Omitted 64 earlier steps");
});

test("turn byte budgets count serialized Unicode and preserve user and final text first", () => {
  const longText = '🙂界"\\\n'.repeat(65_000);
  const bytes = (turn) => Buffer.byteLength(JSON.stringify(turn), "utf8");
  const [turn] = buildTurnsFromSteps([
    user(0, `user ${longText}`), planner(1, longText), planner(2, longText), planner(3, `answer ${longText}`),
  ]);
  assertWireFields(turn);
  assert.ok(bytes(turn) <= 512 * 1024);
  for (const [message, prefix] of [[turn.messages[0], "user 🙂"], [turn.messages[2], "answer 🙂"]]) {
    assert.ok(message.Content.startsWith(prefix) && message.Content.endsWith("… [truncated]"));
    assert.ok(!/[\uD800-\uDFFF]/u.test(message.Content));
  }

  const [small] = buildTurnsFromSteps([user(0, "small request"), planner(1, longText), planner(2, longText), planner(3, "short answer")],
    { maxTurnBytes: 1600 });
  assert.ok(bytes(small) <= 1600);
  assert.equal(small.messages[0].Content, "small request");
  assert.equal(small.messages[2].Content, "short answer");
  const [notice, latest] = small.messages[1].Progress.Steps;
  assert.equal(notice.Detail, "Omitted 1 earlier steps");
  assert.ok(latest.Detail.startsWith("🙂") && latest.Detail.endsWith("… [truncated]"));
});

test("latest turn state reflects the projected phase, timestamps, preview and progress size", () => {
  assert.equal(deriveLatestTurnState([]), null);
  assert.equal(deriveLatestTurnState(null), null);
  const started_at = "2026-11-27T09:30:32.000Z";
  const updated_at = "2026-11-27T09:31:33.000Z";
  const anchor = { ...user(1, "request"), created_at: started_at };
  const active = { ...planner(2, "intermediate", "RUNNING"), updated_at };
  const state = (replies) => deriveLatestTurnState(buildTurnsFromSteps([user(0, "old"), anchor, ...replies]));
  assert.deepEqual(state([]), {
    turn_id: "turn-1", status: "idle", started_at, updated_at: started_at, completed_at: "",
    preview: "request", summary: "request", step_count: 0,
  });
  assert.deepEqual(state([active]), {
    turn_id: "turn-1", status: "running", started_at, updated_at, completed_at: "",
    preview: "intermediate", summary: "intermediate", step_count: 1,
  });
  assert.deepEqual(state([active, { ...planner(3, "answer"), completed_at: updated_at }]), {
    turn_id: "turn-1", status: "completed", started_at, updated_at, completed_at: updated_at,
    preview: "answer", summary: "已处理 1m 1s", step_count: 1,
  });
  assert.equal(state([{ ...planner(2, "", "ERROR"), error: "connection closed" }]).preview, "connection closed");
  assert.equal(state([planner(2, "", "ERROR")]).status, "failed");
});

test("adding detail to an earlier native row preserves later progress step IDs", () => {
  const anchor = user(0, "request");
  const early = planner(1, "");
  const later = { ...planner(3, "later text"), thinking: "later thought" };
  const final = planner(4, "final answer");
  const ids = (first) => buildTurnsFromSteps([anchor, first, later, final])[0].messages[1].Progress.Steps
    .filter((step) => step.Detail.startsWith("later")).map((step) => step.ID);
  assert.deepEqual(ids({ ...early, thinking: "early thought", content: "early text" }), ids(early));
});

test("tool arguments are compact and large thoughts and tool results are bounded", () => {
  const longText = "x".repeat(10_000);
  const [turn] = buildTurnsFromSteps([
    user(1, "inspect"), { ...planner(2, ""), thinking: longText, tool_calls: [
      { id: "a", function: { name: "read", arguments: '{\n  "path": "a"\n}' } },
      { id: "b", name: "write", args: { content: "body", path: "b" } },
    ] },
    { step_index: 3, type: "GENERIC", tool_outputs: [{ call_id: "a", output: longText }, { call_id: "b", output: "" }] },
  ]);
  assertWireFields(turn);
  const [thought, read, write, result] = turn.messages[1].Progress.Steps;
  assert.deepEqual([read.Detail, write.Detail], ['{"path":"a"}', '{"content":"body","path":"b"}']);
  for (const { Detail } of [thought, result]) {
    assert.ok(Detail.startsWith("x") && Detail.endsWith("…") && Detail.length < longText.length);
  }
});

function chunk(sessionUpdate, text) {
  return { sessionUpdate, content: { type: "text", text } };
}

test("a new ACP run stays off completed history until its user anchor arrives", () => {
  const previous = [
    { ...user(0, "same prompt"), timestamp: "2026-01-01T10:00:00Z" }, planner(1, "previous answer"),
  ];
  const activeRun = {
    runId: "r", sessionId: "s", startedAt: "2026-01-01T10:01:00Z", status: "running",
    promptText: " same  prompt ", preview: "live preview", currentVisibleText: "legacy preview",
    steps: [chunk("agent_thought_chunk", "checking"), {
      sessionUpdate: "tool_call", toolCallId: "c1", title: "read", status: "completed",
      rawInput: { path: "a" }, rawOutput: "contents",
    }, chunk("agent_thought_chunk", "checking")],
  };
  const project = (steps, run) => buildTurnsFromSteps(steps, { sessionId: "s", activeRun: run });
  const initial = project(previous);
  assert.deepEqual(project(previous, activeRun), initial);
  assert.deepEqual(project(previous, { ...activeRun, promptText: "" }), initial);
  const different = [{ ...user(0, "other prompt"), timestamp: activeRun.startedAt }, planner(1, "done")];
  assert.deepEqual(project(different, activeRun), project(different));

  const anchor = { ...user(2, "<USER_REQUEST>\r\nsame prompt\r\n</USER_REQUEST>"), timestamp: activeRun.startedAt };
  const entries = [...previous, anchor];
  const [old, live] = project(entries, activeRun);
  assert.deepEqual(old, initial[0]);
  assertWireFields(live);
  assert.deepEqual(live.messages.map((m) => [m.Type, m.Content]), [["text", "same prompt"], ["progress", "live preview"]]);
  assert.deepEqual(live.messages[1].Progress.Steps.map((s) => [s.Kind, s.CallID, s.Title, s.Detail, s.Status]), [
    ["status", undefined, "Thinking", "checking", "running"],
    ["tool", "c1", "read", '{"path":"a"}', "completed"], ["tool_result", "c1", "read", "contents", "completed"],
    ["status", undefined, "Thinking", "checking", "running"],
  ]);
  const earlyAnchor = { ...anchor, timestamp: "2026-01-01T10:00:59Z" };
  assert.equal(project([...previous, earlyAnchor], activeRun)[1].messages[1].Content, "live preview");

  entries.push({ ...planner(3, "disk preview", "RUNNING"), thinking: "checking", tool_calls: [{ id: "c1", name: "read" }] });
  const progress = project(entries, activeRun)[1].messages[1];
  assert.equal(progress.Content, "live preview");
  assert.deepEqual(progress.Progress.Steps.map((step) => step.Kind), ["status", "assistant_text", "tool", "tool_result", "status"]);
  assert.equal(progress.Progress.Steps[2].Detail, '{"path":"a"}');
  assert.equal(project(entries, { ...activeRun, preview: "" })[1].messages[1].Content, "legacy preview");
  assert.equal(project(entries, { ...activeRun, preview: "", currentVisibleText: "" })[1].messages[1].Content, "disk preview");
});

test("ACP replay joins message chunks and projects thoughts, calls and results as completed history", () => {
  const updates = [
    chunk("user_message_chunk", "<USER_REQUEST>\nfirst "),
    chunk("user_message_chunk", "question\n</USER_REQUEST>"),
    chunk("agent_thought_chunk", "look "),
    chunk("agent_thought_chunk", "closer"),
    chunk("agent_message_chunk", "checking"),
    { sessionUpdate: "tool_call", toolCallId: "acp-call", title: "Read", rawInput: { path: "a" } },
    { sessionUpdate: "tool_call_update", toolCallId: "acp-call", status: "in_progress" },
    { sessionUpdate: "tool_call_update", toolCallId: "acp-call", status: "completed",
      content: [{ type: "content", content: { type: "text", text: "found" } }] },
    chunk("agent_message_chunk", "first "),
    chunk("agent_message_chunk", "answer"),
    chunk("user_message_chunk", "second question"),
    chunk("agent_message_chunk", "second answer"),
  ];
  const replay = updates.map((update) => ({ method: "session/update", params: { sessionId: "s", update } }));
  replay.push({ params: { sessionId: "other", update: chunk("user_message_chunk", "unrelated") } });
  const turns = mapAcpReplayToTurns(replay, { sessionId: "s" });
  turns.forEach(assertWireFields);
  assert.deepEqual(turns.map((turn) => turn.messages.map((m) => m.Content)), [
    ["first question", "已处理 1s", "first answer"], ["second question", "已处理 1s", "second answer"],
  ]);
  const progress = turns[0].messages[1].Progress;
  assert.equal(progress.Status, "completed");
  assert.deepEqual(progress.Steps.map((s) => [s.Kind, s.Detail]), [
    ["status", "look closer"], ["assistant_text", "checking"], ["tool", '{"path":"a"}'], ["tool_result", "found"],
  ]);
  assert.deepEqual(progress.Steps.slice(2).map((s) => s.CallID), ["acp-call", "acp-call"]);
  assert.deepEqual(mapAcpReplayToTurns(updates, { sessionId: "s" }), turns);
  const [merged] = mapAcpReplayToTurns([
    updates[0], { ...updates[5], rawOutput: "found", status: "completed" }, updates[8],
  ]);
  assert.deepEqual(merged.messages[1].Progress.Steps.map((s) => [s.Kind, s.CallID]), [
    ["tool", "acp-call"], ["tool_result", "acp-call"],
  ]);
});

function watcherFor(t, { file, fullPath }) {
  const watcher = createTranscriptWatcher({
    getTranscriptPath: () => file, getTranscriptFullPath: () => fullPath, pollIntervalMs: 10,
  });
  t.after(() => watcher.close());
  return watcher;
}

function eventFields(event) {
  return [event.stream_id, event.type, event.source, event.operation, event.turn.revision, event.turn.turn_id];
}

test("the initial page ends before post-watermark replacements and appends", { timeout: 3000 }, async (t) => {
  const paths = fixture(t);
  const watcher = watcherFor(t, paths);
  const finalLine = jsonl(planner(5, "finished"));
  const initial = jsonl(user(0, "outside the page"), planner(1, "old"), user(2, "older"), planner(3, "ok"),
    user(4, "latest"), planner(5, "writing", "RUNNING"));
  fs.writeFileSync(paths.file, initial + finalLine.slice(0, 12));
  const stream = watcher.createHistoryStream({ sessionId: "s", streamId: "page", limit: 2, live: true });
  const latest = (await stream.next()).value;
  assert.deepEqual(eventFields(latest), ["page", "turn", "initial", "append", 1, "turn-4"]);
  assert.equal(latest.turn.messages.length, 2);
  fs.appendFileSync(paths.file, finalLine.slice(12) + jsonl(user(6, "arrived during the page")));
  watcher.notifyLiveUpdate("s");

  const older = (await stream.next()).value;
  assert.deepEqual(eventFields(older), ["page", "turn", "initial", "append", 1, "turn-2"]);
  assert.deepEqual((await stream.next()).value, { stream_id: "page", type: "page_end" });
  const replacement = (await stream.next()).value;
  assert.deepEqual(eventFields(replacement), ["page", "turn", "live", "replace", 2, "turn-4"]);
  assert.deepEqual(replacement.turn.messages.map((m) => m.Type), ["text", "progress", "text"]);
  assert.equal(replacement.turn.messages[2].Content, "finished");
  assert.deepEqual(eventFields((await stream.next()).value), ["page", "turn", "live", "append", 1, "turn-6"]);

  watcher.notifyLiveUpdate("s");
  const pending = stream.next();
  await new Promise(setImmediate);
  fs.writeFileSync(paths.file, initial + jsonl(planner(5, "corrected"), user(6, "arrived during the page")));
  watcher.notifyLiveUpdate("s");
  assert.deepEqual(eventFields((await pending).value), ["page", "turn", "live", "replace", 3, "turn-4"]);
  await stream.return();
});

test("a rotation while the initial page is paused delivers the observed post-watermark turn first", { timeout: 3000 }, async (t) => {
  const paths = fixture(t);
  const watcher = watcherFor(t, paths);
  const post = jsonl(user(4, "arrived on the old inode"), planner(5, "finished before rotation"));
  fs.writeFileSync(paths.file, jsonl(user(0, "first"), user(2, "latest")) + post.slice(0, 10));
  const stream = watcher.createHistoryStream({ sessionId: "s", streamId: "rotate", live: true });
  assert.deepEqual(eventFields((await stream.next()).value), ["rotate", "turn", "initial", "append", 1, "turn-2"]);
  fs.appendFileSync(paths.file, post.slice(10) + JSON.stringify(user(6, "unterminated")));
  watcher.notifyLiveUpdate("s");
  fs.renameSync(paths.file, path.join(paths.dir, "old.jsonl"));
  fs.writeFileSync(paths.file, jsonl(user(8, "replacement file")));
  watcher.notifyLiveUpdate("s");

  assert.deepEqual(eventFields((await stream.next()).value), ["rotate", "turn", "initial", "append", 1, "turn-0"]);
  assert.deepEqual((await stream.next()).value, { stream_id: "rotate", type: "page_end" });
  const captured = (await stream.next()).value;
  assert.deepEqual(eventFields(captured), ["rotate", "turn", "live", "append", 1, "turn-4"]);
  assert.equal(captured.turn.messages[2].Content, "finished before rotation");
  assert.deepEqual(eventFields((await stream.next()).value), ["rotate", "turn", "live", "append", 1, "turn-8"]);
  await stream.return();
});

test("a live page captures pending turns across inode rotation and same-inode truncation", { timeout: 3000 }, async (t) => {
  const paths = fixture(t);
  const watcher = watcherFor(t, paths);
  fs.writeFileSync(paths.file, jsonl(user(0, "initial")));
  const stream = watcher.createHistoryStream({ sessionId: "s", streamId: "rotated-live", live: true });
  assert.equal((await stream.next()).value.turn.turn_id, "turn-0");
  assert.equal((await stream.next()).value.type, "page_end");

  fs.appendFileSync(paths.file, jsonl(user(2, "on the old inode"), planner(3, "old inode result")));
  watcher.notifyLiveUpdate("s");
  fs.renameSync(paths.file, path.join(paths.dir, "old.jsonl"));
  fs.writeFileSync(paths.file, jsonl(user(4, "intermediate inode"), planner(5, "an answer before truncation")));
  watcher.notifyLiveUpdate("s");
  fs.appendFileSync(paths.file, jsonl(planner(5, "updated before truncation")));
  watcher.notifyLiveUpdate("s");
  fs.writeFileSync(paths.file, jsonl(user(6, "after truncate")));
  watcher.notifyLiveUpdate("s");

  const older = (await stream.next()).value;
  assert.equal(older.turn.turn_id, "turn-2");
  assert.equal(older.turn.messages[2].Content, "old inode result");
  const intermediate = (await stream.next()).value;
  assert.equal(intermediate.turn.turn_id, "turn-4");
  assert.equal(intermediate.turn.messages[2].Content, "updated before truncation");
  assert.equal((await stream.next()).value.turn.turn_id, "turn-6");
  await stream.return();
});

test("non-live pages clamp the window, emit newest first and finish with end", async (t) => {
  const paths = fixture(t);
  const watcher = watcherFor(t, paths);
  fs.writeFileSync(paths.file, jsonl(...Array.from({ length: 23 }, (_, i) => user(i, String(i)))));
  const fallbackReplay = t.mock.fn();
  for (const [limit, size] of [[undefined, 5], [0, 1], [50, 20]]) {
    const events = [];
    for await (const event of watcher.createHistoryStream({ sessionId: "s", streamId: "history", limit, fallbackReplay })) {
      events.push(event);
    }
    assert.deepEqual(events.pop(), { stream_id: "history", type: "end" });
    assert.deepEqual(events.map(eventFields), Array.from({ length: size }, (_, i) =>
      ["history", "turn", "initial", "append", 1, `turn-${22 - i}`]));
  }
  const getActiveRun = t.mock.fn();
  for (const contents of ["", JSON.stringify(user(99, "unterminated"))]) {
    fs.writeFileSync(paths.file, contents);
    const stream = watcher.createHistoryStream({ sessionId: "s", streamId: "empty", fallbackReplay, getActiveRun });
    assert.deepEqual((await stream.next()).value, { stream_id: "empty", type: "end" });
    assert.equal((await stream.next()).done, true);
  }
  assert.equal(fallbackReplay.mock.callCount(), 0);
  assert.equal(getActiveRun.mock.callCount(), 0);
});

test("live nudges update a running turn without a filesystem change", { timeout: 3000 }, async (t) => {
  const paths = fixture(t);
  const watcher = watcherFor(t, paths);
  fs.writeFileSync(paths.file, jsonl(user(0, "request"), planner(1, "answer on disk")));
  let activeRun = { status: "active", currentVisibleText: "checking" };
  const stream = watcher.createHistoryStream({ sessionId: "s", streamId: "memory", live: true, getActiveRun: () => activeRun });
  const initial = (await stream.next()).value;
  assert.equal(initial.turn.messages.length, 2);
  assert.equal(initial.turn.messages[1].Content, "checking");
  assert.equal((await stream.next()).value.type, "page_end");
  activeRun = { status: "waiting_approval", currentVisibleText: "permission needed" };
  watcher.notifyLiveUpdate("s");
  const waiting = (await stream.next()).value;
  assert.deepEqual(eventFields(waiting), ["memory", "turn", "live", "replace", 2, "turn-0"]);
  assert.equal(waiting.turn.messages[1].Content, "permission needed");
  activeRun = null;
  const pending = stream.next();
  watcher.notifyLiveUpdate("s");
  const done = (await pending).value;
  assert.deepEqual(eventFields(done), ["memory", "turn", "live", "replace", 3, "turn-0"]);
  assert.equal(done.turn.messages.length, 3);
  assert.equal(done.turn.messages[2].Content, "answer on disk");
  await stream.return();
});

test("replay is initial-only when the transcript appears during an asynchronous fallback", { timeout: 3000 }, async (t) => {
  const paths = fixture(t);
  const watcher = watcherFor(t, paths);
  const loading = Promise.withResolvers();
  const replay = Promise.withResolvers();
  const fallbackReplay = t.mock.fn(() => { loading.resolve(); return replay.promise; });
  const stream = watcher.createHistoryStream({ sessionId: "s", streamId: "fallback", live: true, fallbackReplay });
  const pending = stream.next();
  await loading.promise;
  fs.writeFileSync(paths.file, jsonl(user(8, "on disk")));
  watcher.notifyLiveUpdate("s");
  replay.resolve([chunk("user_message_chunk", "from ACP"), chunk("agent_message_chunk", "historical answer")]);
  const historical = (await pending).value;
  assert.deepEqual(eventFields(historical), ["fallback", "turn", "initial", "append", 1, "turn-0"]);
  assert.equal(historical.turn.messages[2].Status, "completed");
  assert.equal((await stream.next()).value.type, "page_end");
  assert.deepEqual(eventFields((await stream.next()).value), ["fallback", "turn", "live", "append", 1, "turn-8"]);

  fs.unlinkSync(paths.file);
  watcher.notifyLiveUpdate("s");
  const next = stream.next();
  await new Promise(setImmediate);
  await stream.return();
  assert.equal((await next).done, true);
  assert.equal(fallbackReplay.mock.callCount(), 1);
});

test("a rejected missing-file replay leaves the live page open and still fails a non-live read", { timeout: 3000 }, async (t) => {
  const paths = fixture(t);
  const watcher = watcherFor(t, paths);
  const reason = new Error("ACP replay temporarily unavailable");
  const fallbackReplay = t.mock.fn(async () => { throw reason; });
  const options = { sessionId: "s", streamId: "replay-error", fallbackReplay };
  const nonLive = watcher.createHistoryStream(options);
  await assert.rejects(nonLive.next(), (error) => error === reason);
  const stream = watcher.createHistoryStream({ ...options, live: true });
  assert.deepEqual((await stream.next()).value, { stream_id: "replay-error", type: "page_end" });
  fs.writeFileSync(paths.file, jsonl(user(1, "recovered")));
  watcher.notifyLiveUpdate("s");
  assert.deepEqual(eventFields((await stream.next()).value), ["replay-error", "turn", "live", "append", 1, "turn-1"]);
  assert.equal(fallbackReplay.mock.callCount(), 2);
  await stream.return();
});

test("an ACP preview becomes a live turn before any file and keeps its identity on disk handoff", { timeout: 3000 }, async (t) => {
  const paths = fixture(t);
  const watcher = watcherFor(t, paths);
  let activeRun;
  const stream = watcher.createHistoryStream({
    sessionId: "s", streamId: "instant", live: true, getActiveRun: () => activeRun,
  });
  assert.equal((await stream.next()).value.type, "page_end");
  const next = stream.next();
  activeRun = {
    runId: "run-preview", status: "running", promptText: "request", preview: "Looking",
    startedAt: "2026-11-27T10:27:39.900Z", steps: [chunk("agent_thought_chunk", "thinking")],
  };
  watcher.notifyLiveUpdate("s");
  const first = (await next).value;
  assert.deepEqual(eventFields(first), ["instant", "turn", "live", "append", 1, "run-preview"]);
  assert.equal(first.turn.messages[1].Content, "Looking");
  assert.equal(first.turn.messages[1].Progress.Steps[0].Detail, "thinking");
  assert.equal(fs.existsSync(paths.file), false);
  activeRun = { ...activeRun, preview: "Looking at the result", updatedAt: "2026-11-27T10:27:40.500Z" };
  watcher.notifyLiveUpdate("s");
  const updated = (await stream.next()).value;
  assert.deepEqual(eventFields(updated), ["instant", "turn", "live", "replace", 2, "run-preview"]);
  const [liveThought] = updated.turn.messages[1].Progress.Steps;
  assert.equal(liveThought.ID, first.turn.messages[1].Progress.Steps[0].ID);

  activeRun = null;
  fs.writeFileSync(paths.file, jsonl(sidecar(30, "request"), { ...planner(31, "Looking", "RUNNING"), thinking: "thinking" }));
  watcher.notifyLiveUpdate("s");
  const handedOff = (await stream.next()).value;
  assert.deepEqual(eventFields(handedOff), ["instant", "turn", "live", "replace", 3, "run-preview"]);
  assert.equal(handedOff.turn.order_key, first.turn.order_key);
  assert.deepEqual(handedOff.turn.messages.map((message) => message.ID), first.turn.messages.map((message) => message.ID));
  const progress = handedOff.turn.messages[1];
  assert.equal(progress.Content, "Looking at the result");
  assert.equal(progress.UpdatedAt, updated.turn.messages[1].UpdatedAt);
  assert.equal(progress.Progress.Steps[0].ID, liveThought.ID);
  assertWireFields(handedOff.turn);

  fs.appendFileSync(paths.file, jsonl({ ...planner(32, "Done on disk"), completed_at: "2026-11-27T10:27:45Z" }));
  watcher.notifyLiveUpdate("s");
  const final = (await stream.next()).value;
  assert.deepEqual(eventFields(final), ["instant", "turn", "live", "replace", 4, "run-preview"]);
  assert.equal(final.turn.messages[2].Content, "Done on disk");
  assert.equal(final.turn.messages[1].Status, "completed");
  assertWireFields(final.turn);
  await stream.return();
});

test("an unmatched ACP run follows existing history and can hand off to a custom sidecar sender", { timeout: 3000 }, async (t) => {
  const paths = fixture(t);
  const watcher = watcherFor(t, paths);
  const startedAt = "2026-11-27T10:27:39.900Z";
  fs.writeFileSync(paths.file, jsonl(
    { ...user(9, "repeat"), created_at: "2026-11-27T10:27:36Z" }, planner(10, "old answer"),
  ));
  const activeRun = { sessionId: "s", startedAt, promptText: "repeat", status: "running", preview: "new preview" };
  const stream = watcher.createHistoryStream({
    sessionId: "s", streamId: "unmatched", live: true, getActiveRun: () => activeRun, allowedSidecarSenders: new Set(["companion"]),
  });
  const initial = (await stream.next()).value;
  assert.equal(initial.turn.messages[2].Content, "old answer");
  assert.equal((await stream.next()).value.type, "page_end");
  const preview = (await stream.next()).value;
  assert.equal(preview.operation, "append");
  assert.equal(preview.turn.messages[1].Content, "new preview");
  assert.ok(preview.turn.order_key > initial.turn.order_key);

  fs.appendFileSync(paths.file, jsonl(sidecar(9, "repeat", "companion"), planner(11, "on disk", "RUNNING")));
  watcher.notifyLiveUpdate("s");
  const match = (await stream.next()).value;
  assert.equal(match.operation, "replace");
  assert.equal(match.turn.turn_id, preview.turn.turn_id);
  assert.equal(match.turn.order_key, preview.turn.order_key);
  assert.equal(match.turn.messages[1].Content, "new preview");
  assert.equal(match.turn.messages[1].Progress.Steps[0].Detail, "on disk");
  await stream.return();
});

test("an active run with only ACP steps can publish progress", { timeout: 3000 }, async (t) => {
  const watcher = watcherFor(t, fixture(t));
  const run = { runId: "steps-only", steps: [chunk("agent_message_chunk", "streaming text")] };
  const stream = watcher.createHistoryStream({ sessionId: "s", streamId: "steps", live: true, getActiveRun: () => run });
  assert.equal((await stream.next()).value.type, "page_end");
  const event = (await stream.next()).value;
  assert.deepEqual(eventFields(event), ["steps", "turn", "live", "append", 1, "steps-only"]);
  assert.equal(event.turn.messages[1].Content, "streaming text");
  assert.equal(event.turn.messages[1].Status, "running");
  await stream.return();
});

test("a preview keeps its order and identity when earlier and later disk turns arrive together", { timeout: 3000 }, async (t) => {
  const paths = fixture(t);
  const watcher = watcherFor(t, paths);
  let activeRun = { runId: "turn-0", status: "running", promptText: "active prompt", preview: "preview" };
  const stream = watcher.createHistoryStream({ sessionId: "s", streamId: "late-history", live: true, getActiveRun: () => activeRun });
  assert.equal((await stream.next()).value.type, "page_end");
  const preview = (await stream.next()).value.turn;
  activeRun = null;
  const created_at = "2026-11-27T10:27:39.000Z";
  fs.writeFileSync(paths.file, jsonl(
    user(0, "previous"), planner(1, "old answer"), { ...user(2, "active prompt"), created_at },
    planner(3, "final answer"), user(4, "next"),
  ));
  watcher.notifyLiveUpdate("s");
  const old = (await stream.next()).value;
  const handoff = (await stream.next()).value;
  const next = (await stream.next()).value;
  assert.equal(old.operation, "append");
  assert.equal(old.turn.messages[0].Content, "previous");
  assert.notEqual(old.turn.turn_id, preview.turn_id);
  assert.ok(old.turn.order_key < preview.order_key);
  assert.equal(handoff.operation, "replace");
  assert.equal(handoff.turn.turn_id, preview.turn_id);
  assert.equal(handoff.turn.order_key, preview.order_key);
  assert.equal(handoff.turn.messages[1].Progress.StartedAt, created_at);
  assert.equal(handoff.turn.messages[2].Content, "final answer");
  assert.equal(next.turn.messages[0].Content, "next");
  assert.ok(next.turn.order_key > preview.order_key);
  await stream.return();
});

test("transcript handoff keeps ordered replay identities for repeated prompts and skips unchanged turns", { timeout: 3000 }, async (t) => {
  const paths = fixture(t);
  const watcher = watcherFor(t, paths);
  const replay = mapAcpReplayToTurns([
    chunk("user_message_chunk", "same prompt"), chunk("agent_thought_chunk", "thinking"),
    chunk("agent_message_chunk", "checking"),
    { sessionUpdate: "tool_call", toolCallId: "c", title: "read", rawInput: { file: "a" } },
    { sessionUpdate: "tool_call_update", toolCallId: "c", status: "completed", rawOutput: "output" },
    chunk("agent_message_chunk", "first answer"), chunk("user_message_chunk", "same prompt"),
    chunk("agent_message_chunk", "replayed answer"),
  ], { sessionId: "s" });
  // A pre-projected fallback can already carry a revision and serialize its fields in a different order.
  replay[0] = { revision: 1, messages: replay[0].messages, ...replay[0] };
  const stream = watcher.createHistoryStream({
    sessionId: "s", streamId: "handoff", live: true, fallbackReplay: () => replay,
  });
  const second = (await stream.next()).value.turn;
  const first = (await stream.next()).value.turn;
  assert.deepEqual([first.turn_id, second.turn_id], ["turn-0", "turn-6"]);
  assert.equal((await stream.next()).value.type, "page_end");

  const transcript = jsonl(
    { step_index: 0, type: "SYSTEM_MESSAGE" }, user(1, "<USER_REQUEST>\nsame prompt\n</USER_REQUEST>"),
    { ...planner(2, "checking"), thinking: "thinking", tool_calls: [{ id: "c", name: "read", args: { file: "a" } }],
      tool_outputs: [{ call_id: "c", output: "output" }] },
    planner(3, "first answer"), user(4, "same   prompt"), planner(5, "answer on disk"), user(6, "new prompt"),
  );
  fs.writeFileSync(paths.file, transcript);
  watcher.notifyLiveUpdate("s");
  const changed = (await stream.next()).value;
  assert.deepEqual(eventFields(changed), ["handoff", "turn", "live", "replace", 2, second.turn_id]);
  assert.equal(changed.turn.order_key, second.order_key);
  assert.deepEqual(changed.turn.messages.map((m) => m.ID), second.messages.map((m) => m.ID));
  assert.equal(changed.turn.messages[2].Content, "answer on disk");
  const added = (await stream.next()).value;
  assert.equal(added.operation, "append");
  assert.equal(added.turn.revision, 1);
  assert.equal(added.turn.messages[0].Content, "new prompt");
  assert.ok(![first.turn_id, second.turn_id].includes(added.turn.turn_id));
  assert.ok(added.turn.order_key > second.order_key);

  fs.writeFileSync(paths.file, transcript.replace("answer on disk", "corrected"));
  watcher.notifyLiveUpdate("s");
  const corrected = (await stream.next()).value;
  assert.deepEqual(eventFields(corrected), ["handoff", "turn", "live", "replace", 3, second.turn_id]);
  assert.equal(corrected.turn.messages[2].Content, "corrected");
  await stream.return();
});

test("stat polling observes late directories, full-file hydration and transcript rotation", { timeout: 3000 }, async (t) => {
  const { dir } = fixture(t);
  const parent = path.join(dir, "late");
  const file = path.join(parent, "transcript.jsonl");
  const fullPath = path.join(parent, "transcript_full.jsonl");
  t.mock.method(fs, "watch", () => { throw new Error("watch unavailable"); });
  const watcher = watcherFor(t, { file, fullPath });
  const stream = watcher.createHistoryStream({ sessionId: "s", streamId: "poll", live: true });
  assert.equal((await stream.next()).value.type, "page_end");
  const pending = stream.next();
  await new Promise(setImmediate);
  fs.mkdirSync(parent);
  fs.writeFileSync(file, jsonl({ ...user(1, "short"), truncated_fields: ["content"] }));
  assert.deepEqual(eventFields((await pending).value), ["poll", "turn", "live", "append", 1, "turn-1"]);
  fs.writeFileSync(fullPath, jsonl(user(1, "full request")));
  const hydrated = (await stream.next()).value;
  assert.deepEqual(eventFields(hydrated), ["poll", "turn", "live", "replace", 2, "turn-1"]);
  assert.equal(hydrated.turn.messages[0].Content, "full request");
  const rotated = path.join(parent, "replacement");
  fs.writeFileSync(rotated, jsonl(user(1, "new version")));
  fs.renameSync(rotated, file);
  assert.deepEqual(eventFields((await stream.next()).value), ["poll", "turn", "live", "replace", 3, "turn-1"]);
  await stream.return();
});

test("directory subscriptions attach late, reattach after replacement, and release their handles", { timeout: 3000 }, async (t) => {
  const paths = fixture(t);
  const watcher = watcherFor(t, paths);
  const parent = path.join(paths.dir, "late");
  const watch = t.mock.method(fs, "watch", () => {
    const handle = new EventEmitter();
    handle.close = t.mock.fn(() => handle.emit("close"));
    return handle;
  });
  let change = Promise.withResolvers();
  const listener = t.mock.fn((dir) => change.resolve(dir));
  const unwatch = watcher.watchDirectories([parent, parent], listener, { pollIntervalMs: 10 });
  assert.equal(watch.mock.callCount(), 0);
  fs.mkdirSync(parent);
  assert.equal(await change.promise, parent);
  assert.equal(watch.mock.callCount(), 1);
  const original = watch.mock.calls[0];

  change = Promise.withResolvers();
  original.arguments[1]("rename", Buffer.from("session"));
  assert.equal(await change.promise, parent);
  change = Promise.withResolvers();
  fs.renameSync(parent, path.join(paths.dir, "old"));
  fs.mkdirSync(parent);
  assert.equal(await change.promise, parent);
  assert.equal(watch.mock.callCount(), 2);
  assert.equal(original.result.close.mock.callCount(), 1);

  const replacement = watch.mock.calls[1];
  unwatch();
  unwatch();
  const count = listener.mock.callCount();
  replacement.arguments[1]("change", "after unwatch");
  assert.equal(listener.mock.callCount(), count);
  assert.equal(replacement.result.close.mock.callCount(), 1);

  const closeWithWatcher = watcher.watchDirectories([parent], listener);
  const last = watch.mock.calls[2].result;
  watcher.close();
  closeWithWatcher();
  assert.equal(last.close.mock.callCount(), 1);
});

test("directory polling detects entry additions, content changes, and removals", { timeout: 3000 }, async (t) => {
  const paths = fixture(t);
  const watcher = watcherFor(t, paths);
  t.mock.method(fs, "watch", () => { throw new Error("directory events unavailable"); });
  let change = Promise.withResolvers();
  const unwatch = watcher.watchDirectories([paths.dir], (dir) => change.resolve(dir), { pollIntervalMs: 10 });
  for (const update of [() => fs.writeFileSync(paths.file, "new"), () => fs.writeFileSync(paths.file, "updated"),
    () => fs.unlinkSync(paths.file)]) {
    change = Promise.withResolvers();
    update();
    assert.equal(await change.promise, paths.dir);
  }
  unwatch();
});

test("subscriptions share handles and abort releases the last reference while paused at a yield", async (t) => {
  const paths = fixture(t);
  const watch = t.mock.method(fs, "watch", () => {
    const handle = new EventEmitter();
    handle.close = t.mock.fn(() => handle.emit("close"));
    return handle;
  });
  const timers = t.mock.method(globalThis, "setInterval");
  const clear = t.mock.method(globalThis, "clearInterval");
  const watcher = watcherFor(t, paths);
  const listener = t.mock.fn();
  const one = watcher.watchSession("s", listener);
  const two = watcher.watchSession("s", listener);
  watcher.notifyLiveUpdate("s");
  assert.equal(listener.mock.callCount(), 2);
  one();
  one();
  watcher.notifyLiveUpdate("s");
  assert.equal(listener.mock.callCount(), 3);
  const controller = new AbortController();
  const stream = watcher.createHistoryStream({ sessionId: "s", streamId: "abort", live: true, signal: controller.signal });
  assert.equal((await stream.next()).value.type, "page_end");
  two();
  assert.equal(watch.mock.callCount(), 1);
  assert.equal(timers.mock.callCount(), 1);
  const handle = watch.mock.calls[0].result;
  assert.equal(handle.close.mock.callCount(), 0);
  controller.abort();
  assert.equal(handle.close.mock.callCount(), 1);
  assert.deepEqual(clear.mock.calls.map((call) => call.arguments[0]), [timers.mock.calls[0].result]);
  assert.equal((await stream.next()).done, true);
  watcher.close();
  assert.equal(handle.close.mock.callCount(), 1);
});

test("abort and watcher close settle pending reads, including an unresolved replay", { timeout: 3000 }, async (t) => {
  const watcher = watcherFor(t, fixture(t));
  const controller = new AbortController();
  const stream = watcher.createHistoryStream({ sessionId: "s", streamId: "waiting", live: true, signal: controller.signal });
  assert.equal((await stream.next()).value.type, "page_end");
  const waiting = stream.next();
  await new Promise(setImmediate);
  controller.abort();
  assert.equal((await waiting).done, true);

  const started = Promise.withResolvers();
  const fallbackReplay = () => { started.resolve(); return new Promise(() => {}); };
  const history = watcher.createHistoryStream({ sessionId: "other", streamId: "unresolved", fallbackReplay });
  const reading = history.next();
  await started.promise;
  watcher.close();
  assert.equal((await reading).done, true);
});

test("an intermediate tool ERROR recovered by a final DONE planner response marks the turn completed", () => {
  const turns = buildTurnsFromSteps([
    user(10, "check status", "2026-11-27T09:37:15Z"),
    { step_index: 11, type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-11-27T09:37:16Z", tool_calls: [{ id: "c1", name: "run_command", args: {} }] },
    { step_index: 12, type: "GENERIC", status: "ERROR", created_at: "2026-11-27T09:37:17Z", call_id: "c1", output: "hook error" },
    planner(13, "Recovered and answered.", "DONE", "2026-11-27T09:37:20Z"),
  ], { sessionId: "s" });
  assert.equal(turns.length, 1);
  const [, progress, assistant] = turns[0].messages;
  assert.equal(progress.Status, "completed");
  assert.equal(progress.Progress.Status, "completed");
  assert.equal(assistant.Status, "completed");
  assert.equal(assistant.Content, "Recovered and answered.");
  assert.equal(deriveLatestTurnState(turns).status, "completed");
});

test("sender=system agentapi sidecar messages with [Prism] prefix promote to clean user turns while system notices stay ignored", () => {
  const turns = buildTurnsFromSteps([
    {
      step_index: 1,
      type: "SYSTEM_MESSAGE",
      source: "SYSTEM",
      status: "DONE",
      created_at: "2026-11-27T10:53:10Z",
      content: "The following is a <SYSTEM_MESSAGE>\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-27T10:53:10Z sender=system priority=MESSAGE_PRIORITY_LOW content=[Notice] Background task stopped.\n</SYSTEM_MESSAGE>",
    },
    {
      step_index: 2,
      type: "SYSTEM_MESSAGE",
      source: "SYSTEM",
      status: "DONE",
      created_at: "2026-11-27T10:53:19Z",
      content: "The following is a <SYSTEM_MESSAGE>\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-27T10:53:19Z sender=system priority=MESSAGE_PRIORITY_HIGH content=[Prism] 眼镜热刷测试\n</SYSTEM_MESSAGE>",
    },
    planner(3, "OK4", "DONE", "2026-11-27T10:53:20Z"),
  ], { sessionId: "s" });
  assert.equal(turns.length, 1);
  assert.equal(turns[0].turn_id, "turn-2");
  assert.equal(turns[0].messages[0].Role, "user");
  assert.equal(turns[0].messages[0].Content, "眼镜热刷测试");
  assert.equal(turns[0].messages.at(-1).Content, "OK4");
});

test("same-second user and assistant messages keep assistant CreatedAt strictly after user CreatedAt", () => {
  const ts = "2026-11-27T11:55:00Z";
  const turns = buildTurnsFromSteps([
    sidecar(8, "[Prism] 云通讯测试", "system", ts),
    planner(9, "收到测试回复", "DONE", ts),
  ], { sessionId: "s" });
  assert.equal(turns.length, 1);
  const [userMsg, , assistantMsg] = turns[0].messages;
  assert.equal(userMsg.CreatedAt, "2026-11-27T11:55:00.000Z");
  assert.equal(assistantMsg.CreatedAt, "2026-11-27T11:55:00.001Z");
  assert.ok(Date.parse(assistantMsg.CreatedAt) > Date.parse(userMsg.CreatedAt));
});
