"use strict";

const assert = require("node:assert/strict");
const { once } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { Worker } = require("node:worker_threads");
const { parseBoolEnv, resolveConfig } = require("../src/config");
const { createDedupeStore } = require("../src/dedupe_store");

test("default ACP arguments and transcripts use the Antigravity app data directory", () => {
  const config = resolveConfig({}, { existsSync: () => false });
  const geminiDir = path.join(os.homedir(), ".gemini");
  const dataDir = path.join(geminiDir, "antigravity");
  const stateDir = typeof process.getuid === "function"
    ? path.join(os.tmpdir(), `prism-plugin-antigravity-${process.getuid()}`)
    : path.join(os.homedir(), ".prism-plugin-antigravity");

  assert.equal(config.homeDir, os.homedir());
  assert.equal(config.agyBin, "agy");
  assert.equal(config.geminiDirArg, ".gemini");
  assert.equal(config.geminiDir, geminiDir);
  assert.equal(config.appDataDir, "antigravity");
  assert.equal(config.dataDir, dataDir);
  assert.equal(config.brainDir, path.join(dataDir, "brain"));
  assert.equal(config.conversationsDir, path.join(dataDir, "conversations"));
  assert.equal(config.stateDir, stateDir);
  assert.equal(config.dedupeFilePath, path.join(stateDir, "message-dedupe.json"));
  assert.equal(config.sidecarSocketPath, path.join(stateDir, "antigravity-sidecar.sock"));
  assert.equal(config.sidecarTokenPath, path.join(stateDir, "antigravity-sidecar.token"));
  assert.equal(config.sidecarTimeoutMs, 5000);
  assert.equal(config.directoryWatchDebounceMs, 500);
  assert.equal(config.directoryPollIntervalMs, 15000);
  assert.equal(config.defaultCwd, config.homeDir);
  assert.equal(config.requestTimeoutMs, 30000);
  assert.equal(config.visibilityTimeoutMs, 12000);
  assert.equal(config.skipPermissions, false);
  assert.equal(config.sandbox, false);
  assert.deepEqual(config.buildAcpArgs(), ["acp", "--stdio", "--gemini-dir", ".gemini", "--app-data-dir", "antigravity"]);
  assert.equal(config.transcriptPath("s1"), path.join(dataDir, "brain", "s1", ".system_generated", "logs", "transcript.jsonl"));
});

test("relative Gemini directory and custom app data directory drive ACP and both transcript paths", () => {
  const homeDir = path.join(os.tmpdir(), "test-home");
  const stateDir = path.join(homeDir, "state");
  const cwd = path.join(homeDir, "project");
  const config = resolveConfig({
    PRISM_ANTIGRAVITY_BIN: " custom-agy ",
    PRISM_ANTIGRAVITY_GEMINI_DIR: " profile ",
    PRISM_ANTIGRAVITY_APP_DATA_DIR: " desktop ",
    PRISM_ANTIGRAVITY_STATE_DIR: " " + stateDir + " ",
    PRISM_ANTIGRAVITY_DEFAULT_CWD: " " + cwd + " ",
    PRISM_ANTIGRAVITY_REQUEST_TIMEOUT_MS: " 800 ",
    PRISM_ANTIGRAVITY_VISIBILITY_TIMEOUT_MS: "400",
    PRISM_ANTIGRAVITY_SIDECAR_SOCKET: " " + path.join(stateDir, "custom.sock") + " ",
    PRISM_ANTIGRAVITY_SIDECAR_TOKEN_FILE: " " + path.join(stateDir, "custom.token") + " ",
    PRISM_ANTIGRAVITY_SIDECAR_TIMEOUT_MS: " 500 ",
    PRISM_ANTIGRAVITY_DIR_DEBOUNCE_MS: "75",
    PRISM_ANTIGRAVITY_DIR_POLL_MS: "2000",
    PRISM_ANTIGRAVITY_SKIP_PERMISSIONS: "1",
    PRISM_ANTIGRAVITY_SANDBOX: "On",
  }, { homeDir, existsSync: () => assert.fail("An explicit agy binary takes precedence") });

  assert.equal(config.agyBin, "custom-agy");
  assert.equal(config.geminiDirArg, "profile");
  assert.equal(config.geminiDir, path.join(homeDir, "profile"));
  assert.equal(config.appDataDir, "desktop");
  assert.equal(config.dataDir, path.join(homeDir, "profile", "desktop"));
  assert.equal(config.brainDir, path.join(config.dataDir, "brain"));
  assert.equal(config.stateDir, stateDir);
  assert.equal(config.dedupeFilePath, path.join(stateDir, "message-dedupe.json"));
  assert.equal(config.defaultCwd, cwd);
  assert.equal(config.requestTimeoutMs, 800);
  assert.equal(config.visibilityTimeoutMs, 400);
  assert.equal(config.sidecarSocketPath, path.join(stateDir, "custom.sock"));
  assert.equal(config.sidecarTokenPath, path.join(stateDir, "custom.token"));
  assert.equal(config.sidecarTimeoutMs, 500);
  assert.equal(config.directoryWatchDebounceMs, 75);
  assert.equal(config.directoryPollIntervalMs, 2000);
  assert.deepEqual(config.buildAcpArgs(), [
    "acp", "--stdio", "--gemini-dir", "profile", "--app-data-dir", "desktop", "--dangerously-skip-permissions", "--sandbox",
  ]);
  const logs = path.join(config.brainDir, "chat-1", ".system_generated", "logs");
  assert.equal(config.transcriptPath("chat-1"), path.join(logs, "transcript.jsonl"));
  assert.equal(config.transcriptFullPath("chat-1"), path.join(logs, "transcript_full.jsonl"));
});

test("an absolute Gemini directory is used directly and a blank binary setting probes the local agy", () => {
  const homeDir = path.join(os.tmpdir(), "test-home");
  const geminiDir = path.join(os.tmpdir(), "test-gemini");
  const localBin = path.join(homeDir, ".local", "bin", "agy");
  const config = resolveConfig({
    PRISM_ANTIGRAVITY_BIN: "  ",
    PRISM_ANTIGRAVITY_GEMINI_DIR: geminiDir,
    PRISM_ANTIGRAVITY_APP_DATA_DIR: " ",
  }, { homeDir, existsSync: (candidate) => candidate === localBin });
  assert.equal(config.agyBin, localBin);
  assert.equal(config.geminiDir, geminiDir);
  assert.equal(config.brainDir, path.join(geminiDir, "antigravity", "brain"));
  assert.deepEqual(config.buildAcpArgs(), ["acp", "--stdio", "--gemini-dir", geminiDir, "--app-data-dir", "antigravity"]);
});

test("permission skipping and sandboxing can each be enabled independently", () => {
  for (const value of ["1", "TRUE", " yes ", "On"]) assert.equal(parseBoolEnv(value), true);
  for (const value of [undefined, "", "0", "false", "no", "off", "other"]) assert.equal(parseBoolEnv(value), false);
  const options = { existsSync: () => false };
  const baseArgs = resolveConfig({}, options).buildAcpArgs();
  const skip = resolveConfig({ PRISM_ANTIGRAVITY_SKIP_PERMISSIONS: "1" }, options);
  assert.equal(skip.skipPermissions, true);
  assert.deepEqual(skip.buildAcpArgs(), [...baseArgs, "--dangerously-skip-permissions"]);
  const sandbox = resolveConfig({ PRISM_ANTIGRAVITY_SANDBOX: "yes" }, options);
  assert.equal(sandbox.sandbox, true);
  assert.deepEqual(sandbox.buildAcpArgs(), [...baseArgs, "--sandbox"]);
});

test("invalid timeouts fall back to their defaults", () => {
  for (const value of ["", "0", "-1", "1.5", "30ms", "Infinity"]) {
    const config = resolveConfig({
      PRISM_ANTIGRAVITY_REQUEST_TIMEOUT_MS: value,
      PRISM_ANTIGRAVITY_VISIBILITY_TIMEOUT_MS: value,
      PRISM_ANTIGRAVITY_SIDECAR_TIMEOUT_MS: value,
      PRISM_ANTIGRAVITY_DIR_DEBOUNCE_MS: value,
      PRISM_ANTIGRAVITY_DIR_POLL_MS: value,
    }, { existsSync: () => false });
    assert.equal(config.requestTimeoutMs, 30000);
    assert.equal(config.visibilityTimeoutMs, 12000);
    assert.equal(config.sidecarTimeoutMs, 5000);
    assert.equal(config.directoryWatchDebounceMs, 500);
    assert.equal(config.directoryPollIntervalMs, 15000);
  }
});

test("both transcript paths reject empty IDs and path traversal", () => {
  const config = resolveConfig({}, { existsSync: () => false });
  for (const id of [undefined, null, 7, "", "  ", "../escape", "/abs", "a/b", "a\\b", "a..b"]) {
    assert.throws(() => config.transcriptPath(id), /sessionId/);
    assert.throws(() => config.transcriptFullPath(id), /sessionId/);
  }
});

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prism-dedupe-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function tempDedupeFile(t) {
  return path.join(tempDir(t), "state", "message-dedupe.json");
}

test("new default and existing custom state directories keep receipts private under umask 022", {
  skip: process.platform === "win32",
}, (t) => {
  const root = tempDir(t);
  t.mock.method(os, "tmpdir", () => root);
  const oldMask = process.umask(0o022);
  try {
    const existing = path.join(root, "custom");
    fs.mkdirSync(existing, { mode: 0o755 });
    for (const env of [{}, { PRISM_ANTIGRAVITY_STATE_DIR: existing }]) {
      const config = resolveConfig(env, { homeDir: root, existsSync: () => false });
      const store = createDedupeStore({ filePath: config.dedupeFilePath });
      store.set("private", { session_id: "s1" });
      assert.equal(fs.statSync(config.stateDir).mode & 0o777, 0o700);
      assert.equal(fs.statSync(config.dedupeFilePath).mode & 0o777, 0o600);
    }
  } finally {
    process.umask(oldMask);
  }
});

test("dedupe records survive reopening and have independent nested data", (t) => {
  const filePath = tempDedupeFile(t);
  const store = createDedupeStore({ filePath });
  assert.equal(store.size(), 0);
  assert.equal(store.has("toString"), false);
  assert.equal(store.get("missing"), null);

  const record = { session_id: "s1", result: { accepted: true } };
  store.set("__proto__", record);
  const saved = store.get("__proto__");
  assert.equal(new Date(saved.created_at).toISOString(), saved.created_at);
  const expected = { session_id: "s1", result: { accepted: true }, created_at: saved.created_at };
  record.result.accepted = false;
  saved.result.accepted = false;
  assert.deepEqual(store.get("__proto__"), expected);

  const reopened = createDedupeStore({ filePath });
  assert.equal(reopened.size(), 1);
  assert.equal(reopened.has("__proto__"), true);
  assert.deepEqual(reopened.get("__proto__"), expected);
});

test("overlapping stores preserve both receipts on disk and can read each other's writes", (t) => {
  const filePath = tempDedupeFile(t);
  const a = createDedupeStore({ filePath });
  const b = createDedupeStore({ filePath });
  const first = { session_id: "s1", created_at: "2025-01-01T00:00:00Z" };
  const second = { session_id: "s2", created_at: "2025-01-02T00:00:00Z" };
  a.set("a", first);
  b.set("b", second);

  const reopened = createDedupeStore({ filePath });
  assert.deepEqual(reopened.get("a"), first);
  assert.deepEqual(reopened.get("b"), second);
  assert.equal(a.has("b"), true);
  assert.deepEqual(a.get("b"), second);
  assert.deepEqual(b.get("a"), first);
});

test("a partial status update preserves the latest receipt fields and original creation time", (t) => {
  const filePath = tempDedupeFile(t);
  const a = createDedupeStore({ filePath });
  const b = createDedupeStore({ filePath });
  const original = {
    created_at: "2025-01-01T00:00:00Z",
    session_id: "s1",
    Receipt: { Accepted: true, NativeMessageID: "native-a" },
  };
  a.set("a", original);
  b.set("a", { Receipt: { Detail: "submitted" } });
  a.set("a", { Receipt: { Accepted: false }, status: "rejected" });

  const expected = {
    ...original,
    Receipt: { ...original.Receipt, Detail: "submitted", Accepted: false },
    status: "rejected",
  };
  assert.deepEqual(b.get("a"), expected);
  assert.deepEqual(createDedupeStore({ filePath }).get("a"), expected);
});

test("overlapping stores evict and clear the latest receipts without restoring old entries", (t) => {
  const filePath = tempDedupeFile(t);
  const a = createDedupeStore({ filePath, maxEntries: 2 });
  const b = createDedupeStore({ filePath, maxEntries: 2 });
  a.set("old", { created_at: "2025-01-01T00:00:00Z" });
  b.set("new", { created_at: "2025-01-03T00:00:00Z" });
  a.set("middle", { created_at: "2025-01-02T00:00:00Z" });
  assert.equal(b.has("old"), false);
  assert.equal(b.size(), 2);
  assert.equal(b.has("middle"), true);
  assert.equal(b.has("new"), true);

  b.clear();
  assert.equal(a.get("middle"), null);
  a.set("after-clear", {});
  assert.equal(b.size(), 1);
  assert.equal(b.has("after-clear"), true);
  assert.equal(createDedupeStore({ filePath }).has("new"), false);
});

test("concurrent writers recover an abandoned lock and persist every receipt", async (t) => {
  const filePath = tempDedupeFile(t);
  const store = createDedupeStore({ filePath });
  const lockPath = `${filePath}.lock`;
  fs.mkdirSync(path.dirname(filePath), { mode: 0o700 });
  fs.writeFileSync(lockPath, "", { mode: 0o600 });
  const abandoned = new Date(Date.now() - 6000);
  fs.utimesSync(lockPath, abandoned, abandoned);

  const count = 16;
  const worker = new Worker(`
    const { parentPort, workerData } = require("node:worker_threads");
    const { createDedupeStore } = require(workerData.storeModule);
    const store = createDedupeStore({ filePath: workerData.filePath });
    parentPort.once("message", () => {
      for (let i = 0; i < workerData.count; i++) store.set("worker-" + i, { index: i });
    });
    parentPort.postMessage("ready");
  `, { eval: true, workerData: { filePath, count, storeModule: require.resolve("../src/dedupe_store") } });
  t.after(() => worker.terminate());
  await once(worker, "message");
  const exited = once(worker, "exit");
  worker.postMessage("start");
  for (let i = 0; i < count; i++) store.set("main-" + i, { index: i });
  assert.deepEqual(await exited, [0]);

  const reopened = createDedupeStore({ filePath });
  assert.equal(reopened.size(), 2 * count);
  for (let i = 0; i < count; i++) {
    assert.equal(reopened.get("main-" + i).index, i);
    assert.equal(reopened.get("worker-" + i).index, i);
  }
  assert.deepEqual(fs.readdirSync(path.dirname(filePath)), [path.basename(filePath)]);
});

test("a resumed writer leaves a replacement lock and its owner's receipts intact", (t) => {
  const filePath = tempDedupeFile(t);
  const store = createDedupeStore({ filePath });
  store.set("prior", { session_id: "s1" });
  const lockPath = `${filePath}.lock`;
  const writeFile = fs.writeFileSync;
  t.mock.method(fs, "writeFileSync", (target, data, options) => {
    if (typeof target === "number") {
      // The writer paused before publishing its PID. A peer recovered the empty lock.
      fs.unlinkSync(lockPath);
      writeFile(lockPath, String(process.pid), { flag: "wx", mode: 0o600 });
      const old = new Date(Date.now() - 6000);
      fs.utimesSync(lockPath, old, old);
    }
    return writeFile(target, data, options);
  });

  assert.throws(() => store.clear(), { code: "ETIMEDOUT" });
  assert.equal(fs.readFileSync(lockPath, "utf8"), String(process.pid));
  assert.equal(createDedupeStore({ filePath }).get("prior").session_id, "s1");
});

test("dedupe rejects empty and non-string message IDs", (t) => {
  const store = createDedupeStore({ filePath: tempDedupeFile(t) });
  for (const id of [undefined, null, 7, "", "  "]) {
    assert.throws(() => store.set(id, {}), /prismMessageId/);
  }
  assert.equal(store.size(), 0);
});

test("dedupe evicts the oldest creation time and persists the bounded map", (t) => {
  const filePath = tempDedupeFile(t);
  const store = createDedupeStore({ filePath, maxEntries: 2 });
  store.set("middle", { created_at: "2025-01-02T00:00:00Z" });
  store.set("oldest", { created_at: "2025-01-01T00:00:00Z" });
  const newest = { created_at: "2025-01-03T00:00:00Z" };
  store.set("newest", newest);
  assert.equal(store.size(), 2);
  assert.equal(store.has("oldest"), false);
  assert.equal(store.has("middle"), true);
  assert.deepEqual(store.get("newest"), newest);
  assert.equal(createDedupeStore({ filePath }).has("oldest"), false);

  const smaller = createDedupeStore({ filePath, maxEntries: 1 });
  assert.equal(smaller.size(), 1);
  assert.deepEqual(smaller.get("newest"), newest);
  assert.equal(createDedupeStore({ filePath }).size(), 1);
});

test("a corrupt dedupe file recovers on set and clear persists across restarts", (t) => {
  const filePath = tempDedupeFile(t);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, '{"incomplete":');
  const store = createDedupeStore({ filePath });
  assert.equal(store.size(), 0);
  store.set("fresh", { session_id: "s2" });
  const reopened = createDedupeStore({ filePath });
  assert.deepEqual(reopened.get("fresh"), store.get("fresh"));
  reopened.clear();
  assert.equal(reopened.size(), 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(filePath, "utf8")), {});
  assert.equal(createDedupeStore({ filePath }).get("fresh"), null);
});

test("a malformed entry cannot mark a message as seen or discard a valid neighbor", (t) => {
  const filePath = tempDedupeFile(t);
  const valid = { session_id: "s1", created_at: "2025-01-01T00:00:00Z" };
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify({ valid, damaged: null }));
  const store = createDedupeStore({ filePath });
  assert.equal(store.has("damaged"), false);
  assert.deepEqual(store.get("valid"), valid);
});

test("a failed atomic rename preserves the previous record on disk and in memory", (t) => {
  const filePath = tempDedupeFile(t);
  const store = createDedupeStore({ filePath, maxEntries: 1 });
  const prior = { created_at: "2025-01-01T00:00:00Z" };
  const pending = { created_at: "2025-01-02T00:00:00Z" };
  store.set("prior", prior);

  const failure = new Error("Simulated rename failure");
  const rename = t.mock.method(fs, "renameSync", (source, destination) => {
    assert.equal(destination, filePath);
    const prefix = `${filePath}.${process.pid}.`;
    assert.ok(source.startsWith(prefix));
    assert.match(source.slice(prefix.length), /^[\da-f-]{36}\.tmp$/);
    assert.deepEqual(JSON.parse(fs.readFileSync(source, "utf8")), { pending });
    assert.deepEqual(JSON.parse(fs.readFileSync(filePath, "utf8")), { prior });
    throw failure;
  });
  assert.throws(() => store.set("pending", pending), (error) => error === failure);
  assert.deepEqual(fs.readdirSync(path.dirname(filePath)), [path.basename(filePath)]);
  assert.deepEqual(createDedupeStore({ filePath }).get("prior"), prior);
  assert.deepEqual(store.get("prior"), prior);
  assert.equal(store.has("pending"), false);

  rename.mock.restore();
  store.set("pending", pending);
  assert.deepEqual(createDedupeStore({ filePath }).get("pending"), pending);
});
