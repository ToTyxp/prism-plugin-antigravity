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

function normalizedPrompt(text) {
  return stripUserRequestEnvelope(text).replace(/\s+/gu, " ");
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

const maxDetailLength = 2048;

function boundedDetail(text) {
  return text.length <= maxDetailLength ? text : text.slice(0, maxDetailLength - 1) + "…";
}

function compactArgs(args) {
  if (args == null) return "";
  if (typeof args !== "string") return boundedDetail(JSON.stringify(args));
  try {
    return boundedDetail(JSON.stringify(JSON.parse(args)));
  } catch {
    return boundedDetail(args.trim());
  }
}

function plannerProgress(step, add) {
  const thought = textContent(step.thinking);
  if (thought.trim()) add({ Kind: "status", Title: "Thinking", Detail: boundedDetail(thought) });
  const content = textContent(step.content);
  if (content.trim()) add({ Kind: "assistant_text", Title: "Assistant", Detail: content });
  for (const call of step.tool_calls ?? []) {
    const tool = call.function ?? call;
    add({
      Kind: "tool", CallID: callId(call), Status: call.status,
      Title: tool.name || call.tool_name || call.title || "Tool",
      Detail: compactArgs(tool.arguments ?? tool.args ?? tool.input ?? call.rawInput),
    });
  }
  return content;
}

function resultProgress(step, add) {
  const outputs = step.tool_outputs ?? step.tool_results ?? step.tool_result ?? step.tool_output ?? step.output ?? step.content;
  if (outputs == null && !callId(step)) return;
  for (const output of Array.isArray(outputs) ? outputs : [outputs]) {
    add({
      Kind: "tool_result", CallID: callId(output) || callId(step), Status: output?.status,
      Title: output?.tool_name || step.tool_name || "Tool result",
      Detail: boundedDetail(toolText(output?.output ?? output?.content ?? output?.result ?? output)),
    });
  }
}

function isoTime(value) {
  if (value == null || value === "") return "";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "" : date.toISOString();
}

function stepTime(step, end = false) {
  return isoTime((end ? step.completed_at ?? step.updated_at : step.started_at) ?? step.timestamp ?? step.created_at);
}

// Undated replay chunks must keep the same wire timestamp on every projection.
const unknownTime = new Date(0).toISOString();
const runningSteps = new Set(["RUNNING", "IN_PROGRESS", "PENDING"]);
const activeStates = new Set(["ACTIVE", "RUNNING", "WAITING_APPROVAL"]);
const failedStates = new Set(["FAILED", "ERROR", "CANCELED", "CANCELLED"]);

function progressStatus(value, fallback) {
  const status = String(value ?? "").toUpperCase();
  if (failedStates.has(status)) return "failed";
  if (runningSteps.has(status)) return "running";
  if (status === "COMPLETED" || status === "DONE") return "completed";
  return fallback;
}

function collectProgress(replies, turnId, startedAt, live = false) {
  const steps = [];
  const ordinals = new Map();
  let visible = "";
  let lastPlannerText;
  for (const [position, reply] of replies.entries()) {
    const status = progressStatus(reply.status, live ? "running" : "completed");
    const createdAt = stepTime(reply) || stepTime(reply, true) || startedAt;
    const slot = (live ? "live:" : "") + "step:" + (reply.step_index ?? position);
    function add(fields) {
      const key = fields.CallID ? fields.Kind + ":" + fields.CallID : slot + ":" + fields.Kind;
      const ordinal = ordinals.get(key) ?? 0;
      ordinals.set(key, ordinal + 1);
      const ID = `${turnId}:${key}:${ordinal}`;
      const step = { ...fields, ID, Status: progressStatus(fields.Status, status), CreatedAt: createdAt };
      if (step.CallID === "") step.CallID = ID;
      steps.push(step);
    }
    if (reply.type === "PLANNER_RESPONSE") {
      lastPlannerText = plannerProgress(reply, add);
      if (lastPlannerText.trim()) visible = lastPlannerText;
      if (reply.tool_outputs) resultProgress(reply, add);
    } else if (reply.type === "GENERIC") {
      resultProgress(reply, add);
    }
  }
  return { steps, visible, lastPlannerText };
}

function matchingRun(run, sessionId, turnId, anchor, lastReply) {
  if (!run) return null;
  const runTurn = run.turn_id ?? run.turnId;
  const runSession = run.session_id ?? run.sessionId;
  if (runTurn != null && runTurn !== turnId) return null;
  if (sessionId != null && runSession != null && runSession !== sessionId) return null;
  const prompt = normalizedPrompt(run.promptText);
  if (prompt && prompt !== normalizedPrompt(userText(anchor))) return null;

  const anchorTime = stepTime(anchor) || stepTime(anchor, true) || (lastReply && stepTime(lastReply, true));
  const unfinished = !lastReply || runningSteps.has(String(lastReply.status).toUpperCase());
  // A submitted user row can precede the ACP timestamp. A finished earlier turn
  // with the same prompt cannot establish that binding.
  const runStart = isoTime(run.startedAt);
  if (runStart && anchorTime && anchorTime < runStart && !(prompt && unfinished)) return null;
  if (runStart && !anchorTime && !unfinished && runTurn == null) return null;
  return run;
}

function mergeLiveSteps(steps, run, turnId, startedAt) {
  if (!run.steps?.length) return;
  const liveReplies = acpSteps(run.steps, run.sessionId);
  const live = collectProgress(liveReplies, turnId, startedAt, true);
  const key = (step) => step.Kind + ":" + (step.CallID ?? step.Detail);
  const onDisk = Map.groupBy(steps.toReversed(), key);
  for (const step of live.steps) {
    const match = onDisk.get(key(step))?.pop();
    if (!match) {
      steps.push(step);
    } else if (step.CallID) {
      match.Status = step.Status;
      if (step.Detail) match.Detail = step.Detail;
      if (match.Title === "Tool" || match.Title === "Tool result") match.Title = step.Title;
    }
  }
}

function projectTurn({ index, anchor, replies }, sessionId, activeRun, resolveIdentity) {
  const native = { turn_id: `turn-${index}`, order_key: String(index).padStart(10, "0") };
  const prompt = userText(anchor);
  const { turn_id, order_key, bindSteps } = resolveIdentity?.(native, prompt) ?? native;
  const last = replies.at(-1) ?? anchor;
  const lastStatus = String(last.status ?? "").toUpperCase();
  const run = matchingRun(activeRun, sessionId, turn_id, anchor, replies.at(-1));
  const startedAt = stepTime(anchor) || isoTime(run?.startedAt) || stepTime(replies[0] ?? anchor)
    || stepTime(last, true) || unknownTime;
  const updatedAt = stepTime(last, true) || stepTime(last) || startedAt;
  const messages = [{
    ID: turn_id + ":user", Role: "user", Type: "text", Content: prompt,
    Status: "completed", CreatedAt: startedAt, UpdatedAt: stepTime(anchor, true) || startedAt,
  }];
  const turn = { session_id: sessionId, turn_id, order_key, messages };
  const runStatus = String(run?.status ?? "").toUpperCase();
  const running = runningSteps.has(lastStatus) || activeStates.has(runStatus);
  const failed = failedStates.has(lastStatus) || failedStates.has(runStatus);
  const { steps, visible, lastPlannerText } = collectProgress(replies, turn_id, startedAt);
  if (!running && !failed && lastPlannerText === undefined && !steps.length) return turn;

  const hasFinal = !running && lastPlannerText?.trim() && steps.at(-1)?.Kind === "assistant_text";
  const final = hasFinal ? steps.pop() : null;
  bindSteps?.(steps);
  if (run && running) mergeLiveSteps(steps, run, turn_id, startedAt);
  const status = running ? "running" : failed ? "failed" : progressStatus(lastStatus, final ? "completed" : "failed");
  const progress = { Status: status, StartedAt: startedAt, Steps: steps };
  let content = run?.preview || run?.currentVisibleText || visible;
  if (!running) {
    progress.CompletedAt = updatedAt;
    content = formatDurationZh(Date.parse(updatedAt) - Date.parse(startedAt));
  }
  messages.push({
    ID: turn_id + ":progress", Role: "assistant", Type: "progress", Content: content,
    Status: status, CreatedAt: startedAt, UpdatedAt: updatedAt, Progress: progress,
  });
  if (!running) messages.push({
    ID: turn_id + ":assistant", Role: "assistant", Type: "text", Content: final?.Detail ?? "",
    Status: status, CreatedAt: final?.CreatedAt ?? updatedAt, UpdatedAt: updatedAt,
  });
  return turn;
}

function buildTurnsFromSteps(steps, { sessionId, activeRun, resolveIdentity } = {}) {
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
  return groups.map((group, i) => projectTurn(group, sessionId, i === groups.length - 1 ? activeRun : null, resolveIdentity));
}

const replayChunks = new Map([
  ["user_message_chunk", ["USER_INPUT", "content"]],
  ["agent_thought_chunk", ["PLANNER_RESPONSE", "thinking"]],
  ["agent_message_chunk", ["PLANNER_RESPONSE", "content"]],
]);

function acpSteps(events, sessionId) {
  const steps = [];
  for (const [index, event] of events.entries()) {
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
    } else if (kind === "tool_call" || kind === "tool_call_update") {
      const output = update.rawOutput ?? update.content;
      const result = {
        tool_call_id: callId(update), tool_name: update.title,
        output: toolText(output), status: update.status ?? "DONE",
      };
      if (kind === "tool_call") {
        const step = { ...record, type: "PLANNER_RESPONSE", tool_calls: [update] };
        // ACP folds updates, including any result, into the live tool call.
        if (output != null) step.tool_outputs = [result];
        steps.push(step);
      } else if (output != null || update.status === "completed" || update.status === "failed") {
        steps.push({ ...record, type: "GENERIC", ...result });
      }
    }
  }
  return steps;
}

function mapAcpReplayToTurns(replayEvents, { sessionId } = {}) {
  return buildTurnsFromSteps(acpSteps(replayEvents, sessionId), { sessionId });
}

module.exports = {
  stripUserRequestEnvelope,
  normalizedPrompt,
  parseTranscriptFile,
  buildTurnsFromSteps,
  mapAcpReplayToTurns,
  checkTranscriptVisibility,
};
