"use strict";

/**
 * Shared immutable constants and JSDoc wire contracts for prism-plugin-antigravity.
 * All modules program against these contracts so parallel slices stay aligned.
 */

const PLUGIN_ID = "antigravity";
const DISPLAY_NAME = "Antigravity";
const PLUGIN_VERSION = "0.1.0";
const PROTOCOL_VERSION = "4";
const INTEGRATION_MODE = "protocol-native";
const VISIBILITY_SURFACE = "antigravity-acp";
const SIDECAR_PLUGIN_ID = "prism-antigravity-bridge";
const SIDECAR_SENDER_ID = "prism-antigravity-bridge/bridge";
const DEFAULT_APP_DATA_DIR = "antigravity";
const DEFAULT_GEMINI_DIR_NAME = ".gemini";

/**
 * Canonical capabilities matching pluginbridge-plugin.yaml 1:1.
 */
function buildCapability({ available, unavailableReason = "" }) {
  return {
    PluginID: PLUGIN_ID,
    Available: Boolean(available),
    NativeVisibleInput: true,
    NativeVisibleOutput: true,
    CanAttachSession: true,
    CanStartSessionWithMessage: true,
    CanOpenDraft: true,
    CanListSessions: true,
    CanReadHistory: true,
    CanInterrupt: true,
    CanApproval: true,
    CanForwardSync: true,
    CanReverseSync: true,
    CanPluginWideWatch: true,
    CanWaitRun: true,
    CanReadStatus: true,
    CanControlSession: false,
    CanOpenManagedTerminal: false,
    IntegrationMode: INTEGRATION_MODE,
    VisibilitySurface: VISIBILITY_SURFACE,
    UnavailableReason: available ? "" : String(unavailableReason || "Antigravity ACP runtime unavailable"),
  };
}

/**
 * Map an ACP permission option kind to Prism approval action visual style.
 * @param {string} kind - ACP option kind (e.g. allow_once, allow_always, reject_once, reject_always)
 * @returns {"primary"|"danger"|"secondary"}
 */
function approvalActionStyle(kind) {
  const normalized = String(kind || "").toLowerCase();
  if (normalized.includes("allow")) return "primary";
  if (normalized.includes("reject") || normalized.includes("deny") || normalized.includes("cancel")) return "danger";
  return "secondary";
}

function nowISO() {
  return new Date().toISOString();
}

function formatDurationZh(ms) {
  const safeMs = Math.max(0, Number(ms) || 0);
  const totalSec = Math.max(1, Math.round(safeMs / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins > 0) return `已处理 ${mins}m ${secs}s`;
  return `已处理 ${secs}s`;
}

module.exports = {
  PLUGIN_ID,
  DISPLAY_NAME,
  PLUGIN_VERSION,
  PROTOCOL_VERSION,
  INTEGRATION_MODE,
  VISIBILITY_SURFACE,
  SIDECAR_PLUGIN_ID,
  SIDECAR_SENDER_ID,
  DEFAULT_APP_DATA_DIR,
  DEFAULT_GEMINI_DIR_NAME,
  buildCapability,
  approvalActionStyle,
  nowISO,
  formatDurationZh,
};
