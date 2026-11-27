"use strict";

const { randomUUID } = require("node:crypto");
const { EventEmitter, on } = require("node:events");
const { existsSync, statSync, watch } = require("node:fs");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { createAcpClient } = require("./acp_client");
const { resolveConfig } = require("./config");
const { PLUGIN_ID, VISIBILITY_SURFACE, buildCapability, nowISO } = require("./contracts");
const { createDedupeStore } = require("./dedupe_store");
const historyMapper = require("./history_mapper");
const { createSidecarBridge } = require("./sidecar_bridge");
const transcriptWatchers = require("./transcript_watcher");
const { checkTranscriptVisibility, mapAcpReplayToTurns, buildTurnsFromSteps, parseTranscriptFile } = historyMapper;
const { createTranscriptWatcher } = transcriptWatchers;

const DRAFT_TTL_MS = 120_000;
const RECENT_RUNS_PER_SESSION = 32;
const TRANSCRIPT_GRACE_MS = 250;
const RPC_REQUEST_CANCELLED = -32800;
const RECENT_ACTIVITY_WINDOW_MS = 10 * 60 * 1000;
const MAX_TRANSCRIPT_CACHE_ENTRIES = 256;
const MAX_PLUGIN_WIDE_SESSION_WATCHES = 12;
const SIDECAR_HEALTH_CACHE_MS = 5_000;

function trimmed(value) {
  return typeof value === "string" ? value.trim() : "";
}

function required(value, field) {
  const text = trimmed(value);
  if (!text) throw new Error(`${field} is required`);
  return text;
}

function sessionID(session) {
  return required(session?.NativeSessionID, "NativeSessionID");
}

function pluginEvent(Type, Status, Summary, Payload, ID = randomUUID()) {
  return { ID, Type, Status, Summary, Payload, CreatedAt: nowISO() };
}

function timestamp(value) {
  return (typeof value === "number" ? value : Date.parse(value)) || 0;
}

function isRunning(status) {
  return status === "running" || status === "waiting_approval";
}

function contentText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map(contentText).join("");
  return content ? contentText(content.text ?? content.content) : "";
}

function runtimeStep(step, startedAt) {
  if (step.sessionUpdate === "agent_thought_chunk") {
    return { kind: "thinking", label: "Thinking", text: contentText(step.content), call_id: "", time: step.timestamp || startedAt };
  }
  if (step.sessionUpdate) {
    return {
      kind: "tool", label: step.title || "Tool", text: contentText(step.content) || contentText(step.rawOutput),
      call_id: step.toolCallId || "", time: step.timestamp || startedAt,
    };
  }
  return { kind: step.Kind, label: step.Title, text: step.Detail || "", call_id: step.CallID || "", time: step.CreatedAt || startedAt };
}

function fallbackTurnState(turn) {
  const progress = turn.messages.find((message) => message.Progress);
  const assistant = turn.messages.findLast((message) => message.Role === "assistant" && message.Type === "text");
  return {
    status: progress?.Progress.Status || assistant?.Status || "running",
    preview: assistant?.Content || progress?.Content || "",
    startedAt: progress?.Progress.StartedAt || turn.messages[0]?.CreatedAt,
    updatedAt: (assistant || progress || turn.messages[0])?.UpdatedAt,
    completedAt: progress?.Progress.CompletedAt,
    steps: progress?.Progress.Steps,
  };
}

function watchSessionDirectories(directories, reconcile, { debounceMs, pollIntervalMs }) {
  const handles = new Map();
  let timer;

  function schedule() {
    clearTimeout(timer);
    timer = setTimeout(reconcile, debounceMs);
  }

  function openWatches() {
    for (const directory of directories) {
      if (handles.has(directory)) continue;
      try {
        const handle = watch(directory, schedule);
        handles.set(directory, handle);
        handle.on("error", () => handle.close());
        handle.on("close", () => {
          if (handles.get(directory) === handle) handles.delete(directory);
        });
      } catch {
        // A data directory may be created after the adapter starts.
      }
    }
  }

  openWatches();
  const poll = setInterval(() => {
    openWatches();
    reconcile();
  }, pollIntervalMs);
  return () => {
    clearInterval(poll);
    clearTimeout(timer);
    for (const handle of handles.values()) handle.close();
  };
}

function eventSubscription(signal, unsubscribe) {
  const bus = new EventEmitter();
  const queue = on(bus, "event");
  let stopped = false;

  async function stop() {
    if (!stopped) {
      stopped = true;
      signal?.removeEventListener("abort", stop);
      unsubscribe();
      await queue.return();
    }
    return { done: true };
  }

  if (!signal?.aborted) signal?.addEventListener("abort", stop, { once: true });
  const stream = {
    [Symbol.asyncIterator]: () => stream,
    async next() {
      if (stopped) return { done: true };
      const { done, value } = await queue.next();
      return done || stopped ? { done: true } : { done: false, value: value[0] };
    },
    return: stop,
  };
  return { stream, stop, publish: (event) => bus.emit("event", event), isStopped: () => stopped };
}

function rejectAttachments(message) {
  if (Array.isArray(message?.Attachments) && message.Attachments.length > 0) {
    throw new Error("attachments_unsupported: Antigravity plugin only supports text messages");
  }
}

function createAntigravityAdapter(options = {}) {
  const config = resolveConfig(options.env, options.configOptions);
  const dedupeStore = options.dedupeStore ?? createDedupeStore({ filePath: config.dedupeFilePath });
  const acpClient = options.acpClient ?? createAcpClient({
    bin: config.agyBin, args: config.buildAcpArgs(), env: options.childEnv || process.env,
    cwd: config.defaultCwd, requestTimeoutMs: config.requestTimeoutMs, spawnImpl: options.spawnImpl,
  });
  const transcriptWatcher = options.transcriptWatcher ?? createTranscriptWatcher({
    getTranscriptPath: config.transcriptPath, getTranscriptFullPath: config.transcriptFullPath,
    pollIntervalMs: options.pollIntervalMs,
  });
  const sidecarBridge = options.sidecarBridge === undefined ? createSidecarBridge({
    socketPath: config.sidecarSocketPath, tokenPath: config.sidecarTokenPath, timeoutMs: config.sidecarTimeoutMs,
  }) : options.sidecarBridge;

  const endpoint = `stdio://${config.agyBin}?app_data_dir=${config.appDataDir}`;
  const metadata = new Map();
  const conversations = new Map();
  const drafts = new Map();
  const submissions = new Map();
  const loadedSessions = new Map();
  const sessionRuns = new Map();
  const sessionQueues = new Map();
  const queuedRuns = new Map();
  const queueMonitors = new Map();
  const subscribers = new Map();
  const pluginSubscribers = new Set();
  const transcriptStateCache = new Map();
  let sidecarHealthCache = null;
  let closed = false;

  function fileStatStamp(filePath) {
    try {
      const st = statSync(filePath, { bigint: true, throwIfNoEntry: false });
      return st ? `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}` : "missing";
    } catch (error) {
      return error.code || "error";
    }
  }

  function transcriptStamp(sid) {
    return `${fileStatStamp(config.transcriptPath(sid))}|${fileStatStamp(config.transcriptFullPath(sid))}`;
  }

  function normalizedCwd(value) {
    const raw = trimmed(value);
    return raw ? path.resolve(raw) : "";
  }

  async function probeSidecarCached() {
    if (!sidecarBridge || typeof sidecarBridge.probe !== "function") return { available: false };
    const now = Date.now();
    if (sidecarHealthCache && now - sidecarHealthCache.at < SIDECAR_HEALTH_CACHE_MS) {
      return sidecarHealthCache.value;
    }
    const value = await sidecarBridge.probe();
    sidecarHealthCache = { at: now, value };
    return value;
  }

  function isTranscriptRecentlyModified(sid) {
    try {
      const st = statSync(config.transcriptPath(sid), { throwIfNoEntry: false });
      return Boolean(st && (Date.now() - st.mtimeMs <= RECENT_ACTIVITY_WINDOW_MS));
    } catch {
      return false;
    }
  }

  function isSessionActiveForList(sid) {
    if (liveApproval(sid)) return true;
    const activeAcp = acpClient.getActiveRun(sid);
    if (activeAcp && isRunning(activeAcp.status || "running")) return true;
    const runs = sessionRuns.get(sid);
    const lastRun = runs && Array.from(runs.values()).at(-1);
    if (lastRun && !lastRun.completedAt && isRunning(lastRun.status)) return true;
    if (!transcriptStateCache.has(sid) && !isTranscriptRecentlyModified(sid)) {
      return false;
    }
    return isRunning(selectRun(sid)?.status);
  }

  function ensureOpen() {
    if (closed) throw new Error("Antigravity adapter closed");
  }

  function nativeSession(sid, cwd) {
    return {
      PluginID: PLUGIN_ID, NativeSessionID: sid, NativeThreadID: sid, Surface: VISIBILITY_SURFACE,
      Endpoint: endpoint, Cwd: cwd || metadata.get(sid)?.cwd || config.defaultCwd, Visible: true,
    };
  }

  async function probe() {
    try {
      ensureOpen();
      await acpClient.ensureInitialized();
      return buildCapability({ available: true });
    } catch (err) {
      return buildCapability({ available: false, unavailableReason: err.message });
    }
  }

  async function discover() {
    ensureOpen();
    const init = await acpClient.ensureInitialized();
    return {
      PluginID: PLUGIN_ID, Surface: VISIBILITY_SURFACE, Endpoint: endpoint,
      ProcessID: Number(init.pid || acpClient.getPid() || 0),
      SessionHints: { app_data_dir: config.appDataDir, skip_permissions: String(config.skipPermissions) },
      Verified: true, Detail: `${init.agentInfo?.name || "Antigravity ACP"} ${init.agentInfo?.version || ""}`.trim(),
    };
  }

  async function listSessions() {
    ensureOpen();
    const sessions = await acpClient.listSessions();
    metadata.clear();
    return sessions.map(({ sessionId, title, cwd, updatedAt }) => {
      metadata.set(sessionId, { title, cwd, updatedAt });
      return {
        ...nativeSession(sessionId, cwd), Title: title || sessionId, PrismConversationID: conversations.get(sessionId) || "",
        Active: isSessionActiveForList(sessionId), LastActivityAt: updatedAt || nowISO(),
        Metadata: { app_data_dir: config.appDataDir },
      };
    });
  }

  async function attachSession(req) {
    const sid = required(req?.NativeSessionID?.trim() || req?.NativeThreadID, "NativeSessionID or NativeThreadID");
    if (!metadata.has(sid)) await listSessions();
    if (!metadata.has(sid)) throw new Error(`session not found: ${sid}`);
    if (req.PrismConversationID) {
      for (const [previous, conversation] of conversations) {
        if (conversation === req.PrismConversationID) conversations.delete(previous);
      }
      conversations.set(sid, req.PrismConversationID);
    }
    return nativeSession(sid, req.Cwd);
  }

  function openDraft(req) {
    ensureOpen();
    const draftID = required(req?.DraftID, "DraftID");
    const openedAt = Date.now();
    for (const draft of drafts.values()) {
      if (openedAt - draft.openedAt > DRAFT_TTL_MS) drafts.delete(draft.draftID);
    }
    const cwd = req.Cwd || config.defaultCwd;
    const fingerprint = randomUUID();
    drafts.set(draftID, { draftID, cwd, fingerprint, openedAt });
    return { DraftID: draftID, Cwd: cwd, Controls: {}, DraftFingerprint: fingerprint };
  }

  function getDraft(id) {
    const draft = drafts.get(id);
    if (!draft || Date.now() - draft.openedAt > DRAFT_TTL_MS) {
      drafts.delete(id);
      throw new Error("draft_stale: draft not found or expired");
    }
    return draft;
  }

  function controlDraft(req) {
    const draft = getDraft(trimmed(req?.DraftID));
    if (req.Action && !["describe", "noop"].includes(req.Action)) throw new Error("unsupported_draft_action");
    return { DraftID: draft.draftID, Cwd: draft.cwd, Controls: {} };
  }

  function sessionRunRecords(sessionId) {
    let runs = sessionRuns.get(sessionId);
    if (!runs) sessionRuns.set(sessionId, runs = new Map());
    return runs;
  }

  function rememberRun(runs, run) {
    runs.set(run.runId, run);
    if (runs.size <= RECENT_RUNS_PER_SESSION) return;
    const oldest = runs.keys().next().value;
    runs.get(oldest).stop?.();
    runs.delete(oldest);
  }

  function trackRun(handle) {
    const { sessionId, runId } = handle;
    const runs = sessionRunRecords(sessionId);
    let run = runs.get(runId);
    if (!run) {
      const startedAt = handle.startedAt || nowISO();
      run = { runId, sessionId, transport: "acp", startedAt, updatedAt: startedAt, preview: "", steps: [] };
      rememberRun(runs, run);

      function finish(status, result) {
        // The transport gives JSON-RPC errors numeric codes. A lost connection
        // or a cancelled turn leaves the original submission receipt usable.
        const error = result.error;
        if (status !== "cancelled" && Number.isInteger(error?.code) && error.code !== RPC_REQUEST_CANCELLED) {
          status = "error";
          run.rejectionReason = error.message || "prompt_rejected";
          if (run.record) persistReceipt(run, run.record);
        }
        run.status = status;
        run.preview = result.preview || run.preview;
        run.completedAt = run.updatedAt = nowISO();
        const event = pluginEvent("run", status, run.preview || status, {
          native_session_id: sessionId, task_id: runId, stop_reason: result.stopReason || "",
        }, `evt-run-${runId}`);
        notifyLiveUpdate(sessionId);
        void maybeDrainQueue(sessionId);
        return event;
      }

      run.done = handle.done.then((result) => {
        const status = result.stopReason === "cancelled" ? "cancelled" : result.status || "completed";
        return finish(status, result);
      }, (error) => finish("error", { error }));
    }
    if (!run.completedAt) {
      const status = handle.status ?? run.status ?? "running";
      const preview = handle.preview ?? run.preview;
      const steps = handle.steps ?? run.steps;
      if (run.status && (status !== run.status || preview !== run.preview || JSON.stringify(steps) !== JSON.stringify(run.steps))) {
        run.updatedAt = handle.updatedAt || nowISO();
      }
      Object.assign(run, { status, preview, steps });
    }
    return run;
  }

  function lookupRun(sid, runID) {
    if (runID && queuedRuns.has(runID)) {
      const queued = queuedRuns.get(runID);
      if (queued.sessionId === sid) return queued;
    }
    const active = acpClient.getActiveRun(sid);
    if (active && (!runID || active.runId === runID)) return active;
    const runs = sessionRuns.get(sid);
    return runID ? runs?.get(runID) : runs && Array.from(runs.values()).at(-1);
  }

  async function waitForRun(session, runID) {
    const sid = sessionID(session);
    const handle = lookupRun(sid, runID);
    if (!handle) throw new Error(`run not found: ${runID || sid}`);
    if (handle.transport === "queue") return handle.done;
    const tracked = sessionRuns.get(sid)?.get(handle.runId) ?? trackRun(handle);
    return tracked.done;
  }

  function liveApproval(sid) {
    const pending = acpClient.getPendingApproval(sid);
    if (!pending) return null;
    function isLive(approval) {
      if (!approval.run_id) return true;
      const run = sessionRuns.get(sid)?.get(approval.run_id);
      return run ? !run.completedAt : acpClient.getActiveRun(sid)?.runId === approval.run_id;
    }
    if (isLive(pending)) return pending;
    return acpClient.getAllPendingApprovals().find((approval) => approval.session_id === sid && isLive(approval)) ?? null;
  }

  function latestTranscriptState(sid, parsed) {
    try {
      let stamp;
      if (!parsed) {
        stamp = transcriptStamp(sid);
        const cached = transcriptStateCache.get(sid);
        if (cached && cached.stamp === stamp) return cached.value;
      }
      const { steps } = parsed ?? parseTranscriptFile(config.transcriptPath(sid), { fullPath: config.transcriptFullPath(sid) });
      const turns = buildTurnsFromSteps(steps, { sessionId: sid });
      const turn = turns.at(-1);
      let value;
      if (turn) {
        const fallback = fallbackTurnState(turn);
        const native = typeof historyMapper.deriveLatestTurnState === "function"
          ? historyMapper.deriveLatestTurnState(turns) : undefined;
        value = {
          transport: "transcript",
          runId: native?.turnId || native?.turn_id || turn.turn_id,
          anchorId: turn.turn_id,
          status: native?.status || fallback.status,
          preview: native?.preview ?? fallback.preview,
          startedAt: native?.startedAt || native?.started_at || fallback.startedAt,
          updatedAt: native?.updatedAt || native?.updated_at || fallback.updatedAt,
          completedAt: native?.completedAt || native?.completed_at || fallback.completedAt,
          steps: fallback.steps,
        };
      }
      if (!parsed) {
        transcriptStateCache.delete(sid);
        transcriptStateCache.set(sid, { stamp, value });
        if (transcriptStateCache.size > MAX_TRANSCRIPT_CACHE_ENTRIES) {
          transcriptStateCache.delete(transcriptStateCache.keys().next().value);
        }
      }
      return value;
    } catch (error) {
      if (error.code !== "EACCES" && error.code !== "EPERM") throw error;
    }
  }

  function selectRun(sid, runID) {
    const active = acpClient.getActiveRun(sid);
    const runs = sessionRuns.get(sid);
    if (active && (!runID || active.runId === runID)) {
      return { ...runs?.get(active.runId), ...active, transport: "acp", interruptible: true };
    }
    if (runID) return runs?.get(runID);
    const run = runs && Array.from(runs.values()).at(-1);
    const transcript = latestTranscriptState(sid);
    if (!run) return transcript;
    if (transcript && run.transport === "sidecar" && run.completedAt) {
      return transcript;
    }
    if (transcript && transcript.anchorId !== run.transcriptAnchor &&
        (timestamp(transcript.startedAt) > timestamp(run.startedAt) ||
          (!timestamp(transcript.startedAt) && run.completedAt && run.transport === "acp"))) {
      return transcript;
    }
    return run;
  }

  function queueSnapshot(sid) {
    const items = (sessionQueues.get(sid) ?? []).filter((item) => item.status === "queued");
    if (!items.length) return null;
    return {
      items: items.map((item) => ({
        id: item.id,
        content: item.text,
        actions: [
          { id: "queue.item.cancel", label: "取消排队", available: true },
        ],
        has_more_actions: false,
      })),
      actions: [],
    };
  }

  function runStatus(run, approval, activityAt) {
    const blocked = Boolean(approval);
    let status = run?.status || "idle";
    if (blocked) status = "waiting_approval";
    else if (status === "waiting_approval") status = "running";
    const running = isRunning(status);
    const interruptible = running && Boolean(run?.interruptible);
    const canQueue = running && !blocked;
    const startedAt = run?.startedAt || "";
    const completedAt = run?.completedAt || "";
    const updatedAt = timestamp(run?.updatedAt) ? run.updatedAt : activityAt || "";
    const source = run?.transport === "acp" || approval ? VISIBILITY_SURFACE : "antigravity-" + (run?.transport || "transcript");
    const preview = run?.preview || "";
    return {
      status, phase: { id: status, label: status.replaceAll("_", " "), detail: preview, source, updated_at: updatedAt, status },
      preview, steps: (run?.steps ?? []).map((step) => runtimeStep(step, startedAt)),
      interruptible, can_queue: canQueue, primary_action: blocked ? "approval" : running ? "queue" : "send",
      approval_blocked: blocked, turn_id: run?.runId || "", started_at: startedAt, completed_at: completedAt,
      duration_ms: timestamp(startedAt) ? Math.max(0, (timestamp(completedAt) || Date.now()) - timestamp(startedAt)) : 0,
    };
  }

  function readStatus(session, runID) {
    const sid = sessionID(session);
    const run = selectRun(sid, runID);
    if (runID && !run) throw new Error(`run not found: ${runID}`);
    const approval = liveApproval(sid);
    const otherRun = runID && approval?.run_id && approval.run_id !== runID;
    return runStatus(run, otherRun ? null : approval, metadata.get(sid)?.updatedAt);
  }

  function detailSnapshot(session, approval) {
    const sid = sessionID(session);
    const meta = metadata.get(sid);
    const status = runStatus(selectRun(sid), approval, meta?.updatedAt);
    const conversationID = conversations.get(sid);
    return {
      ...(trimmed(conversationID) ? { conversation_id: conversationID } : {}),
      plugin_id: PLUGIN_ID, title: meta?.title || sid,
      cwd: session.Cwd || meta?.cwd || config.defaultCwd, pinned: false,
      current_model: null, current_reasoning: null, current_permission: null,
      model_options: [], reasoning_options: [], permission_options: [], interactive_controls: [],
      interactive_surface: null, conversation_menu_available: false, actions: [], approval,
      queue: queueSnapshot(sid),
      primary_action: status.primary_action,
      can_queue: status.can_queue,
      run: {
        task_id: status.turn_id, status: status.status, summary: status.preview || status.status, preview: status.preview,
        interruptible: status.interruptible, can_queue: status.can_queue, approval_blocked: Boolean(approval),
        approval_request_id: approval?.approval_request_id || "", started_at: status.started_at,
        updated_at: status.phase.updated_at, completed_at: status.completed_at,
      },
      updated_at: timestamp(status.phase.updated_at),
    };
  }

  function readDetail(session) {
    return detailSnapshot(session, liveApproval(sessionID(session)));
  }

  // The message ID is the primary lookup. The session index also permits Hub to
  // check a text marker after restart, before Desktop has flushed its transcript.
  function visibilityIndex(sid) {
    return JSON.stringify(["visibility", sid]);
  }

  function sessionRecord(entry, sid) {
    if (!sid || !entry?.Session || entry.Session.NativeSessionID === sid) return entry;
    return entry?.otherSessions?.find((item) => item.Session.NativeSessionID === sid);
  }

  function submissionResult(record) {
    const { Session, Receipt, Visibility } = record;
    if (record.rejected) {
      const reason = record.rejection_reason || "prompt_rejected";
      const evidence = Visibility?.Marker && Session &&
        transcriptEvidence(Session.NativeSessionID, Visibility.Marker, record.transcriptCheck);
      if (!evidence) throw new Error(reason);
      return {
        Session, Receipt: { ...Receipt, Accepted: false, Visible: true, Detail: reason },
        Visibility: visibility(Visibility.Marker, evidence),
      };
    }
    return { Session, Receipt, Visibility };
  }

  function findSubmission(sid, marker) {
    if (typeof marker !== "string" || !marker.trim()) return;
    const direct = sessionRecord(dedupeStore.get(marker), sid);
    if (direct?.Receipt || direct?.rejected) return direct;
    const ids = dedupeStore.get(visibilityIndex(sid))?.messageIDs ?? [];
    for (const id of ids) {
      const saved = sessionRecord(dedupeStore.get(id), sid);
      if (saved?.Visibility?.Marker?.includes(marker)) return saved;
    }
    const recent = Array.from(sessionRuns.get(sid)?.values() ?? []);
    const run = recent.findLast((item) => item.messageID === marker || item.record?.Visibility.Marker.includes(marker));
    if (run) return sessionRecord(dedupeStore.get(run.messageID), sid) ?? run.record;
  }

  function transcriptRows(parsed, marker) {
    return parsed.steps.filter((step) => {
      let text = "";
      if (step.type === "SYSTEM_MESSAGE") {
        text = typeof historyMapper.extractSidecarUserMessage === "function"
          ? historyMapper.extractSidecarUserMessage(step) : "";
      } else if (step.type === "USER_INPUT" || step.source === "USER_EXPLICIT") {
        text = historyMapper.stripUserRequestEnvelope(contentText(step.content ?? step.text ?? step.input));
      } else {
        return false;
      }
      return Boolean(text) && text.includes(marker);
    });
  }

  function beginTranscriptCheck(sid, marker) {
    const parsed = parseTranscriptFile(config.transcriptPath(sid), { fullPath: config.transcriptFullPath(sid) });
    return {
      sinceMs: Date.now(),
      previousMatches: transcriptRows(parsed, marker).map((step) => String(step.step_index)),
      anchorId: latestTranscriptState(sid, parsed)?.anchorId || "",
    };
  }

  function anchorMatchesStep(anchorId, stepIndex) {
    if (!anchorId) return true;
    const base = "turn-" + stepIndex;
    return anchorId === base || anchorId.startsWith(base + "-");
  }

  function transcriptEvidence(sid, marker, check, anchorId) {
    const path = config.transcriptPath(sid);
    const options = { fullPath: config.transcriptFullPath(sid), sinceMs: check?.sinceMs };
    const found = checkTranscriptVisibility(path, marker, options).evidence;
    if (!check) return found;

    // Antigravity writes whole-second created_at timestamps; floor sinceMs to
    // whole seconds and exclude pre-submit matches so same-second writes match
    // without falsely matching older repeated prompts.
    const earliest = Math.floor(check.sinceMs / 1000) * 1000;
    const parsed = parseTranscriptFile(path, options);
    const match = transcriptRows(parsed, marker).findLast((step) => {
      if (!anchorMatchesStep(anchorId, step.step_index)) return false;
      if (check.previousMatches.includes(String(step.step_index))) return false;
      const time = timestamp(step.started_at ?? step.timestamp ?? step.created_at);
      return !time || time >= earliest;
    });
    if (!match) return "";
    const evidence = path + " step_index=" + match.step_index;
    return found === evidence ? found : evidence;
  }

  function acceptanceEvidence(sid, runId, transport) {
    if (transport === "queue") return runId ? "Antigravity plugin queued " + runId + " for session " + sid : "";
    const source = transport === "sidecar" ? "Antigravity Sidecar" : "Antigravity ACP";
    return runId ? source + " accepted prompt " + runId + " for session " + sid : "";
  }

  function visibility(marker, evidence, failureReason = "marker not found in transcript or accepted prompts") {
    return {
      Visible: Boolean(evidence), Marker: marker, Evidence: evidence, CheckedAt: nowISO(),
      FailureReason: evidence ? "" : failureReason,
    };
  }

  function verifyVisibility(session, marker) {
    const sid = sessionID(session);
    const record = findSubmission(sid, marker);
    const evidence = record?.transcriptCheck
      ? transcriptEvidence(sid, record.Visibility.Marker, record.transcriptCheck) : transcriptEvidence(sid, marker);
    if (evidence) return visibility(marker, evidence);
    if (record?.rejected) return visibility(marker, "", record.rejection_reason || "prompt_rejected");
    return visibility(marker, acceptanceEvidence(sid, record?.Receipt?.NativeMessageID, record?.transport));
  }

  async function waitForTranscript(run, marker) {
    const deadline = Date.now() + Math.min(config.visibilityTimeoutMs, TRANSCRIPT_GRACE_MS);
    while (!closed && !run.rejectionReason && Date.now() < deadline) {
      await delay(Math.min(40, deadline - Date.now()));
      const evidence = transcriptEvidence(run.sessionId, marker, run.transcriptCheck);
      if (evidence) return evidence;
    }
    return "";
  }

  function persistReceipt(run, record) {
    const id = run.messageID;
    if (run.rejectionReason) {
      record = {
        ...record, rejected: true, rejection_reason: run.rejectionReason, accepted: false, visible: false,
        Receipt: { ...record.Receipt, Accepted: false, Visible: false, Detail: run.rejectionReason },
        Visibility: visibility(record.Visibility.Marker, "", run.rejectionReason),
      };
    }
    run.record = record;
    const prior = dedupeStore.get(id);
    const sid = run.sessionId;
    if (prior?.Receipt && prior.Session.NativeSessionID !== sid) {
      const others = (prior.otherSessions ?? []).filter((item) => item.Session.NativeSessionID !== sid);
      dedupeStore.set(id, { otherSessions: [...others, { ...sessionRecord(prior, sid), ...record }] });
    } else {
      dedupeStore.set(id, record);
    }
  }

  function indexMessage(sid, id) {
    const index = visibilityIndex(sid);
    const old = dedupeStore.get(index);
    if (old?.messageIDs?.includes(id)) return;
    const messageIDs = [id, ...(old?.messageIDs ?? []).filter((key) => dedupeStore.has(key))];
    dedupeStore.set(index, { ...old, messageIDs, created_at: nowISO() });
  }

  // A session listed by ACP can belong to a previous process. Agents that
  // advertise session/load must be able to resume it before the first prompt.
  function prepareSession(sessionId, cwd) {
    const existing = loadedSessions.get(sessionId);
    if (existing || acpClient.getActiveRun(sessionId)) return existing;
    const loading = Promise.resolve(acpClient.ensureInitialized()).then(async ({ agentCapabilities }) => {
      ensureOpen();
      if (agentCapabilities?.loadSession) await acpClient.loadSession({ sessionId, cwd });
    }).catch((error) => {
      if (loadedSessions.get(sessionId) === loading) loadedSessions.delete(sessionId);
      throw error;
    });
    loadedSessions.set(sessionId, loading);
    return loading;
  }

  function trackSidecarRun(sid, messageID, marker, transcriptCheck) {
    const startedAt = new Date(transcriptCheck.sinceMs).toISOString();
    const completion = Promise.withResolvers();
    const run = {
      sessionId: sid, runId: randomUUID(), transport: "sidecar", interruptible: false,
      messageID, startedAt, updatedAt: startedAt, status: "running", done: completion.promise,
      transcriptCheck, transcriptAnchor: transcriptCheck.anchorId,
    };
    const stopWatching = transcriptWatcher.watchSession(sid, observe);
    function finish(status, stopReason) {
      if (run.completedAt) return;
      run.status = status;
      run.completedAt = run.updatedAt;
      stopWatching();
      completion.resolve(pluginEvent("run", status, run.preview || status, {
        native_session_id: sid, task_id: run.runId, stop_reason: stopReason,
      }, "evt-run-" + run.runId));
      void maybeDrainQueue(sid);
    }
    run.stop = () => finish("error", "tracking_ended");
    rememberRun(sessionRunRecords(sid), run);

    function isTerminalTranscriptStatus(status) {
      return status === "completed" || status === "error" || status === "failed" || status === "cancelled";
    }

    function observe() {
      const state = latestTranscriptState(sid);
      if (!state) return;
      if (transcriptEvidence(sid, marker, transcriptCheck, state.anchorId)) {
        run.transcriptAnchor = state.anchorId;
        run.preview = state.preview;
        run.steps = state.steps;
        run.updatedAt = timestamp(state.updatedAt) ? state.updatedAt : run.updatedAt;
        // When only the user row has flushed (no planner/progress row yet),
        // deriveLatestTurnState reports "idle". Keep tracking as running until
        // an actual terminal reply arrives.
        if (isTerminalTranscriptStatus(state.status)) finish(state.status, "");
        publishState(sid);
        return;
      }
      if (state.anchorId !== transcriptCheck.anchorId && transcriptEvidence(sid, marker, transcriptCheck)) {
        // Our Sidecar turn already landed and a newer turn has superseded it.
        run.updatedAt = timestamp(state.startedAt) ? state.startedAt : run.updatedAt;
        finish("completed", "");
        publishState(sid);
      }
    }
    observe();
    return run;
  }

  function stopQueueMonitor(sid) {
    const monitor = queueMonitors.get(sid);
    if (!monitor) return;
    queueMonitors.delete(sid);
    monitor.unwatch?.();
  }

  function ensureQueueMonitor(sid, session) {
    const existing = queueMonitors.get(sid);
    if (existing) {
      existing.session = session;
      return existing;
    }
    const monitor = { session, draining: false, unwatch: null };
    monitor.unwatch = transcriptWatcher.watchSession(sid, () => {
      void maybeDrainQueue(sid);
    });
    queueMonitors.set(sid, monitor);
    return monitor;
  }

  async function dispatchExistingSessionMessage(sid, session, text, id, marker) {
    let run;
    if (sidecarBridge) {
      const check = beginTranscriptCheck(sid, marker);
      const result = await sidecarBridge.sendMessage({ sessionId: sid, text, title: "Prism" });
      if (result.delivered) {
        run = trackSidecarRun(sid, id, marker, check);
        notifyLiveUpdate(sid);
      } else if (!result.fallbackToAcp) {
        throw new Error(result.reason || "Antigravity Sidecar did not accept the message");
      }
    }
    if (!run) {
      ensureOpen();
      await prepareSession(sid, session.Cwd);
      ensureOpen();
      const check = beginTranscriptCheck(sid, marker);
      const handle = await acpClient.promptAsync({ sessionId: sid, text, runId: randomUUID() });
      run = trackRun(handle);
      Object.assign(run, { messageID: id, transcriptCheck: check, transcriptAnchor: check.anchorId });
      notifyLiveUpdate(sid);
    }
    return run;
  }

  function enqueueMessage(sid, session, text, id, marker) {
    const item = {
      id: `queue-${randomUUID()}`,
      sessionId: sid,
      session,
      messageId: id,
      text,
      marker,
      createdAt: nowISO(),
      status: "queued",
      deferred: Promise.withResolvers(),
    };
    if (!sessionQueues.has(sid)) sessionQueues.set(sid, []);
    sessionQueues.get(sid).push(item);
    queuedRuns.set(item.id, {
      sessionId: sid,
      runId: item.id,
      transport: "queue",
      done: item.deferred.promise,
    });
    if (queuedRuns.size > RECENT_RUNS_PER_SESSION * 4) {
      queuedRuns.delete(queuedRuns.keys().next().value);
    }
    const record = {
      transport: "queue",
      queueItemId: item.id,
      Session: session,
      Receipt: {
        NativeMessageID: item.id,
        CanonicalNativeSessionID: sid,
        CanonicalNativeThreadID: sid,
        Accepted: true,
        Visible: true,
        Detail: "queued in Antigravity plugin",
      },
      Visibility: visibility(marker, acceptanceEvidence(sid, item.id, "queue")),
    };
    dedupeStore.set(id, record);
    indexMessage(sid, id);
    ensureQueueMonitor(sid, session);
    publishState(sid);
    return submissionResult(record);
  }

  async function maybeDrainQueue(sid) {
    if (closed) return;
    const queue = sessionQueues.get(sid);
    if (!queue?.length) {
      stopQueueMonitor(sid);
      return;
    }
    const monitor = queueMonitors.get(sid);
    if (monitor?.draining) return;
    if (liveApproval(sid)) return;
    if (isRunning(selectRun(sid)?.status)) return;
    const nextIndex = queue.findIndex((item) => item.status === "queued");
    if (nextIndex < 0) {
      sessionQueues.delete(sid);
      stopQueueMonitor(sid);
      return;
    }
    if (monitor) monitor.draining = true;
    const [item] = queue.splice(nextIndex, 1);
    item.status = "dispatching";
    if (!queue.length) sessionQueues.delete(sid);
    publishState(sid);
    try {
      const run = await dispatchExistingSessionMessage(sid, item.session, item.text, item.messageId, item.marker);
      item.status = "dispatched";
      const evidence = transcriptEvidence(sid, item.marker, run.transcriptCheck);
      const updatedRecord = {
        transport: run.transport,
        transcriptCheck: run.transcriptCheck,
        Session: item.session,
        Receipt: {
          NativeMessageID: item.id,
          CanonicalNativeSessionID: sid,
          CanonicalNativeThreadID: sid,
          Accepted: true,
          Visible: true,
          Detail: run.transport === "sidecar"
            ? "submitted via Antigravity Sidecar (agentapi)" : "submitted to Antigravity ACP",
        },
        Visibility: visibility(item.marker, evidence || acceptanceEvidence(sid, run.runId, run.transport)),
      };
      persistReceipt(run, updatedRecord);
      publishState(sid);
      run.done.then((event) => {
        item.deferred.resolve(event);
      }, (error) => {
        item.deferred.resolve(pluginEvent("run", "error", error?.message || "dispatch_failed", {
          native_session_id: sid, task_id: item.id, stop_reason: "error",
        }, "evt-run-" + item.id));
      });
    } catch (error) {
      item.status = "failed";
      const reason = error?.message || "queue_dispatch_failed";
      const failedRecord = {
        transport: "queue",
        rejected: true,
        rejection_reason: reason,
        accepted: false,
        visible: false,
        Session: item.session,
        Receipt: {
          NativeMessageID: item.id,
          CanonicalNativeSessionID: sid,
          CanonicalNativeThreadID: sid,
          Accepted: false,
          Visible: false,
          Detail: reason,
        },
        Visibility: visibility(item.marker, "", reason),
      };
      dedupeStore.set(item.messageId, failedRecord);
      item.deferred.resolve(pluginEvent("run", "error", reason, {
        native_session_id: sid, task_id: item.id, stop_reason: "error",
      }, "evt-run-" + item.id));
      publishState(sid);
    } finally {
      if (monitor) monitor.draining = false;
      if (!sessionQueues.get(sid)?.length) stopQueueMonitor(sid);
    }
  }

  async function deliver(session, cwd, message, id, draftID) {
    ensureOpen();
    const existingSession = Boolean(session);
    const marker = message.Text?.trim() ? message.Text : id;
    let run;
    if (!session && sidecarBridge && typeof sidecarBridge.newConversation === "function") {
      const health = await probeSidecarCached();
      const requested = normalizedCwd(cwd);
      const sidecarCwd = normalizedCwd(health.workspaceCwd);
      const defaultCwd = normalizedCwd(config.defaultCwd);
      const cwdMatchesSidecar = health.available && (
        !requested || requested === defaultCwd || (sidecarCwd && requested === sidecarCwd)
      );
      if (cwdMatchesSidecar) {
        const sinceMs = Date.now();
        const created = await sidecarBridge.newConversation({ text: message.Text ?? "", title: "Prism" });
        if (created.delivered && created.sessionId) {
          const effectiveCwd = cwd || health.workspaceCwd || config.defaultCwd;
          session = nativeSession(created.sessionId, effectiveCwd);
          loadedSessions.set(created.sessionId, Promise.resolve());
          metadata.set(created.sessionId, { title: created.sessionId, cwd: effectiveCwd, updatedAt: nowISO() });
          dedupeStore.set(id, { Session: session });
          run = trackSidecarRun(created.sessionId, id, marker, { sinceMs, previousMatches: [], anchorId: "" });
          notifyLiveUpdate(created.sessionId);
        } else if (!created.fallbackToAcp) {
          throw new Error(created.reason || "Antigravity Sidecar did not create a conversation");
        }
      }
    }
    if (!session) {
      const { sessionId } = await acpClient.newSession({ cwd });
      session = nativeSession(sessionId, cwd);
      loadedSessions.set(sessionId, Promise.resolve());
      metadata.set(sessionId, { title: sessionId, cwd, updatedAt: nowISO() });
      // A failure before submission can reuse the allocated session.
      dedupeStore.set(id, { Session: session });
    }
    const sid = sessionID(session);
    run = run ?? Array.from(sessionRuns.get(sid)?.values() ?? []).find((item) => item.messageID === id);
    if (!run && existingSession && !liveApproval(sid) && (isRunning(selectRun(sid)?.status) || (sessionQueues.get(sid)?.length ?? 0) > 0)) {
      return enqueueMessage(sid, session, message.Text ?? "", id, marker);
    }
    if (!run && existingSession) {
      run = await dispatchExistingSessionMessage(sid, session, message.Text ?? "", id, marker);
    }
    if (!run) {
      ensureOpen();
      await prepareSession(sid, session.Cwd);
      ensureOpen();
      const check = beginTranscriptCheck(sid, marker);
      const handle = await acpClient.promptAsync({ sessionId: sid, text: message.Text, runId: randomUUID() });
      run = trackRun(handle);
      Object.assign(run, { messageID: id, transcriptCheck: check, transcriptAnchor: check.anchorId });
      notifyLiveUpdate(sid);
    }
    let evidence = transcriptEvidence(sid, marker, run.transcriptCheck);
    const result = {
      ...(draftID ? { draft_id: draftID } : {}),
      transport: run.transport, transcriptCheck: run.transcriptCheck,
      Session: session,
      Receipt: {
        NativeMessageID: run.runId, CanonicalNativeSessionID: sid, CanonicalNativeThreadID: sid,
        Accepted: true, Visible: true, Detail: run.transport === "sidecar"
          ? "submitted via Antigravity Sidecar (agentapi)" : "submitted to Antigravity ACP",
      },
      Visibility: visibility(marker, evidence || acceptanceEvidence(sid, run.runId, run.transport)),
    };
    // A restart during the transcript flush window must reuse the accepted prompt.
    persistReceipt(run, result);
    indexMessage(sid, id);
    if (!run.rejectionReason && run.transport === "acp" && !existsSync(config.transcriptPath(sid))) {
      await Promise.race([run.done, delay(Math.min(config.visibilityTimeoutMs, TRANSCRIPT_GRACE_MS))]);
    } else if (!evidence || (run.transport === "acp" && !run.completedAt)) {
      evidence = await waitForTranscript(run, marker) || evidence;
      if (evidence && !run.rejectionReason) {
        persistReceipt(run, { ...result, Visibility: visibility(marker, evidence) });
      }
    }
    return submissionResult(run.record);
  }

  async function submit(session, cwd, message, draftID) {
    rejectAttachments(message);
    const id = required(message?.PrismMessageID, "Message.PrismMessageID");
    const prior = dedupeStore.get(id);
    const saved = sessionRecord(prior, session?.NativeSessionID);
    if (saved?.Receipt || saved?.rejected) {
      const result = submissionResult(saved);
      indexMessage(result.Session.NativeSessionID, id);
      return result;
    }
    // SDK dispatch is concurrent. Claim the ID before another RPC can allocate a session.
    const pending = submissions.get(id);
    if (pending) {
      const result = await pending;
      if (!session || result.Session.NativeSessionID === session.NativeSessionID) return result;
      return submit(session, cwd, message, draftID);
    }
    if (message.Text != null && typeof message.Text !== "string") throw new Error("Message.Text must be a string");
    const operation = deliver(session || prior?.Session, cwd, message, id, draftID)
      .finally(() => submissions.delete(id));
    submissions.set(id, operation);
    return operation;
  }

  function startSessionWithMessage(req) {
    return submit(null, req?.Cwd || config.defaultCwd, req?.Message);
  }

  async function startDraftWithMessage(req) {
    rejectAttachments(req?.Message);
    const draftID = trimmed(req?.DraftID);
    const id = trimmed(req?.Message?.PrismMessageID);
    const saved = id && dedupeStore.get(id);
    if (draftID && saved?.Receipt && saved.draft_id === draftID && !drafts.get(draftID)?.starting) {
      const result = submissionResult(saved);
      drafts.delete(draftID);
      return result;
    }
    const draft = getDraft(draftID);
    if (!id) throw new Error("Message.PrismMessageID is required");
    if (draft.starting && draft.starting !== id) throw new Error("draft_busy");
    draft.starting = id;
    try {
      const result = await submit(null, req.Cwd || draft.cwd, req.Message, draftID);
      // A concurrent startSessionWithMessage can own the initial receipt write.
      const boundDraft = dedupeStore.get(id)?.draft_id;
      if (boundDraft && boundDraft !== draftID) throw new Error("PrismMessageID already belongs to another draft");
      if (!boundDraft) dedupeStore.set(id, { draft_id: draftID });
      if (drafts.get(draft.draftID) === draft) drafts.delete(draft.draftID);
      return result;
    } finally {
      delete draft.starting;
    }
  }

  async function send(session, msg) {
    const target = nativeSession(sessionID(session), session.Cwd);
    return (await submit(target, target.Cwd, msg)).Receipt;
  }

  function readHistoryStream(session, request, signal) {
    const sessionId = sessionID(session);
    const cwd = session.Cwd || metadata.get(sessionId)?.cwd || config.defaultCwd;
    return transcriptWatcher.createHistoryStream({
      sessionId, streamId: request.stream_id, limit: request.limit, live: request.live, signal,
      getActiveRun: () => acpClient.getActiveRun(sessionId),
      fallbackReplay: async () => {
        ensureOpen();
        const loaded = await acpClient.loadSession({ sessionId, cwd, signal });
        loadedSessions.set(sessionId, Promise.resolve());
        return mapAcpReplayToTurns(loaded.replayEvents, { sessionId });
      },
    });
  }

  function subscribe(session, signal) {
    const sid = sessionID(session);
    const stream = eventSubscription(signal, () => {
      listener.unwatch?.();
      const listeners = subscribers.get(sid);
      listeners?.delete(listener);
      if (!listeners?.size) subscribers.delete(sid);
    });
    const publish = sessionPublisher(stream.publish);
    const listener = { stop: stream.stop, publish: (approval) => publish(session, approval) };
    if (closed || signal?.aborted) stream.stop();
    else {
      listener.unwatch = transcriptWatcher.watchSession(sid, () => listener.publish());
      if (!subscribers.has(sid)) subscribers.set(sid, new Set());
      subscribers.get(sid).add(listener);
      listener.publish();
    }
    return stream.stream;
  }

  function sessionPublisher(emit, pluginWide = false) {
    let previous;
    let approvalID;
    return (session, requiredApproval) => {
      const sid = sessionID(session);
      const detail = detailSnapshot(session, requiredApproval || liveApproval(sid));
      const { status, summary } = detail.run;
      const payload = { detail_snapshot: detail };
      if (pluginWide) {
        payload.native_session = {
          plugin_id: PLUGIN_ID, native_session_id: sid, native_thread_id: sid,
          surface: VISIBILITY_SURFACE, endpoint, cwd: detail.cwd,
        };
      }
      const approval = detail.approval;
      if (approval && approval.approval_request_id !== approvalID) {
        emit(pluginEvent("approval.required", "waiting_approval", approval.tool_call?.title || summary, { ...payload, approval }));
      }
      approvalID = approval?.approval_request_id;

      const { updated_at: observedAt, run: runDetail, ...semanticDetail } = detail;
      const { updated_at: progressAt, ...semanticRun } = runDetail;
      const fingerprint = JSON.stringify([semanticDetail, semanticRun]);
      if (fingerprint !== previous) {
        previous = fingerprint;
        emit(pluginEvent("desktop.state.changed", status, summary, payload));
      }
    };
  }

  function subscribePlugin(signal) {
    const sessions = new Map();
    let directoryFingerprint;
    let unwatchDirectories;
    let debounceTimer;
    let reconciling = false;
    let pendingReconcile = false;
    const stream = eventSubscription(signal, () => {
      clearTimeout(debounceTimer);
      debounceTimer = undefined;
      unwatchDirectories?.();
      pluginSubscribers.delete(subscription);
      for (const entry of sessions.values()) entry.unwatch();
      sessions.clear();
    });
    const subscription = {
      stop: stream.stop,
      publish(sid, approval) {
        const entry = sessions.get(sid);
        if (entry) entry.publish(entry.session, approval);
        else scheduleReconcile(true);
      },
      notify(sid) {
        if (!sessions.has(sid)) scheduleReconcile(true);
      },
      refresh() {
        for (const entry of sessions.values()) {
          if (entry.published || liveApproval(entry.session.NativeSessionID)) entry.publish(entry.session);
        }
      },
    };

    function scheduleReconcile(immediate = false) {
      if (stream.isStopped()) return;
      if (immediate) {
        clearTimeout(debounceTimer);
        debounceTimer = undefined;
        if (reconciling) pendingReconcile = true;
        else reconcile();
        return;
      }
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        debounceTimer = undefined;
        if (reconciling) pendingReconcile = true;
        else reconcile();
      }, config.directoryWatchDebounceMs);
    }

    function selectWatchedSessionIDs(hints) {
      const selected = new Set();
      for (const hint of hints) {
        const sid = hint.NativeSessionID;
        if (hint.Active || conversations.has(sid) || liveApproval(sid) || sessionRuns.has(sid) || acpClient.getActiveRun(sid)) {
          selected.add(sid);
        }
      }
      const byRecency = [...hints].sort((a, b) => timestamp(b.LastActivityAt) - timestamp(a.LastActivityAt));
      for (const hint of byRecency) {
        if (selected.size >= MAX_PLUGIN_WIDE_SESSION_WATCHES) break;
        selected.add(hint.NativeSessionID);
      }
      return selected;
    }

    async function reconcile() {
      if (reconciling || stream.isStopped()) return;
      reconciling = true;
      pendingReconcile = false;
      try {
        const hints = await listSessions();
        if (stream.isStopped()) return;
        const fingerprint = JSON.stringify(hints.map((hint) => [
          hint.NativeSessionID, hint.Title, hint.Cwd, metadata.get(hint.NativeSessionID)?.updatedAt || "",
        ]).sort(([a], [b]) => a.localeCompare(b)));
        if (directoryFingerprint !== undefined && fingerprint !== directoryFingerprint) {
          stream.publish(pluginEvent("desktop.session.directory.reconciled", "idle",
            "Antigravity main session directory updated", { source: VISIBILITY_SURFACE }));
        }
        directoryFingerprint = fingerprint;
        const watched = selectWatchedSessionIDs(hints);
        for (const [sid, entry] of sessions) {
          if (watched.has(sid)) continue;
          entry.unwatch();
          sessions.delete(sid);
        }
        for (const hint of hints) {
          const sid = hint.NativeSessionID;
          if (!watched.has(sid)) continue;
          let entry = sessions.get(sid);
          if (!entry) {
            const publish = sessionPublisher(stream.publish, true);
            entry = {
              session: hint, published: false,
              publish(session, approval) {
                entry.published = true;
                publish(session, approval);
              },
            };
            entry.unwatch = transcriptWatcher.watchSession(sid, () => entry.publish(entry.session));
            sessions.set(sid, entry);
          }
          entry.session = hint;
          if (hint.Active || entry.published) entry.publish(hint);
        }
      } catch {
        // A disconnected ACP session list is retried by the directory watcher.
      } finally {
        reconciling = false;
        if (pendingReconcile && !stream.isStopped()) {
          pendingReconcile = false;
          reconcile();
        }
      }
    }

    if (closed || signal?.aborted) stream.stop();
    else {
      pluginSubscribers.add(subscription);
      const directories = [config.conversationsDir, config.brainDir];
      const watchOptions = { debounceMs: config.directoryWatchDebounceMs, pollIntervalMs: config.directoryPollIntervalMs };
      const watchDirectories = transcriptWatcher.watchDirectories ?? transcriptWatchers.watchDirectories;
      unwatchDirectories = typeof watchDirectories === "function"
        ? watchDirectories(directories, () => scheduleReconcile(false), watchOptions)
        : watchSessionDirectories(directories, () => scheduleReconcile(false), watchOptions);
      reconcile();
    }
    return stream.stream;
  }

  function publishState(sid, approval) {
    for (const sub of subscribers.get(sid) ?? []) sub.publish(approval);
    for (const sub of pluginSubscribers) sub.publish(sid, approval);
  }

  function notifyLiveUpdate(sid) {
    transcriptWatcher.notifyLiveUpdate(sid);
    for (const sub of pluginSubscribers) sub.notify(sid);
  }

  function cancelQueuedItem(sid, item) {
    item.status = "cancelled";
    const cancelledRecord = {
      transport: "queue",
      rejected: true,
      rejection_reason: "queue_item_cancelled",
      accepted: false,
      visible: false,
      Session: item.session,
      Receipt: {
        NativeMessageID: item.id,
        CanonicalNativeSessionID: sid,
        CanonicalNativeThreadID: sid,
        Accepted: false,
        Visible: false,
        Detail: "queue_item_cancelled",
      },
      Visibility: visibility(item.marker, "", "queue_item_cancelled"),
    };
    dedupeStore.set(item.messageId, cancelledRecord);
    item.deferred.resolve(pluginEvent("run", "cancelled", "cancelled", {
      native_session_id: sid, task_id: item.id, stop_reason: "cancelled",
    }, "evt-run-" + item.id));
  }

  async function controlSession(req) {
    ensureOpen();
    const session = req?.session ?? req?.Session;
    const sid = sessionID(session);
    const action = trimmed(req?.action ?? req?.Action).toLowerCase();
    const target = req?.target ?? req?.Target ?? {};
    if (!action) throw new Error("invalid_parameter: control action is required");

    if (action === "conversation.select") {
      return {
        ok: true,
        action,
        thread_id: sid,
        message: "selected",
        details: readDetail(session),
        details_confirmed: true,
      };
    }

    if (action === "queue.item.cancel" || action === "queue.item.delete") {
      const queueItemId = trimmed(target?.queue_item_id ?? target?.id);
      if (!queueItemId) throw new Error("invalid_parameter: target.queue_item_id is required");
      const queue = sessionQueues.get(sid);
      const index = queue ? queue.findIndex((item) => item.id === queueItemId && item.status === "queued") : -1;
      if (index < 0) throw new Error(`control_target_stale: queue item ${queueItemId} not found`);
      const [item] = queue.splice(index, 1);
      if (!queue.length) {
        sessionQueues.delete(sid);
        stopQueueMonitor(sid);
      }
      cancelQueuedItem(sid, item);
      publishState(sid);
      return {
        ok: true,
        action,
        thread_id: sid,
        message: "queue item cancelled",
        details: readDetail(session),
        details_confirmed: true,
      };
    }

    if (action === "queue.clear") {
      const queue = sessionQueues.get(sid) ?? [];
      const active = queue.filter((item) => item.status === "queued");
      sessionQueues.delete(sid);
      stopQueueMonitor(sid);
      for (const item of active) cancelQueuedItem(sid, item);
      publishState(sid);
      return {
        ok: true,
        action,
        thread_id: sid,
        message: active.length ? "queue cleared" : "queue already empty",
        details: readDetail(session),
        details_confirmed: true,
      };
    }

    throw new Error(`unsupported_control_action: ${action}`);
  }

  async function interrupt(session, taskID) {
    ensureOpen();
    const sessionId = sessionID(session);
    const activeAcp = acpClient.getActiveRun(sessionId);
    if (!activeAcp) {
      const current = selectRun(sessionId);
      if (isRunning(current?.status) && !current?.interruptible) {
        throw new Error(`not_interruptible: active ${current.transport || "desktop"} run cannot be cancelled`);
      }
      if (taskID) {
        throw new Error(`stale_task: task ${taskID} is not the active run for session ${sessionId}`);
      }
      throw new Error(`not_interruptible: no interruptible run active for session ${sessionId}`);
    }
    if (taskID && activeAcp.runId !== taskID) {
      throw new Error(`stale_task: task ${taskID} is not the active run for session ${sessionId}`);
    }
    await acpClient.cancel({ sessionId });
    publishState(sessionId);
  }

  async function resolveApproval(req) {
    const approvalRequestId = required(req?.ApprovalRequestID, "ApprovalRequestID");
    const actionId = required(req?.ActionID, "ActionID");
    const sessionId = req.Session?.NativeSessionID || undefined;
    const sid = sessionId || acpClient.getAllPendingApprovals().find((a) => a.approval_request_id === approvalRequestId)?.session_id;
    await acpClient.resolvePermission({ approvalRequestId, actionId, sessionId });
    if (sid) publishState(sid);
  }

  function runChanged(run) {
    trackRun(run);
    notifyLiveUpdate(run.sessionId);
  }
  const handlers = {
    "run.started": runChanged,
    "run.updated": runChanged,
    "approval.required": (approval) => publishState(approval.session_id, approval),
    "approval.cleared": ({ session_id }) => {
      publishState(session_id, liveApproval(session_id));
      void maybeDrainQueue(session_id);
    },
    disconnected: () => {
      loadedSessions.clear();
      for (const [sid, listeners] of subscribers) {
        for (const sub of listeners) sub.publish(liveApproval(sid));
      }
      for (const sub of pluginSubscribers) sub.refresh();
    },
  };
  for (const [event, handler] of Object.entries(handlers)) acpClient.on(event, handler);

  async function close() {
    if (closed) return;
    closed = true;
    for (const listeners of subscribers.values()) {
      for (const sub of listeners) sub.stop();
    }
    for (const sub of pluginSubscribers) sub.stop();
    for (const sid of Array.from(queueMonitors.keys())) stopQueueMonitor(sid);
    for (const [sid, queue] of sessionQueues) {
      for (const item of queue) {
        if (item.status === "queued") {
          item.status = "cancelled";
          queuedRuns.delete(item.id);
          item.deferred.resolve(pluginEvent("run", "cancelled", "adapter_closed", {
            native_session_id: sid, task_id: item.id, stop_reason: "cancelled",
          }, "evt-run-" + item.id));
        }
      }
    }
    sessionQueues.clear();
    queuedRuns.clear();
    for (const runs of sessionRuns.values()) {
      for (const run of runs.values()) run.stop?.();
    }
    for (const [event, handler] of Object.entries(handlers)) acpClient.off(event, handler);
    loadedSessions.clear();
    drafts.clear();
    transcriptStateCache.clear();
    sidecarHealthCache = null;
    try {
      await transcriptWatcher.close();
    } finally {
      await acpClient.close();
    }
  }

  return {
    id: () => PLUGIN_ID, probe, discover, listSessions, attachSession, openDraft, controlDraft,
    startDraftWithMessage, startSessionWithMessage, send, verifyVisibility, waitForRun, interrupt,
    controlSession, resolveApproval, readDetail, readStatus, readHistoryStream, subscribe, subscribePlugin, close,
  };
}

module.exports = { createAntigravityAdapter };
