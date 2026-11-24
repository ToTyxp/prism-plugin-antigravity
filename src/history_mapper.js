"use strict";

const fs = require("fs");
const { formatDurationZh } = require("./contracts");

function stripUserRequestEnvelope(text) {
  const trimmed = String(text ?? "").trim();
  if (/^<USER_REQUEST>\r?\n/.test(trimmed) && /\r?\n<\/USER_REQUEST>$/.test(trimmed)) {
    return trimmed.slice("<USER_REQUEST>".length, -"</USER_REQUEST>".length).trim();
  }
  return trimmed;
}

function readJsonLines(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, "r");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }

  try {
    const inode = fs.fstatSync(fd).ino;
    const bytes = fs.readFileSync(fd);
    const byteOffset = bytes.lastIndexOf(0x0a) + 1;
    const lines = bytes.toString("utf8", 0, byteOffset).split("\n");
    lines.pop(); // The split always ends with an empty string, including for H = 0.
    const records = lines.map((line) => {
      try {
        const value = JSON.parse(line);
        return value && typeof value === "object" && !Array.isArray(value) ? value : null;
      } catch {
        return null;
      }
    });
    return { records, byteOffset, inode };
  } finally {
    fs.closeSync(fd);
  }
}

function parseTranscriptFile(transcriptPath, { fullPath } = {}) {
  const transcript = readJsonLines(transcriptPath);
  if (!transcript) return { exists: false, steps: [], byteOffset: 0, lineCount: 0, inode: null };

  const { records, byteOffset, inode } = transcript;
  let full;
  const byIndex = new Map();
  if (fullPath && records.some((step) => Array.isArray(step?.truncated_fields))) {
    full = readJsonLines(fullPath);
    for (const record of full?.records ?? []) {
      if (record?.step_index != null) byIndex.set(String(record.step_index), record);
    }
  }

  const steps = [];
  for (const [line, step] of records.entries()) {
    if (!step) continue;
    let replacement;
    if (full && Array.isArray(step.truncated_fields)) {
      const sameLine = full.records[line];
      const index = String(step.step_index);
      if (sameLine && (step.step_index == null || String(sameLine.step_index) === index)) {
        replacement = sameLine;
      } else {
        replacement = byIndex.get(index) ?? (sameLine?.step_index == null ? sameLine : null);
      }
    }
    if (replacement) {
      const { truncated_fields, ...summary } = step;
      steps.push({ ...summary, ...replacement });
    } else {
      steps.push(step);
    }
  }
  return { exists: true, steps, byteOffset, lineCount: records.length, inode };
}

function isUserStep(step) {
  return step.type !== "SYSTEM_MESSAGE" && (step.type === "USER_INPUT" || step.source === "USER_EXPLICIT");
}

function textContent(value) {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(textContent).join("");
  if (value && typeof value === "object") return textContent(value.text ?? value.content);
  return "";
}

function userText(step) {
  return stripUserRequestEnvelope(textContent(step.content ?? step.text ?? step.input));
}

function checkTranscriptVisibility(transcriptPath, marker, options) {
  if (typeof marker === "string" && marker.length) {
    const { steps } = parseTranscriptFile(transcriptPath, options);
    const match = steps.find((step) => isUserStep(step) && userText(step).includes(marker));
    if (match) return { visible: true, evidence: `${transcriptPath} step_index=${match.step_index}` };
  }
  return { visible: false, evidence: "" };
}

function callId(call) {
  return String(call?.tool_call_id ?? call?.call_id ?? call?.toolCallId ?? call?.id ?? "");
}

function toolText(value) {
  if (value == null) return "";
  return textContent(value) || (typeof value === "string" ? value : JSON.stringify(value));
}

function plannerProgress(step, progress) {
  const thought = textContent(step.thinking);
  if (thought.trim()) progress.push({ kind: "status", Content: thought });
  const content = textContent(step.content);
  if (content.trim()) progress.push({ kind: "assistant_text", Content: content });
  for (const call of step.tool_calls ?? []) {
    const tool = call.function ?? call;
    const name = tool.name ?? call.tool_name ?? call.title ?? "";
    progress.push({
      kind: "tool", CallID: callId(call), Name: name,
      Content: toolText(tool.arguments ?? tool.args ?? tool.input ?? call.rawInput ?? name),
    });
  }
  return content;
}

function resultProgress(step, progress) {
  const outputs = step.tool_outputs ?? step.tool_results ?? step.tool_result ?? step.tool_output ?? step.output ?? step.content;
  if (outputs == null && !callId(step)) return;
  for (const output of Array.isArray(outputs) ? outputs : [outputs]) {
    progress.push({
      kind: "tool_result", CallID: callId(output) || callId(step),
      Content: toolText(output?.output ?? output?.content ?? output?.result ?? output),
    });
  }
}

function stepTime(step, end = false) {
  const value = (end ? step.completed_at ?? step.updated_at : step.started_at)
    ?? step.timestamp ?? step.created_at;
  if (value == null || value === "") return "";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "" : date.toISOString();
}

const runningSteps = new Set(["RUNNING", "IN_PROGRESS"]);
const activeStates = new Set(["ACTIVE", "RUNNING", "WAITING_APPROVAL"]);
const failedStates = new Set(["FAILED", "ERROR", "CANCELED", "CANCELLED"]);

function projectTurn({ index, anchor, replies }, sessionId, activeRun) {
  const turn_id = `turn-${index}`;
  const messages = [{ Type: "text", Role: "user", Content: userText(anchor) }];
  const turn = { session_id: sessionId, turn_id, order_key: String(index).padStart(10, "0"), messages };
  const last = replies.at(-1) ?? anchor;
  const lastStatus = String(last.status ?? "").toUpperCase();
  const runTurn = activeRun?.turn_id ?? activeRun?.turnId;
  const runSession = activeRun?.session_id ?? activeRun?.sessionId;
  const run = (runTurn == null || runTurn === turn_id) && (sessionId == null || runSession == null || runSession === sessionId)
    ? activeRun : null;
  const runStatus = String(run?.status ?? "").toUpperCase();
  const running = runningSteps.has(lastStatus) || activeStates.has(runStatus);
  const failed = failedStates.has(lastStatus) || failedStates.has(runStatus);
  const steps = [];
  let visible = "";
  let lastPlannerText;
  for (const reply of replies) {
    if (reply.type === "PLANNER_RESPONSE") {
      lastPlannerText = plannerProgress(reply, steps);
      if (lastPlannerText.trim()) visible = lastPlannerText;
    } else if (reply.type === "GENERIC") {
      resultProgress(reply, steps);
    }
  }
  if (!running && !failed && lastPlannerText === undefined && !steps.length) return turn;

  const hasFinal = !running && lastPlannerText?.trim() && steps.at(-1)?.kind === "assistant_text";
  const finalText = hasFinal ? steps.pop().Content : "";
  const status = running ? "running" : failed || !finalText ? "failed" : "completed";
  const startedAt = stepTime(anchor) || stepTime(replies[0] ?? anchor);
  const progress = { Status: status, StartedAt: startedAt, Steps: steps };
  let content = run?.currentVisibleText ?? visible;
  if (!running) {
    progress.CompletedAt = stepTime(last, true) || startedAt;
    content = formatDurationZh(Date.parse(progress.CompletedAt) - Date.parse(startedAt));
  }
  messages.push({ Type: "progress", Role: "assistant", Content: content, Status: status, Progress: progress });
  if (finalText) messages.push({ Type: "text", Role: "assistant", Content: finalText, Status: status });
  return turn;
}

function buildTurnsFromSteps(steps, { sessionId, activeRun } = {}) {
  // Writers can append a later version of a step or rewrite the file in place.
  const byIndex = new Map();
  for (const [position, step] of steps.entries()) {
    if (step && step.type !== "SYSTEM_MESSAGE") byIndex.set(Number(step.step_index ?? position), step);
  }
  const groups = [];
  for (const [index, step] of [...byIndex].sort(([a], [b]) => a - b)) {
    if (isUserStep(step)) groups.push({ index: step.step_index ?? index, anchor: step, replies: [] });
    else if (groups.length) groups.at(-1).replies.push(step);
  }
  return groups.map((group, i) => projectTurn(group, sessionId, i === groups.length - 1 ? activeRun : null));
}

const replayChunks = new Map([
  ["user_message_chunk", ["USER_INPUT", "content"]],
  ["agent_thought_chunk", ["PLANNER_RESPONSE", "thinking"]],
  ["agent_message_chunk", ["PLANNER_RESPONSE", "content"]],
]);

function mapAcpReplayToTurns(replayEvents, { sessionId } = {}) {
  const steps = [];
  for (const [index, event] of replayEvents.entries()) {
    const params = event.params ?? event;
    if (sessionId != null && params.sessionId != null && params.sessionId !== sessionId) continue;
    const update = params.update ?? params;
    const kind = update.sessionUpdate ?? update.type;
    const timestamp = update.timestamp ?? params.timestamp ?? event.timestamp;
    const record = { step_index: index, timestamp };
    if (replayChunks.has(kind)) {
      const [type, field] = replayChunks.get(kind);
      const chunk = textContent(update.content);
      if (!chunk) continue;
      const last = steps.at(-1);
      if (last?.type === type && typeof last[field] === "string" && last.messageId === update.messageId) {
        last[field] += chunk;
        if (timestamp != null) last.updated_at = timestamp;
      } else {
        steps.push({ ...record, type, [field]: chunk, messageId: update.messageId });
      }
    } else if (kind === "tool_call") {
      steps.push({ ...record, type: "PLANNER_RESPONSE", tool_calls: [update] });
    } else if (kind === "tool_call_update") {
      const output = update.rawOutput ?? update.content;
      if (output == null && update.status !== "completed" && update.status !== "failed") continue;
      steps.push({
        ...record, type: "GENERIC", tool_call_id: callId(update), content: toolText(output),
        status: update.status === "failed" ? "FAILED" : "DONE",
      });
    }
  }
  return buildTurnsFromSteps(steps, { sessionId });
}

module.exports = {
  stripUserRequestEnvelope,
  parseTranscriptFile,
  buildTurnsFromSteps,
  mapAcpReplayToTurns,
  checkTranscriptVisibility,
};
