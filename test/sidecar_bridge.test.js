"use strict";

const assert = require("node:assert/strict");
const { once } = require("node:events");
const fs = require("node:fs");
const { createConnection } = require("node:net");
const { tmpdir } = require("node:os");
const { join, relative } = require("node:path");
const { createInterface } = require("node:readline");
const test = require("node:test");
const { SIDECAR_PLUGIN_ID, SIDECAR_SENDER_ID } = require("../src/contracts");
const { createSidecarBridge } = require("../src/sidecar_bridge");
const plugin = require("../companion/antigravity-sidecar/plugin.json");
const sidecar = require("../companion/antigravity-sidecar/sidecars/bridge/sidecar.json");

async function request(socketPath, message) {
  const socket = createConnection(socketPath);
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

test("Sidecar serves authenticated agentapi calls over a private Unix socket", { timeout: 5000 }, async (t) => {
  const dir = fs.mkdtempSync(join(tmpdir(), "ps-"));
  const absoluteSocket = join(dir, "private", "s");
  const relativeSocket = relative(process.cwd(), absoluteSocket);
  const socketPath = relativeSocket.length < absoluteSocket.length ? relativeSocket : absoluteSocket;
  const tokenPath = join(dir, "private", "token");
  const { createBridgeServer } = await import("../companion/antigravity-sidecar/sidecars/bridge/bridge.mjs");
  const calls = [];
  const newResponse = { response: { newConversation: { conversationId: "created" } } };
  const execAgentApi = async (args) => {
    calls.push(args);
    const [method] = args;
    if (method === "get-conversation-metadata") {
      return { stdout: JSON.stringify({ response: { conversationMetadata: { metadata: { title: "Desktop" } } } }) };
    }
    if (method === "new-conversation") return JSON.stringify(newResponse);
    if (args.at(-1) === "wrong project") {
      throw Object.assign(new Error("agentapi failed"), { stderr: "PermissionDenied: project_id mismatch" });
    }
    if (args.at(-1) === "failed") throw new Error("agentapi failed");
    if (args.at(-1) === "hung") return new Promise(() => {});
    return JSON.stringify({ response: { sendMessage: { accepted: true } } });
  };
  let bridge;
  t.after(async () => {
    try {
      await bridge?.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  bridge = await createBridgeServer({ socketPath, tokenPath, execAgentApi, projectId: "demo", senderId: "demo/bridge" });
  const token = fs.readFileSync(tokenPath, "utf8").trim();
  assert.match(token, /^[0-9a-f]{64}$/);
  for (const file of [socketPath, tokenPath]) assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(join(dir, "private")).mode & 0o777, 0o700);
  const client = createSidecarBridge({ socketPath, tokenPath });
  assert.deepEqual(await client.probe(), { available: true, projectId: "demo", senderId: "demo/bridge", pid: process.pid });
  await assert.rejects(createBridgeServer({ socketPath, tokenPath }), /already running/);
  assert.equal(fs.readFileSync(tokenPath, "utf8").trim(), token);
  assert.deepEqual(await request(socketPath, {
    id: 1, token: token.replace(/./, token[0] === "a" ? "b" : "a"), method: "get_metadata", params: { conversation_id: "desktop" },
  }), { id: 1, ok: false, code: "unauthorized", error: "invalid token" });
  assert.deepEqual(calls, []);

  assert.deepEqual(await request(socketPath, { id: 2, token, method: "get_metadata", params: { conversation_id: "desktop" } }),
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
    ["send-message", "--title=Prism", "desktop", text],
    ["send-message", "--title=Prism", "desktop", "wrong project"],
    ["send-message", "--title=Prism", "desktop", "failed"],
    ["new-conversation", "--model=test-model", "--title=New chat", text],
  ]);

  const fastClient = createSidecarBridge({ socketPath, tokenPath, timeoutMs: 50 });
  assert.equal((await fastClient.sendMessage({ sessionId: "desktop", text: "hung" })).code, "timeout");
  await bridge.close();
  assert.equal(fs.existsSync(socketPath), false);
  assert.equal(fs.existsSync(tokenPath), false);
  assert.equal((await client.probe()).available, false);
  fs.writeFileSync(tokenPath, token);
  const offline = await client.sendMessage({ sessionId: "desktop", text });
  assert.equal(offline.code, "ENOENT");
  assert.equal(offline.fallbackToAcp, true);
});
