"use strict";

const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { EventEmitter, on, once } = require("node:events");
const fs = require("node:fs");
const path = require("node:path");
const { createInterface } = require("node:readline");
const test = require("node:test");
const { setTimeout: delay } = require("node:timers/promises");
const { createAntigravityAdapter } = require("../src/adapter");
const { resolveConfig } = require("../src/config");
const { createDedupeStore } = require("../src/dedupe_store");

const { fixture, planner, root, timeoutMs, userStep } = require("./adapter_unit.test.js");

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

  function endInput() {
    child.stdin.end();
    return exited;
  }

  async function close() {
    assert.deepEqual(await rpc("close"), { ok: true });
    assert.deepEqual(await endInput(), { code: 0, signal: null }, stderr);
  }
  return { rpc, events, pluginEvent, history, close, endInput };
}

const desktop = { native_session_id: "desktop" };
const message = (id, text) => ({ prism_message_id: id, text });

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
  assert.equal(capability.can_control_session, true);
  assert.equal(capability.can_plugin_wide_watch, true);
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
    active: true, visible: true, last_activity_at: "2026-02-01T10:00:00Z", metadata: { app_data_dir: "antigravity" },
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
  assert.deepEqual(await one.rpc("startDraftWithMessage", { ...draft, message: msg }), started);
  await assert.rejects(one.rpc("startDraftWithMessage", { ...draft, message: message("different", "another turn") }), /draft_stale/);
  await one.close();

  const two = startBridge(f);
  const replay = { message: msg };
  assert.deepEqual(await two.rpc("startSessionWithMessage", replay), started);
  assert.deepEqual(await two.rpc("startDraftWithMessage", { ...draft, ...replay }), started);
  await assert.rejects(two.rpc("startDraftWithMessage", { draft_id: "unknown", ...replay }), /draft_stale/);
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
  const bridge = startBridge(f);
  const persisted = await bridge.rpc("startSessionWithMessage", {
    message: message(req.Message.PrismMessageID, req.Message.Text),
  });
  assert.equal(persisted.receipt.native_message_id, result.Receipt.NativeMessageID);
  assert.equal(persisted.visibility.evidence, result.Visibility.Evidence);
  await bridge.close();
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
  const hints = await rpc("listSessions");
  assert.equal(hints.find((s) => s.native_session_id === session.native_session_id).prism_conversation_id, idle.conversation_id);
  assert.equal(hints.find((s) => s.native_session_id === "other").prism_conversation_id, "");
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
  assert.deepEqual(status.phase, {
    id: "waiting_approval", label: "waiting approval", detail: "preview ", source: "antigravity-acp",
    updated_at: status.phase.updated_at, status: "waiting_approval",
  });
  assert.ok(Date.parse(status.phase.updated_at));
  assert.deepEqual(status.steps, [{
    kind: "tool", label: "Inspect file", text: "Inspecting the file", call_id: "tool", time: "2026-02-01T10:00:01.000Z",
  }]);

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
  await assert.rejects(rpc("interrupt", { session, task_id: run_id }), /stale_task/);
  assert.deepEqual((await rpc("readDetail", { session })).approval, waiting.payload.approval);
  assert.equal(f.audit().some((e) => e.method === "session/cancel"), false);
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
  assert.deepEqual(await rpc("send", { session, message: message("disconnect", "approval then disconnect") }), crash);
  await rpc("unsubscribe", { subscription_id: "early" });
  await rpc("unsubscribe", { subscription_id: "late" });
  await bridge.close();
  assert.deepEqual(f.audit().filter((e) => e.outcome).map((e) => e.outcome.outcome), ["selected", "cancelled"]);
});

test("Hub stdin EOF ends an approval-blocked waitForRun and exits both processes", { timeout: timeoutMs }, async (t) => {
  const f = fixture(t);
  const bridge = startBridge(f);
  const { process_id } = await bridge.rpc("discover");
  const { session, receipt } = await bridge.rpc("startSessionWithMessage", { message: message("eof", "approval at EOF") });
  await bridge.rpc("listSessions");
  const target = { session, run_id: receipt.native_message_id };
  const waiting = bridge.rpc("waitForRun", target);
  assert.equal((await bridge.rpc("readStatus", target)).status, "waiting_approval");

  const start = performance.now();
  const [event, exit] = await Promise.all([waiting, bridge.endInput()]);
  assert.equal(event.status, "error");
  assert.equal(event.payload.task_id, receipt.native_message_id);
  assert.deepEqual(exit, { code: 0, signal: null });
  assert.throws(() => process.kill(process_id, 0), { code: "ESRCH" });
  assert.ok(performance.now() - start < 5000, "plugin and ACP child should exit within five seconds of EOF");
});

test("a rejected ACP prompt reports its reason on the wire and on retry after restart", async (t) => {
  const f = fixture(t);
  const one = startBridge(f);
  const msg = message("rejected", "approval then reject");
  const draft = { draft_id: "refused-draft", message: msg };
  await one.rpc("openDraft", { draft_id: draft.draft_id });
  const { session, receipt } = await one.rpc("startDraftWithMessage", draft);
  await one.rpc("subscribe", { session, subscription_id: "rejection" });
  const event = await one.pluginEvent("rejection", "approval.required");
  await one.rpc("resolveApproval", { session, approval_request_id: event.payload.approval.approval_request_id, action_id: "allow" });
  assert.equal((await one.rpc("waitForRun", { session, run_id: receipt.native_message_id })).status, "error");
  await one.close();

  const two = startBridge(f);
  for (const marker of [msg.prism_message_id, "then reject"]) {
    const check = await two.rpc("verifyVisibility", { session, marker });
    assert.deepEqual(check, { visible: false, marker, evidence: "", checked_at: check.checked_at, failure_reason: "prompt failed" });
    assert.ok(Date.parse(check.checked_at));
  }
  await assert.rejects(two.rpc("send", { session, message: msg }), /prompt failed/);
  await assert.rejects(two.rpc("startSessionWithMessage", { message: msg }), /prompt failed/);
  await assert.rejects(two.rpc("startDraftWithMessage", draft), /prompt failed/);
  await two.close();
  assert.equal(f.audit().filter((row) => row.method === "session/prompt").length, 1);
});

test("cancelling a history stream queued behind approval skips its ACP replay", async (t) => {
  const f = fixture(t);
  const bridge = startBridge(f);
  const { rpc, history } = bridge;
  const { session, receipt } = await rpc("startSessionWithMessage", { message: message("held", "approval during history") });
  const open = (stream_id) => rpc("readHistoryStream", { session, request: { stream_id, limit: 1, live: false } });
  await open("queued");
  await rpc("listSessions");
  assert.equal((await rpc("readStatus", { session })).approval_blocked, true);
  await rpc("cancelHistoryStream", { stream_id: "queued" });
  await rpc("interrupt", { session, task_id: receipt.native_message_id });
  assert.equal((await rpc("waitForRun", { session })).status, "cancelled");
  await open("next");
  await history("next", (e) => e.type === "end");
  assert.deepEqual(f.audit().filter((row) => row.method === "session/load").map((row) => row.sid), [session.native_session_id]);
  await bridge.close();
});

test("plugin-wide stdio watch publishes only main sessions with native targets", { timeout: timeoutMs }, async (t) => {
  const f = fixture(t);
  const bridge = startBridge(f);
  const { rpc, pluginEvent } = bridge;
  const subscription = "main-sessions";
  const directoryEvent = "desktop.session.directory.reconciled";
  assert.deepEqual(await rpc("subscribePlugin", { subscription_id: subscription }), {
    subscribed: true, subscription_id: subscription,
  });
  const first = await pluginEvent(subscription, "desktop.state.changed");
  const native = {
    plugin_id: "antigravity", native_session_id: "desktop", native_thread_id: "desktop",
    surface: "antigravity-acp", endpoint: "stdio://" + f.bin + "?app_data_dir=antigravity", cwd: f.dir,
  };
  assert.deepEqual(first.payload.native_session, native);
  assert.equal(first.status, "running");
  assert.equal(Object.hasOwn(first.payload.detail_snapshot, "conversation_id"), false);
  assert.equal(first.payload.detail_snapshot.primary_action, "queue");
  assert.equal(first.payload.detail_snapshot.can_queue, true);
  assert.equal(first.payload.detail_snapshot.run.can_queue, true);
  assert.equal(first.payload.detail_snapshot.run.interruptible, false);
  assert.equal(first.payload.detail_snapshot.queue, null);
  assert.equal((await rpc("readDetail", { session: desktop })).run.status, "running");

  f.addDesktopSession({ sessionId: "sidechat", title: "Side chat", trajectory_type: 22 });
  f.append(planner(3, "writing", "RUNNING"));
  await delay(300);
  assert.deepEqual(bridge.events.filter((frame) => frame.payload.subscription_id === subscription).map((frame) => frame.payload.event.type),
    ["desktop.state.changed"]);

  f.addDesktopSession({ sessionId: "new-main", title: "New conversation", trajectory_type: 4 });
  const changed = await pluginEvent(subscription, directoryEvent);
  assert.equal(changed.status, "idle");
  assert.deepEqual(changed.payload, { source: "antigravity-acp" });
  assert.deepEqual((await rpc("listSessions")).map((session) => session.native_session_id).sort(), ["desktop", "new-main", "other"]);

  const from = bridge.events.length;
  f.append(planner(3, "Finished"));
  const done = await pluginEvent(subscription, "desktop.state.changed", (event) => event.status === "completed", from);
  assert.deepEqual(done.payload.native_session, native);
  assert.equal((await rpc("listSessions")).find((session) => session.native_session_id === "desktop").active, false);

  const receipt = await rpc("send", { session: desktop, message: message("wide-approval", "approval on plugin watch") });
  const required = await pluginEvent(subscription, "approval.required");
  assert.deepEqual(required.payload.native_session, native);
  assert.equal(required.payload.approval.run_id, receipt.native_message_id);
  await rpc("resolveApproval", { session: desktop, approval_request_id: required.payload.approval.approval_request_id, action_id: "allow" });
  await rpc("unsubscribe", { subscription_id: subscription });
  await bridge.close();
});

test("stdio rejects attachments and sends through ACP when the Sidecar is offline", { timeout: timeoutMs }, async (t) => {
  const f = fixture(t);
  f.append(planner(3, "Finished"));
  f.env.PRISM_ANTIGRAVITY_SIDECAR_SOCKET = path.join(f.dir, "offline.sock");
  f.env.PRISM_ANTIGRAVITY_SIDECAR_TOKEN_FILE = path.join(f.dir, "offline.token");
  const bridge = startBridge(f);
  const { rpc } = bridge;
  await assert.rejects(rpc("startSessionWithMessage", {
    message: { ...message("attachments", "file"), attachments: [{ name: "file.png" }] },
  }), /attachments_unsupported/);
  assert.deepEqual(f.audit(), []);
  const offline = await rpc("send", { session: desktop, message: message("offline", "Desktop is offline") });
  assert.equal(offline.accepted && offline.visible, true);
  assert.equal(offline.detail, "submitted to Antigravity ACP");
  assert.equal(f.audit().filter((entry) => entry.method === "session/prompt").length, 1);
  await bridge.close();
});

test("stdio send routes through the Sidecar Unix socket and falls back on project mismatch", { timeout: timeoutMs }, async (t) => {
  const f = fixture(t);
  f.append(planner(3, "Finished"));
  const absoluteSocket = path.join(f.dir, "s");
  const relativeSocket = path.relative(root, absoluteSocket);
  const socketPath = relativeSocket.length < absoluteSocket.length ? relativeSocket : absoluteSocket;
  const tokenPath = path.join(f.dir, "token");
  f.env.PRISM_ANTIGRAVITY_SIDECAR_SOCKET = socketPath;
  f.env.PRISM_ANTIGRAVITY_SIDECAR_TOKEN_FILE = tokenPath;
  const { createBridgeServer } = await import("../companion/antigravity-sidecar/sidecars/bridge/bridge.mjs");
  let sidecar;
  try {
    sidecar = await createBridgeServer({
      socketPath, tokenPath,
      async execAgentApi(args) {
        if (args.at(-1) === "[Prism] wrong project") throw new Error("PermissionDenied: project_id mismatch");
        assert.deepEqual(args, ["send-message", "--title=Prism", "desktop", "[Prism] from sidecar"]);
        f.append(userStep(4, "from sidecar"), planner(5, "Done"));
        return JSON.stringify({ response: { sendMessage: { accepted: true } } });
      },
    });
  } catch (error) {
    if (error.code !== "EPERM" || error.syscall !== "listen") throw error;
    t.skip("Sandbox denied Unix socket listen with EPERM");
    return;
  }
  f.cleanup.push(sidecar.close);
  const bridge = startBridge(f);
  const { rpc } = bridge;
  const delivered = await rpc("send", { session: desktop, message: message("sidecar", "from sidecar") });
  assert.equal(delivered.accepted && delivered.visible, true);
  assert.equal(delivered.detail, "submitted via Antigravity Sidecar (agentapi)");
  assert.equal((await rpc("waitForRun", { session: desktop, run_id: delivered.native_message_id })).status, "completed");
  assert.match((await rpc("verifyVisibility", { session: desktop, marker: "from sidecar" })).evidence, /step_index=4/);
  assert.deepEqual(f.audit(), []);
  const mismatch = await rpc("send", { session: desktop, message: message("mismatch", "wrong project") });
  assert.equal(mismatch.accepted && mismatch.visible, true);
  assert.equal(mismatch.detail, "submitted to Antigravity ACP");
  assert.equal(f.audit().filter((entry) => entry.method === "session/prompt").length, 1);
  await bridge.close();
});

test("stdio history pages, desktop replacements, cancellation and ACP replay", async (t) => {
  const f = fixture(t);
  const askedAt = "2026-02-01T10:00:00.000Z";
  const calledAt = "2026-02-01T10:00:01.000Z";
  const resultAt = "2026-02-01T10:00:02.000Z";
  const finishedAt = "2026-02-01T10:00:03.000Z";
  const call = { id: "read-notes", name: "read_file", args: { path: "notes.txt" } };
  const reading = { ...planner(3, "reading notes", "RUNNING"), timestamp: calledAt, tool_calls: [call] };
  f.append({ ...userStep(2, "latest"), timestamp: askedAt }, reading);
  const bridge = startBridge(f);
  const { rpc, history } = bridge;
  function open(stream_id, session, live) {
    return rpc("readHistoryStream", { session, request: { stream_id, limit: 2, live } });
  }
  function assertFields(record, expected) {
    for (const [key, value] of Object.entries(expected)) assert.deepEqual(record[key], value, key);
  }
  assert.deepEqual(await open("desktop-history", desktop, true), { stream_id: "desktop-history" });
  await history("desktop-history", (e) => e.type === "page_end");
  const page = bridge.events.filter((f) => f.event === "history.stream").map((f) => f.payload);
  assert.deepEqual(page.map((e) => [e.type, e.turn?.turn_id, e.source]), [
    ["turn", "turn-2", "initial"], ["turn", "turn-0", "initial"], ["page_end", undefined, undefined],
  ]);
  for (const event of page.slice(0, 2)) {
    assert.equal(event.operation, "append");
    assert.equal(event.revision, 1);
    assert.equal(event.turn.revision, 1);
  }
  const [question, progress] = page[0].turn.messages;
  assertFields(question, {
    id: "turn-2:user", role: "user", type: "text", content: "latest",
    status: "completed", created_at: askedAt, updated_at: askedAt,
  });
  assertFields(progress, {
    id: "turn-2:progress", role: "assistant", type: "progress", content: "reading notes",
    status: "running", created_at: askedAt, updated_at: calledAt,
  });
  const tool = {
    id: "turn-2:tool:read-notes:0", kind: "tool", title: "read_file", detail: '{"path":"notes.txt"}',
    status: "running", created_at: calledAt,
  };
  assertFields(progress.progress, { status: "running", started_at: askedAt });
  assertFields(progress.progress.steps.find((step) => step.kind === "tool"), tool);
  assert.equal(page[1].turn.messages.at(-1).content, "first answer");
  await rpc("subscribe", { session: desktop, subscription_id: "desktop-watch" });
  await bridge.pluginEvent("desktop-watch", "desktop.state.changed");
  const beforeWrite = bridge.events.length;
  f.append(
    { ...reading, status: "DONE" },
    { step_index: 4, type: "GENERIC", tool_call_id: call.id, tool_name: call.name, content: "file contents", timestamp: resultAt },
    { ...planner(5, "finished on desktop"), timestamp: finishedAt },
  );
  const replacement = await history("desktop-history", (e) => e.source === "live");
  assert.equal(replacement.operation, "replace");
  assert.equal(replacement.revision, 2);
  assert.equal(replacement.turn.revision, 2);
  assert.equal(replacement.turn.turn_id, "turn-2");
  const [sameQuestion, completed, answer] = replacement.turn.messages;
  assert.deepEqual(sameQuestion, question);
  assertFields(completed, {
    id: progress.id, role: "assistant", type: "progress", content: "已处理 3s",
    status: "completed", created_at: askedAt, updated_at: finishedAt,
  });
  assertFields(completed.progress, { status: "completed", started_at: askedAt, completed_at: finishedAt });
  assertFields(completed.progress.steps.find((step) => step.kind === "tool"), { ...tool, status: "completed" });
  assertFields(completed.progress.steps.find((step) => step.kind === "tool_result"), {
    id: "turn-2:tool_result:read-notes:0", kind: "tool_result", title: "read_file", detail: "file contents",
    status: "completed", created_at: resultAt,
  });
  assertFields(answer, {
    id: "turn-2:assistant", role: "assistant", type: "text", content: "finished on desktop",
    status: "completed", created_at: finishedAt, updated_at: finishedAt,
  });
  await bridge.pluginEvent("desktop-watch", "desktop.state.changed", () => true, beforeWrite);
  assert.equal((await rpc("verifyVisibility", { session: desktop, marker: "finished on desktop" })).visible, false);
  assert.match((await rpc("verifyVisibility", { session: desktop, marker: "desktop question" })).evidence, /step_index=0/);

  await open("witness", desktop, true);
  await history("witness", (e) => e.type === "page_end");
  await rpc("cancelHistoryStream", { stream_id: "desktop-history" });
  const afterCancel = bridge.events.length;
  f.append(userStep(6, "new desktop turn"));
  await history("witness", (e) => e.source === "live" && e.turn.turn_id === "turn-6");
  await rpc("cancelHistoryStream", { stream_id: "witness" });
  assert.equal(bridge.events.slice(afterCancel).some((e) => e.payload.stream_id === "desktop-history"), false);

  await open("replay", { native_session_id: "other" }, false);
  const item = await history("replay", (e) => e.type === "turn");
  assert.equal(item.turn.revision, 1);
  assert.deepEqual(item.turn.messages.map((m) => m.type), ["text", "progress", "text"]);
  assert.equal(item.turn.messages.at(-1).content, "replayed answer");
  await history("replay", (e) => e.type === "end");
  await bridge.close();
  assert.deepEqual(f.audit().filter((e) => e.method === "session/load").map((e) => e.sid), ["other"]);
});

test("stdio controlSession cancels a queued follow-up and confirms cleared detail.queue", { timeout: timeoutMs }, async (t) => {
  const f = fixture(t);
  const bridge = startBridge(f);
  const { rpc } = bridge;

  const queued = await rpc("send", { session: desktop, message: message("stdio-q-1", "queued over stdio") });
  assert.equal(queued.accepted && queued.visible, true);
  assert.equal(queued.detail, "queued in Antigravity plugin");

  const detailBefore = await rpc("readDetail", { session: desktop });
  assert.equal(detailBefore.queue.items.length, 1);
  assert.equal(detailBefore.queue.items[0].id, queued.native_message_id);
  assert.equal(detailBefore.queue.items[0].content, "queued over stdio");

  const controlled = await rpc("controlSession", {
    session: desktop,
    action: "queue.item.cancel",
    target: { queue_item_id: queued.native_message_id },
  });
  assert.equal(controlled.ok, true);
  assert.equal(controlled.details_confirmed, true);
  assert.equal(controlled.details.queue, null);
  assert.equal((await rpc("waitForRun", { session: desktop, run_id: queued.native_message_id })).status, "cancelled");
  await bridge.close();
});
