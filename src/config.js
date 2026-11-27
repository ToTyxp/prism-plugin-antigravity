"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DEFAULT_APP_DATA_DIR, DEFAULT_GEMINI_DIR_NAME } = require("./contracts");

function parseBoolEnv(value) {
  return typeof value === "string" && ["1", "true", "yes", "on"].includes(value.trim().toLowerCase());
}

function positiveInteger(value, fallback) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : fallback;
}

function resolveConfig(env = process.env, options = {}) {
  const homeDir = options.homeDir || os.homedir();
  const existsSync = options.existsSync || fs.existsSync;
  const localBin = path.join(homeDir, ".local", "bin", "agy");
  const agyBin = env.PRISM_ANTIGRAVITY_BIN?.trim() || (existsSync(localBin) ? localBin : "agy");

  const geminiDirArg = env.PRISM_ANTIGRAVITY_GEMINI_DIR?.trim() || DEFAULT_GEMINI_DIR_NAME;
  const geminiDir = path.isAbsolute(geminiDirArg) ? geminiDirArg : path.join(homeDir, geminiDirArg);
  const appDataDir = env.PRISM_ANTIGRAVITY_APP_DATA_DIR?.trim() || DEFAULT_APP_DATA_DIR;
  const dataDir = path.join(geminiDir, appDataDir);
  const brainDir = path.join(dataDir, "brain");
  const stateDir = env.PRISM_ANTIGRAVITY_STATE_DIR?.trim() || (typeof process.getuid === "function"
    ? path.join(os.tmpdir(), `prism-plugin-antigravity-${process.getuid()}`)
    : path.join(homeDir, ".prism-plugin-antigravity"));
  const skipPermissions = parseBoolEnv(env.PRISM_ANTIGRAVITY_SKIP_PERMISSIONS);
  const sandbox = parseBoolEnv(env.PRISM_ANTIGRAVITY_SANDBOX);

  function transcriptFile(sessionId, filename) {
    if (typeof sessionId !== "string" || !sessionId.trim() || /[/\\]|\.\./.test(sessionId)) {
      throw new TypeError("Invalid sessionId for transcript path");
    }
    return path.join(brainDir, sessionId, ".system_generated", "logs", filename);
  }

  return {
    homeDir,
    agyBin,
    geminiDirArg,
    geminiDir,
    appDataDir,
    dataDir,
    brainDir,
    conversationsDir: path.join(dataDir, "conversations"),
    stateDir,
    dedupeFilePath: path.join(stateDir, "message-dedupe.json"),
    sidecarSocketPath: env.PRISM_ANTIGRAVITY_SIDECAR_SOCKET?.trim() || path.join(stateDir, "antigravity-sidecar.sock"),
    sidecarTokenPath: env.PRISM_ANTIGRAVITY_SIDECAR_TOKEN_FILE?.trim() || path.join(stateDir, "antigravity-sidecar.token"),
    sidecarTimeoutMs: positiveInteger(env.PRISM_ANTIGRAVITY_SIDECAR_TIMEOUT_MS, 5000),
    directoryWatchDebounceMs: positiveInteger(env.PRISM_ANTIGRAVITY_DIR_DEBOUNCE_MS, 500),
    directoryPollIntervalMs: positiveInteger(env.PRISM_ANTIGRAVITY_DIR_POLL_MS, 15000),
    defaultCwd: env.PRISM_ANTIGRAVITY_DEFAULT_CWD?.trim() || homeDir,
    skipPermissions,
    sandbox,
    requestTimeoutMs: positiveInteger(env.PRISM_ANTIGRAVITY_REQUEST_TIMEOUT_MS, 30000),
    visibilityTimeoutMs: positiveInteger(env.PRISM_ANTIGRAVITY_VISIBILITY_TIMEOUT_MS, 12000),
    buildAcpArgs() {
      const args = ["acp", "--stdio", "--gemini-dir", geminiDirArg, "--app-data-dir", appDataDir];
      if (skipPermissions) args.push("--dangerously-skip-permissions");
      if (sandbox) args.push("--sandbox");
      return args;
    },
    transcriptPath: (sessionId) => transcriptFile(sessionId, "transcript.jsonl"),
    transcriptFullPath: (sessionId) => transcriptFile(sessionId, "transcript_full.jsonl"),
  };
}

module.exports = { resolveConfig, parseBoolEnv };
