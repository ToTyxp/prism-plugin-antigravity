"use strict";

const fs = require("fs");
const { formatDurationZh } = require("./contracts");

const requestStart = /^<USER_REQUEST>\r?\n/;
const requestEnd = /^<\/USER_REQUEST>/gm;
const trailerTag = /\s*<(ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)>/y;

function isRequestTrailer(text, start) {
  let position = start;
  trailerTag.lastIndex = position;
  for (let opening; (opening = trailerTag.exec(text)); trailerTag.lastIndex = position) {
    const closing = `</${opening[1]}>`;
    const end = text.indexOf(closing, trailerTag.lastIndex);
    if (end === -1) return false;
    position = end + closing.length;
  }
  return !text.slice(position).trim();
}

function stripUserRequestEnvelope(text) {
  const trimmed = String(text ?? "").trim();
  const opening = requestStart.exec(trimmed);
  if (!opening) return trimmed;
  for (const closing of trimmed.matchAll(requestEnd)) {
    if (isRequestTrailer(trimmed, closing.index + closing[0].length)) {
      return trimmed.slice(opening[0].length, closing.index).trim();
    }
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

function fullRecordMatches(step, record) {
  return record && (step.type == null || record.type == null || step.type === record.type)
    && (!step.created_at || !record.created_at || step.created_at === record.created_at);
}

function parseTranscriptFile(transcriptPath, { fullPath } = {}) {
  const transcript = readJsonLines(transcriptPath);
  if (!transcript) return { exists: false, steps: [], byteOffset: 0, lineCount: 0, inode: null };

  const { records, byteOffset, inode } = transcript;
  let full;
  let fullByIndex;
  if (fullPath && records.some((step) => Array.isArray(step?.truncated_fields))) {
    full = readJsonLines(fullPath);
    fullByIndex = Map.groupBy((full?.records ?? []).filter((record) => record?.step_index != null),
      (record) => String(record.step_index));
  }

  const steps = [];
  for (const [line, step] of records.entries()) {
    if (!step) continue;
    let replacement;
    if (full && Array.isArray(step.truncated_fields)) {
      const sameLine = full.records[line];
      const index = String(step.step_index);
      const sameRow = fullRecordMatches(step, sameLine);
      if (sameRow && (step.step_index == null || String(sameLine.step_index) === index)) {
        replacement = sameLine;
      } else {
        const candidates = fullByIndex.get(index)?.filter((record) => fullRecordMatches(step, record));
        if (candidates?.length === 1) replacement = candidates[0];
        else if (sameRow && sameLine.step_index == null) replacement = sameLine;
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

function textContent(value) {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(textContent).join("");
  if (value && typeof value === "object") return textContent(value.text ?? value.content);
  return "";
}

const defaultSidecarSenders = /^prism[-_]antigravity[-_]bridge(?:\/|$)/i;
const prismContentPrefix = /^\[Prism\](?:[ \t]+|\r?\n)/;
const systemMessageStart = /^<SYSTEM_MESSAGE>\r?\n/m;
const sidecarEnvelope = /^\[Message\]([^\r\n]*?)[ \t]+content=([\s\S]*?)\r?\n<\/SYSTEM_MESSAGE>\s*$/;

function extractSidecarUserMessage(step, { allowedSenders = defaultSidecarSenders } = {}) {
  if (step?.type !== "SYSTEM_MESSAGE") return "";
  const content = textContent(step.content);
  const opening = systemMessageStart.exec(content);
  if (!opening) return "";
  const match = sidecarEnvelope.exec(content.slice(opening.index + opening[0].length));
  if (!match) return "";
  const [, header, body] = match;
  const sender = /[ \t]sender=(\S+)/.exec(header)?.[1];
  if (!sender) return "";
  const trimmedBody = body.trim();
  const hasPrismTag = prismContentPrefix.test(trimmedBody);
  const strippedBody = hasPrismTag ? trimmedBody.replace(prismContentPrefix, "").trim() : trimmedBody;
  if (sender === "system" && hasPrismTag && allowedSenders === defaultSidecarSenders) {
    return strippedBody;
  }
  let allowed;
  if (allowedSenders instanceof RegExp) {
    allowed = new RegExp(allowedSenders).test(sender);
  } else if (Array.isArray(allowedSenders)) {
    allowed = allowedSenders.includes(sender);
  } else if (allowedSenders instanceof Set) {
    allowed = allowedSenders.has(sender);
  } else if (typeof allowedSenders === "function") {
    allowed = allowedSenders(sender);
  }
  return allowed ? strippedBody : "";
}

function userText(step, allowedSenders) {
  if (step.type === "SYSTEM_MESSAGE") return extractSidecarUserMessage(step, { allowedSenders }) || null;
  if (step.type === "USER_INPUT" || step.source === "USER_EXPLICIT") {
    return stripUserRequestEnvelope(textContent(step.content ?? step.text ?? step.input));
  }
  return null;
}

function checkTranscriptVisibility(transcriptPath, marker, { fullPath, sinceMs, allowedSidecarSenders } = {}) {
  if (typeof marker === "string" && marker.length) {
    const { steps } = parseTranscriptFile(transcriptPath, { fullPath });
    const earliest = Math.floor(sinceMs / 1000) * 1000;
    const match = steps.findLast((step) => {
      if (!userText(step, allowedSidecarSenders)?.includes(marker)) return false;
      const timestamp = Date.parse(stepTime(step) || stepTime(step, true));
      return !Number.isFinite(sinceMs) || !Number.isFinite(timestamp) || timestamp >= earliest;
    });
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
      const content = plannerProgress(reply, add);
      if (content.trim()) visible = content;
      if (reply.tool_outputs) resultProgress(reply, add);
    } else if (reply.type === "GENERIC") {
      resultProgress(reply, add);
    }
  }
  return { steps, visible };
}

function matchingRun(run, sessionId, turnId, anchor, userPrompt, hasTerminalReply) {
  if (!run) return null;
  const runTurn = run.turn_id ?? run.turnId;
  const runSession = run.session_id ?? run.sessionId;
  if (runTurn != null && runTurn !== turnId) return null;
  if (sessionId != null && runSession != null && runSession !== sessionId) return null;
  const prompt = normalizedPrompt(run.promptText);
  if (prompt && prompt !== normalizedPrompt(userPrompt)) return null;

  const anchorTime = Date.parse(stepTime(anchor) || stepTime(anchor, true));
  const runStart = Date.parse(run.startedAt);
  if (Number.isFinite(runStart)) {
    // Disk timestamps can be rounded to whole seconds while ACP keeps milliseconds.
    if (Number.isFinite(anchorTime) && anchorTime + (prompt ? 1000 : 0) < runStart) return null;
    if (!Number.isFinite(anchorTime) && hasTerminalReply && runTurn == null) return null;
  }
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

function projectTurn({ native, anchor, prompt, replies }, isLatestTurn, { sessionId, activeRun, resolveIdentity }) {
  const last = replies.at(-1) ?? anchor;
  const lastActivity = replies.findLast((reply) => reply.type === "PLANNER_RESPONSE" || reply.type === "GENERIC");
  const hasFinalText = lastActivity?.type === "PLANNER_RESPONSE" && Boolean(textContent(lastActivity.content).trim())
    && !lastActivity.tool_calls?.length && !lastActivity.tool_outputs?.length && !last.tool_calls?.length;
  const lastFailure = progressStatus(last.status) === "failed"
    ? last
    : (progressStatus(lastActivity?.status) === "failed" ? lastActivity : null);
  const failure = hasFinalText && progressStatus(last.status) !== "failed" ? null : lastFailure;
  const hasTerminalReply = Boolean(failure || progressStatus(anchor.status) === "failed"
    || (hasFinalText && progressStatus(last.status) !== "running"));
  const matchRun = (run, id = native.turn_id) => matchingRun(run, sessionId, id, anchor, prompt, hasTerminalReply);
  const identity = resolveIdentity?.(native, prompt, { anchor, isLatestTurn, hasTerminalReply, matchRun }) ?? native;
  const { turn_id, order_key, bindSteps } = identity;
  const run = isLatestTurn ? matchRun(identity.activeRun ?? activeRun, turn_id) : null;
  const startedAt = identity.startedAt || stepTime(anchor) || isoTime(run?.startedAt) || stepTime(replies[0] ?? anchor)
    || stepTime(last, true) || unknownTime;
  const updatedAt = [startedAt, identity.updatedAt ?? "", stepTime(last, true), stepTime(last),
    isoTime(run?.updatedAt), isoTime(run?.completedAt)].sort().at(-1);
  const anchorUpdatedAt = stepTime(anchor, true);
  const messages = [{
    ID: turn_id + ":user", Role: "user", Type: "text", Content: prompt,
    Status: "completed", CreatedAt: startedAt, UpdatedAt: anchorUpdatedAt > startedAt ? anchorUpdatedAt : startedAt,
  }];
  const turn = { session_id: sessionId, turn_id, order_key, messages };
  const runStatus = String(run?.status ?? "").toUpperCase();
  const failed = Boolean(failure || failedStates.has(runStatus) || progressStatus(anchor.status) === "failed");
  const running = isLatestTurn && !failed && (activeStates.has(runStatus)
    || progressStatus(last.status) === "running" || (lastActivity && !hasTerminalReply));
  if (!running && !failed && !lastActivity && !run) return turn;

  const { steps, visible } = collectProgress(replies, turn_id, startedAt);
  const final = !running && hasFinalText && steps.at(-1)?.Kind === "assistant_text" ? steps.pop() : null;
  if (run) mergeLiveSteps(steps, run, turn_id, startedAt);
  bindSteps?.(steps);
  const status = running ? "running" : failed ? "failed" : "completed";
  const progress = { Status: status, StartedAt: startedAt, Steps: steps };
  const preview = run?.preview || run?.currentVisibleText || visible
    || steps.findLast((step) => step.Kind === "assistant_text")?.Detail || "";
  let content = preview;
  if (!running) {
    progress.CompletedAt = updatedAt;
    content = formatDurationZh(Date.parse(updatedAt) - Date.parse(startedAt));
  }
  messages.push({
    ID: turn_id + ":progress", Role: "assistant", Type: "progress", Content: content,
    Status: status, CreatedAt: startedAt, UpdatedAt: updatedAt, Progress: progress,
  });
  const error = run?.error ?? failure?.error ?? anchor.error;
  const answer = final?.Detail || (failed && textContent(error?.message ?? error).trim())
    || (!running && runStatus === "COMPLETED" && preview.trim() && preview);
  if (!running && answer) {
    let answerCreatedAt = final?.CreatedAt ?? updatedAt;
    const startedMs = Date.parse(startedAt);
    const answerMs = Date.parse(answerCreatedAt);
    if (Number.isFinite(startedMs) && Number.isFinite(answerMs) && answerMs <= startedMs) {
      answerCreatedAt = new Date(startedMs + 1).toISOString();
    }
    const answerUpdatedAt = Date.parse(updatedAt) >= Date.parse(answerCreatedAt) ? updatedAt : answerCreatedAt;
    messages.push({
      ID: turn_id + ":assistant", Role: "assistant", Type: "text", Content: answer,
      Status: status, CreatedAt: answerCreatedAt, UpdatedAt: answerUpdatedAt,
    });
  }
  return turn;
}

function groupTurns(steps, allowedSidecarSenders) {
  const groups = [];
  const occurrences = new Map();
  let orderBase = "";
  let orderCollision = 0;
  for (const [position, step] of steps.entries()) {
    if (!step) continue;
    const prompt = userText(step, allowedSidecarSenders);
    const current = groups.at(-1);
    if (prompt === null) {
      if (current && step.type !== "SYSTEM_MESSAGE") {
        const slot = step.step_index == null ? Symbol() : String(step.step_index);
        current.replies.set(slot, step);
      }
      continue;
    }

    const index = step.step_index ?? position;
    const numericIndex = Number(index);
    if (current && String(index) === String(current.index)
      && (step.created_at || "") === (current.anchor.created_at || "")
      && normalizedPrompt(prompt) === normalizedPrompt(current.prompt)) {
      current.anchor = step;
      current.prompt = prompt;
      continue;
    }

    const key = Number.isFinite(numericIndex) ? numericIndex : index;
    const count = (occurrences.get(key) ?? 0) + 1;
    occurrences.set(key, count);
    const turn_id = count > 1 || (current && numericIndex <= Number(current.index)) ? `turn-${index}-occ-${count}` : `turn-${index}`;
    const nativeOrder = String(index).padStart(10, "0");
    if (nativeOrder > orderBase) {
      orderBase = nativeOrder;
      orderCollision = 0;
    } else {
      orderCollision++;
    }
    const order_key = orderCollision ? `${orderBase}:c${String(orderCollision).padStart(10, "0")}` : orderBase;
    groups.push({ index, native: { turn_id, order_key }, anchor: step, prompt, replies: new Map() });
  }
  return groups;
}

const serializedBytes = (value) => Buffer.byteLength(JSON.stringify(value), "utf8");
const truncationSuffix = "… [truncated]";

function truncateText(text, maxBytes) {
  if (serializedBytes(text) <= maxBytes) return text;
  if (serializedBytes(truncationSuffix) > maxBytes) return "";
  let low = 0;
  let high = text.length;
  let result = truncationSuffix;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    const end = /[\uD800-\uDBFF]/.test(text[middle - 1]) && /[\uDC00-\uDFFF]/.test(text[middle]) ? middle - 1 : middle;
    const candidate = text.slice(0, end) + truncationSuffix;
    if (serializedBytes(candidate) <= maxBytes) {
      result = candidate;
      low = middle;
    } else {
      high = middle - 1;
    }
  }
  return result;
}

function boundTurn(turn, maxProgressSteps, maxTurnBytes) {
  const progressMessage = turn.messages.find((message) => message.Progress);
  const progress = progressMessage?.Progress;
  const original = progress?.Steps ?? [];
  const stepCount = original.length;
  const omittedStep = (count) => ({
    ID: `${turn.turn_id}:earlier-steps-omitted`, Kind: "status", Title: "Earlier steps omitted",
    Detail: `Omitted ${count} earlier steps`, Status: "completed", CreatedAt: progress.StartedAt,
  });
  let omitted = stepCount > maxProgressSteps ? stepCount - (maxProgressSteps - 1) : 0;
  if (omitted) progress.Steps = [omittedStep(omitted), ...original.slice(omitted)];
  let excess = serializedBytes(turn) - maxTurnBytes;
  if (excess <= 0) return turn;

  if (stepCount) {
    // Keep the newest activity when the full tail exceeds the byte budget.
    const steps = progress.Steps;
    while (excess > 0 && stepCount - omitted > 1) {
      const [removed] = steps.splice(omitted ? 1 : 0, 1);
      excess -= serializedBytes(removed) + 1;
      const notice = omittedStep(omitted + 1);
      if (omitted) {
        excess += serializedBytes(notice) - serializedBytes(steps[0]);
        steps[0] = notice;
      } else {
        excess += serializedBytes(notice) + 1;
        steps.unshift(notice);
      }
      omitted++;
    }
    const latest = omitted < stepCount ? steps.at(-1) : null;
    if (excess > 0 && latest) {
      const bytes = serializedBytes(latest.Detail);
      latest.Detail = truncateText(latest.Detail, bytes - excess);
      excess += serializedBytes(latest.Detail) - bytes;
    }
  }

  if (excess > 0 && progressMessage) {
    const bytes = serializedBytes(progressMessage.Content);
    progressMessage.Content = truncateText(progressMessage.Content, bytes - excess);
    excess += serializedBytes(progressMessage.Content) - bytes;
  }
  if (excess > 0) {
    const primary = turn.messages.filter((message) => message !== progressMessage);
    const sizes = primary.map((message) => serializedBytes(message.Content));
    let available = sizes.reduce((sum, bytes) => sum + bytes, 0) - excess;
    if (available < primary.length * serializedBytes(truncationSuffix) && progress?.Steps.length) {
      available += serializedBytes(progress.Steps) - 2;
      progress.Steps = [];
    }
    // Split the remaining space when both messages are long, and let either
    // message use the space the other one does not need.
    for (const [i, message] of primary.entries()) {
      const other = sizes[1 - i] ?? 0;
      const budget = Math.max(Math.floor(available / primary.length), available - other);
      message.Content = truncateText(message.Content, budget);
    }
    const assistant = turn.messages.at(-1);
    if (assistant.Role === "assistant" && assistant.Type === "text" && !assistant.Content.trim()) turn.messages.pop();
  }
  if (serializedBytes(turn) > maxTurnBytes) throw new RangeError("maxTurnBytes is too small for turn metadata");
  return turn;
}

function buildTurnsFromSteps(steps, options = {}) {
  const { allowedSidecarSenders, maxProgressSteps = 60, maxTurnBytes = 512 * 1024 } = options;
  const groups = groupTurns(steps, allowedSidecarSenders);
  return groups.map((group, i) => {
    const replies = [...group.replies.values()];
    const turn = projectTurn({ ...group, replies }, i === groups.length - 1, options);
    return boundTurn(turn, Math.max(1, Math.trunc(maxProgressSteps)), maxTurnBytes);
  });
}

function deriveLatestTurnState(turns) {
  if (!Array.isArray(turns) || !turns.length) return null;
  const { turn_id, messages } = turns.at(-1);
  const user = messages.find((message) => message.Role === "user");
  const progress = messages.find((message) => message.Progress);
  const answer = messages.findLast((message) => message.Role === "assistant" && message.Type === "text");
  const status = progress?.Progress.Status ?? answer?.Status ?? "idle";
  const steps = progress?.Progress.Steps ?? [];
  const detail = steps.findLast((step) => step.Kind === "assistant_text" && step.Detail.trim())?.Detail;
  const recent = steps.at(-1);
  const preview = [answer?.Content, status === "running" && progress?.Content, detail, user?.Content,
    recent?.Detail, recent?.Title, progress?.Content]
    .find((value) => typeof value === "string" && value.trim()) ?? "";
  const summary = progress?.Content?.trim() || preview;
  return {
    turn_id, status, started_at: progress?.Progress.StartedAt ?? user?.CreatedAt ?? "",
    updated_at: progress?.UpdatedAt ?? answer?.UpdatedAt ?? user?.UpdatedAt ?? "",
    completed_at: progress?.Progress.CompletedAt ?? "", preview, summary, step_count: steps.length,
  };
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
  extractSidecarUserMessage,
  normalizedPrompt,
  parseTranscriptFile,
  buildTurnsFromSteps,
  deriveLatestTurnState,
  mapAcpReplayToTurns,
  checkTranscriptVisibility,
};
