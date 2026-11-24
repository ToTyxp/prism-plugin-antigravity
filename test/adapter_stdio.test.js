"use strict";

const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const { EventEmitter, on, once } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createInterface } = require("node:readline");
const test = require("node:test");
const { createAntigravityAdapter } = require("../src/adapter");
const { resolveConfig } = require("../src/config");
const { createDedupeStore } = require("../src/dedupe_store");

const root = path.resolve(__dirname, "..");
const timeoutMs = 15000;

// Separate executable, reached exclusively through the real agy ACP transport.
function mockAgy() {
  const assert = require("node:assert/strict");
  const fs = require("node:fs");
  const path = require("node:path");
  const { createInterface } = require("node:readline");
  const dir = process.env.PRISM_ANTIGRAVITY_DEFAULT_CWD;
  const log = path.join(dir, "acp.jsonl");
  const disk = () => fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse);
  const record = (entry) => fs.appendFileSync(log, JSON.stringify(entry) + "\n");
  const pending = new Map();
  const loadedSessions = new Set();
  const write = (frame) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n");
  const reply = (id, result) => write({ id, result });
  function chunk(sessionId, sessionUpdate, text) {
    write({ method: "session/update", params: { sessionId, update: { sessionUpdate, content: { type: "text", text } } } });
  }
  assert.deepEqual(process.argv.slice(2), [
    "acp", "--stdio", "--gemini-dir", process.env.PRISM_ANTIGRAVITY_GEMINI_DIR, "--app-data-dir", "antigravity",
  ]);
  createInterface({ input: process.stdin }).on("line", (line) => {
    const { id, method, params, result } = JSON.parse(line);
    if (!method) {
      const turn = pending.get(id);
      assert.ok(turn, "unexpected or duplicate permission reply");
      pending.delete(id);
      record({ outcome: result.outcome });
      if (turn.cancelled) {
        assert.deepEqual(result.outcome, { outcome: "cancelled" });
        reply(turn.id, { stopReason: "cancelled" });
      } else {
        assert.deepEqual(result.outcome, { outcome: "selected", optionId: "allow" });
        chunk(turn.sid, "agent_message_chunk", "done");
        reply(turn.id, { stopReason: "end_turn" });
      }
      return;
    }
    record({ method, sid: params.sessionId, cwd: params.cwd });
    const sid = params.sessionId;
    switch (method) {
      case "initialize":
        return reply(id, { protocolVersion: 1, agentInfo: { name: "mock-agy", version: "1.2.3" },
          agentCapabilities: { loadSession: true } });
      case "session/list": {
        if (Array.from(pending.values()).some((turn) => turn.disconnect)) return process.exit(17);
        if (fs.existsSync(path.join(dir, "list-error"))) return write({ id, error: { code: -32000, message: "list failed" } });
        const sessions = [
          { sessionId: "desktop", title: "private desktop title", cwd: dir, updatedAt: "2026-02-01T10:00:00Z" },
          { sessionId: "other" },
        ];
        for (const row of disk()) {
          if (row.created) sessions.push({ sessionId: row.created, cwd: row.cwd });
        }
        return reply(id, { sessions });
      }
      case "session/new": {
        const sessionId = "created-" + disk().filter((entry) => entry.created).length;
        loadedSessions.add(sessionId);
        record({ created: sessionId, cwd: params.cwd });
        return reply(id, { sessionId });
      }
      case "session/load":
        loadedSessions.add(sid);
        chunk(sid, "user_message_chunk", "private replay question");
        chunk(sid, "agent_message_chunk", "replayed answer");
        return reply(id, {});
      case "session/prompt": {
        assert.ok(loadedSessions.has(sid), "session must be created or loaded by this ACP process");
        const [{ text }] = params.prompt;
        if (text === "RPC failure") return write({ id, error: { code: -32001, message: "prompt failed" } });
        if (!text.startsWith("approval")) return reply(id, { stopReason: "end_turn" });
        chunk(sid, "agent_message_chunk", "preview ");
        const permissionId = "permission-" + id;
        pending.set(permissionId, { id, sid, disconnect: text === "approval then disconnect" });
        return write({ id: permissionId, method: "session/request_permission", params: {
          sessionId: sid, toolCall: { toolCallId: "tool", title: "Inspect file" },
          options: [{ optionId: "allow", name: "Allow once", kind: "allow_once" }],
        } });
      }
      case "session/cancel": {
        const turn = Array.from(pending.values()).find((item) => item.sid === sid);
        if (turn) turn.cancelled = true;
        return;
      }
      default:
        throw new Error("unexpected ACP method " + method);
    }
  });
}

function userStep(step_index, content) {
  return { type: "USER_INPUT", step_index, content };
}

function planner(step_index, content, status = "DONE") {
  return { type: "PLANNER_RESPONSE", step_index, content, status };
}

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "antigravity-bridge-"));
  const gemini = path.join(dir, "profile");
  const bin = path.join(dir, "agy");
  const transcript = path.join(gemini, "antigravity", "brain", "desktop", ".system_generated", "logs", "transcript.jsonl");
  const append = (...steps) => fs.appendFileSync(transcript, steps.map((step) => JSON.stringify(step) + "\n").join(""));
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  append(userStep(0, "private desktop question"), planner(1, "first answer"), userStep(2, "latest"), planner(3, "writing", "RUNNING"));
  fs.writeFileSync(bin, "#!/usr/bin/env node\n(" + mockAgy.toString() + ")();\n", { mode: 0o700 });
  const log = path.join(dir, "acp.jsonl");
  fs.writeFileSync(log, "");
  const env = {
    ...process.env, PRISM_PLUGIN_PROTOCOL_VERSION: "4", PRISM_ANTIGRAVITY_BIN: bin,
    PRISM_ANTIGRAVITY_GEMINI_DIR: gemini, PRISM_ANTIGRAVITY_APP_DATA_DIR: "antigravity",
    PRISM_ANTIGRAVITY_DEFAULT_CWD: dir, PRISM_ANTIGRAVITY_STATE_DIR: path.join(dir, "state"),
    PRISM_ANTIGRAVITY_SKIP_PERMISSIONS: "0", PRISM_ANTIGRAVITY_SANDBOX: "0",
    PRISM_ANTIGRAVITY_VISIBILITY_TIMEOUT_MS: "100", PRISM_ANTIGRAVITY_REQUEST_TIMEOUT_MS: "10000",
  };
  const cleanup = [];
  t.after(async () => {
    try {
      for (const close of cleanup) await close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  return {
    env, dir, bin, append, cleanup,
    audit: () => fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse),
  };
}

function startBridge(f) {
  const child = spawn(process.execPath, ["index.js"], { cwd: root, env: f.env, stdio: ["pipe", "pipe", "pipe"] });
  const pending = new Map();
  const events = [];
  const bus = new EventEmitter();
  let stderr = "";
  let nextID = 0;
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const exited = once(child, "close").then(([code, signal]) => {
    for (const waiter of pending.values()) waiter.reject(new Error("bridge exited: " + (stderr || code || signal)));
    bus.emit("end");
    return { code, signal };
  });
  f.cleanup.push(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  });

  createInterface({ input: child.stdout }).on("line", (line) => {
    const frame = JSON.parse(line);
    if (frame.event) {
      events.push(frame);
      bus.emit("frame", frame);
      return;
    }
    const waiter = pending.get(frame.id);
    assert.ok(waiter, "unexpected response " + frame.id);
    if (frame.ok) waiter.resolve(frame.payload);
    else waiter.reject(new Error(frame.error.message));
  });

  function rpc(method, params = {}) {
    const id = String(++nextID);
    const waiter = Promise.withResolvers();
    pending.set(id, waiter);
    const timer = setTimeout(() => waiter.reject(new Error(method + " timed out\n" + stderr)), timeoutMs);
    child.stdin.write(JSON.stringify({ id, method: "adapter." + method, params }) + "\n");
    return waiter.promise.finally(() => { clearTimeout(timer); pending.delete(id); });
  }

  async function eventWhere(matches, from = 0) {
    const buffered = events.slice(from).find(matches);
    if (buffered) return buffered;
    for await (const [frame] of on(bus, "frame", { signal: AbortSignal.timeout(timeoutMs), close: ["end"] })) {
      if (matches(frame)) return frame;
    }
    throw new Error("bridge exited before the event\n" + stderr);
  }

  async function pluginEvent(subscription, type, predicate = () => true, from = 0) {
    const frame = await eventWhere(({ event, payload }) => event === "plugin.event" &&
      payload.subscription_id === subscription && payload.event.type === type && predicate(payload.event), from);
    return frame.payload.event;
  }

  async function history(stream, predicate, from = 0) {
    const frame = await eventWhere(({ event, payload }) => event === "history.stream" && payload.stream_id === stream && predicate(payload), from);
    return frame.payload;
  }

  async function close() {
    assert.deepEqual(await rpc("close"), { ok: true });
    child.stdin.end();
    assert.deepEqual(await exited, { code: 0, signal: null }, stderr);
  }
  return { rpc, events, pluginEvent, history, close };
}

const desktop = { native_session_id: "desktop" };
const message = (id, text) => ({ prism_message_id: id, text });

test("SDK methods work unbound, read only live approvals and release subscriptions on abort or close", { timeout: timeoutMs * 2 }, async (t) => {
  const f = fixture(t);
  const adapter = createAntigravityAdapter({ env: f.env, childEnv: f.env });
  f.cleanup.push(adapter.close);
  const { resolveApproval, readStatus } = adapter;
  assert.equal(adapter.id(), "antigravity");
  assert.equal(adapter.subscribePlugin, undefined);
  const session = await adapter.attachSession({ NativeThreadID: "desktop", PrismConversationID: "conversation" });
  const other = { NativeSessionID: "other" };
  const controller = new AbortController();
  const otherStream = adapter.subscribe(other, controller.signal);
  assert.equal((await otherStream.next()).value.Payload.detail_snapshot.approval, null);
  const nextOther = otherStream.next();
  const receipt = await adapter.send(session, { PrismMessageID: "direct", Text: "approval unbound" });
  await adapter.listSessions(); // ACP processes this after issuing its permission request.
  const detail = adapter.readDetail(session);
  assert.equal(detail.conversation_id, "conversation");
  assert.equal(detail.primary_action, "approval");
  assert.equal(readStatus.call(undefined, session, receipt.NativeMessageID).approval_blocked, true);
  await resolveApproval.call(undefined, { ApprovalRequestID: detail.approval.approval_request_id, ActionID: "allow" });
  const done = await adapter.waitForRun(session, "");
  assert.equal(done.Status, "completed");
  assert.equal(done.Summary, "preview done");
  assert.equal(readStatus.call(undefined, session, "").status, "completed");
  assert.equal(adapter.readDetail(session).approval, null);
  controller.abort();
  assert.deepEqual(await nextOther, { done: true });
  const stream = adapter.subscribe(session);
  assert.equal((await stream.next()).value.Type, "desktop.state.changed");
  const pending = stream.next();
  await adapter.close();
  assert.deepEqual(await pending, { done: true });
});

test("drafts expire after two minutes and rejected draft starts can be retried", async (t) => {
  const f = fixture(t);
  const adapter = createAntigravityAdapter({ env: f.env, childEnv: f.env });
  f.cleanup.push(adapter.close);
  let clock = Date.now();
  t.mock.method(Date, "now", () => clock);
  const req = { DraftID: "expires" };
  adapter.openDraft(req);
  clock += 120000;
  assert.equal(adapter.controlDraft(req).DraftID, req.DraftID);
  clock++;
  assert.throws(() => adapter.controlDraft(req), /draft_stale/);
  adapter.openDraft(req);
  await assert.rejects(adapter.startDraftWithMessage(req), /PrismMessageID/);
  assert.equal(adapter.controlDraft(req).DraftID, req.DraftID);
});

test("v4 probe, discovery, attach, draft controls and persistent first-message idempotency", async (t) => {
  const f = fixture(t);
  const one = startBridge(f);
  const { parseManifest } = await import("../scripts/validate-manifest.mjs");
  const manifest = parseManifest(fs.readFileSync(path.join(root, "pluginbridge-plugin.yaml"), "utf8"));
  const capability = await one.rpc("probe");
  assert.deepEqual(capability, {
    ...manifest.capabilities, plugin_id: manifest.id, integration_mode: manifest.integration_mode,
    available: true, visibility_surface: "antigravity-acp", unavailable_reason: "",
  });
  assert.equal(capability.can_open_draft, true);
  assert.equal(capability.can_control_session, false);
  assert.equal(capability.can_plugin_wide_watch, false);
  const discovery = await one.rpc("discover");
  assert.ok(discovery.process_id > 0);
  const endpoint = "stdio://" + f.bin + "?app_data_dir=antigravity";
  assert.deepEqual(discovery, {
    plugin_id: "antigravity", endpoint, surface: "antigravity-acp", process_id: discovery.process_id, verified: true,
    session_hints: { app_data_dir: "antigravity", skip_permissions: "false" }, detail: "mock-agy 1.2.3",
  });
  const [hint, other] = await one.rpc("listSessions");
  assert.deepEqual(hint, {
    plugin_id: "antigravity", native_session_id: "desktop", native_thread_id: "desktop",
    surface: discovery.surface, endpoint, cwd: f.dir, title: "private desktop title", prism_conversation_id: "",
    active: false, visible: true, last_activity_at: "2026-02-01T10:00:00Z", metadata: { app_data_dir: "antigravity" },
  });
  assert.equal(other.title, "other");
  assert.ok(Date.parse(other.last_activity_at));
  assert.equal((await one.rpc("attachSession", { native_thread_id: "desktop" })).cwd, f.dir);
  await assert.rejects(one.rpc("attachSession", { native_session_id: "missing" }), /session not found/);
  fs.writeFileSync(path.join(f.dir, "list-error"), "");
  await assert.rejects(one.rpc("listSessions"), /list failed/);
  await assert.rejects(one.rpc("openDraft", { draft_id: "  " }), /DraftID/);
  await assert.rejects(one.rpc("startDraftWithMessage", { draft_id: "missing" }), /draft_stale/);
  const draft = { draft_id: "draft", cwd: path.join(f.dir, "project") };
  const opened = await one.rpc("openDraft", draft);
  assert.ok(opened.draft_fingerprint);
  for (const action of ["describe", "noop"]) {
    assert.deepEqual(await one.rpc("controlDraft", { draft_id: draft.draft_id, action }), { ...draft, controls: {} });
  }
  await assert.rejects(one.rpc("controlDraft", { ...draft, action: "model.switch" }), /unsupported_draft_action/);
  const msg = message("first", "approval first turn");
  const [started, concurrent] = await Promise.all([
    one.rpc("startDraftWithMessage", { draft_id: draft.draft_id, message: msg }),
    one.rpc("startSessionWithMessage", { message: msg }),
  ]);
  assert.deepEqual(concurrent, started);
  assert.equal(started.session.cwd, draft.cwd);
  const sid = started.session.native_session_id;
  assert.deepEqual(started.receipt, {
    native_message_id: started.receipt.native_message_id, canonical_native_session_id: sid, canonical_native_thread_id: sid,
    accepted: true, visible: true, detail: "submitted to Antigravity ACP",
  });
  assert.ok(started.receipt.native_message_id);
  assert.equal(started.visibility.visible, true);
  assert.match(started.visibility.evidence, /ACP accepted/);
  await assert.rejects(one.rpc("controlDraft", draft), /draft_stale/);
  await one.close();

  const two = startBridge(f);
  const replay = { message: msg };
  assert.deepEqual(await two.rpc("startSessionWithMessage", replay), started);
  await two.rpc("openDraft", draft);
  assert.deepEqual(await two.rpc("startDraftWithMessage", { ...draft, ...replay }), started);
  assert.deepEqual(await two.rpc("send", { session: started.session, message: msg }), started.receipt);
  assert.match((await two.rpc("verifyVisibility", { session: started.session, marker: "first turn" })).evidence, /ACP accepted/);
  assert.equal((await two.rpc("verifyVisibility", { session: desktop, marker: msg.text })).visible, false);
  await two.close();
  assert.equal(f.audit().filter((row) => row.method === "session/new").length, 1);
  assert.equal(f.audit().filter((row) => row.method === "session/prompt").length, 1);
});

test("accepted prompts survive restart during transcript confirmation and gain disk evidence after flush", { timeout: timeoutMs * 2 }, async (t) => {
  const f = fixture(t);
  f.env.PRISM_ANTIGRAVITY_VISIBILITY_TIMEOUT_MS = "250";
  const config = resolveConfig(f.env);
  const file = config.transcriptPath("created-0");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "");
  const store = createDedupeStore({ filePath: config.dedupeFilePath });
  const accepted = Promise.withResolvers();
  const save = store.set;
  t.mock.method(store, "set", (id, record) => {
    save(id, record);
    if (record.Receipt) accepted.resolve();
  });
  const options = { env: f.env, childEnv: f.env };
  const first = createAntigravityAdapter({ ...options, dedupeStore: store });
  f.cleanup.push(first.close);
  const req = { Message: { PrismMessageID: "flush", Text: "flush before receipt" } };
  const submitting = first.startSessionWithMessage(req);
  await accepted.promise;
  const restarted = createAntigravityAdapter(options);
  f.cleanup.push(restarted.close);
  const replay = await restarted.startSessionWithMessage(req);
  assert.match(replay.Visibility.Evidence, /ACP accepted/);
  fs.appendFileSync(file, JSON.stringify(userStep(9, req.Message.Text)) + "\n");
  const result = await submitting;
  assert.deepEqual(result.Receipt, replay.Receipt);
  assert.equal(result.Visibility.Marker, req.Message.Text);
  assert.match(result.Visibility.Evidence, /transcript\.jsonl step_index=9/);
  assert.equal(f.audit().filter((row) => row.method === "session/new").length, 1);
  assert.equal(f.audit().filter((row) => row.method === "session/prompt").length, 1);
});

test("a held prompt returns a receipt and publishes live, replayed and cleared approvals over stdio", async (t) => {
  const f = fixture(t);
  const bridge = startBridge(f);
  const { rpc, pluginEvent } = bridge;
  const session = await rpc("attachSession", { ...desktop, prism_conversation_id: "bound-conversation" });
  f.append({ type: "HISTORICAL_APPROVAL", step_index: 4, approval_request_id: "obsolete" });
  await rpc("subscribe", { session, subscription_id: "early" });
  const initial = await pluginEvent("early", "desktop.state.changed");
  const idle = initial.payload.detail_snapshot;
  assert.equal(idle.approval, null);
  assert.equal(idle.run.approval_blocked, false);
  assert.equal(idle.conversation_id, "bound-conversation");
  assert.equal(idle.primary_action, "send");
  assert.deepEqual(idle.interactive_controls, []);

  const msg = message("pending", "approval for existing session");
  const receipt = await rpc("send", { session, message: msg });
  const run_id = receipt.native_message_id;
  assert.equal(receipt.accepted && receipt.visible, true);
  assert.deepEqual(await rpc("send", { session, message: msg }), receipt);
  const live = await pluginEvent("early", "approval.required");
  const approval = live.payload.approval;
  assert.equal(live.status, "waiting_approval");
  assert.deepEqual(live.payload.detail_snapshot.approval, approval);
  assert.equal(approval.run_id, run_id);
  const blocked = (event) => event.payload.detail_snapshot.run.approval_request_id === approval.approval_request_id;
  assert.equal((await pluginEvent("early", "desktop.state.changed", blocked)).status, "waiting_approval");

  // The run is already blocked before the second subscriber even exists.
  await rpc("subscribe", { session, subscription_id: "late" });
  assert.deepEqual((await pluginEvent("late", "approval.required")).payload.approval, approval);
  const replay = await pluginEvent("late", "desktop.state.changed", blocked);
  assert.equal(replay.payload.detail_snapshot.run.approval_blocked, true);
  assert.deepEqual((await rpc("readDetail", { session })).approval, approval);
  const status = await rpc("readStatus", { session, run_id });
  assert.equal(status.approval_blocked, true);
  assert.equal(status.primary_action, "approval");
  assert.equal(status.preview, "preview ");

  const from = bridge.events.length;
  const terminal = rpc("waitForRun", { session, run_id });
  await rpc("resolveApproval", { session, approval_request_id: approval.approval_request_id, action_id: "allow" });
  const cleared = (event) => event.payload.detail_snapshot.approval === null && event.payload.detail_snapshot.run.approval_blocked === false;
  for (const subscription of ["early", "late"]) {
    const event = await pluginEvent(subscription, "desktop.state.changed", cleared, from);
    assert.equal(event.payload.detail_snapshot.run.approval_request_id, "");
  }
  const done = await terminal;
  assert.deepEqual(done, {
    id: "evt-run-" + run_id, type: "run", status: "completed", summary: "preview done",
    payload: { native_session_id: "desktop", task_id: run_id, stop_reason: "end_turn" }, created_at: done.created_at,
  });
  assert.ok(Date.parse(done.created_at));
  assert.deepEqual(await rpc("waitForRun", { session }), done);

  const cancelled = await rpc("send", { session, message: message("cancel", "approval then cancel") });
  const waiting = await pluginEvent("early", "approval.required", (e) => e.payload.approval.run_id === cancelled.native_message_id);
  assert.equal(waiting.payload.detail_snapshot.primary_action, "approval");
  const beforeCancel = bridge.events.length;
  await rpc("interrupt", { session, task_id: cancelled.native_message_id });
  await pluginEvent("early", "desktop.state.changed", cleared, beforeCancel);
  assert.equal((await rpc("waitForRun", { session })).status, "cancelled");
  assert.equal((await rpc("readStatus", { session })).interruptible, false);
  assert.equal((await rpc("readStatus", { session, run_id })).status, "completed");
  assert.equal((await rpc("readDetail", { session })).approval, null);

  const crash = await rpc("send", { session, message: message("disconnect", "approval then disconnect") });
  await pluginEvent("late", "approval.required", (e) => e.payload.approval.run_id === crash.native_message_id);
  const beforeCrash = bridge.events.length;
  await assert.rejects(rpc("listSessions"), /disconnected/);
  await pluginEvent("late", "desktop.state.changed", cleared, beforeCrash);
  assert.equal((await rpc("waitForRun", { session })).status, "error");
  assert.equal((await rpc("readDetail", { session })).approval, null);
  await rpc("unsubscribe", { subscription_id: "early" });
  await rpc("unsubscribe", { subscription_id: "late" });
  await bridge.close();
  assert.deepEqual(f.audit().filter((e) => e.outcome).map((e) => e.outcome.outcome), ["selected", "cancelled"]);
});

test("stdio history pages, desktop replacements, cancellation and ACP replay", async (t) => {
  const f = fixture(t);
  const bridge = startBridge(f);
  const { rpc, history } = bridge;
  function open(stream_id, session, live) {
    return rpc("readHistoryStream", { session, request: { stream_id, limit: 2, live } });
  }
  assert.deepEqual(await open("desktop-history", desktop, true), { stream_id: "desktop-history" });
  await history("desktop-history", (e) => e.type === "page_end");
  const page = bridge.events.filter((f) => f.event === "history.stream").map((f) => f.payload);
  assert.deepEqual(page.map((e) => [e.type, e.turn?.turn_id, e.source]), [
    ["turn", "turn-2", "initial"], ["turn", "turn-0", "initial"], ["page_end", undefined, undefined],
  ]);
  assert.equal(page[0].turn.messages.at(-1).status, "running");
  assert.equal(page[1].turn.messages.at(-1).content, "first answer");
  await rpc("subscribe", { session: desktop, subscription_id: "desktop-watch" });
  await bridge.pluginEvent("desktop-watch", "desktop.state.changed");
  const beforeWrite = bridge.events.length;
  f.append(planner(3, "finished on desktop"));
  const replacement = await history("desktop-history", (e) => e.source === "live");
  assert.equal(replacement.operation, "replace");
  assert.equal(replacement.revision, 2);
  assert.equal(replacement.turn.turn_id, "turn-2");
  assert.equal(replacement.turn.messages.at(-1).content, "finished on desktop");
  await bridge.pluginEvent("desktop-watch", "desktop.state.changed", () => true, beforeWrite);
  assert.equal((await rpc("verifyVisibility", { session: desktop, marker: "finished on desktop" })).visible, false);
  assert.match((await rpc("verifyVisibility", { session: desktop, marker: "desktop question" })).evidence, /step_index=0/);

  await open("witness", desktop, true);
  await history("witness", (e) => e.type === "page_end");
  await rpc("cancelHistoryStream", { stream_id: "desktop-history" });
  const afterCancel = bridge.events.length;
  f.append(userStep(4, "new desktop turn"));
  await history("witness", (e) => e.source === "live" && e.turn.turn_id === "turn-4");
  await rpc("cancelHistoryStream", { stream_id: "witness" });
  assert.equal(bridge.events.slice(afterCancel).some((e) => e.payload.stream_id === "desktop-history"), false);

  await open("replay", { native_session_id: "other" }, false);
  const item = await history("replay", (e) => e.type === "turn");
  assert.deepEqual(item.turn.messages.map((m) => m.type), ["text", "progress", "text"]);
  assert.equal(item.turn.messages.at(-1).content, "replayed answer");
  await history("replay", (e) => e.type === "end");
  await bridge.close();
  assert.deepEqual(f.audit().filter((e) => e.method === "session/load").map((e) => e.sid), ["other"]);
});

test("probe CLI returns sanitized counts and makes only read-only ACP requests", (t) => {
  const f = fixture(t);
  for (const mode of [[], ["--history"], ["--no-history"]]) {
    const result = spawnSync(process.execPath, ["scripts/probe.mjs", ...mode], { cwd: root, env: f.env, encoding: "utf8", timeout: timeoutMs });
    assert.equal(result.status, 0, result.stderr);
    const summary = JSON.parse(result.stdout);
    assert.equal(summary.session_count, 2);
    assert.equal(summary.available && summary.verified, true);
    assert.equal(summary.history_turn_count, mode.includes("--no-history") ? undefined : 2);
    assert.ok(!result.stdout.includes(f.dir));
    assert.doesNotMatch(result.stdout, /private|first answer|mock-agy/);
  }
  assert.deepEqual(f.audit().map((row) => row.method), Array(3).fill(["initialize", "session/list"]).flat());
  assert.equal(fs.existsSync(f.env.PRISM_ANTIGRAVITY_STATE_DIR), false);
});

test("manifest validator checks nested rules, unknown fields, scalar types and every capability", async () => {
  const { parseManifest, validateManifest } = await import("../scripts/validate-manifest.mjs");
  const source = fs.readFileSync(path.join(root, "pluginbridge-plugin.yaml"), "utf8");
  const valid = spawnSync(process.execPath, ["scripts/validate-manifest.mjs"], { cwd: root, encoding: "utf8" });
  assert.equal(valid.status, 0, valid.stderr);
  for (const [before, after, field] of [
    ["schema_version: 1", 'schema_version: "1"', "schema_version"],
    ['plugin_protocol_version: "4"', "plugin_protocol_version: 4", "plugin_protocol_version"],
    ["id: antigravity", "id: ANTIGRAVITY", "id"],
    ["version: 0.1.0", "version: latest", "version"],
    ["min_hub_version: 0.1.0", "min_hub_version: 0", "min_hub_version"],
    ["transport: process", "", "transport"],
    ["runtime_modes: [acp]", "runtime_modes: [acp, acp]", "runtime_modes"],
    ["acp: {}", "acp: {unknown: true}", "runtime_controls"],
    ["pin: unsupported", "pin: arbitrary", "runtime_operations"],
    ['node: ">=22.0.0 <23.0.0"', "unexpected: true", "runtime_dependencies"],
    ['"--max-old-space-size=320"', "false", "command"],
  ]) {
    assert.throws(() => validateManifest(parseManifest(source.replace(before, after))), new RegExp(field));
  }
  for (const flag of Object.keys(parseManifest(source).capabilities)) {
    const copy = parseManifest(source);
    copy.capabilities[flag] = !copy.capabilities[flag];
    assert.throws(() => validateManifest(copy), new RegExp(flag));
    delete copy.capabilities[flag];
    assert.throws(() => validateManifest(copy), new RegExp(flag));
  }
  assert.throws(() => validateManifest(parseManifest(source + "typo: true\n")), /typo/);
  assert.throws(() => validateManifest(parseManifest(source + "  unexpected_capability: true\n")), /unexpected_capability/);
  assert.throws(() => parseManifest(source + "id: other\n"), /duplicate key/);
  const flow = parseManifest("command: ['a,b', \"two # still quoted\", unquoted] # comment\n");
  assert.deepEqual(flow.command, ["a,b", "two # still quoted", "unquoted"]);
});

test("d98a759 accepts the seven required fields and the published optional runtime settings", async () => {
  const { parseManifest, validateManifest } = await import("../scripts/validate-manifest.mjs");
  const manifest = parseManifest(fs.readFileSync(path.join(root, "pluginbridge-plugin.yaml"), "utf8"));
  const required = ["id", "display_name", "version", "integration_mode", "transport", "command", "capabilities"];
  const minimal = Object.fromEntries(required.map((key) => [key, manifest[key]]));
  validateManifest(minimal);
  for (const key of required) {
    const copy = { ...minimal };
    delete copy[key];
    assert.throws(() => validateManifest(copy), new RegExp("manifest\\." + key + ": required"));
  }

  const mode = "m".repeat(128);
  const text = "x".repeat(4096);
  const icon = "https://icons.example/".padEnd(1024, "a");
  validateManifest({
    ...minimal,
    schema_version: 1, plugin_protocol_version: "4", display_name: "🧭".repeat(256), description: text,
    version: "01.02.003-rc.1", min_hub_version: "1.2.3+build.42", icon_url: icon, icon_svg_url: icon,
    transport: "stdio", command: [text], socket_path: text, endpoint: text, mode, default_runtime_mode: mode,
    runtime_modes: ["acp", mode], managed_terminal_modes: [mode], managed_launch: true,
    runtime_controls: { acp: {}, [mode]: { model: "interactive", reasoning: "stable", permission: "interactive" } },
    runtime_operations: { acp: { pin: "menu" }, [mode]: { rename: "direct", pin: "menu", archive: "unsupported", delete: "direct" } },
    runtime_dependencies: { node: ">=22".padEnd(128, " ") },
  });
  validateManifest({
    ...minimal, description: "", endpoint: "", socket_path: "", runtime_modes: [], managed_terminal_modes: [],
    runtime_dependencies: {}, runtime_controls: {}, runtime_operations: { acp: {} },
  });
  const namedModes = parseManifest([
    'runtime_modes: ["Desktop / ACP"]',
    "runtime_controls:",
    '  Desktop / ACP: {"model":"stable"}',
    "runtime_operations:",
    "  'Desktop / ACP': {pin: menu}",
  ].join("\n"));
  validateManifest({ ...minimal, ...namedModes });
  assert.equal(namedModes.runtime_controls["Desktop / ACP"].model, "stable");
  assert.equal(namedModes.runtime_operations["Desktop / ACP"].pin, "menu");
  // These inputs pass the official schema and reach the Antigravity-specific probe check.
  assert.throws(() => validateManifest({ ...minimal, id: "a".repeat(128) }), /manifest\.id: expected "antigravity"/);
  assert.throws(() => validateManifest({ ...minimal, integration_mode: "desktop-automation" }), /manifest\.integration_mode: expected "protocol-native"/);
});

test("d98a759 rejects out-of-range strings, malformed URLs, invalid enums and extra nested properties", async () => {
  const { parseManifest, validateManifest } = await import("../scripts/validate-manifest.mjs");
  const manifest = parseManifest(fs.readFileSync(path.join(root, "pluginbridge-plugin.yaml"), "utf8"));
  function rejects(key, value) {
    assert.throws(() => validateManifest({ ...manifest, [key]: value }), new RegExp("manifest\\." + key + "\\b"));
  }
  assert.throws(() => validateManifest({ ...manifest, id: "a".repeat(129) }), /manifest\.id: must match/);
  rejects("display_name", "");
  rejects("display_name", "🧭".repeat(257));
  for (const key of ["version", "min_hub_version"]) rejects(key, "1.2.3-rc+build");
  for (const key of ["description", "socket_path", "endpoint"]) rejects(key, "x".repeat(4097));
  for (const key of ["icon_url", "icon_svg_url"]) {
    for (const url of ["http://icons.example", "https://user@icons.example", "https://icons.example/a b",
      "https://icons.example/".padEnd(1025, "a")]) rejects(key, url);
  }
  for (const key of ["mode", "default_runtime_mode"]) {
    rejects(key, "");
    rejects(key, "a".repeat(129));
  }
  for (const key of ["runtime_modes", "managed_terminal_modes"]) {
    for (const value of [["a", "a"], [""], ["a".repeat(129)], [1], "acp"]) rejects(key, value);
  }
  for (const value of [[], [""], ["x".repeat(4097)]]) rejects("command", value);
  rejects("transport", "http");
  rejects("integration_mode", "native");
  rejects("managed_launch", "true");
  rejects("runtime_controls", { cli: { model: "direct" } });
  rejects("runtime_controls", { cli: [] });
  rejects("runtime_operations", { cli: { edit: "menu" } });
  rejects("runtime_operations", { cli: null });
  for (const value of ["", "x".repeat(129), 22]) rejects("runtime_dependencies", { node: value });
  rejects("capabilities", { ...manifest.capabilities, can_open_draft: "true" });
});

test("validator CLI enforces a supplied conformance schema and reports the failing field", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "antigravity-manifest-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const file of ["scripts/validate-manifest.mjs", "src/contracts.js", "pluginbridge-plugin.yaml"]) {
    const dest = path.join(dir, file);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(path.join(root, file), dest);
  }
  fs.mkdirSync(path.join(dir, "conformance"));
  const schema = { properties: { description: { maxLength: 5 } } };
  fs.writeFileSync(path.join(dir, "conformance", "manifest.schema.json"), JSON.stringify(schema));
  const result = spawnSync(process.execPath, ["scripts/validate-manifest.mjs"], { cwd: dir, encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /manifest\.description/);
});
