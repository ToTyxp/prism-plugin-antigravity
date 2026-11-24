"use strict";

const { randomUUID } = require("node:crypto");
const { EventEmitter, on } = require("node:events");
const { existsSync } = require("node:fs");
const { setTimeout: delay } = require("node:timers/promises");
const { createAcpClient } = require("./acp_client");
const { resolveConfig } = require("./config");
const { PLUGIN_ID, VISIBILITY_SURFACE, buildCapability, nowISO } = require("./contracts");
const { createDedupeStore } = require("./dedupe_store");
const { checkTranscriptVisibility, mapAcpReplayToTurns } = require("./history_mapper");
const { createTranscriptWatcher } = require("./transcript_watcher");

const DRAFT_TTL_MS = 120_000;
const RECENT_RUNS_PER_SESSION = 32;
const TRANSCRIPT_GRACE_MS = 250;
const RPC_REQUEST_CANCELLED = -32800;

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

  const endpoint = `stdio://${config.agyBin}?app_data_dir=${config.appDataDir}`;
  const metadata = new Map();
  const conversations = new Map();
  const drafts = new Map();
  const submissions = new Map();
  const loadedSessions = new Map();
  const sessionRuns = new Map();
  const subscribers = new Map();
  let closed = false;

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
        Active: Boolean(acpClient.getActiveRun(sessionId)), LastActivityAt: updatedAt || nowISO(),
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

  function trackRun(handle) {
    const { sessionId, runId } = handle;
    let runs = sessionRuns.get(sessionId);
    if (!runs) sessionRuns.set(sessionId, runs = new Map());
    let run = runs.get(runId);
    if (!run) {
      run = { runId, sessionId, startedAt: handle.startedAt || nowISO(), preview: "", steps: [] };
      runs.set(runId, run);
      if (runs.size > RECENT_RUNS_PER_SESSION) runs.delete(runs.keys().next().value);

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
        transcriptWatcher.notifyLiveUpdate(sessionId);
        return event;
      }

      run.done = handle.done.then((result) => {
        const status = result.stopReason === "cancelled" ? "cancelled" : result.status || "completed";
        return finish(status, result);
      }, (error) => finish("error", { error }));
    }
    if (!run.completedAt) {
      run.status = handle.status ?? run.status ?? "running";
      run.preview = handle.preview ?? run.preview;
      run.steps = handle.steps ?? run.steps;
      run.updatedAt = nowISO();
    }
    return run;
  }

  function lookupRun(sid, runID) {
    const active = acpClient.getActiveRun(sid);
    if (active && (!runID || active.runId === runID)) return active;
    const runs = sessionRuns.get(sid);
    return runID ? runs?.get(runID) : runs && Array.from(runs.values()).at(-1);
  }

  async function waitForRun(session, runID) {
    const sid = sessionID(session);
    const handle = lookupRun(sid, runID);
    if (!handle) throw new Error(`run not found: ${runID || sid}`);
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

  function runStatus(run, approval) {
    const blocked = Boolean(approval);
    let status = run?.status || "idle";
    if (blocked) status = "waiting_approval";
    else if (status === "waiting_approval") status = "running";
    const running = status === "running" || status === "waiting_approval";
    const startedAt = run?.startedAt || "";
    const completedAt = run?.completedAt || "";
    return {
      status, phase: { status }, preview: run?.preview || "", steps: run?.steps || [],
      interruptible: running, primary_action: blocked ? "approval" : running ? "interrupt" : "send",
      approval_blocked: blocked, turn_id: run?.runId || "", started_at: startedAt, completed_at: completedAt,
      duration_ms: startedAt ? Math.max(0, (Date.parse(completedAt) || Date.now()) - Date.parse(startedAt)) : 0,
    };
  }

  function readStatus(session, runID) {
    const sid = sessionID(session);
    const run = lookupRun(sid, runID);
    if (runID && !run) throw new Error(`run not found: ${runID}`);
    const approval = liveApproval(sid);
    const otherRun = runID && approval?.run_id && approval.run_id !== runID;
    return runStatus(run, otherRun ? null : approval);
  }

  function detailSnapshot(session, approval) {
    const sid = sessionID(session);
    const meta = metadata.get(sid);
    const status = runStatus(lookupRun(sid), approval);
    const run = sessionRuns.get(sid)?.get(status.turn_id);
    return {
      conversation_id: conversations.get(sid) || sid, plugin_id: PLUGIN_ID, title: meta?.title || sid,
      cwd: session.Cwd || meta?.cwd || config.defaultCwd, pinned: false,
      current_model: null, current_reasoning: null, current_permission: null,
      model_options: [], reasoning_options: [], permission_options: [], interactive_controls: [],
      interactive_surface: null, conversation_menu_available: false, actions: [], approval,
      primary_action: status.primary_action,
      run: {
        task_id: status.turn_id, status: status.status, summary: status.preview || status.status, preview: status.preview,
        interruptible: status.interruptible, can_queue: false, approval_blocked: Boolean(approval),
        approval_request_id: approval?.approval_request_id || "", started_at: status.started_at,
        updated_at: run?.updatedAt || meta?.updatedAt || "", completed_at: status.completed_at,
      },
      updated_at: Date.now(),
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
      const evidence = Visibility?.Marker && Session && transcriptEvidence(Session.NativeSessionID, Visibility.Marker);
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

  function transcriptEvidence(sid, marker) {
    return checkTranscriptVisibility(config.transcriptPath(sid), marker, { fullPath: config.transcriptFullPath(sid) }).evidence;
  }

  function acceptanceEvidence(sid, runId) {
    return runId ? `Antigravity ACP accepted prompt ${runId} for session ${sid}` : "";
  }

  function visibility(marker, evidence, failureReason = "marker not found in transcript or accepted prompts") {
    return {
      Visible: Boolean(evidence), Marker: marker, Evidence: evidence, CheckedAt: nowISO(),
      FailureReason: evidence ? "" : failureReason,
    };
  }

  function verifyVisibility(session, marker) {
    const sid = sessionID(session);
    const evidence = transcriptEvidence(sid, marker);
    if (evidence) return visibility(marker, evidence);
    const record = findSubmission(sid, marker);
    if (record?.rejected) return visibility(marker, "", record.rejection_reason || "prompt_rejected");
    return visibility(marker, acceptanceEvidence(sid, record?.Receipt?.NativeMessageID));
  }

  async function waitForTranscript(sid, marker) {
    const deadline = Date.now() + Math.min(config.visibilityTimeoutMs, TRANSCRIPT_GRACE_MS);
    while (Date.now() < deadline) {
      await delay(Math.min(40, deadline - Date.now()));
      const evidence = transcriptEvidence(sid, marker);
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

  async function deliver(session, cwd, message, id, draftID) {
    ensureOpen();
    if (!session) {
      const { sessionId } = await acpClient.newSession({ cwd });
      session = nativeSession(sessionId, cwd);
      loadedSessions.set(sessionId, Promise.resolve());
      metadata.set(sessionId, { title: sessionId, cwd, updatedAt: nowISO() });
      // A failure before submission can reuse the allocated session.
      dedupeStore.set(id, { Session: session });
    }
    const sid = sessionID(session);
    let run = Array.from(sessionRuns.get(sid)?.values() ?? []).find((item) => item.messageID === id);
    if (!run) {
      ensureOpen();
      await prepareSession(sid, session.Cwd);
      ensureOpen();
      const handle = await acpClient.promptAsync({ sessionId: sid, text: message.Text, runId: randomUUID() });
      run = trackRun(handle);
      run.messageID = id;
      transcriptWatcher.notifyLiveUpdate(sid);
    }
    const marker = message.Text?.trim() ? message.Text : id;
    let evidence = transcriptEvidence(sid, marker);
    const result = {
      ...(draftID ? { draft_id: draftID } : {}),
      Session: session,
      Receipt: {
        NativeMessageID: run.runId, CanonicalNativeSessionID: sid, CanonicalNativeThreadID: sid,
        Accepted: true, Visible: true, Detail: "submitted to Antigravity ACP",
      },
      Visibility: visibility(marker, evidence || acceptanceEvidence(sid, run.runId)),
    };
    // A restart during the transcript flush window must reuse the accepted prompt.
    persistReceipt(run, result);
    indexMessage(sid, id);
    if (!evidence && existsSync(config.transcriptPath(sid))) {
      evidence = await waitForTranscript(sid, marker);
      if (evidence && !run.rejectionReason) {
        persistReceipt(run, { ...result, Visibility: visibility(marker, evidence) });
      }
    }
    return submissionResult(run.record);
  }

  async function submit(session, cwd, message, draftID) {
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
    const bus = new EventEmitter();
    const queue = on(bus, "event");
    let stopped = false;
    let unwatch;

    function publish(requiredApproval) {
      const detail = detailSnapshot(session, requiredApproval || liveApproval(sid));
      const { status, summary } = detail.run;
      if (requiredApproval) {
        bus.emit("event", pluginEvent("approval.required", "waiting_approval", requiredApproval.tool_call?.title || summary,
          { approval: requiredApproval, detail_snapshot: detail }));
      }
      bus.emit("event", pluginEvent("desktop.state.changed", status, summary, { detail_snapshot: detail }));
    }

    function stop() {
      if (!stopped) {
        stopped = true;
        signal?.removeEventListener("abort", stop);
        unwatch?.();
        const listeners = subscribers.get(sid);
        listeners?.delete(listener);
        if (!listeners?.size) subscribers.delete(sid);
        queue.return();
      }
      return Promise.resolve({ done: true });
    }

    const listener = { publish, stop };
    const stream = {
      [Symbol.asyncIterator]: () => stream,
      async next() {
        if (stopped) return { done: true };
        const { done, value } = await queue.next();
        return done || stopped ? { done: true } : { done: false, value: value[0] };
      },
      return: stop,
    };
    if (closed || signal?.aborted) stop();
    else {
      unwatch = transcriptWatcher.watchSession(sid, () => publish());
      if (!subscribers.has(sid)) subscribers.set(sid, new Set());
      subscribers.get(sid).add(listener);
      signal?.addEventListener("abort", stop, { once: true });
      publish(liveApproval(sid));
    }
    return stream;
  }

  function publishState(sid, approval) {
    for (const sub of subscribers.get(sid) ?? []) sub.publish(approval);
  }

  async function interrupt(session, taskID) {
    ensureOpen();
    const sessionId = sessionID(session);
    if (taskID && acpClient.getActiveRun(sessionId)?.runId !== taskID) {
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
    transcriptWatcher.notifyLiveUpdate(run.sessionId);
  }
  const handlers = {
    "run.started": runChanged,
    "run.updated": runChanged,
    "approval.required": (approval) => publishState(approval.session_id, approval),
    "approval.cleared": ({ session_id }) => publishState(session_id, liveApproval(session_id)),
    disconnected: () => {
      loadedSessions.clear();
      for (const sid of subscribers.keys()) publishState(sid);
    },
  };
  for (const [event, handler] of Object.entries(handlers)) acpClient.on(event, handler);

  async function close() {
    if (closed) return;
    closed = true;
    for (const listeners of subscribers.values()) {
      for (const sub of listeners) sub.stop();
    }
    for (const [event, handler] of Object.entries(handlers)) acpClient.off(event, handler);
    loadedSessions.clear();
    drafts.clear();
    try {
      await transcriptWatcher.close();
    } finally {
      await acpClient.close();
    }
  }

  return {
    id: () => PLUGIN_ID, probe, discover, listSessions, attachSession, openDraft, controlDraft,
    startDraftWithMessage, startSessionWithMessage, send, verifyVisibility, waitForRun, interrupt,
    resolveApproval, readDetail, readStatus, readHistoryStream, subscribe, close,
  };
}

module.exports = { createAntigravityAdapter };
