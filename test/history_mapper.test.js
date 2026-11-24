"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const {
  stripUserRequestEnvelope, parseTranscriptFile, buildTurnsFromSteps, checkTranscriptVisibility, mapAcpReplayToTurns,
} = require("../src/history_mapper");

function fixture(t) {
  const scratch = path.join(__dirname, "..", ".task-tmp");
  fs.mkdirSync(scratch, { recursive: true });
  const dir = fs.mkdtempSync(path.join(scratch, "history-"));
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
  assert.deepEqual(progress.Steps.map((s) => s.kind), ["status", "assistant_text", "tool", "tool_result", "assistant_text"]);
  assert.deepEqual(progress.Steps.slice(2, 4).map((s) => s.CallID), ["c1", "c1"]);

  const final = { ...planner(10, "answer"), completed_at: "2026-01-01T10:01:03Z" };
  const turns = buildTurnsFromSteps([...entries, final], options);
  assert.equal(turns.length, 1);
  const [done] = turns;
  assert.equal(done.turn_id, running.turn_id);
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
  const failure = (reply) => buildTurnsFromSteps([...entries, reply]).at(-1).messages;
  assert.deepEqual(failure(planner(3, "", "FAILED")).map((m) => m.Status), [undefined, "failed"]);
  assert.deepEqual(failure(planner(3, "partial answer", "FAILED")).map((m) => m.Status), [undefined, "failed", "failed"]);
  assert.deepEqual(failure({ ...planner(3, "intermediate"), tool_calls: [{ id: "c" }] }).map((m) => m.Type),
    ["text", "progress"]);
});

function chunk(sessionUpdate, text) {
  return { sessionUpdate, content: { type: "text", text } };
}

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
  assert.deepEqual(turns.map((turn) => turn.messages.map((m) => m.Content)), [
    ["first question", "已处理 1s", "first answer"], ["second question", "已处理 1s", "second answer"],
  ]);
  const progress = turns[0].messages[1].Progress;
  assert.equal(progress.Status, "completed");
  assert.deepEqual(progress.Steps.map((s) => [s.kind, s.Content]), [
    ["status", "look closer"], ["assistant_text", "checking"], ["tool", '{"path":"a"}'], ["tool_result", "found"],
  ]);
  assert.deepEqual(progress.Steps.slice(2).map((s) => s.CallID), ["acp-call", "acp-call"]);
  assert.deepEqual(mapAcpReplayToTurns(updates, { sessionId: "s" }), turns);
});
