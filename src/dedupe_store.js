"use strict";

const { randomUUID } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { nowISO } = require("./contracts");

const STALE_LOCK_MS = 5000;
const LOCK_WAIT_MS = 2000;
const lockWait = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readRecords(filePath) {
  try {
    const saved = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (isRecord(saved)) {
      return new Map(Object.entries(saved).filter(([id, record]) => id.trim() && isRecord(record)));
    }
  } catch (error) {
    if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
  }
  return new Map();
}

function fileVersion(filePath) {
  const stat = fs.statSync(filePath, { bigint: true, throwIfNoEntry: false });
  return stat && `${stat.ino}:${stat.mtimeNs}:${stat.size}`;
}

function mergeRecord(saved, update) {
  if (!isRecord(saved) || !isRecord(update)) return update;
  const merged = { ...saved, ...update };
  for (const key of Object.keys(update)) {
    if (Object.hasOwn(saved, key)) merged[key] = mergeRecord(saved[key], update[key]);
  }
  return merged;
}

function chmodIfSupported(file, mode) {
  try {
    if (typeof file === "number") fs.fchmodSync(file, mode);
    else fs.chmodSync(file, mode);
  } catch {
    // Some filesystems do not support POSIX permission changes.
  }
}

function ensureStateDirectory(dir) {
  const created = fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  const owned = typeof process.getuid === "function" && stat.uid === process.getuid();
  if (stat.isDirectory() && (created || owned) && (stat.mode & 0o777) !== 0o700) {
    chmodIfSupported(dir, 0o700);
  }
}

function writeRecords(filePath, records) {
  const json = JSON.stringify(Object.fromEntries(records));
  const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tempPath, json, { encoding: "utf8", mode: 0o600, flag: "wx" });
    chmodIfSupported(tempPath, 0o600);
    fs.renameSync(tempPath, filePath);
  } catch (error) {
    fs.rmSync(tempPath, { force: true });
    throw error;
  }
}

function isAbandonedLock(lockPath) {
  let fd;
  try {
    fd = fs.openSync(lockPath, "r");
    const stat = fs.fstatSync(fd);
    if (Date.now() - stat.mtimeMs <= STALE_LOCK_MS) return false;
    const pid = Number(fs.readFileSync(fd, "utf8"));
    if (!Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff) return true;
    process.kill(pid, 0);
    return false;
  } catch (error) {
    if (error.code === "ESRCH") return true;
    if (error.code === "ENOENT" || error.code === "EPERM" || error.code === "EACCES") return false;
    throw error;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function ownsLock(fd, lockPath) {
  const held = fs.fstatSync(fd, { bigint: true });
  const current = fs.lstatSync(lockPath, { bigint: true, throwIfNoEntry: false });
  return current && current.dev === held.dev && current.ino === held.ino;
}

function tryWithLock(lockPath, action, deadline) {
  const recoveryPath = `${lockPath}.recover`;
  let fd;
  try {
    fd = fs.openSync(lockPath, "wx", 0o600);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    if (isAbandonedLock(lockPath)) {
      // Serialize stale-lock removal so a second reclaimer cannot unlink the next writer's lock.
      tryWithLock(recoveryPath, () => {
        if (isAbandonedLock(lockPath)) fs.rmSync(lockPath, { force: true });
      }, deadline);
    }
    return false;
  }

  try {
    chmodIfSupported(fd, 0o600);
    fs.writeFileSync(fd, String(process.pid));
    // Finish any recovery that could have seen the lock before we published our PID.
    if (fs.existsSync(recoveryPath)) withLock(recoveryPath, () => {}, deadline);
    if (!ownsLock(fd, lockPath)) return false;
    action();
  } finally {
    try {
      if (ownsLock(fd, lockPath)) fs.unlinkSync(lockPath);
    } finally {
      fs.closeSync(fd);
    }
  }
  return true;
}

function withLock(lockPath, action, deadline = performance.now() + LOCK_WAIT_MS) {
  let delay = 5;
  while (!tryWithLock(lockPath, action, deadline)) {
    const remaining = deadline - performance.now();
    if (remaining <= 0) {
      const error = new Error(`Timed out waiting for receipt lock ${lockPath}`);
      error.code = "ETIMEDOUT";
      throw error;
    }
    Atomics.wait(lockWait, 0, 0, Math.min(delay, remaining));
    delay = Math.min(delay * 2, 50);
  }
}

function createDedupeStore({ filePath, maxEntries = 500 }) {
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 0) {
    throw new RangeError("maxEntries must be a non-negative integer");
  }
  let records = new Map();
  let version;

  function refresh() {
    const current = fileVersion(filePath);
    if (version !== current) {
      records = readRecords(filePath);
      version = current;
    }
  }

  function persist(change) {
    ensureStateDirectory(path.dirname(filePath));
    withLock(`${filePath}.lock`, () => {
      const next = readRecords(filePath);
      change?.(next);
      const excess = next.size - maxEntries;
      if (excess > 0) {
        const byAge = Array.from(next, ([id, record]) => ({ id, time: Date.parse(record.created_at) || 0 }));
        byAge.sort((a, b) => a.time - b.time);
        for (const { id } of byAge.slice(0, excess)) next.delete(id);
      }
      writeRecords(filePath, next);
      records = next;
      version = fileVersion(filePath);
    });
  }

  refresh();
  if (records.size > maxEntries) persist();

  return {
    get(prismMessageId) {
      refresh();
      const record = records.get(prismMessageId);
      return record === undefined ? null : structuredClone(record);
    },
    has(prismMessageId) {
      refresh();
      return records.has(prismMessageId);
    },
    set(prismMessageId, record) {
      if (typeof prismMessageId !== "string" || !prismMessageId.trim()) {
        throw new TypeError("prismMessageId must be a non-empty string");
      }
      persist((next) => {
        const saved = next.get(prismMessageId);
        const entry = { ...record, created_at: record?.created_at || saved?.created_at || nowISO() };
        next.set(prismMessageId, mergeRecord(saved, JSON.parse(JSON.stringify(entry))));
      });
    },
    size() {
      refresh();
      return records.size;
    },
    clear() {
      persist((next) => next.clear());
    },
  };
}

module.exports = { createDedupeStore };
