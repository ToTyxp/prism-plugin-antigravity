"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { EventEmitter } = require("events");
const { createTranscriptWatcher } = require("../src/transcript_watcher");
const {
  stripUserRequestEnvelope, parseTranscriptFile, buildTurnsFromSteps, checkTranscriptVisibility, mapAcpReplayToTurns,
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

test("an active run affects only the latest user turn, and empty and failed turns retain their shapes", () => {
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
    ["assistant", "text", "failed", ""],
  ]);
  assert.deepEqual(failure(planner(3, "partial answer", "FAILED")).map((m) => m.Status), ["completed", "failed", "failed"]);
  assert.deepEqual(failure({ ...planner(3, "intermediate"), tool_calls: [{ id: "c" }] }).map((m) => m.Type),
    ["text", "progress", "text"]);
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
  assert.deepEqual(turn.messages.map((m) => m.Type), ["text", "progress", "text"]);
  assert.equal(turn.messages[2].Content, "");
  assert.equal(turn.messages[1].Status, "failed");
  assert.deepEqual(turn.messages[1].Progress.Steps.map((s) => [s.Kind, s.Detail]), [
    ["tool", "file"], ["tool_result", "file contents"], ["assistant_text", "checking the result"],
  ]);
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
  fs.appendFileSync(paths.file, jsonl(planner(5, "corrected")));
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

  fs.writeFileSync(paths.file, jsonl(
    { step_index: 0, type: "SYSTEM_MESSAGE" }, user(1, "<USER_REQUEST>\nsame prompt\n</USER_REQUEST>"),
    { ...planner(2, "checking"), thinking: "thinking", tool_calls: [{ id: "c", name: "read", args: { file: "a" } }],
      tool_outputs: [{ call_id: "c", output: "output" }] },
    planner(3, "first answer"), user(4, "same   prompt"), planner(5, "answer on disk"), user(6, "new prompt"),
  ));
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

  fs.appendFileSync(paths.file, jsonl(planner(5, "corrected")));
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
