"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { PLUGIN_VERSION } = require("../src/contracts");
const { createAcpClient } = require("../src/acp_client");

// Executed by a separate Node process. Its only connection to the client is stdio.
function mockAgent() {
  const assert = require("node:assert/strict");
  const { createInterface } = require("node:readline");
  const mode = process.argv[1];
  let initialized = false;
  let listCount = 0;
  const loading = new Set();
  let releaseFirstLoad;

  function send(...frames) {
    const lines = frames.map((frame) => JSON.stringify({ jsonrpc: "2.0", ...frame }));
    process.stdout.write(lines.join("\n") + "\n");
  }

  function chunk(sessionId, text) {
    const update = { sessionUpdate: "agent_message_chunk", content: { type: "text", text } };
    return { method: "session/update", params: { sessionId, update } };
  }

  const input = createInterface({ input: process.stdin });
  input.on("line", (line) => {
    const { jsonrpc, id, method, params } = JSON.parse(line);
    assert.equal(jsonrpc, "2.0");
    if (method === "initialize") {
      assert.equal(initialized, false);
      assert.deepEqual(params, {
        protocolVersion: 1, clientCapabilities: {},
        clientInfo: JSON.parse(process.env.EXPECTED_CLIENT_INFO),
      });
      initialized = true;
      process.stdout.write("\nmock agent starting\nnull\r\n");
      send({ id, result: {
        agentInfo: { name: "mock-agy" }, agentCapabilities: { loadSession: true },
        authMethods: [], protocolVersion: 1,
      } });
      return;
    }
    assert.ok(initialized);
    switch (method) {
      case "session/list": {
        assert.deepEqual(params, {});
        listCount++;
        if (mode === "crash-list") {
          process.stderr.write("discard this prefix" + ".".repeat(16000) + " mock crash", () => process.exit(17));
        } else if (mode === "error-list" && listCount === 1) {
          send({ id, error: { code: -32001, message: "list unavailable" } });
        } else if (mode === "timeout-list" && listCount === 1) {
          // Leave this request unanswered.
        } else {
          send({ id, result: { sessions: [{
            sessionId: "s1", cwd: "/project", title: `list ${listCount}`,
            updatedAt: "2026-01-02T03:04:05Z", _meta: {},
          }] } });
        }
        break;
      }
      case "session/new":
        send({ id, result: { sessionId: "new-session", ...params } });
        break;
      case "session/load": {
        const { sessionId, cwd } = params;
        assert.ok(!loading.has(sessionId), "overlapping session/load");
        loading.add(sessionId);
        send(chunk(sessionId, `start ${cwd}`));
        const finish = () => {
          loading.delete(sessionId);
          send(chunk(sessionId, `end ${cwd}`), { id, result: { ...params } }, chunk(sessionId, "live"));
        };
        if (cwd === "/first") {
          releaseFirstLoad = finish;
        } else {
          finish();
          if (cwd === "/other") releaseFirstLoad();
        }
        break;
      }
      default:
        throw new Error(`Unexpected client method ${method}`);
    }
  });
}

function setup(t, mode = "", options = {}) {
  const clientInfo = options.clientInfo ?? { name: "prism-plugin-antigravity", version: PLUGIN_VERSION };
  const spawnImpl = t.mock.fn(spawn);
  const client = createAcpClient({
    bin: process.execPath,
    args: ["-e", `(${mockAgent.toString()})()`, mode],
    env: { ...process.env, EXPECTED_CLIENT_INFO: JSON.stringify(clientInfo) },
    cwd: process.cwd(),
    spawnImpl,
    ...options,
  });
  t.after(() => client.close());
  return { client, spawnImpl };
}

test("initialize and list share in-flight calls and reuse the initialized child", async (t) => {
  const { client, spawnImpl } = setup(t);
  assert.equal(client.isRunning(), false);
  assert.equal(client.getPid(), null);
  const [first, second, sessions, sameSessions] = await Promise.all([
    client.ensureInitialized(), client.ensureInitialized(), client.listSessions(), client.listSessions(),
  ]);
  assert.deepEqual(first, {
    agentInfo: { name: "mock-agy" }, agentCapabilities: { loadSession: true },
    authMethods: [], pid: client.getPid(), protocolVersion: 1,
  });
  assert.ok(first.pid > 0);
  assert.deepEqual(second, first);
  assert.deepEqual(await client.ensureInitialized(), first);
  assert.deepEqual(sessions, [{
    sessionId: "s1", cwd: "/project", title: "list 1", updatedAt: "2026-01-02T03:04:05Z",
  }]);
  assert.deepEqual(sameSessions, sessions);
  assert.equal((await client.listSessions())[0].title, "list 2");
  assert.equal(client.isRunning(), true);
  assert.equal(spawnImpl.mock.callCount(), 1);
  assert.deepEqual(spawnImpl.mock.calls[0].arguments[2].stdio, ["pipe", "pipe", "pipe"]);
});

test("list propagates RPC errors to all waiters and permits retry", async (t) => {
  const { client } = setup(t, "error-list");
  await Promise.all([client.listSessions(), client.listSessions()].map((listing) =>
    assert.rejects(listing, { code: -32001, message: "list unavailable" })));
  assert.equal((await client.listSessions())[0].title, "list 2");
});

test("list rejects an unanswered request on timeout", async (t) => {
  const { client } = setup(t, "timeout-list", { requestTimeoutMs: 750 });
  await assert.rejects(client.listSessions(), /session\/list timed out/);
  assert.equal((await client.listSessions())[0].title, "list 2");
});

test("list rejects on child exit with bounded stderr and initialization can start again", async (t) => {
  const { client, spawnImpl } = setup(t, "crash-list");
  await assert.rejects(client.listSessions(), (error) => {
    assert.match(error.message, /disconnected/);
    assert.match(error.message, /mock crash/);
    assert.doesNotMatch(error.message, /discard this prefix/);
    return true;
  });
  assert.equal(client.isRunning(), false);
  const restarted = await client.ensureInitialized();
  assert.equal(restarted.pid, client.getPid());
  assert.equal(spawnImpl.mock.callCount(), 2);
});

test("newSession forwards cwd and MCP servers and retains the raw reply", async (t) => {
  const { client } = setup(t, "", { clientInfo: { name: "other-client", version: "2" } });
  const params = { cwd: "/work", mcpServers: [{ name: "test", command: "server", args: [], env: [] }] };
  assert.deepEqual(await client.newSession(params), {
    sessionId: "new-session", raw: { sessionId: "new-session", ...params },
  });
  assert.deepEqual((await client.newSession({ cwd: "/work" })).raw.mcpServers, []);
});

test("load serializes each session and isolates concurrent replays up to their response lines", async (t) => {
  const { client } = setup(t);
  const live = [];
  client.on("session.update", (event) => live.push(event));
  const calls = [
    { sessionId: "a", cwd: "/first" }, { sessionId: "a", cwd: "/second" },
    { sessionId: "b", cwd: "/other", mcpServers: [{ name: "test" }] },
  ];
  const results = await Promise.all(calls.map((params) => client.loadSession(params)));
  for (const [i, { sessionId, replayEvents, raw }] of results.entries()) {
    assert.equal(sessionId, calls[i].sessionId);
    assert.deepEqual(raw, { mcpServers: [], ...calls[i] });
    assert.deepEqual(replayEvents.map((event) => [event.sessionId, event.update.content.text]), [
      [sessionId, `start ${raw.cwd}`], [sessionId, `end ${raw.cwd}`],
    ]);
  }
  assert.deepEqual(live.map((event) => event.update.content.text), ["live", "live", "live"]);
});
