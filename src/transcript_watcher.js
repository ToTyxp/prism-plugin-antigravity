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

function directoryIdentity(dir) {
  try {
    const stat = fs.statSync(dir, { bigint: true, throwIfNoEntry: false });
    return stat?.isDirectory() ? `${stat.dev}:${stat.ino}` : undefined;
  } catch {
    return undefined;
  }
}

function directoryStamp(dir, names) {
  try {
    const entries = names ? [...names] : fs.readdirSync(dir).sort();
    return JSON.stringify([directoryIdentity(dir), entries.map((name) => [name, fileStamp(path.join(dir, name))])]);
  } catch (error) {
    return error.code;
  }
}

function watchPaths(directories, interval, notify) {
  const watches = [...directories].map(([dir, names]) => ({ dir, names, stamp: directoryStamp(dir, names) }));
  let stopped = false;
  function attach(watch) {
    const { dir, names } = watch;
    const identity = directoryIdentity(dir);
    if (watch.handle && watch.identity !== identity) {
      const old = watch.handle;
      watch.handle = undefined;
      old.close();
    }
    if (identity && !watch.handle) {
      try {
        const handle = fs.watch(dir, (event, name) => {
          if (!stopped && watch.handle === handle && (!names || !name || names.has(String(name)))) notify(dir);
        });
        watch.handle = handle;
        watch.identity = identity;
        handle.on("error", () => handle.close());
        handle.on("close", () => {
          if (watch.handle === handle) watch.handle = undefined;
        });
      } catch {
        // Polling also covers filesystems that cannot supply watch handles.
      }
    }
  }

  for (const watch of watches) attach(watch);
  const timer = setInterval(() => {
    for (const watch of watches) {
      attach(watch);
      const stamp = directoryStamp(watch.dir, watch.names);
      if (stamp !== watch.stamp) {
        watch.stamp = stamp;
        notify(watch.dir);
        if (stopped) break;
      }
    }
  }, interval);
  return () => {
    stopped = true;
    clearInterval(timer);
    for (const watch of watches) watch.handle?.close();
  };
}

function watchFiles(files, interval, notify) {
  const directories = new Map();
  for (const file of files) {
    const dir = path.dirname(file);
    if (!directories.has(dir)) directories.set(dir, new Set());
    directories.get(dir).add(path.basename(file));
  }
  return watchPaths(directories, interval, notify);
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
    const present = new Set(steps.map((step) => step.ID));
    for (const step of steps) {
      const nativeId = step.ID;
      if (!bound.has(nativeId)) {
        const candidates = available.get(key(step));
        const index = candidates?.findLastIndex((id) => id === nativeId || !present.has(id)) ?? -1;
        const publishedId = index === -1 ? undefined : candidates.splice(index, 1)[0];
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

function liveProjector(sessionId, allowedSidecarSenders) {
  const previews = new Map();
  const awaitingDisk = new Set();
  const handedOff = new Map();
  const previewIds = new Set();
  const publishedOrder = new Map();
  let previewSequence = 0;
  let resolveReplay;

  function remember(turns) {
    for (const turn of turns) {
      publishedOrder.set(turn.turn_id, turn.order_key);
    }
  }

  function useReplay(turns) {
    if (turns.length) resolveReplay = replayIdentities(turns);
    remember(turns);
  }

  function canBind(run, anchor) {
    return run && (run.promptText || run.turn_id || run.turnId || (run.startedAt &&
      (anchor.created_at || anchor.timestamp || anchor.started_at)));
  }

  function project(snapshot, run, synthesize) {
    const runSession = run?.sessionId ?? run?.session_id;
    if (runSession != null && runSession !== sessionId) run = null;
    if (run && run.status == null) run = { ...run, status: "running" };
    const runId = run?.turn_id ?? run?.turnId ?? run?.runId;
    const key = run && (runId ?? createHash("sha256").update(JSON.stringify([run.startedAt, normalizedPrompt(run.promptText)]))
      .digest("hex").slice(0, 16));
    let live = previews.get(key);
    if (live && !live.finished) {
      const previous = live.run;
      run = { ...previous, ...run, promptText: run.promptText || previous.promptText,
        preview: run.preview || run.currentVisibleText || previous.preview,
        steps: run.steps?.length ? run.steps : previous.steps };
      live.run = run;
    }

    let matched = false;
    let precedingPreviewOrder;
    function resolveIdentity(native, prompt, { anchor, isLatestTurn, hasTerminalReply, matchRun }) {
      const signature = JSON.stringify([native.turn_id, anchor.created_at ?? anchor.timestamp ?? anchor.started_at, normalizedPrompt(prompt)]);
      let record = handedOff.get(signature);
      if (!record) {
        for (const preview of awaitingDisk) {
          if (!canBind(preview.run, anchor) || !matchRun(preview.run, preview.identity.turn_id)) continue;
          record = preview;
          preview.bound = true;
          awaitingDisk.delete(preview);
          handedOff.set(signature, preview);
          break;
        }
      }
      if (record) {
        precedingPreviewOrder = record.identity.order_key;
        const current = record === live;
        if (current) matched = true;
        const activeRun = current ? run : (!record.finished && !hasTerminalReply ? record.run : undefined);
        if (!current && (!isLatestTurn || hasTerminalReply) && !record.finished) {
          record.finished = true;
          const { runId, turn_id, turnId, sessionId, startedAt, promptText } = record.run;
          record.run = { runId, turn_id, turnId, sessionId, startedAt, promptText };
        }
        return { ...record.identity, activeRun };
      }

      let identity = resolveReplay?.(native, prompt) ?? native;
      let { turn_id, order_key } = identity;
      while (previewIds.has(turn_id)) turn_id = `transcript-${turn_id}`;
      if (precedingPreviewOrder) order_key = `${precedingPreviewOrder}:d${order_key}`;
      order_key = publishedOrder.get(turn_id) ?? order_key;
      if (turn_id !== identity.turn_id || order_key !== identity.order_key) identity = { ...identity, turn_id, order_key };
      const legacyOverlay = run?.currentVisibleText && !run.runId && !run.startedAt;
      if (isLatestTurn && !live?.bound && (canBind(run, anchor) || legacyOverlay) && matchRun(run, identity.turn_id)) {
        matched = true;
        return { ...identity, activeRun: run };
      }
      return identity;
    }

    const turns = buildTurnsFromSteps(snapshot.steps, { sessionId, allowedSidecarSenders, resolveIdentity });
    remember(turns);
    if (!synthesize || matched || live?.bound || !run || !(run.promptText || run.preview || run.currentVisibleText || run.steps?.length)) return turns;

    if (!live) {
      let turn_id = String(runId ?? `acp-${key}`);
      while (publishedOrder.has(turn_id)) turn_id = `acp-${turn_id}`;
      // History can arrive after the preview. Keep ordinary transcript order
      // keys before it and index later disk turns under the preview's key.
      const order_key = `~${String(++previewSequence).padStart(10, "0")}`;
      live = { run, identity: { turn_id, order_key } };
      previews.set(key, live);
      awaitingDisk.add(live);
      previewIds.add(turn_id);
    }
    const [turn] = buildTurnsFromSteps([
      { type: "USER_INPUT", content: run.promptText, created_at: run.startedAt },
    ], {
      sessionId, activeRun: { ...run, turn_id: live.identity.turn_id },
      resolveIdentity: () => live.identity,
    });
    live.identity = {
      ...replayIdentity(turn),
      startedAt: Number.isFinite(Date.parse(run.startedAt)) ? turn.messages[0].CreatedAt : undefined,
      updatedAt: turn.messages.at(-1).UpdatedAt,
    };
    remember([turn]);
    turns.push(turn);
    return turns;
  }

  return { useReplay, project };
}

function createTranscriptWatcher({ getTranscriptPath, getTranscriptFullPath, pollIntervalMs = 200 }) {
  const sessions = new Map();
  const streams = new Set();
  const directoryWatches = new Set();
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

  function watchDirectories(dirs, listener, { pollIntervalMs = 1000 } = {}) {
    if (closed || !dirs.length) return () => {};
    const stop = watchPaths(new Map(dirs.map((dir) => [dir, null])), pollIntervalMs, listener);
    const unwatch = () => {
      if (directoryWatches.delete(unwatch)) stop();
    };
    directoryWatches.add(unwatch);
    return unwatch;
  }

  function createHistoryStream({
    sessionId, streamId, limit = 5, live = false, signal, getActiveRun, fallbackReplay, allowedSidecarSenders,
  }) {
    const count = Number(limit);
    const pageSize = Number.isNaN(count) ? 5 : Math.min(20, Math.max(1, Math.trunc(count)));
    let stopped = false;
    let unsubscribe;
    let wake;
    let interruptRead;
    const liveProjection = live ? liveProjector(sessionId, allowedSidecarSenders) : null;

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

    async function project(snapshot, synthesize = false) {
      if (snapshot.byteOffset === 0 && !synthesize) return [];
      const activeRun = await readWhileOpen(getActiveRun?.(sessionId));
      if (stopped) return [];
      if (liveProjection) return liveProjection.project(snapshot, activeRun, synthesize);
      return buildTurnsFromSteps(snapshot.steps, { sessionId, activeRun, allowedSidecarSenders });
    }

    function turnHash({ revision, ...content }) {
      // Pre-projected replay turns can have a different property order from disk projections.
      const json = JSON.stringify(content, orderedFields);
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
        let replay;
        try {
          replay = await readWhileOpen(fallbackReplay());
        } catch (error) {
          if (!live) throw error;
        }
        if (stopped) return;
        replay ??= [];
        turns = replay[0]?.turn_id ? replay : mapAcpReplayToTurns(replay, { sessionId });
        liveProjection?.useReplay(turns);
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
          for (const turn of await project(snapshot, true)) {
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
    for (const unwatch of directoryWatches) unwatch();
    for (const session of sessions.values()) {
      session.listeners.clear();
      session.stopFiles();
    }
    sessions.clear();
  }

  return { watchSession, watchDirectories, notifyLiveUpdate, createHistoryStream, close };
}

module.exports = { createTranscriptWatcher };
