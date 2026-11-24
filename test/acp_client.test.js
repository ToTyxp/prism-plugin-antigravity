"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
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
  const prompts = new Map();
  const permissions = new Map();
  let releaseFirstLoad;

  function send(...frames) {
    const lines = frames.map((frame) => JSON.stringify({ jsonrpc: "2.0", ...frame }));
    process.stdout.write(lines.join("\n") + "\n");
  }

  function chunk(sessionId, text) {
    const update = { sessionUpdate: "agent_message_chunk", content: { type: "text", text } };
    return { method: "session/update", params: { sessionId, update } };
  }

  function listPage(id, params) {
    if (mode === "paged-limit") {
      assert.ok(listCount <= 100, "requested page 101");
      assert.deepEqual(params, listCount === 1 ? {} : { cursor: String(listCount - 1) });
      return send({ id, result: { sessions: [], nextCursor: String(listCount) } });
    }
    if (params.cursor === undefined) {
      assert.deepEqual(params, {});
      return send({ id, result: {
        sessions: [{ sessionId: "s2", title: `list ${listCount}` }, { sessionId: "s1" }], nextCursor: "p2",
      } });
    }
    if (params.cursor === "p2") {
      assert.deepEqual(params, { cursor: "p2" });
      if (mode === "paged-error" && listCount === 2) {
        return send({ id, error: { code: -32001, message: "second page unavailable" } });
      }
      if (mode === "paged-timeout" && listCount === 2) return;
      if (mode === "paged-cycle") assert.equal(listCount, 2, "requested a repeated cursor");
      return send({ id, result: { sessions: [], nextCursor: mode === "paged-cycle" ? "p2" : "p3" } });
    }
    assert.deepEqual(params, { cursor: "p3" });
    send({ id, result: { sessions: [{ sessionId: "s2", title: "overlap" }, { sessionId: "s3" }], nextCursor: "" } });
  }

  function finishPrompt(turn, stopReason) {
    prompts.delete(turn.sessionId);
    send({ id: turn.id, result: { stopReason } });
  }

  function askPermission(turn, rpcId) {
    permissions.set(rpcId, turn);
    const request = { id: rpcId, method: "session/request_permission", params: {
      sessionId: turn.sessionId, toolCall: { toolCallId: "t1", title: "Read project" },
      options: [
        { optionId: "allow", name: "Allow once", kind: "allow_once" },
        { optionId: "deny", name: "Always deny", kind: "reject_always" },
        { optionId: "defer", name: "Defer", kind: "other" },
      ],
    } };
    send(request);
    if (mode === "hold-approved") send(request);
  }

  function prompt(id, params) {
    const { sessionId } = params;
    const text = params.prompt[0].text;
    assert.deepEqual(params, { sessionId, prompt: [{ type: "text", text }] });
    assert.ok(!prompts.has(sessionId) && !loading.has(sessionId), "overlapping session writes");
    const turn = { sessionId, text, id, cancelled: false, approved: false };
    prompts.set(sessionId, turn);
    if (mode === "orphan-permissions" && (text === "fail" || text === "immediate")) {
      askPermission(turn, id);
      askPermission(turn, `second-${id}`);
    }
    if (text === "immediate") return finishPrompt(turn, "end_turn");
    if (text === "fail") {
      prompts.delete(sessionId);
      return send({ id, error: { code: -32002, message: "prompt failed" } });
    }
    if (text === "late permission") return;
    const updates = [
      { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "consider" } },
      { sessionUpdate: "tool_call", toolCallId: "t1", title: "Read project", status: "pending" },
      { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" },
    ];
    send(...updates.map((update) => ({ method: "session/update", params: { sessionId, update } })),
      chunk(sessionId, "Hel"));
    // The server can use the same request ID as the outstanding client prompt.
    askPermission(turn, id);
    if (text === "two permissions") askPermission(turn, `second-${id}`);
  }

  function permissionReply(id, result) {
    const turn = permissions.get(id);
    assert.ok(turn, "duplicate or unsolicited permission reply");
    permissions.delete(id);
    if (turn.cancelled) {
      assert.deepEqual(result, { outcome: { outcome: "cancelled" } });
    } else {
      assert.deepEqual(result, { outcome: { outcome: "selected", optionId: "allow" } });
    }
    if ([...permissions.values()].includes(turn)) return;
    if (turn.cancelled) return finishPrompt(turn, "cancelled");
    send(chunk(turn.sessionId, "lo"));
    if (mode === "hold-approved") turn.approved = true;
    else finishPrompt(turn, "end_turn");
  }

  const input = createInterface({ input: process.stdin });
  input.on("line", (line) => {
    const { jsonrpc, id, method, params, result } = JSON.parse(line);
    assert.equal(jsonrpc, "2.0");
    if (method === "initialize") {
      assert.equal(initialized, false);
      assert.deepEqual(params, {
        protocolVersion: 1, clientCapabilities: {},
        clientInfo: JSON.parse(process.env.EXPECTED_CLIENT_INFO),
      });
      initialized = true;
      process.stdout.write("\nmock agent starting\nnull\r\n");
      const versions = { "version-2": 2, "version-string": "1", "version-missing": undefined };
      const protocolVersion = Object.hasOwn(versions, mode) ? versions[mode] : 1;
      send({ id, result: {
        agentInfo: { name: "mock-agy" }, agentCapabilities: { loadSession: true },
        authMethods: [], protocolVersion,
      } });
      return;
    }
    assert.ok(initialized);
    if (method === undefined) return permissionReply(id, result);
    switch (method) {
      case "session/list": {
        listCount++;
        if (mode.startsWith("paged-")) return listPage(id, params);
        assert.deepEqual(params, {});
        for (const turn of prompts.values()) {
          if (turn.approved) finishPrompt(turn, "end_turn");
        }
        if (mode === "hold-list") {
          send(chunk("barrier", "list received"));
        } else if (mode === "crash-list") {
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
        assert.ok(!prompts.has(sessionId), "load interleaved with prompt on the same session");
        loading.add(sessionId);
        send(chunk(sessionId, `start ${cwd}`));
        if (mode === "live-during-replay" && sessionId === "history") send(chunk("live", "!"));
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
      case "session/prompt":
        prompt(id, params);
        break;
      case "session/cancel": {
        assert.equal(id, undefined);
        assert.deepEqual(params, { sessionId: params.sessionId });
        const turn = prompts.get(params.sessionId);
        assert.ok(turn);
        turn.cancelled = true;
        if (turn.text === "late permission") askPermission(turn, turn.id);
        else if (![...permissions.values()].includes(turn)) finishPrompt(turn, "cancelled");
        break;
      }
      default:
        throw new Error(`Unexpected client method ${method}`);
    }
  });
}

function nextApprovals(client, count) {
  return new Promise((resolve) => {
    const found = [];
    function collect(approval) {
      found.push(approval);
      if (found.length === count) {
        client.off("approval.required", collect);
        resolve(found);
      }
    }
    client.on("approval.required", collect);
  });
}

function select(approval) {
  return { approvalRequestId: approval.approval_request_id, actionId: "allow", sessionId: approval.session_id };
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
    requestTimeoutMs: 3000,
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

for (const [mode, detail] of [["version-2", "2"], ["version-string", '"1"'], ["version-missing", "missing"]]) {
  test(`${mode} rejects all initialization waiters and closes the incompatible child`, { timeout: 6000 }, async (t) => {
    const { client, spawnImpl } = setup(t);
    spawnImpl.mock.mockImplementationOnce((bin, [flag, script], options) => spawn(bin, [flag, script, mode], options));
    const waiters = [client.ensureInitialized(), client.ensureInitialized(), client.listSessions()];
    const child = spawnImpl.mock.calls[0].result;
    const closed = once(child, "close");
    for (const result of await Promise.allSettled(waiters)) {
      assert.equal(result.status, "rejected");
      assert.equal(result.reason.message, `unsupported_protocol_version: ${detail}`);
    }
    await closed;
    assert.equal(child.killed, true);
    assert.equal(client.isRunning(), false);
    assert.equal(client.getPid(), null);
    const restarted = await client.ensureInitialized();
    assert.equal(restarted.protocolVersion, 1);
    assert.equal(spawnImpl.mock.callCount(), 2);
  });
}

test("list propagates RPC errors to all waiters and permits retry", async (t) => {
  const { client } = setup(t, "error-list");
  await Promise.all([client.listSessions(), client.listSessions()].map((listing) =>
    assert.rejects(listing, { code: -32001, message: "list unavailable" })));
  assert.equal((await client.listSessions())[0].title, "list 2");
});

test("list shares the full pagination and keeps the first occurrence of each session", async (t) => {
  const { client } = setup(t, "paged-list");
  const [sessions, shared] = await Promise.all([client.listSessions(), client.listSessions()]);
  assert.strictEqual(shared, sessions);
  assert.deepEqual(sessions, [
    { sessionId: "s2", cwd: "", title: "list 1", updatedAt: "" },
    { sessionId: "s1", cwd: "", title: "", updatedAt: "" },
    { sessionId: "s3", cwd: "", title: "", updatedAt: "" },
  ]);
});

for (const [mode, error] of [
  ["paged-error", { code: -32001, message: "second page unavailable" }],
  ["paged-timeout", { code: "ETIMEDOUT" }],
]) {
  test(`${mode} rejects all list waiters and a retry starts from the first page`, async (t) => {
    const { client } = setup(t, mode, { requestTimeoutMs: 750 });
    await Promise.all([client.listSessions(), client.listSessions()].map((listing) => assert.rejects(listing, error)));
    const retry = await client.listSessions();
    assert.deepEqual(retry.map(({ sessionId }) => sessionId), ["s2", "s1", "s3"]);
    assert.equal(retry[0].title, "list 3");
  });
}

for (const [mode, error] of [["paged-cycle", /repeated.*cursor/i], ["paged-limit", /exceeds 100 pages/i]]) {
  test(`${mode} rejects an unterminated session list`, async (t) => {
    const { client } = setup(t, mode);
    await assert.rejects(client.listSessions(), error);
  });
}

test("list times out independently of a prompt waiting for human approval", { timeout: 6000 }, async (t) => {
  const { client } = setup(t, "timeout-list", { requestTimeoutMs: 750 });
  const required = once(client, "approval.required");
  const run = await client.promptAsync({ sessionId: "s1", text: "hello" });
  const [approval] = await required;
  await assert.rejects(client.listSessions(), /session\/list timed out/);
  await client.resolvePermission(select(approval));
  assert.equal((await run.done).status, "completed");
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

const turnTimeout = { timeout: 6000 };

test("a pre-aborted load rejects before starting the child", async (t) => {
  const { client, spawnImpl } = setup(t);
  await assert.rejects(client.loadSession({
    sessionId: "s1", cwd: "/history", signal: AbortSignal.abort("history closed"),
  }), { name: "AbortError" });
  assert.equal(spawnImpl.mock.callCount(), 0);
});

test("aborting a load queued behind a prompt skips its write and preserves the next load", turnTimeout, async (t) => {
  const { client, spawnImpl } = setup(t);
  const required = once(client, "approval.required");
  const run = await client.promptAsync({ sessionId: "s1", text: "hello" });
  const [approval] = await required;
  const write = t.mock.method(spawnImpl.mock.calls[0].result.stdin, "write");
  const controller = new AbortController();
  const queued = client.loadSession({ sessionId: "s1", cwd: "/aborted", signal: controller.signal });
  await client.listSessions(); // The prompt is still waiting when the load joins its queue.
  controller.abort();
  await assert.rejects(queued, { name: "AbortError" });
  const next = client.loadSession({ sessionId: "s1", cwd: "/next" });
  await client.resolvePermission(select(approval));
  assert.equal((await run.done).status, "completed");
  assert.equal((await next).raw.cwd, "/next");
  const requests = write.mock.calls.map(({ arguments: [line] }) => JSON.parse(line));
  const loads = requests.filter(({ method }) => method === "session/load");
  assert.deepEqual(loads.map(({ params }) => params.cwd), ["/next"]);
});

test("aborting a written load isolates late replay up to its response before the next prompt", turnTimeout, async (t) => {
  const { client } = setup(t, "live-during-replay");
  const live = [];
  client.on("session.update", (event) => live.push(event));
  const started = once(client, "session.update");
  const controller = new AbortController();
  const load = client.loadSession({ sessionId: "history", cwd: "/first", signal: controller.signal });
  assert.equal((await started)[0].sessionId, "live"); // The agent has started replay and is holding its reply.
  controller.abort();
  await assert.rejects(load, { name: "AbortError" });
  const [run] = await Promise.all([
    client.promptAsync({ sessionId: "history", text: "immediate" }),
    client.loadSession({ sessionId: "other", cwd: "/other" }),
  ]);
  assert.equal((await run.done).preview, "");
  const history = live.filter(({ sessionId }) => sessionId === "history");
  assert.deepEqual(history.map(({ update }) => update.content.text), ["live"]);
});

test("a timed-out replay rejects its queued prompt and releases the child for restart", turnTimeout, async (t) => {
  const { client } = setup(t, "", { requestTimeoutMs: 750 });
  await Promise.all([
    assert.rejects(client.loadSession({ sessionId: "a", cwd: "/first" }), /session\/load timed out/),
    assert.rejects(client.promptAsync({ sessionId: "a", text: "immediate" }), /disconnected/),
  ]);
  assert.equal(client.isRunning(), false);
  const next = await client.promptAsync({ sessionId: "a", text: "immediate" });
  assert.equal((await next.done).preview, "");
});

test("prompt returns a live handle, streams updates and answers a permission exactly once", turnTimeout, async (t) => {
  const { client } = setup(t, "hold-approved");
  const started = once(client, "run.started");
  const approvals = [];
  const cleared = [];
  const updates = [];
  client.on("approval.required", (approval) => approvals.push(approval));
  client.on("approval.cleared", (event) => cleared.push(event));
  client.on("run.updated", (run) => updates.push(run));
  const required = once(client, "approval.required");
  const handle = await client.promptAsync({ sessionId: "s1", runId: "r1", text: "hello" });
  const [initial] = await started;
  assert.deepEqual(initial, {
    ...handle, status: "running", approval_blocked: false, preview: "", steps: [], promptText: "hello",
  });
  assert.equal(new Date(handle.startedAt).toISOString(), handle.startedAt);
  const [approval] = await required;
  await client.listSessions(); // Both copies of the outstanding request precede this reply.
  assert.match(approval.approval_request_id, /^acp-perm-[0-9a-f-]{36}$/);
  assert.equal(approval.session_id, "s1");
  assert.equal(approval.run_id, "r1");
  assert.equal(approval.tool_call.title, "Read project");
  assert.equal(Object.hasOwn(approval, "_rpcId"), false);
  assert.equal(Object.hasOwn(approval, "generation"), false);
  assert.deepEqual(approval.actions, [
    { id: "allow", label: "Allow once", style: "primary", available: true, requires_input: false, kind: "allow_once" },
    { id: "deny", label: "Always deny", style: "danger", available: true, requires_input: false, kind: "reject_always" },
    { id: "defer", label: "Defer", style: "secondary", available: true, requires_input: false, kind: "other" },
  ]);
  assert.deepEqual(client.getPendingApproval("s1"), approval);
  assert.deepEqual(client.getAllPendingApprovals(), [approval]);
  const waiting = client.getActiveRun("s1");
  assert.equal(waiting.done, handle.done);
  assert.equal(waiting.status, "waiting_approval");
  assert.equal(waiting.approval_blocked, true);
  assert.equal(waiting.preview, "Hel");
  assert.deepEqual(waiting.steps, [
    { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "consider" } },
    { sessionUpdate: "tool_call", toolCallId: "t1", title: "Read project", status: "completed" },
  ]);
  assert.equal(updates.at(-1).status, "waiting_approval");
  await assert.rejects(client.promptAsync({ sessionId: "s1", text: "busy" }), /^Error: session_busy: s1$/);

  const choice = select(approval);
  await assert.rejects(client.resolvePermission({ ...choice, sessionId: "other" }), /session mismatch/i);
  client.getPendingApproval("s1").actions.push({ id: "invented" });
  await assert.rejects(client.resolvePermission({ ...choice, actionId: "invented" }), /action/i);
  await Promise.all([
    client.resolvePermission(choice), assert.rejects(client.resolvePermission(choice), /already replied/i),
  ]);
  await assert.rejects(client.resolvePermission(choice), /cleared/i);
  assert.equal(client.getPendingApproval("s1"), null);
  assert.equal(client.getActiveRun("s1").status, "running");
  assert.equal(client.getActiveRun("s1").approval_blocked, false);
  assert.deepEqual(cleared, [{
    session_id: "s1", approval_request_id: choice.approvalRequestId, reason: "resolved", action_id: "allow",
  }]);
  await client.listSessions(); // The agent finishes its approved turn at this barrier.
  assert.deepEqual(await handle.done, {
    runId: "r1", sessionId: "s1", status: "completed", stopReason: "end_turn", preview: "Hello", error: null,
  });
  assert.equal(approvals.length, 1);
  assert.equal(client.getActiveRun("s1"), null);
});

test("a concurrent replay leaves a live run intact and its own session load waits", turnTimeout, async (t) => {
  const { client } = setup(t, "live-during-replay");
  const live = [];
  client.on("session.update", (event) => live.push(event));
  const required = once(client, "approval.required");
  const handle = await client.promptAsync({ sessionId: "live", text: "hello" });
  const [approval] = await required;
  const queued = client.loadSession({ sessionId: "live", cwd: "/after-run" });
  const history = await client.loadSession({ sessionId: "history", cwd: "/history" });
  assert.equal(history.replayEvents.length, 2);
  assert.equal(client.getActiveRun("live").preview, "Hel!");
  await client.resolvePermission(select(approval));
  assert.equal((await handle.done).preview, "Hel!lo");
  assert.equal((await queued).replayEvents.length, 2);
  assert.ok(live.every(({ update }) => !/^(start|end) /.test(update.content?.text)));
});

test("prompts wait for their session replay and only one concurrent prompt starts", turnTimeout, async (t) => {
  const { client } = setup(t);
  const required = once(client, "approval.required");
  const [, run] = await Promise.all([
    client.loadSession({ sessionId: "a", cwd: "/first" }),
    client.promptAsync({ sessionId: "a", text: "hello" }),
    assert.rejects(client.promptAsync({ sessionId: "a", text: "again" }), /session_busy: a/),
    client.loadSession({ sessionId: "b", cwd: "/other" }),
  ]);
  const [approval] = await required;
  await client.resolvePermission(select(approval));
  assert.equal((await run.done).preview, "Hello");
});

test("cancel clears the outstanding permission and leaves the other session running", turnTimeout, async (t) => {
  const { client } = setup(t);
  const required = nextApprovals(client, 3);
  const [a, b] = await Promise.all([
    client.promptAsync({ sessionId: "a", text: "two permissions" }),
    client.promptAsync({ sessionId: "b", text: "hello" }),
  ]);
  const approvals = await required;
  const [first, second] = approvals.filter((item) => item.session_id === "a");
  const other = approvals.find((item) => item.session_id === "b");
  await client.resolvePermission(select(first));
  assert.equal(client.getActiveRun("a").status, "waiting_approval");
  const cleared = once(client, "approval.cleared");
  await Promise.all([
    client.cancel({ sessionId: "a" }), assert.rejects(client.resolvePermission(select(second)), /already replied/i),
  ]);
  assert.deepEqual((await cleared)[0], {
    session_id: "a", approval_request_id: second.approval_request_id, reason: "cancelled",
  });
  assert.deepEqual(await a.done, {
    sessionId: "a", runId: a.runId, status: "cancelled", stopReason: "cancelled", preview: "Hel", error: null,
  });
  assert.deepEqual(client.getAllPendingApprovals(), [other]);
  await client.resolvePermission(select(other));
  assert.equal((await b.done).status, "completed");
});

test("a permission crossing an in-flight cancel receives a cancelled reply", turnTimeout, async (t) => {
  const { client } = setup(t);
  const run = await client.promptAsync({ sessionId: "s1", text: "late permission" });
  await client.cancel({ sessionId: "s1" });
  assert.equal((await run.done).stopReason, "cancelled");
  assert.deepEqual(client.getAllPendingApprovals(), []);
});

for (const [caseName, mode] of [["child crash", "crash-list"], ["client close", "hold-list"]]) {
  test(`${caseName} rejects active work and clears every approval before restart`, turnTimeout, async (t) => {
    const { client } = setup(t, mode);
    const required = nextApprovals(client, 3);
    const cleared = [];
    let disconnects = 0;
    client.on("approval.cleared", (event) => cleared.push(event));
    client.on("disconnected", () => { disconnects++; });
    const runs = await Promise.all([
      client.promptAsync({ sessionId: "a", text: "two permissions" }),
      client.promptAsync({ sessionId: "b", text: "hello" }),
    ]);
    const approvals = await required;
    assert.equal(client.getAllPendingApprovals().length, 3);
    const stopped = runs.map((run) => assert.rejects(run.done, /disconnected/));
    const received = mode === "hold-list" && once(client, "session.update");
    const listing = assert.rejects(client.listSessions(), /disconnected/);
    if (mode === "hold-list") {
      assert.equal((await received)[0].sessionId, "barrier");
      client.close();
    }
    await Promise.all([...stopped, listing]);
    assert.equal(client.getPid(), null);
    assert.equal(client.getActiveRun("a"), null);
    assert.deepEqual(client.getAllPendingApprovals(), []);
    assert.deepEqual(cleared, approvals.map(({ session_id, approval_request_id }) => ({
      session_id, approval_request_id, reason: "disconnected",
    })));
    client.close();
    assert.equal(disconnects, 1);

    const next = once(client, "approval.required");
    const restarted = await client.promptAsync({ sessionId: "a", text: "hello" });
    const [fresh] = await next;
    await assert.rejects(client.resolvePermission(select(approvals[0])), /cleared/i);
    assert.deepEqual(client.getPendingApproval("a"), fresh);
    await client.resolvePermission(select(fresh));
    assert.equal((await restarted.done).status, "completed");
  });
}

test("a prompt RPC error rejects completion and releases the session for another turn", turnTimeout, async (t) => {
  const { client } = setup(t);
  const failed = await client.promptAsync({ sessionId: "s1", text: "fail" });
  await assert.rejects(failed.done, { code: -32002, message: "prompt failed" });
  const next = await client.promptAsync({ sessionId: "s1", text: "immediate" });
  assert.equal((await next.done).status, "completed");
});

test("failed and completed prompts retire every unanswered approval for their run", turnTimeout, async (t) => {
  const { client } = setup(t, "orphan-permissions");
  const required = once(client, "approval.required");
  const other = await client.promptAsync({ sessionId: "other", text: "hello" });
  const [otherApproval] = await required;
  const cleared = [];
  client.on("approval.cleared", (event) => {
    cleared.push(event);
    assert.equal(client.getPendingApproval(event.session_id), null);
  });

  for (const text of ["fail", "immediate"]) {
    const requested = nextApprovals(client, 2);
    const run = await client.promptAsync({ sessionId: "s1", text });
    const approvals = await requested;
    if (text === "fail") await assert.rejects(run.done, { code: -32002, message: "prompt failed" });
    else assert.equal((await run.done).stopReason, "end_turn");

    assert.deepEqual(cleared.splice(0), approvals.map(({ session_id, approval_request_id }) => ({
      session_id, approval_request_id, reason: "run_ended",
    })));
    assert.deepEqual(client.getAllPendingApprovals(), [otherApproval]);
    for (const approval of approvals) await assert.rejects(client.resolvePermission(select(approval)), /cleared/i);
  }
  await client.resolvePermission(select(otherApproval));
  assert.equal((await other.done).status, "completed");
});
