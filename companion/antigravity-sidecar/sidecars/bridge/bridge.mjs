import { execFile } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const MAX_REQUEST_BYTES = 1024 * 1024;
const DEFAULT_SENDER_ID = "prism-antigravity-bridge/bridge";

function removeFile(path) {
  try {
    unlinkSync(path);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

async function removeStaleSocket(path) {
  const original = lstatSync(path, { throwIfNoEntry: false });
  if (!original) return;
  if (!original.isSocket()) throw new Error("Sidecar socket path is occupied by a non-socket file");

  const peer = createConnection(path);
  try {
    await once(peer, "connect", { signal: AbortSignal.timeout(1000) });
    throw new Error("Antigravity Sidecar is already running at this socket");
  } catch (error) {
    if (error.code !== "ECONNREFUSED" && error.code !== "ENOENT") throw error;
  } finally {
    peer.destroy();
  }
  const current = lstatSync(path, { throwIfNoEntry: false });
  if (current?.dev === original.dev && current.ino === original.ino) removeFile(path);
}

function writeToken(path, token) {
  const temporary = path + "." + randomBytes(8).toString("hex") + ".tmp";
  writeFileSync(temporary, token + "\n", { mode: 0o600, flag: "wx" });
  try {
    chmodSync(temporary, 0o600);
    renameSync(temporary, path);
  } finally {
    removeFile(temporary);
  }
}

function textParam(value, name) {
  if (typeof value !== "string") throw new Error(name + " must be a string");
  return value;
}

export function createBridgeHandler({
  tokenPath, projectId = "", workspaceCwd = "", senderId = DEFAULT_SENDER_ID,
  execAgentApi = (args) => exec("agentapi", args, { timeout: 30_000, maxBuffer: 4 * 1024 * 1024 }),
}) {
  const token = randomBytes(32).toString("hex");
  const tokenBytes = Buffer.from(token);
  const sockets = new Set();
  let closed = false;
  mkdirSync(dirname(tokenPath), { recursive: true, mode: 0o700 });
  writeToken(tokenPath, token);

  async function run(args) {
    const result = await execAgentApi(args);
    const parsed = JSON.parse(result.stdout ?? result);
    if (parsed.error) throw new Error(parsed.error.message ?? JSON.stringify(parsed.error));
    return parsed;
  }

  async function dispatch({ token: supplied, method, params = {} }) {
    if (typeof supplied !== "string" || !/^[0-9a-f]{64}$/.test(supplied) ||
        !timingSafeEqual(Buffer.from(supplied), tokenBytes)) {
      return { ok: false, code: "unauthorized", error: "invalid token" };
    }
    if (method === "health") return { ok: true, pid: process.pid, project_id: projectId, workspace_cwd: workspaceCwd, sender_id: senderId };
    try {
      if (method === "get_metadata") {
        const parsed = await run(["get-conversation-metadata", textParam(params.conversation_id, "conversation_id")]);
        return { ok: true, metadata: parsed.response?.conversationMetadata?.metadata ?? parsed };
      }
      if (method === "send_message") {
        const args = ["send-message"];
        if (params.title) args.push("--title=" + textParam(params.title, "title"));
        const rawText = textParam(params.text, "text");
        const taggedText = /^\[Prism\](?:[ \t]+|\r?\n)/.test(rawText) ? rawText : `[Prism] ${rawText}`;
        args.push(textParam(params.conversation_id, "conversation_id"), taggedText);
        const parsed = await run(args);
        return { ok: true, response: parsed.response?.sendMessage ?? null, sender_id: senderId };
      }
      if (method === "new_conversation") {
        const args = ["new-conversation"];
        if (params.model) args.push("--model=" + textParam(params.model, "model"));
        if (params.title) args.push("--title=" + textParam(params.title, "title"));
        args.push(textParam(params.text, "text"));
        const raw = await run(args);
        const conversation_id = raw.response?.newConversation?.conversationId;
        if (typeof conversation_id !== "string" || !conversation_id) throw new Error("No conversationId returned by agentapi");
        return { ok: true, conversation_id, raw };
      }
      return { ok: false, code: "unknown_method", error: "unknown method" };
    } catch (failure) {
      const error = String(failure.stderr || failure.message || failure).trim();
      const code = /permission[_ -]?denied|project[_ -]?id/i.test(error) ? "project_mismatch" : "agentapi_error";
      return { ok: false, code, retryable_via_acp: true, error };
    }
  }

  function handleConnection(socket) {
    if (closed) return socket.destroy();
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => socket.destroy());
    if (typeof socket.setTimeout === "function") socket.setTimeout(30_000, () => socket.destroy());
    socket.setEncoding("utf8");
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk;
      if (Buffer.byteLength(buffer) > MAX_REQUEST_BYTES) return socket.destroy();
      let end;
      while ((end = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        respond(line);
      }
    });

    async function respond(line) {
      let id = null;
      let response;
      try {
        const request = JSON.parse(line);
        id = request.id ?? null;
        response = await dispatch(request);
      } catch {
        response = { ok: false, code: "invalid_request", error: "invalid request" };
      }
      if (!socket.destroyed) socket.write(JSON.stringify({ id, ...response }) + "\n");
    }
  }

  function close() {
    if (closed) return;
    closed = true;
    for (const socket of sockets) socket.destroy();
    try {
      if (readFileSync(tokenPath, "utf8").trim() === token) removeFile(tokenPath);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  return { handleConnection, close };
}

export async function createBridgeServer({ socketPath, ...handlerOptions }) {
  mkdirSync(dirname(socketPath), { recursive: true, mode: 0o700 });
  await removeStaleSocket(socketPath);
  const server = createServer();
  server.listen(socketPath);
  await once(server, "listening");

  let handler;
  let closing;
  async function shutdown() {
    try {
      handler?.close();
    } finally {
      // Node removes the bound Unix socket when it closes the listener.
      await new Promise((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
    }
  }
  function close() {
    return closing ??= shutdown();
  }

  try {
    chmodSync(socketPath, 0o600);
    handler = createBridgeHandler(handlerOptions);
  } catch (error) {
    await close();
    throw error;
  }
  server.on("connection", handler.handleConnection);
  server.once("close", handler.close);
  return { server, close };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = process.env;
  const stateDir = env.PRISM_ANTIGRAVITY_STATE_DIR?.trim() || (typeof process.getuid === "function"
    ? join(tmpdir(), "prism-plugin-antigravity-" + process.getuid())
    : join(homedir(), ".prism-plugin-antigravity"));
  const { close } = await createBridgeServer({
    socketPath: env.PRISM_ANTIGRAVITY_SIDECAR_SOCKET?.trim() || join(stateDir, "antigravity-sidecar.sock"),
    tokenPath: env.PRISM_ANTIGRAVITY_SIDECAR_TOKEN_FILE?.trim() || join(stateDir, "antigravity-sidecar.token"),
    projectId: env.ANTIGRAVITY_PROJECT_ID,
    workspaceCwd: env.PRISM_ANTIGRAVITY_SIDECAR_CWD?.trim() || "",
  });
  process.once("SIGINT", close);
  process.once("SIGTERM", close);
}
