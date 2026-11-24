"use strict";

const { spawn } = require("node:child_process");
const { EventEmitter } = require("node:events");
const { createInterface } = require("node:readline");
const { PLUGIN_VERSION } = require("./contracts");

const STDERR_TAIL_LENGTH = 4096;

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

  function handleCall(conn, message) {
    if (Object.hasOwn(message, "id")) {
      conn.rpc.write({ id: message.id, error: { code: -32601, message: "Method not found" } })
        .catch(() => {});
    } else if (message.method === "session/update") {
      const params = message.params;
      if (!params?.sessionId || !params.update) return;
      const replay = conn.replays.get(params.sessionId);
      if (replay) replay.push(params);
      else events.emit("session.update", params);
    }
  }

  function connection() {
    if (current) return current;
    const child = spawnImpl(bin, args, { env, cwd, stdio: ["pipe", "pipe", "pipe"] });
    const rpc = new StdioRpc(child, requestTimeoutMs);
    const conn = { rpc, loads: new Map(), replays: new Map() };
    current = conn;
    rpc.on("call", (message) => handleCall(conn, message));
    rpc.once("disconnected", (error) => {
      current = null;
      events.emit("disconnected", error);
    });
    return conn;
  }

  function initialize(conn) {
    if (!conn.initialization) {
      const params = { protocolVersion: 1, clientCapabilities: {}, clientInfo };
      conn.initialization = conn.rpc.request("initialize", params).reply.then((result) => ({
        agentInfo: result.agentInfo,
        agentCapabilities: result.agentCapabilities ?? {},
        authMethods: result.authMethods ?? [],
        pid: conn.rpc.child.pid,
        protocolVersion: result.protocolVersion,
      })).catch((error) => {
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
      conn.listing = conn.rpc.request("session/list", {}).reply.then((result) => {
        if (!Array.isArray(result?.sessions)) throw new Error("Invalid ACP session/list response");
        return result.sessions.map((session) => ({
          sessionId: requireSessionId(session),
          cwd: session.cwd ?? "",
          title: session.title ?? "",
          updatedAt: session.updatedAt ?? "",
        }));
      }).finally(() => { conn.listing = null; });
    }
    return conn.listing;
  }

  async function newSession({ cwd, mcpServers = [] }) {
    const conn = await ready();
    const raw = await conn.rpc.request("session/new", { cwd, mcpServers }).reply;
    return { sessionId: requireSessionId(raw), raw };
  }

  async function loadSession({ sessionId, cwd, mcpServers = [] }) {
    const conn = await ready();
    const previous = conn.loads.get(sessionId);
    const load = (async () => {
      if (previous) await previous.catch(() => {});
      const replayEvents = [];
      conn.replays.set(sessionId, replayEvents);
      const raw = await conn.rpc.request("session/load", { sessionId, cwd, mcpServers }, {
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

  return {
    async ensureInitialized() { return initialize(connection()); },
    listSessions,
    newSession,
    loadSession,
    isRunning: () => current !== null,
    getPid: () => current?.rpc.child.pid ?? null,
    on: events.on.bind(events),
    off: events.off.bind(events),
    once: events.once.bind(events),
    close: () => current?.rpc.close("client closed"),
  };
}

module.exports = { createAcpClient };
