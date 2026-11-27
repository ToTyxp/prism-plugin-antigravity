"use strict";

const { randomUUID } = require("node:crypto");
const { readFile } = require("node:fs/promises");
const { createConnection } = require("node:net");
const { SIDECAR_SENDER_ID } = require("./contracts");

const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

function createSidecarBridge({ socketPath, tokenPath, timeoutMs = 5000, connect = createConnection }) {
  async function request(method, params = {}) {
    let signal;
    try {
      signal = AbortSignal.timeout(timeoutMs);
      const token = (await readFile(tokenPath, { encoding: "utf8", signal })).trim();
      if (!token) return { ok: false, code: "missing_token", error: "Antigravity Sidecar token is empty" };

      const id = randomUUID();
      return await new Promise((resolve, reject) => {
        const socket = connect({ path: socketPath, signal });
        function finish(error, response) {
          socket.destroy();
          if (error) reject(error);
          else resolve(response);
        }
        socket.on("error", finish);
        socket.on("end", () => finish(new Error("Antigravity Sidecar closed before replying")));
        socket.on("connect", () => socket.write(JSON.stringify({ id, token, method, params }) + "\n"));
        socket.setEncoding("utf8");
        let buffer = "";
        socket.on("data", (chunk) => {
          buffer += chunk;
          if (Buffer.byteLength(buffer) > MAX_RESPONSE_BYTES) return finish(new Error("Antigravity Sidecar response is too large"));
          const end = buffer.indexOf("\n");
          if (end < 0) return;
          try {
            const response = JSON.parse(buffer.slice(0, end));
            if (response?.id !== id || typeof response.ok !== "boolean") throw new Error("Invalid Antigravity Sidecar response");
            finish(null, response);
          } catch (error) {
            finish(error);
          }
        });
      });
    } catch (error) {
      return signal?.aborted
        ? { ok: false, code: "timeout", error: "Antigravity Sidecar request timed out" }
        : { ok: false, code: error.code || "sidecar_unavailable", error: error.message };
    }
  }

  function fallback({ code, error }) {
    return { delivered: false, fallbackToAcp: true, code, reason: error };
  }

  return {
    async probe() {
      const result = await request("health");
      return result.ok
        ? {
            available: true,
            projectId: result.project_id,
            ...(result.workspace_cwd ? { workspaceCwd: result.workspace_cwd } : {}),
            senderId: result.sender_id,
            pid: result.pid,
          }
        : { available: false, reason: result.error };
    },
    async sendMessage({ sessionId, text, title = "Prism" }) {
      const result = await request("send_message", { conversation_id: sessionId, text, title });
      return result.ok ? {
        delivered: true, response: result.response, senderId: result.sender_id ?? SIDECAR_SENDER_ID,
      } : fallback(result);
    },
    async newConversation({ text, title, model }) {
      const result = await request("new_conversation", { text, title, model });
      return result.ok
        ? { delivered: true, sessionId: result.conversation_id, raw: result.raw }
        : fallback(result);
    },
  };
}

module.exports = { createSidecarBridge };
