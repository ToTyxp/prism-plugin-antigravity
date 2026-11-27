"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { setTimeout: delay } = require("node:timers/promises");
const { createAcpClient } = require("../src/acp_client");
const { createAntigravityAdapter } = require("../src/adapter");
const { resolveConfig } = require("../src/config");
const { createDedupeStore } = require("../src/dedupe_store");
const { createTranscriptWatcher } = require("../src/transcript_watcher");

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
        if (turn.rejectPrompt) return write({ id: turn.id, error: { code: -32001, message: "prompt failed" } });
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
        const directory = path.join(process.env.PRISM_ANTIGRAVITY_GEMINI_DIR, "antigravity", "conversations");
        for (const file of fs.readdirSync(directory)) {
          const session = JSON.parse(fs.readFileSync(path.join(directory, file), "utf8"));
          if (session.trajectory_type === 4) sessions.push(session);
        }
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
        write({ method: "session/update", params: { sessionId: sid, update: {
          sessionUpdate: "tool_call", toolCallId: "tool", title: "Inspect file",
          content: [{ type: "text", text: "Inspecting the file" }],
          timestamp: "2026-02-01T10:00:01.000Z",
        } } });
        const permissionId = "permission-" + id;
        pending.set(permissionId, { id, sid, disconnect: text === "approval then disconnect", rejectPrompt: text === "approval then reject" });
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
  const directory = path.join(gemini, "antigravity", "conversations");
  const append = (...steps) => fs.appendFileSync(transcript, steps.map((step) => JSON.stringify(step) + "\n").join(""));
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.mkdirSync(directory, { recursive: true });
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
    PRISM_ANTIGRAVITY_DIR_DEBOUNCE_MS: "30", PRISM_ANTIGRAVITY_DIR_POLL_MS: "250",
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
    addDesktopSession: (session) => fs.writeFileSync(path.join(directory, session.sessionId + ".json"), JSON.stringify(session)),
    audit: () => fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse),
  };
}

// The stdio suite uses the same ACP executable and transcript fixture.
module.exports = { fixture, planner, root, timeoutMs, userStep };

function startAdapter(f, options = {}) {
  const adapter = createAntigravityAdapter({ env: f.env, childEnv: f.env, ...options });
  f.cleanup.push(adapter.close);
  return adapter;
}

function fixtureClient(f) {
  const config = resolveConfig(f.env);
  return createAcpClient({ bin: f.bin, args: config.buildAcpArgs(), env: f.env, cwd: f.dir });
}

if (require.main === module) {
  test("SDK methods work unbound, read only live approvals and release subscriptions on abort or close", { timeout: timeoutMs * 2 }, async (t) => {
    const f = fixture(t);
    const adapter = createAntigravityAdapter({ env: f.env, childEnv: f.env });
    f.cleanup.push(adapter.close);
    const { subscribePlugin, resolveApproval, readStatus } = adapter;
    assert.equal(adapter.id(), "antigravity");
    const plugin = subscribePlugin();
    assert.equal((await plugin.next()).value.Payload.native_session.native_session_id, "desktop");
    const session = await adapter.attachSession({ NativeThreadID: "desktop", PrismConversationID: "conversation" });
    const other = { NativeSessionID: "other" };
    const controller = new AbortController();
    const otherStream = adapter.subscribe(other, controller.signal);
    assert.equal((await otherStream.next()).value.Payload.detail_snapshot.approval, null);
    const nextOther = otherStream.next();
    f.append(planner(3, "Finished"));
    const receipt = await adapter.send(session, { PrismMessageID: "direct", Text: "approval unbound" });
    const sessions = await adapter.listSessions(); // ACP processes this after issuing its permission request.
    const detail = adapter.readDetail(session);
    assert.equal(detail.conversation_id, "conversation");
    assert.equal(sessions.find((s) => s.NativeSessionID === "desktop").PrismConversationID, detail.conversation_id);
    assert.equal(sessions.find((s) => s.NativeSessionID === "other").PrismConversationID, "");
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
    assert.deepEqual(await plugin.next(), { done: true });
  });

  test("Desktop state is untethered before attach and repeats only on semantic change", { timeout: timeoutMs }, async (t) => {
    const f = fixture(t);
    const config = resolveConfig(f.env);
    const transcriptWatcher = createTranscriptWatcher({
      getTranscriptPath: config.transcriptPath, getTranscriptFullPath: config.transcriptFullPath, pollIntervalMs: 50,
    });
    const adapter = startAdapter(f, { transcriptWatcher, sidecarBridge: null });
    const session = { NativeSessionID: "desktop" };
    const updatedAt = "2026-02-01T10:00:03.000Z";
    f.append({ ...userStep(2, "latest"), timestamp: "2026-02-01T10:00:00.000Z" },
      { ...planner(3, "Working", "RUNNING"), timestamp: updatedAt });
    const [hint] = await adapter.listSessions();
    const detail = adapter.readDetail(session);
    assert.equal(hint.Active, true);
    assert.equal(Object.hasOwn(detail, "conversation_id"), false);
    assert.equal(detail.run.status, "running");
    assert.equal(detail.run.interruptible, false);
    assert.equal(detail.run.can_queue, true);
    assert.equal(detail.primary_action, "queue");
    assert.equal(detail.queue, null);
    assert.equal(detail.updated_at, Date.parse(updatedAt));
    assert.equal(adapter.readStatus(session).status, "running");

    const stream = adapter.subscribe(session);
    assert.deepEqual((await stream.next()).value.Payload.detail_snapshot, detail);
    const next = stream.next();
    transcriptWatcher.notifyLiveUpdate("desktop");
    transcriptWatcher.notifyLiveUpdate("desktop");
    f.append({ ...planner(3, "Working", "RUNNING"), timestamp: "2026-02-01T10:00:04.000Z" });
    transcriptWatcher.notifyLiveUpdate("desktop");
    assert.equal(await Promise.race([next.then(() => "event"), delay(20, "quiet")]), "quiet");
    f.append({ ...planner(3, "Finished"), timestamp: "2026-02-01T10:00:05.000Z" });
    transcriptWatcher.notifyLiveUpdate("desktop");
    assert.equal((await next).value.Status, "completed");
    assert.equal((await adapter.listSessions())[0].Active, false);
    await stream.return();
  });

  test("Sidecar sends are deduplicated, tracked from fresh transcript rows and fall back to ACP", { timeout: timeoutMs }, async (t) => {
    const f = fixture(t);
    f.append(planner(3, "Finished"));
    const sidecarBridge = {
      async sendMessage({ sessionId, text, title }) {
        assert.deepEqual({ sessionId, title }, { sessionId: "desktop", title: "Prism" });
        if (text === "latest") return { delivered: true };
        return { delivered: false, fallbackToAcp: true, code: text };
      },
    };
    t.mock.method(sidecarBridge, "sendMessage");
    const adapter = startAdapter(f, { sidecarBridge, pollIntervalMs: 20 });
    const session = { NativeSessionID: "desktop" };
    const request = { PrismMessageID: "sidecar", Text: "latest" };
    const receipt = await adapter.send(session, request);
    assert.equal(receipt.Detail, "submitted via Antigravity Sidecar (agentapi)");
    assert.equal(receipt.Accepted && receipt.Visible, true);
    assert.deepEqual(await adapter.send(session, request), receipt);
    assert.equal(sidecarBridge.sendMessage.mock.callCount(), 1);
    assert.deepEqual(f.audit(), []);
    assert.match(adapter.verifyVisibility(session, "latest").Evidence, /Sidecar accepted/);
    assert.equal(adapter.readStatus(session).status, "running");
    assert.equal(adapter.readStatus(session).interruptible, false);
    assert.equal(adapter.readDetail(session).primary_action, "queue");
    assert.equal(adapter.readDetail(session).can_queue, true);

    f.append(userStep(4, "latest"), planner(5, "Finished on Desktop"));
    assert.equal((await adapter.waitForRun(session, receipt.NativeMessageID)).Status, "completed");
    assert.match(adapter.verifyVisibility(session, "latest").Evidence, /step_index=4/);
    assert.equal(adapter.readStatus(session).status, "completed");
    for (const code of ["ENOENT", "project_mismatch"]) {
      const fallback = await adapter.send(session, { PrismMessageID: code, Text: code });
      assert.equal(fallback.Detail, "submitted to Antigravity ACP");
      assert.equal((await adapter.waitForRun(session, fallback.NativeMessageID)).Status, "completed");
    }
    assert.equal(f.audit().filter((item) => item.method === "session/prompt").length, 2);
  });

  test("new conversations prefer Sidecar when cwd matches its workspace and fall back to ACP for other workspaces", { timeout: timeoutMs }, async (t) => {
    const f = fixture(t);
    const calls = [];
    const sidecarBridge = {
      async probe() {
        return { available: true, projectId: "p1", workspaceCwd: f.dir, senderId: "prism-antigravity-bridge/bridge", pid: 1 };
      },
      async newConversation({ text, title }) {
        calls.push({ text, title });
        return { delivered: true, sessionId: "sidecar-created" };
      },
    };
    const adapter = startAdapter(f, { sidecarBridge, pollIntervalMs: 20 });
    const fast = await adapter.startSessionWithMessage({
      Cwd: f.dir,
      Message: { PrismMessageID: "new-fast", Text: "hello fast" },
    });
    assert.equal(fast.Session.NativeSessionID, "sidecar-created");
    assert.equal(fast.Receipt.Detail, "submitted via Antigravity Sidecar (agentapi)");
    assert.deepEqual(calls, [{ text: "hello fast", title: "Prism" }]);
    assert.deepEqual(f.audit(), []);

    const otherDir = path.join(f.dir, "other-project");
    fs.mkdirSync(otherDir, { recursive: true });
    const acpCreated = await adapter.startSessionWithMessage({
      Cwd: otherDir,
      Message: { PrismMessageID: "new-acp", Text: "hello other" },
    });
    assert.equal(acpCreated.Receipt.Detail, "submitted to Antigravity ACP");
    assert.equal(f.audit().filter((item) => item.method === "session/new").length, 1);
  });

  test("listSessions skips stale cold transcripts and caches repeated reads by file stat", async (t) => {
    const f = fixture(t);
    const oldTime = new Date(Date.now() - 60 * 60 * 1000);
    const transcriptPath = path.join(f.env.PRISM_ANTIGRAVITY_GEMINI_DIR, "antigravity", "brain", "desktop", ".system_generated", "logs", "transcript.jsonl");
    fs.utimesSync(transcriptPath, oldTime, oldTime);

    const adapter = startAdapter(f, { sidecarBridge: null });
    const listedCold = await adapter.listSessions();
    assert.equal(listedCold[0].Active, false);

    // Touching the file with a fresh mtime makes it active and caches the parsed state.
    const now = new Date();
    fs.utimesSync(transcriptPath, now, now);
    const listedHot = await adapter.listSessions();
    assert.equal(listedHot[0].Active, true);
  });

  test("soft queue holds follow-ups while running, cancels via controlSession, and auto-dispatches after turn completion", { timeout: timeoutMs }, async (t) => {
    const f = fixture(t);
    const sent = [];
    const sidecarBridge = {
      async sendMessage({ sessionId, text }) {
        sent.push({ sessionId, text });
        return { delivered: true };
      },
    };
    const adapter = startAdapter(f, { sidecarBridge, pollIntervalMs: 20 });
    const session = { NativeSessionID: "desktop" };

    // Initial fixture turn is RUNNING on desktop (non-interruptible).
    await assert.rejects(adapter.interrupt(session, "turn-2"), /not_interruptible/);
    const detailBefore = adapter.readDetail(session);
    assert.equal(detailBefore.run.status, "running");
    assert.equal(detailBefore.run.interruptible, false);
    assert.equal(detailBefore.run.can_queue, true);
    assert.equal(detailBefore.primary_action, "queue");
    assert.equal(detailBefore.queue, null);

    // Queue two follow-up messages while desktop is running.
    const q1 = await adapter.send(session, { PrismMessageID: "q-msg-1", Text: "first queued" });
    const q2 = await adapter.send(session, { PrismMessageID: "q-msg-2", Text: "second queued" });
    assert.equal(q1.Detail, "queued in Antigravity plugin");
    assert.equal(q2.Detail, "queued in Antigravity plugin");
    assert.deepEqual(sent, []);

    const detailQueued = adapter.readDetail(session);
    assert.equal(detailQueued.queue.items.length, 2);
    assert.deepEqual(detailQueued.queue.items.map((item) => item.content), ["first queued", "second queued"]);
    assert.deepEqual(detailQueued.queue.items[0].actions, [{ id: "queue.item.cancel", label: "取消排队", available: true }]);

    // Cancel the first queued item before the turn ends.
    const cancelled = await adapter.controlSession({
      session,
      action: "queue.item.cancel",
      target: { queue_item_id: q1.NativeMessageID },
    });
    assert.equal(cancelled.ok, true);
    assert.equal(cancelled.details_confirmed, true);
    assert.deepEqual(cancelled.details.queue.items.map((item) => item.content), ["second queued"]);
    assert.equal((await adapter.waitForRun(session, q1.NativeMessageID)).Status, "cancelled");
    assert.equal(adapter.verifyVisibility(session, "q-msg-1").Visible, false);
    await assert.rejects(adapter.controlSession({
      session,
      action: "queue.item.cancel",
      target: { queue_item_id: q1.NativeMessageID },
    }), /control_target_stale/);

    // Complete the running desktop turn -> second queued item auto-dispatches via Sidecar.
    const waitSecond = adapter.waitForRun(session, q2.NativeMessageID);
    f.append(planner(3, "Desktop turn done"));
    for (let i = 0; i < 40 && sent.length === 0; i += 1) await delay(25);
    assert.deepEqual(sent, [{ sessionId: "desktop", text: "second queued" }]);
    assert.equal(adapter.readDetail(session).queue, null);

    // Finish the dispatched turn on desktop.
    f.append(userStep(4, "second queued"), planner(5, "Handled second queued"));
    assert.equal((await waitSecond).Status, "completed");
  });

  test("Sidecar SYSTEM_MESSAGE rows stay running before planner reply arrives and complete cleanly with conversation.select", { timeout: timeoutMs }, async (t) => {
    const f = fixture(t);
    f.append(planner(3, "Initial turn done"));
    let sameSecondIso = "";
    const sidecarBridge = {
      async sendMessage({ text }) {
        sameSecondIso = new Date(Math.floor(Date.now() / 1000) * 1000).toISOString();
        // Only the user SYSTEM_MESSAGE lands first; planner reply arrives asynchronously later.
        f.append({
          type: "SYSTEM_MESSAGE",
          source: "SYSTEM",
          status: "DONE",
          step_index: 4,
          created_at: sameSecondIso,
          content: `The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n<SYSTEM_MESSAGE>\n[Message] timestamp=${sameSecondIso} sender=system content=[Prism] ${text}\n</SYSTEM_MESSAGE>`,
        });
        return { delivered: true };
      },
    };
    const adapter = startAdapter(f, { sidecarBridge, pollIntervalMs: 20 });
    const session = { NativeSessionID: "desktop" };

    const selected = await adapter.controlSession({ session, action: "conversation.select" });
    assert.equal(selected.ok, true);
    assert.equal(selected.details_confirmed, true);

    const receipt = await adapter.send(session, { PrismMessageID: "sidecar-sys", Text: "我在眼镜端发信进行测试。" });
    assert.equal(receipt.Detail, "submitted via Antigravity Sidecar (agentapi)");
    // Before planner reply arrives, status must remain running (never prematurely idle).
    assert.equal(adapter.readStatus(session).status, "running");
    const waiting = adapter.waitForRun(session, receipt.NativeMessageID);
    assert.equal(await Promise.race([waiting.then(() => "done"), delay(40, "still-running")]), "still-running");

    // Once planner reply lands on disk, run completes and detail preview updates to the reply.
    f.append({ ...planner(5, "收到来自 Prism 眼镜端的发信测试"), created_at: sameSecondIso });
    assert.equal((await waiting).Status, "completed");
    assert.equal(adapter.readStatus(session).status, "completed");
    assert.equal(adapter.readDetail(session).run.preview, "收到来自 Prism 眼镜端的发信测试");
    assert.equal(adapter.readDetail(session).primary_action, "send");
    assert.match(adapter.verifyVisibility(session, "我在眼镜端发信进行测试。").Evidence, /step_index=4/);
  });

  test("attachments are rejected before allocating a session or attempting either transport", async (t) => {
    const f = fixture(t);
    const sidecarBridge = { sendMessage: t.mock.fn() };
    const adapter = startAdapter(f, { sidecarBridge });
    const Message = { PrismMessageID: "attachment", Text: "look", Attachments: [{ name: "image.png" }] };
    const error = { message: "attachments_unsupported: Antigravity plugin only supports text messages" };
    adapter.openDraft({ DraftID: "attachment-draft" });
    await assert.rejects(adapter.startSessionWithMessage({ Message }), error);
    await assert.rejects(adapter.startDraftWithMessage({ DraftID: "attachment-draft", Message }), error);
    await assert.rejects(adapter.send({ NativeSessionID: "desktop" }, Message), error);
    assert.equal(sidecarBridge.sendMessage.mock.callCount(), 0);
    assert.deepEqual(f.audit(), []);
  });

  test("a stale task cannot interrupt the current run or clear its approval", async (t) => {
    const f = fixture(t);
    const adapter = createAntigravityAdapter({ env: f.env, childEnv: f.env });
    f.cleanup.push(adapter.close);
    const session = { NativeSessionID: "other" };
    const old = await adapter.send(session, { PrismMessageID: "old", Text: "first turn" });
    await adapter.waitForRun(session, old.NativeMessageID);
    const stale = { message: `stale_task: task ${old.NativeMessageID} is not the active run for session other` };
    await assert.rejects(adapter.interrupt(session, old.NativeMessageID), stale);

    const current = await adapter.send(session, { PrismMessageID: "new", Text: "approval for second turn" });
    await adapter.listSessions();
    const approval = adapter.readDetail(session).approval;
    assert.equal(approval.run_id, current.NativeMessageID);
    await assert.rejects(adapter.interrupt(session, old.NativeMessageID), stale);
    assert.deepEqual(adapter.readDetail(session).approval, approval);
    assert.equal(adapter.readStatus(session, current.NativeMessageID).status, "waiting_approval");

    await adapter.interrupt(session);
    assert.equal((await adapter.waitForRun(session, current.NativeMessageID)).Status, "cancelled");
    assert.deepEqual(await adapter.send(session, { PrismMessageID: "new" }), current);
    assert.equal(f.audit().filter((row) => row.method === "session/cancel").length, 1);
  });

  test("a rejected prompt revokes acceptance across retries, visibility checks and restart", async (t) => {
    const f = fixture(t);
    const config = resolveConfig(f.env);
    const store = createDedupeStore({ filePath: config.dedupeFilePath });
    const adapter = startAdapter(f);
    const Message = { PrismMessageID: "refused", Text: "approval then reject" };
    const draft = { DraftID: "refused-draft", Message };
    adapter.openDraft(draft);
    const { Session, Receipt } = await adapter.startDraftWithMessage(draft);
    assert.equal(Receipt.Accepted, true);
    await adapter.listSessions();
    await adapter.resolveApproval({ ApprovalRequestID: adapter.readDetail(Session).approval.approval_request_id, ActionID: "allow" });
    assert.equal((await adapter.waitForRun(Session, Receipt.NativeMessageID)).Status, "error");
    const record = store.get(Message.PrismMessageID);
    assert.equal(record.rejected, true);
    assert.equal(record.rejection_reason, "prompt failed");
    assert.equal(record.accepted, false);
    assert.equal(record.visible, false);
    assert.equal(record.Receipt.Accepted, false);
    assert.equal(record.Receipt.Visible, false);
    assert.equal(record.Receipt.NativeMessageID, Receipt.NativeMessageID);
    assert.deepEqual(record.Session, Session);

    const independent = { NativeSessionID: "other" };
    const sendingElsewhere = adapter.send(independent, { ...Message, Text: "ordinary turn" });
    await assert.rejects(adapter.startSessionWithMessage({ Message }), { message: "prompt failed" });
    const otherReceipt = await sendingElsewhere;
    for (const instance of [adapter, startAdapter(f)]) {
      for (const marker of [Message.PrismMessageID, "then reject"]) {
        const check = instance.verifyVisibility(Session, marker);
        assert.ok(Date.parse(check.CheckedAt));
        assert.deepEqual(check, { Visible: false, Marker: marker, Evidence: "", CheckedAt: check.CheckedAt, FailureReason: "prompt failed" });
      }
      const reason = { message: "prompt failed" };
      await assert.rejects(instance.send(Session, Message), reason);
      await assert.rejects(instance.startSessionWithMessage({ Message }), reason);
      await assert.rejects(instance.startDraftWithMessage(draft), reason);
      instance.openDraft({ DraftID: "retry" });
      await assert.rejects(instance.startDraftWithMessage({ DraftID: "retry", Message }), reason);
      assert.deepEqual(await instance.send(independent, Message), otherReceipt);
      assert.equal(instance.verifyVisibility(independent, Message.PrismMessageID).Visible, true);
    }
    assert.equal(f.audit().filter((e) => e.method === "session/prompt").length, 2);
    const file = config.transcriptPath(Session.NativeSessionID);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(userStep(0, Message.Text)) + "\n");
    assert.match(adapter.verifyVisibility(Session, Message.Text).Evidence, /transcript\.jsonl step_index=0/);
    const onDisk = await adapter.startSessionWithMessage({ Message });
    assert.equal(onDisk.Receipt.Accepted, false);
    assert.equal(onDisk.Receipt.Visible, true);
    assert.match(onDisk.Visibility.Evidence, /transcript\.jsonl step_index=0/);
  });

  test("text visibility uses the latest matching receipt before and after restart", async (t) => {
    const f = fixture(t);
    const adapter = startAdapter(f);
    const session = { NativeSessionID: "other" };
    const marker = "approval then reject";
    const first = await adapter.send(session, { PrismMessageID: "accepted", Text: "previous discussion of " + marker });
    await adapter.waitForRun(session, first.NativeMessageID);
    const last = await adapter.send(session, { PrismMessageID: "refused", Text: marker });
    await adapter.listSessions();
    await adapter.resolveApproval({ ApprovalRequestID: adapter.readDetail(session).approval.approval_request_id, ActionID: "allow" });
    await adapter.waitForRun(session, last.NativeMessageID);
    for (const instance of [adapter, startAdapter(f)]) {
      assert.equal(instance.verifyVisibility(session, marker).FailureReason, "prompt failed");
      assert.equal(instance.verifyVisibility(session, "accepted").Visible, true);
    }
  });

  test("an explicit prompt error settled before the write acknowledgement survives receipt creation", async (t) => {
    const f = fixture(t);
    const acpClient = fixtureClient(f);
    const adapter = startAdapter(f, { acpClient });
    const error = { code: -32602, message: "unsupported prompt" };
    t.mock.method(acpClient, "promptAsync", async ({ sessionId, runId }) => {
      const handle = { sessionId, runId, done: Promise.resolve({ error }) };
      acpClient.emit("run.started", handle);
      return handle;
    });
    const session = { NativeSessionID: "other" };
    const msg = { PrismMessageID: "early", Text: "invalid content" };
    await assert.rejects(adapter.send(session, msg), { message: error.message });
    assert.equal((await adapter.waitForRun(session)).Status, "error");
    assert.equal(adapter.verifyVisibility(session, msg.Text).FailureReason, error.message);
    await assert.rejects(adapter.send(session, msg), { message: error.message });
    assert.equal(acpClient.promptAsync.mock.callCount(), 1);
  });

  test("closing the adapter settles waitForRun while approval is outstanding", { timeout: timeoutMs }, async (t) => {
    const f = fixture(t);
    const adapter = startAdapter(f);
    const { Session, Receipt } = await adapter.startSessionWithMessage({
      Message: { PrismMessageID: "shutdown", Text: "approval at shutdown" },
    });
    await adapter.listSessions();
    assert.equal(adapter.readStatus(Session).approval_blocked, true);
    const waiting = adapter.waitForRun(Session, Receipt.NativeMessageID);
    await adapter.close();
    assert.equal((await waiting).Status, "error");
  });

  test("a disconnect after the prompt write preserves the receipt for retry", async (t) => {
    const f = fixture(t);
    const adapter = startAdapter(f);
    const Message = { PrismMessageID: "lost", Text: "approval then disconnect" };
    const started = await adapter.startSessionWithMessage({ Message });
    await assert.rejects(adapter.listSessions(), /ACP disconnected/);
    assert.equal((await adapter.waitForRun(started.Session)).Status, "error");
    const restarted = startAdapter(f);
    assert.deepEqual(await restarted.startSessionWithMessage({ Message }), started);
    assert.match(restarted.verifyVisibility(started.Session, Message.Text).Evidence, /ACP accepted/);
    assert.equal(f.audit().filter((e) => e.method === "session/prompt").length, 1);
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

  test("exact draft retries recover consumed receipts in memory and after restart", async (t) => {
    const f = fixture(t);
    const adapter = startAdapter(f);
    const draft = { DraftID: "first", Message: { PrismMessageID: "one", Text: "first message" } };
    adapter.openDraft(draft);
    const first = await adapter.startDraftWithMessage(draft);

    // The plain start wins the write. Joining it from a draft must bind that receipt too.
    const other = { DraftID: "second", Message: { PrismMessageID: "two", Text: "second message" } };
    adapter.openDraft(other);
    const [second, joined] = await Promise.all([
      adapter.startSessionWithMessage(other), adapter.startDraftWithMessage(other),
    ]);
    assert.deepEqual(joined, second);
    const store = createDedupeStore({ filePath: resolveConfig(f.env).dedupeFilePath });
    for (const req of [draft, other]) assert.equal(store.get(req.Message.PrismMessageID).draft_id, req.DraftID);
    adapter.openDraft({ DraftID: "another" });
    await assert.rejects(adapter.startDraftWithMessage({ ...draft, DraftID: "another" }), /already belongs to another draft/);
    const stale = { message: "draft_stale: draft not found or expired" };
    for (const instance of [adapter, startAdapter(f)]) {
      assert.deepEqual(await instance.startDraftWithMessage(draft), first);
      assert.deepEqual(await instance.startDraftWithMessage(other), second);
      await assert.rejects(instance.startDraftWithMessage({ ...draft, Message: other.Message }), stale);
      await assert.rejects(instance.startDraftWithMessage({ ...draft, DraftID: "unknown" }), stale);
      assert.throws(() => instance.controlDraft(draft), stale);
    }
    assert.equal(f.audit().filter((e) => e.method === "session/new").length, 2);
    assert.equal(f.audit().filter((e) => e.method === "session/prompt").length, 2);
  });

  test("aborting a history stream skips its queued ACP load", { timeout: timeoutMs }, async (t) => {
    const f = fixture(t);
    const acpClient = fixtureClient(f);
    const adapter = startAdapter(f, { acpClient });
    const { Session, Receipt } = await adapter.startSessionWithMessage({
      Message: { PrismMessageID: "held", Text: "approval during history" },
    });
    const queued = Promise.withResolvers();
    const load = acpClient.loadSession;
    t.mock.method(acpClient, "loadSession", (params) => {
      const pending = load(params);
      queued.resolve(params);
      return pending;
    });
    const controller = new AbortController();
    const reading = adapter.readHistoryStream(Session, { stream_id: "cancelled" }, controller.signal).next();
    const params = await queued.promise;
    await adapter.listSessions(); // The prompt still owns the session while the load is queued.
    assert.equal(adapter.readStatus(Session).status, "waiting_approval");
    controller.abort();
    assert.equal((await reading).done, true);
    await adapter.interrupt(Session, Receipt.NativeMessageID);
    await adapter.waitForRun(Session, Receipt.NativeMessageID);

    const events = await Array.fromAsync(adapter.readHistoryStream(Session, { stream_id: "next" }));
    assert.deepEqual(events.map((event) => event.type), ["turn", "end"]);
    assert.deepEqual(f.audit().filter((e) => e.method === "session/load").map((e) => e.sid), [Session.NativeSessionID]);
    assert.equal(params.signal, controller.signal);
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
}
