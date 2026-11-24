"use strict";

const { spawn } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const { EventEmitter, addAbortListener } = require("node:events");
const { createInterface } = require("node:readline");
const { PLUGIN_VERSION, approvalActionStyle, nowISO } = require("./contracts");

const ACP_PROTOCOL_VERSION = 1;
const STDERR_TAIL_LENGTH = 4096;
const MAX_SESSION_LIST_PAGES = 100;

// Each transport owns its request IDs, timers and pipes for one child lifetime.
class StdioRpc extends EventEmitter {
  constructor(child, requestTimeoutMs) {
    super();
    this.child = child;
    this.requestTimeoutMs = requestTimeoutMs;
    this.pending = new Map();
    this.nextId = 1;
    this.stderrTail = "";
    this.closedError = null;

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-STDERR_TAIL_LENGTH);
    });
    const onError = (error) => this.close(error.message);
    child.once("error", onError);
    child.stdin.on("error", onError);
    child.stderr.on("error", onError);
    child.once("exit", (code, signal) => this.close(`child exited (${signal ?? code})`));
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on("line", (line) => this.receive(line));
    lines.on("error", onError);
    lines.once("close", () => this.close("stdout closed"));
  }

  receive(line) {
    if (this.closedError || !line.trim()) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (message?.jsonrpc !== "2.0") return;
    if (typeof message.method === "string") {
      this.emit("call", message);
      return;
    }
    const finish = this.pending.get(message.id);
    if (!finish) return;
    if (message.error) {
      const { code, message: detail, data } = message.error;
      finish(Object.assign(new Error(detail ?? `ACP RPC error ${code}`), { code, data }));
    } else if (Object.hasOwn(message, "result")) {
      finish(null, message.result);
    }
  }

  write(message) {
    return new Promise((resolve, reject) => {
      if (this.closedError) return reject(this.closedError);
      const line = JSON.stringify({ jsonrpc: "2.0", ...message });
      this.child.stdin.write(line + "\n", (error) => {
        if (error) {
          this.close(error.message);
          reject(this.closedError);
        } else {
          resolve();
        }
      });
    });
  }

  request(method, params, { timeoutMs = this.requestTimeoutMs, onSettled } = {}) {
    if (this.closedError) throw this.closedError;
    const id = this.nextId++;
    const reply = Promise.withResolvers();
    let timer;
    const finish = (error, result) => {
      if (!this.pending.delete(id)) return;
      clearTimeout(timer);
      onSettled?.(error);
      if (error) reply.reject(error);
      else reply.resolve(result);
    };
    this.pending.set(id, finish);
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        const error = new Error(`${method} timed out after ${timeoutMs} ms`);
        finish(Object.assign(error, { code: "ETIMEDOUT" }));
      }, timeoutMs);
    }
    const written = this.write({ id, method, params });
    written.catch(finish);
    return { written, reply: reply.promise };
  }

  close(reason) {
    if (this.closedError) return;
    const tail = this.stderrTail.trim();
    this.closedError = new Error(`ACP disconnected: ${reason}${tail ? "\n" + tail : ""}`);
    for (const finish of this.pending.values()) finish(this.closedError);
    this.child.stdin.destroy();
    if (this.child.pid && this.child.exitCode === null && this.child.signalCode === null) {
      this.child.kill();
    }
    this.emit("disconnected", this.closedError);
  }
}

function requireSessionId(session) {
  if (typeof session?.sessionId !== "string" || !session.sessionId) {
    throw new Error("Invalid ACP response: missing sessionId");
  }
  return session.sessionId;
}

async function listSessionPages(rpc) {
  const sessions = new Map();
  const cursors = new Set();
  let params = {};
  for (let page = 0; page < MAX_SESSION_LIST_PAGES; page++) {
    const result = await rpc.request("session/list", params).reply;
    if (!Array.isArray(result?.sessions)) throw new Error("Invalid ACP session/list response");
    for (const session of result.sessions) {
      const sessionId = requireSessionId(session);
      if (sessions.has(sessionId)) continue;
      sessions.set(sessionId, {
        sessionId, cwd: session.cwd ?? "", title: session.title ?? "", updatedAt: session.updatedAt ?? "",
      });
    }
    const cursor = result.nextCursor ?? "";
    if (cursor === "") return Array.from(sessions.values());
    if (typeof cursor !== "string") throw new Error("Invalid ACP session/list nextCursor");
    if (cursors.has(cursor)) throw new Error("Repeated ACP session/list cursor");
    cursors.add(cursor);
    params = { cursor };
  }
  throw new Error(`ACP session/list exceeds ${MAX_SESSION_LIST_PAGES} pages`);
}

function runSnapshot(run) {
  return run ? { ...run, steps: structuredClone(run.steps) } : null;
}

function applyUpdate(run, update) {
  switch (update.sessionUpdate) {
    case "agent_message_chunk":
      if (update.content?.type === "text" && typeof update.content.text === "string") {
        run.preview += update.content.text;
      }
      break;
    case "agent_thought_chunk":
      run.steps.push(structuredClone(update));
      break;
    case "tool_call":
    case "tool_call_update": {
      const index = run.steps.findIndex((step) =>
        step.sessionUpdate === "tool_call" && step.toolCallId === update.toolCallId);
      const fields = { ...structuredClone(update), sessionUpdate: "tool_call" };
      if (index < 0) run.steps.push(fields);
      else run.steps[index] = { ...run.steps[index], ...fields };
      break;
    }
  }
}

function createAcpClient({
  bin = "agy",
  args = ["acp"],
  env,
  cwd,
  spawnImpl = spawn,
  requestTimeoutMs = 30000,
  clientInfo = { name: "prism-plugin-antigravity", version: PLUGIN_VERSION },
} = {}) {
  const events = new EventEmitter();
  let current = null;

  function pendingFor(conn, sessionId) {
    for (const record of conn.approvals.values()) {
      if (record.approval.session_id === sessionId) return record;
    }
    return null;
  }

  function receivePermission(conn, { id, params }) {
    const { sessionId, toolCall, options } = params ?? {};
    if (!sessionId || !Array.isArray(options) || options.some((option) => typeof option?.optionId !== "string")) {
      return { code: -32602, message: "Invalid session/request_permission params" };
    }
    for (const record of conn.approvals.values()) {
      if (record._rpcId === id) return;
    }
    const run = conn.runs.get(sessionId);
    const approval = {
      approval_request_id: `acp-perm-${randomUUID()}`,
      session_id: sessionId,
      run_id: run?.runId ?? null,
      tool_call: toolCall ?? null,
      actions: options.map(({ optionId, name, kind }) => ({
        id: optionId, label: name, style: approvalActionStyle(kind), available: true,
        requires_input: false, kind,
      })),
    };
    const record = { approval, _rpcId: id, generation: conn, replied: false };
    conn.approvals.set(approval.approval_request_id, record);
    if (conn.cancelling.has(sessionId)) {
      // The permission request and our cancel can cross on the two pipes.
      answerPermission(conn, record, { outcome: "cancelled" }, "cancelled").catch(() => {});
      return;
    }
    if (run) {
      run.status = "waiting_approval";
      run.approval_blocked = true;
    }
    events.emit("approval.required", structuredClone(approval));
    if (run && !conn.rpc.closedError) events.emit("run.updated", runSnapshot(run));
  }

  function clearApprovals(conn, records, reason, actionId) {
    // Retire the whole batch before a listener can try to answer another request.
    const removed = [];
    for (const record of records) {
      if (conn.approvals.delete(record.approval.approval_request_id)) {
        record.replied = true;
        removed.push(record.approval);
      }
    }
    for (const { session_id, approval_request_id } of removed) {
      const run = conn.runs.get(session_id);
      if (run && !pendingFor(conn, session_id)) {
        run.status = "running";
        run.approval_blocked = false;
      }
      const cleared = { session_id, approval_request_id, reason };
      if (reason === "resolved") cleared.action_id = actionId;
      events.emit("approval.cleared", cleared);
      if (run && !conn.rpc.closedError) events.emit("run.updated", runSnapshot(run));
    }
  }

  async function answerPermission(conn, record, outcome, reason) {
    // Claim the request before yielding to a second resolution or a concurrent cancel.
    record.replied = true;
    await conn.rpc.write({ id: record._rpcId, result: { outcome } });
    clearApprovals(conn, [record], reason, outcome.optionId);
  }

  async function resolvePermission({ approvalRequestId, actionId, sessionId }) {
    const conn = current;
    const record = conn?.approvals.get(approvalRequestId);
    if (!record || record.generation !== conn || conn.rpc.closedError) {
      throw new Error(`Unknown or cleared approval: ${approvalRequestId}`);
    }
    if (record.replied) throw new Error(`Approval already replied: ${approvalRequestId}`);
    if (sessionId !== undefined && sessionId !== record.approval.session_id) {
      throw new Error(`Approval session mismatch: ${sessionId}`);
    }
    if (!record.approval.actions.some((action) => action.id === actionId)) {
      throw new Error(`Unknown approval action: ${actionId}`);
    }
    await answerPermission(conn, record, { outcome: "selected", optionId: actionId }, "resolved");
  }

  function handleCall(conn, message) {
    if (Object.hasOwn(message, "id")) {
      const error = message.method === "session/request_permission"
        ? receivePermission(conn, message)
        : { code: -32601, message: "Method not found" };
      if (error) conn.rpc.write({ id: message.id, error }).catch(() => {});
    } else if (message.method === "session/update") {
      const params = message.params;
      if (!params?.sessionId || !params.update) return;
      const replay = conn.replays.get(params.sessionId);
      if (replay) {
        replay.push(params);
        return;
      }
      const run = conn.runs.get(params.sessionId);
      if (run) applyUpdate(run, params.update);
      events.emit("session.update", params);
      if (run && !conn.rpc.closedError) events.emit("run.updated", runSnapshot(run));
    }
  }

  function connection() {
    if (current) return current;
    const child = spawnImpl(bin, args, { env, cwd, stdio: ["pipe", "pipe", "pipe"] });
    const rpc = new StdioRpc(child, requestTimeoutMs);
    const conn = {
      rpc, loads: new Map(), replays: new Map(), runs: new Map(),
      approvals: new Map(), cancelling: new Set(),
    };
    current = conn;
    rpc.on("call", (message) => handleCall(conn, message));
    rpc.once("disconnected", (error) => {
      current = null;
      conn.runs.clear();
      clearApprovals(conn, conn.approvals.values(), "disconnected");
      events.emit("disconnected", error);
    });
    return conn;
  }

  function initialize(conn) {
    if (!conn.initialization) {
      const params = { protocolVersion: ACP_PROTOCOL_VERSION, clientCapabilities: {}, clientInfo };
      conn.initialization = conn.rpc.request("initialize", params).reply.then((result) => {
        const protocolVersion = result?.protocolVersion;
        if (protocolVersion !== ACP_PROTOCOL_VERSION) {
          const error = new Error(`unsupported_protocol_version: ${JSON.stringify(protocolVersion) ?? "missing"}`);
          conn.rpc.close(error.message);
          throw error;
        }
        return {
          agentInfo: result.agentInfo,
          agentCapabilities: result.agentCapabilities ?? {},
          authMethods: result.authMethods ?? [],
          pid: conn.rpc.child.pid,
          protocolVersion,
        };
      }).catch((error) => {
        conn.initialization = null;
        throw error;
      });
    }
    return conn.initialization;
  }

  async function ready() {
    const conn = connection();
    await initialize(conn);
    if (conn.rpc.closedError) throw conn.rpc.closedError;
    return conn;
  }

  async function listSessions() {
    const conn = await ready();
    if (!conn.listing) {
      conn.listing = listSessionPages(conn.rpc).finally(() => { conn.listing = null; });
    }
    return conn.listing;
  }

  async function newSession({ cwd, mcpServers = [] }) {
    const conn = await ready();
    const raw = await conn.rpc.request("session/new", { cwd, mcpServers }).reply;
    return { sessionId: requireSessionId(raw), raw };
  }

  async function queueLoad(params, signal) {
    const { sessionId } = params;
    const conn = await ready();
    if (signal?.aborted) return;
    const previous = conn.loads.get(sessionId) ?? conn.runs.get(sessionId)?.done;
    const load = (async () => {
      if (previous) await previous.catch(() => {});
      if (signal?.aborted) return;
      if (conn.rpc.closedError) throw conn.rpc.closedError;
      const replayEvents = [];
      conn.replays.set(sessionId, replayEvents);
      const raw = await conn.rpc.request("session/load", params, {
        // End replay at the response line, even if more lines arrive in the same read.
        onSettled(error) {
          conn.replays.delete(sessionId);
          if (error?.code === "ETIMEDOUT") conn.rpc.close("session/load replay timed out");
        },
      }).reply;
      return { sessionId, replayEvents, raw };
    })();
    conn.loads.set(sessionId, load);
    try {
      return await load;
    } finally {
      if (conn.loads.get(sessionId) === load) conn.loads.delete(sessionId);
    }
  }

  async function loadSession({ sessionId, cwd, mcpServers = [], signal }) {
    const params = { sessionId, cwd, mcpServers };
    if (!signal) return queueLoad(params);
    const caller = Promise.withResolvers();
    const listener = addAbortListener(signal, () => {
      caller.reject(new DOMException("session/load aborted", "AbortError"));
    });
    // A caller can leave immediately. A written load keeps its queue slot until the RPC settles.
    if (!signal.aborted) queueLoad(params, signal).then(caller.resolve, caller.reject);
    return caller.promise.finally(() => listener[Symbol.dispose]());
  }

  async function promptAsync({ sessionId, text, runId = randomUUID() }) {
    const conn = await ready();
    for (;;) {
      if (conn.runs.has(sessionId)) throw new Error(`session_busy: ${sessionId}`);
      const loading = conn.loads.get(sessionId);
      if (!loading) break;
      await loading.catch(() => {});
    }
    const startedAt = nowISO();
    const run = {
      runId, sessionId, status: "running", approval_blocked: false, startedAt,
      preview: "", steps: [], promptText: text,
    };
    const params = { sessionId, prompt: [{ type: "text", text }] };
    const { written, reply } = conn.rpc.request("session/prompt", params, {
      // The agent can wait for a human decision for the duration of a turn.
      timeoutMs: 0,
      onSettled() {
        conn.runs.delete(sessionId);
        conn.cancelling.delete(sessionId);
        if (conn.rpc.closedError) return; // Disconnect owns cleanup for the whole connection.
        const unanswered = Array.from(conn.approvals.values()).filter(({ approval, replied }) =>
          !replied && approval.session_id === sessionId && approval.run_id === runId);
        clearApprovals(conn, unanswered, "run_ended");
      },
    });
    run.done = reply.then(({ stopReason }) => ({
      runId, sessionId, status: stopReason === "cancelled" ? "cancelled" : "completed",
      stopReason, preview: run.preview, error: null,
    }));
    // Completion can reject before the caller receives the write acknowledgement.
    run.done.catch(() => {});
    conn.runs.set(sessionId, run);
    await written;
    if (conn.rpc.closedError) throw conn.rpc.closedError;
    events.emit("run.started", runSnapshot(run));
    return { runId, sessionId, startedAt, done: run.done };
  }

  async function cancel({ sessionId }) {
    const conn = current?.runs.has(sessionId) ? current : await ready();
    if (conn.runs.has(sessionId)) conn.cancelling.add(sessionId);
    const writes = [conn.rpc.write({ method: "session/cancel", params: { sessionId } })];
    for (const record of conn.approvals.values()) {
      if (!record.replied && record.approval.session_id === sessionId) {
        writes.push(answerPermission(conn, record, { outcome: "cancelled" }, "cancelled"));
      }
    }
    await Promise.all(writes);
  }

  return Object.assign(events, {
    async ensureInitialized() { return initialize(connection()); },
    listSessions,
    newSession,
    loadSession,
    promptAsync,
    cancel,
    resolvePermission,
    getActiveRun: (sessionId) => runSnapshot(current?.runs.get(sessionId)),
    getPendingApproval(sessionId) {
      const record = current && pendingFor(current, sessionId);
      return record ? structuredClone(record.approval) : null;
    },
    getAllPendingApprovals() {
      return Array.from(current?.approvals.values() ?? [], (record) => structuredClone(record.approval));
    },
    isRunning: () => current !== null,
    getPid: () => current?.rpc.child.pid ?? null,
    close: () => current?.rpc.close("client closed"),
  });
}

module.exports = { createAcpClient };
