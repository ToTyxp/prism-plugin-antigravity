"use strict";

const fs = require("fs");
const path = require("path");
const { createHash } = require("crypto");
const { parseTranscriptFile, buildTurnsFromSteps, mapAcpReplayToTurns, normalizedPrompt } = require("./history_mapper");

function fileStamp(file) {
  try {
    const stat = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
    return stat ? [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":") : "missing";
  } catch (error) {
    return error.code;
  }
}

function watchFiles(files, interval, notify) {
  const directories = new Map();
  for (const file of files) {
    const dir = path.dirname(file);
    if (!directories.has(dir)) directories.set(dir, new Set());
    directories.get(dir).add(path.basename(file));
  }
  const handles = new Map();
  function watchDirectories() {
    for (const [dir, names] of directories) {
      if (handles.has(dir)) continue;
      try {
        const handle = fs.watch(dir, (event, name) => {
          if (!name || names.has(String(name))) notify();
        });
        handles.set(dir, handle);
        handle.on("error", () => handle.close());
        handle.on("close", () => {
          if (handles.get(dir) === handle) handles.delete(dir);
        });
      } catch {
        // The parent may not exist yet, or the filesystem may support only polling.
      }
    }
  }

  watchDirectories();
  const stamp = () => files.map(fileStamp).join("|");
  let previous = stamp();
  const timer = setInterval(() => {
    const current = stamp();
    if (current !== previous) {
      previous = current;
      watchDirectories();
      notify();
    }
  }, interval);
  return () => {
    clearInterval(timer);
    for (const handle of handles.values()) handle.close();
    handles.clear();
  };
}

function orderedFields(_key, value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]]));
}

function captureSnapshot(read, pending) {
  try {
    const snapshot = read();
    const previous = pending.at(-1);
    if (previous && previous.inode === snapshot.inode && previous.byteOffset <= snapshot.byteOffset) {
      pending[pending.length - 1] = snapshot;
    } else {
      pending.push(snapshot);
    }
  } catch (error) {
    // Deliver read failures through the iterator, outside the filesystem callback.
    pending.push({ error });
  }
}

function replayIdentity(turn) {
  const { turn_id, order_key } = turn;
  const published = turn.messages.find((message) => message.Type === "progress")?.Progress?.Steps;
  if (!published?.length) return { turn_id, order_key };

  // ACP can spread one planner row over several chunks. Bind its published
  // step IDs in order, then keep each binding on later edits to that native row.
  const key = (step) => step.CallID && step.CallID !== step.ID ? step.Kind + ":" + step.CallID : step.Kind;
  const available = new Map();
  const reserved = new Set();
  for (const step of published.toReversed()) {
    const kind = key(step);
    if (!available.has(kind)) available.set(kind, []);
    available.get(kind).push(step.ID);
    reserved.add(step.ID);
  }
  const bound = new Map();
  function bindSteps(steps) {
    for (const step of steps) {
      const nativeId = step.ID;
      if (!bound.has(nativeId)) {
        const publishedId = available.get(key(step))?.pop();
        bound.set(nativeId, publishedId ?? (reserved.has(nativeId) ? nativeId + ":transcript" : nativeId));
      }
      step.ID = bound.get(nativeId);
      if (step.CallID === nativeId) step.CallID = step.ID;
    }
  }
  return { turn_id, order_key, bindSteps };
}

function replayIdentities(replay) {
  const byPrompt = new Map();
  const identities = replay.map(replayIdentity);
  const replayIds = new Set();
  const orderKeys = new Set();
  for (let i = replay.length - 1; i >= 0; i--) {
    const turn = replay[i];
    const prompt = normalizedPrompt(turn.messages[0].Content);
    if (!byPrompt.has(prompt)) byPrompt.set(prompt, []);
    byPrompt.get(prompt).push(i);
    replayIds.add(turn.turn_id);
    orderKeys.add(turn.order_key);
  }
  const byNativeId = new Map();
  let next = 0;
  return (native, prompt) => {
    if (byNativeId.has(native.turn_id)) return byNativeId.get(native.turn_id);
    const matches = byPrompt.get(normalizedPrompt(prompt));
    while (matches?.length && matches.at(-1) < next) matches.pop();
    const i = matches?.pop();
    let identity;
    if (i != null) {
      identity = identities[i];
      next = i + 1;
    } else {
      // A replay event ordinal can coincide with an unrelated transcript step index.
      const turn_id = replayIds.has(native.turn_id) ? "transcript-" + native.turn_id : native.turn_id;
      const previous = identities[next - 1]?.order_key;
      let order_key = native.order_key;
      if (orderKeys.has(order_key) || (previous && order_key <= previous)) {
        order_key = (previous ?? identities.at(-1).order_key) + ":" + native.order_key;
      }
      identity = { turn_id, order_key };
    }
    byNativeId.set(native.turn_id, identity);
    return identity;
  };
}

function createTranscriptWatcher({ getTranscriptPath, getTranscriptFullPath, pollIntervalMs = 200 }) {
  const sessions = new Map();
  const streams = new Set();
  let closed = false;

  function notifyLiveUpdate(sessionId) {
    const session = sessions.get(sessionId);
    if (session) {
      for (const listener of session.listeners.values()) listener(sessionId);
    }
  }

  function watchSession(sessionId, listener) {
    if (closed) return () => {};
    let session = sessions.get(sessionId);
    if (!session) {
      const file = getTranscriptPath(sessionId);
      const fullPath = getTranscriptFullPath ? getTranscriptFullPath(sessionId)
        : path.join(path.dirname(file), "transcript_full.jsonl");
      const stopFiles = watchFiles([file, fullPath].filter(Boolean), pollIntervalMs, () => notifyLiveUpdate(sessionId));
      session = { file, fullPath, stopFiles, listeners: new Map() };
      sessions.set(sessionId, session);
    }
    const token = Symbol();
    session.listeners.set(token, listener);
    return () => {
      if (session.listeners.delete(token) && !session.listeners.size) {
        session.stopFiles();
        sessions.delete(sessionId);
      }
    };
  }

  function createHistoryStream({ sessionId, streamId, limit = 5, live = false, signal, getActiveRun, fallbackReplay }) {
    const count = Number(limit);
    const pageSize = Number.isNaN(count) ? 5 : Math.min(20, Math.max(1, Math.trunc(count)));
    let stopped = false;
    let unsubscribe;
    let wake;
    let interruptRead;
    let resolveIdentity;

    function stop() {
      if (stopped) return;
      stopped = true;
      unsubscribe?.();
      signal?.removeEventListener("abort", stop);
      streams.delete(stop);
      wake?.();
      interruptRead?.();
    }

    async function readWhileOpen(value) {
      if (typeof value?.then !== "function") return value;
      const cancellation = new Promise((resolve) => {
        interruptRead = resolve;
        if (stopped) resolve();
      });
      try {
        return await Promise.race([value, cancellation]);
      } finally {
        interruptRead = undefined;
      }
    }

    async function project(snapshot) {
      if (snapshot.byteOffset === 0) return [];
      const activeRun = await readWhileOpen(getActiveRun?.(sessionId));
      return stopped ? [] : buildTurnsFromSteps(snapshot.steps, { sessionId, activeRun, resolveIdentity });
    }

    function turnHash({ revision, ...content }) {
      // Pre-projected replay turns can have a different property order from disk projections.
      const json = JSON.stringify(content, resolveIdentity ? orderedFields : undefined);
      return createHash("sha256").update(json).digest("hex");
    }

    function turnEvent(turn, source, revision) {
      return {
        stream_id: streamId, type: "turn", source, operation: revision === 1 ? "append" : "replace",
        revision, turn: { ...turn, revision },
      };
    }

    async function* initialPage(highWatermark, seen) {
      // The snapshot's byteOffset is H. Its steps cover exactly the complete lines up to H.
      let turns;
      if (!highWatermark.exists && fallbackReplay) {
        const replay = await readWhileOpen(fallbackReplay()) ?? [];
        if (stopped) return;
        turns = replay[0]?.turn_id ? replay : mapAcpReplayToTurns(replay, { sessionId });
        if (live && turns.length) resolveIdentity = replayIdentities(turns);
      } else {
        turns = await project(highWatermark);
      }
      const first = Math.max(0, turns.length - pageSize);
      if (live) {
        for (const [i, turn] of turns.entries()) {
          seen.set(turn.turn_id, { hash: turnHash(turn), revision: i < first ? 0 : 1 });
        }
      }
      for (let i = turns.length - 1; i >= first; i--) {
        if (stopped) return;
        yield turnEvent(turns[i], "initial", 1);
      }
    }

    async function* events() {
      if (closed || stopped || signal?.aborted) return;
      let dirty = true;
      let capture;
      const pending = [];
      unsubscribe = watchSession(sessionId, () => {
        capture?.();
        dirty = true;
        wake?.();
      });
      streams.add(stop);
      signal?.addEventListener("abort", stop, { once: true });
      try {
        if (closed || signal?.aborted) return;
        const { file, fullPath } = sessions.get(sessionId);
        const read = () => parseTranscriptFile(file, { fullPath });
        const seen = new Map();
        if (live) capture = () => captureSnapshot(read, pending);
        yield* initialPage(read(), seen);
        if (stopped) return;
        if (!live) {
          stop();
          yield { stream_id: streamId, type: "end" };
          return;
        }
        yield { stream_id: streamId, type: "page_end" };
        capture = undefined;

        while (!stopped) {
          // Drain observed inodes in order before rescanning the current path.
          let snapshot = pending.shift();
          if (!snapshot) {
            if (!dirty) await new Promise((resolve) => { wake = resolve; });
            wake = undefined;
            if (stopped) return;
            dirty = false;
            snapshot = read();
          }
          if (snapshot.error) throw snapshot.error;
          if (!snapshot.exists) continue;
          for (const turn of await project(snapshot)) {
            if (stopped) return;
            const hash = turnHash(turn);
            const prior = seen.get(turn.turn_id);
            if (hash === prior?.hash) continue;
            const revision = (prior?.revision ?? 0) + 1;
            seen.set(turn.turn_id, { hash, revision });
            yield turnEvent(turn, "live", revision);
          }
        }
      } finally {
        stop();
      }
    }

    const iterator = events();
    return {
      [Symbol.asyncIterator]() { return this; },
      next() { return iterator.next(); },
      return(value) {
        stop();
        return iterator.return(value);
      },
    };
  }

  function close() {
    closed = true;
    for (const stop of streams) stop();
    for (const session of sessions.values()) {
      session.listeners.clear();
      session.stopFiles();
    }
    sessions.clear();
  }

  return { watchSession, notifyLiveUpdate, createHistoryStream, close };
}

module.exports = { createTranscriptWatcher };
