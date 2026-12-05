// ─────────────────────────────────────────────────────────────────────────────
// PAIRED-SESSION REGISTRY — database of record, JSON file as a working copy.
//
// The bot core (whatsapp.js, case.js) reads and writes ./database/paired.json,
// exactly as it always has. On Render that file starts empty after every restart,
// so the list is mirrored to Postgres:
//
//   boot  →  DB  →  database/paired.json  →  the bot loads it as usual
//   pair  →  file changed  →  mirrored to DB within seconds
//
// Keeping the file authoritative at runtime means no core file had to change.
// ─────────────────────────────────────────────────────────────────────────────
'use strict';

const fs = require('fs');
const path = require('path');
const kv = require('./kv');

const FILE = './database/paired.json';
const KV_KEY = 'sessions:list';

function readFile() {
  try {
    return JSON.parse(fs.readFileSync(FILE, 'utf8'));
  } catch {
    return [];
  }
}

function writeFile(list) {
  try {
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    fs.writeFileSync(FILE, JSON.stringify(list, null, 2));
  } catch (e) {
    console.error('[sessions] could not write paired.json:', e.message);
  }
}

/** Return the registry as an array (empty on any problem). */
function list() {
  const l = readFile();
  return Array.isArray(l) ? l : [];
}

/** Replace the registry: file first (the bot reads it), then the database. */
async function save(nextList) {
  writeFile(nextList);
  if (kv.enabled()) {
    try {
      await kv.set(KV_KEY, JSON.stringify(nextList));
    } catch (e) {
      console.error('[sessions] mirror to DB failed:', e.message);
    }
  }
  return nextList;
}

async function add(number) {
  const l = list();
  if (l.some((s) => String(s.number) === String(number))) return l;
  l.push({ number: String(number), userId: null, profile: 'xmd', active: false, createdAt: Date.now() });
  return save(l);
}

async function setActive(number, active) {
  const l = list();
  const row = l.find((s) => String(s.number) === String(number));
  if (row) {
    row.active = !!active;
    await save(l);
  }
  return l;
}

async function remove(number) {
  const l = list().filter((s) => String(s.number) !== String(number));
  return save(l);
}

/** Restore the working file from the database before the bot reads it. */
async function restore() {
  if (!kv.enabled()) return [];
  try {
    const raw = await kv.get(KV_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    if (Array.isArray(parsed) && parsed.length) {
      // Never silently drop a number that is only on disk (e.g. paired during the
      // same boot, before the first mirror).
      const merged = parsed.slice();
      for (const row of readFile()) {
        if (!merged.some((s) => String(s.number) === String(row.number))) merged.push(row);
      }
      writeFile(merged);
      return merged;
    }
    return readFile();
  } catch (e) {
    console.error('[sessions] restore failed:', e.message);
    return readFile();
  }
}

let mirrorTimer = null;
function startMirror(intervalMs = 20000) {
  if (mirrorTimer || !kv.enabled()) return;
  mirrorTimer = setInterval(() => {
    kv.set(KV_KEY, JSON.stringify(list())).catch(() => {});
  }, intervalMs);
  if (mirrorTimer.unref) mirrorTimer.unref();
}

module.exports = { list, save, add, setActive, remove, restore, startMirror };
