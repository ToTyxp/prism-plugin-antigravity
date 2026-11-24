"use strict";

const assert = require("node:assert/strict");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { parseBoolEnv, resolveConfig } = require("../src/config");

test("default ACP arguments and transcripts use the Antigravity app data directory", () => {
  const config = resolveConfig({}, { existsSync: () => false });
  const geminiDir = path.join(os.homedir(), ".gemini");
  const dataDir = path.join(geminiDir, "antigravity");
  const stateDir = path.join(os.tmpdir(), "prism-plugin-antigravity");

  assert.equal(config.homeDir, os.homedir());
  assert.equal(config.agyBin, "agy");
  assert.equal(config.geminiDirArg, ".gemini");
  assert.equal(config.geminiDir, geminiDir);
  assert.equal(config.appDataDir, "antigravity");
  assert.equal(config.dataDir, dataDir);
  assert.equal(config.brainDir, path.join(dataDir, "brain"));
  assert.equal(config.stateDir, stateDir);
  assert.equal(config.dedupeFilePath, path.join(stateDir, "message-dedupe.json"));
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
    }, { existsSync: () => false });
    assert.equal(config.requestTimeoutMs, 30000);
    assert.equal(config.visibilityTimeoutMs, 12000);
  }
});

test("both transcript paths reject empty IDs and path traversal", () => {
  const config = resolveConfig({}, { existsSync: () => false });
  for (const id of [undefined, null, 7, "", "  ", "../escape", "/abs", "a/b", "a\\b", "a..b"]) {
    assert.throws(() => config.transcriptPath(id), /sessionId/);
    assert.throws(() => config.transcriptFullPath(id), /sessionId/);
  }
});
