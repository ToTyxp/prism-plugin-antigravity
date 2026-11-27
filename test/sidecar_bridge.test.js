"use strict";

const assert = require("node:assert/strict");
const { once } = require("node:events");
const fs = require("node:fs");
const { createConnection } = require("node:net");
const { tmpdir } = require("node:os");
const { join, relative } = require("node:path");
const { createInterface } = require("node:readline");
const { addAbortSignal, duplexPair } = require("node:stream");
const test = require("node:test");
const { SIDECAR_PLUGIN_ID, SIDECAR_SENDER_ID } = require("../src/contracts");
const { createSidecarBridge } = require("../src/sidecar_bridge");
const plugin = require("../companion/antigravity-sidecar/plugin.json");
const sidecar = require("../companion/antigravity-sidecar/sidecars/bridge/sidecar.json");

async function request(socket, message) {
  const reader = createInterface({ input: socket });
  try {
    await once(socket, "connect");
    const reply = once(reader, "line", { signal: AbortSignal.timeout(1000) });
    socket.write(JSON.stringify(message) + "\n");
    return JSON.parse((await reply)[0]);
  } finally {
    reader.close();
    socket.destroy();
  }
}

test("the Companion manifest names the exported Sidecar and runs the Node entry point", () => {
  assert.equal(plugin.name, SIDECAR_PLUGIN_ID);
  assert.equal(plugin.version, "0.1.0");
  assert.equal(SIDECAR_SENDER_ID, plugin.name + "/bridge");
  assert.equal(sidecar.command, "node");
  assert.deepEqual(sidecar.args, ["bridge.mjs"]);
  assert.equal(sidecar.restart_policy, "always");
});

function bridgeFixture(t) {
  const dir = fs.mkdtempSync(join(tmpdir(), "ps-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const absoluteSocket = join(dir, "private", "s");
  const relativeSocket = relative(process.cwd(), absoluteSocket);
  const socketPath = relativeSocket.length < absoluteSocket.length ? relativeSocket : absoluteSocket;
  const tokenPath = join(dir, "private", "token");
  const calls = [];
  const newResponse = { response: { newConversation: { conversationId: "created" } } };
  const execAgentApi = async (args) => {
    calls.push(args);
    const [method] = args;
    if (method === "get-conversation-metadata") {
      return { stdout: JSON.stringify({ response: { conversationMetadata: { metadata: { title: "Desktop" } } } }) };
    }
    if (method === "new-conversation") return JSON.stringify(newResponse);
    if (args.at(-1) === "[Prism] wrong project") {
      throw Object.assign(new Error("agentapi failed"), { stderr: "PermissionDenied: project_id mismatch" });
    }
    if (args.at(-1) === "[Prism] failed") throw new Error("agentapi failed");
    if (args.at(-1) === "[Prism] hung") return new Promise(() => {});
    return JSON.stringify({ response: { sendMessage: { accepted: true } } });
  };
  return {
    options: { socketPath, tokenPath, execAgentApi, projectId: "demo", senderId: "demo/bridge" },
    tokenDir: join(dir, "private"), calls, newResponse,
  };
}

async function assertProtocol(fixture, connect = createConnection) {
  const { options: { socketPath, tokenPath }, tokenDir, calls, newResponse } = fixture;
  const token = fs.readFileSync(tokenPath, "utf8").trim();
  assert.match(token, /^[0-9a-f]{64}$/);
  assert.equal(fs.statSync(tokenPath).mode & 0o777, 0o600);
  assert.equal(fs.statSync(tokenDir).mode & 0o777, 0o700);
  const options = { socketPath, tokenPath, connect };
  const client = createSidecarBridge(options);
  assert.deepEqual(await client.probe(), { available: true, projectId: "demo", senderId: "demo/bridge", pid: process.pid });
  assert.deepEqual(await request(connect({ path: socketPath }), {
    id: 1, token: token.replace(/./, token[0] === "a" ? "b" : "a"), method: "get_metadata", params: { conversation_id: "desktop" },
  }), { id: 1, ok: false, code: "unauthorized", error: "invalid token" });
  assert.deepEqual(calls, []);

  assert.deepEqual(await request(connect({ path: socketPath }), { id: 2, token, method: "get_metadata", params: { conversation_id: "desktop" } }),
    { id: 2, ok: true, metadata: { title: "Desktop" } });
  const text = 'One argument with "$shell"\nand a newline';
  assert.deepEqual(await client.sendMessage({ sessionId: "desktop", text }), {
    delivered: true, response: { accepted: true }, senderId: "demo/bridge",
  });
  assert.deepEqual(await client.sendMessage({ sessionId: "desktop", text: "wrong project" }), {
    delivered: false, fallbackToAcp: true, code: "project_mismatch", reason: "PermissionDenied: project_id mismatch",
  });
  assert.deepEqual(await client.sendMessage({ sessionId: "desktop", text: "failed" }), {
    delivered: false, fallbackToAcp: true, code: "agentapi_error", reason: "agentapi failed",
  });
  assert.deepEqual(await client.newConversation({ text, title: "New chat", model: "test-model" }), {
    delivered: true, sessionId: "created", raw: newResponse,
  });
  assert.deepEqual(calls, [
    ["get-conversation-metadata", "desktop"],
    ["send-message", "--title=Prism", "desktop", `[Prism] ${text}`],
    ["send-message", "--title=Prism", "desktop", "[Prism] wrong project"],
    ["send-message", "--title=Prism", "desktop", "[Prism] failed"],
    ["new-conversation", "--model=test-model", "--title=New chat", text],
  ]);

  const fastClient = createSidecarBridge({ ...options, timeoutMs: 50 });
  // AbortSignal.timeout is unref'd and the in-memory streams do not keep Node alive.
  const keepAlive = setTimeout(() => {}, 1000);
  try {
    const timedOut = await fastClient.sendMessage({ sessionId: "desktop", text: "hung" });
    assert.equal(timedOut.code, "timeout");
    assert.equal(timedOut.fallbackToAcp, true);
  } finally {
    clearTimeout(keepAlive);
  }
  return { client, token };
}

async function assertOffline({ client, token }, tokenPath) {
  assert.equal(fs.existsSync(tokenPath), false);
  assert.equal((await client.probe()).available, false);
  fs.writeFileSync(tokenPath, token, { mode: 0o600 });
  const offline = await client.sendMessage({ sessionId: "desktop", text: "Sidecar is offline" });
  assert.equal(offline.code, "ENOENT");
  assert.equal(offline.fallbackToAcp, true);
}

test("Sidecar handler and client exchange authenticated NDJSON over paired Duplex streams", { timeout: 5000 }, async (t) => {
  const fixture = bridgeFixture(t);
  const { socketPath, tokenPath } = fixture.options;
  const { createBridgeHandler } = await import("../companion/antigravity-sidecar/sidecars/bridge/bridge.mjs");
  const handler = createBridgeHandler(fixture.options);
  let listening = true;
  let accepted;
  function connect({ path, signal }) {
    assert.equal(path, socketPath);
    if (!listening) throw Object.assign(new Error("Sidecar is offline"), { code: "ENOENT" });
    const [client, server] = duplexPair();
    if (signal) addAbortSignal(signal, client);
    accepted = server;
    handler.handleConnection(server);
    queueMicrotask(() => client.emit("connect"));
    return client;
  }

  try {
    const protocol = await assertProtocol(fixture, connect);
    const idle = connect({ path: socketPath });
    try {
      const closed = once(accepted, "close");
      listening = false;
      handler.close();
      await closed;
    } finally {
      idle.destroy();
    }
    await assertOffline(protocol, tokenPath);
  } finally {
    handler.close();
  }
});

test("Sidecar serves authenticated agentapi calls over a private Unix socket", { timeout: 5000 }, async (t) => {
  const fixture = bridgeFixture(t);
  const { socketPath, tokenPath } = fixture.options;
  const { createBridgeServer } = await import("../companion/antigravity-sidecar/sidecars/bridge/bridge.mjs");
  let bridge;
  try {
    bridge = await createBridgeServer(fixture.options);
  } catch (error) {
    if (error.code !== "EPERM" || error.syscall !== "listen") throw error;
    t.skip("Sandbox denied Unix socket listen with EPERM");
    return;
  }

  let protocol;
  try {
    assert.equal(fs.statSync(socketPath).mode & 0o777, 0o600);
    const token = fs.readFileSync(tokenPath, "utf8");
    await assert.rejects(createBridgeServer({ socketPath, tokenPath }), /already running/);
    assert.equal(fs.readFileSync(tokenPath, "utf8"), token);
    protocol = await assertProtocol(fixture);
  } finally {
    await bridge.close();
  }
  assert.equal(fs.existsSync(socketPath), false);
  await assertOffline(protocol, tokenPath);
});
