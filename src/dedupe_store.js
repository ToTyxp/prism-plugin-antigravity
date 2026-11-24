"use strict";

const { randomUUID } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { nowISO } = require("./contracts");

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

function chmodIfSupported(filePath, mode) {
  try {
    fs.chmodSync(filePath, mode);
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
  ensureStateDirectory(path.dirname(filePath));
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

function createDedupeStore({ filePath, maxEntries = 500 }) {
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 0) {
    throw new RangeError("maxEntries must be a non-negative integer");
  }
  let records = readRecords(filePath);

  function persist(next) {
    const excess = next.size - maxEntries;
    if (excess > 0) {
      const byAge = Array.from(next, ([id, record]) => ({ id, time: Date.parse(record?.created_at) || 0 }));
      byAge.sort((a, b) => a.time - b.time);
      for (const { id } of byAge.slice(0, excess)) next.delete(id);
    }
    writeRecords(filePath, next);
    records = next;
  }

  if (records.size > maxEntries) persist(records);

  return {
    get(prismMessageId) {
      const record = records.get(prismMessageId);
      return record === undefined ? null : structuredClone(record);
    },
    has(prismMessageId) {
      return records.has(prismMessageId);
    },
    set(prismMessageId, record) {
      if (typeof prismMessageId !== "string" || !prismMessageId.trim()) {
        throw new TypeError("prismMessageId must be a non-empty string");
      }
      const entry = { ...record, created_at: record?.created_at || nowISO() };
      const next = new Map(records);
      next.set(prismMessageId, JSON.parse(JSON.stringify(entry)));
      persist(next);
    },
    size() {
      return records.size;
    },
    clear() {
      persist(new Map());
    },
  };
}

module.exports = { createDedupeStore };
