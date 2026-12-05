// ─────────────────────────────────────────────────────────────────────────────
// BAILEYS AUTH STATE — Postgres-backed, so a paired number survives a restart.
//
// Render's free plan gives the service no persistent disk. `useMultiFileAuthState`
// writes creds.json + one file per key into database/sessions/<number>/, and every
// deploy/restart wipes them — the number then has to be re-linked, which needs the
// phone in someone's hand. Storing the same data in Postgres removes that.
//
// Shape is deliberately identical to Baileys' multi-file state:
//   { state: { creds, keys }, saveCreds }
// so whatsapp.js can swap one call for the other and nothing else changes.
//
// Layout in bot_kv:
//   auth:<number>:creds   one JSON document (Buffer-safe via BufferJSON)
//   auth:<number>:keys    one JSON document holding every key type
//
// Keys are written to one document rather than a row per key: a fresh pairing
// writes hundreds of pre-keys in a burst, and one debounced write beats hundreds
// of round-trips to a pooling endpoint.
// ─────────────────────────────────────────────────────────────────────────────
'use strict';

const path = require('path');
const kv = require('./kv');

const pendingFlushes = new Set();

async function flushAll() {
  const jobs = Array.from(pendingFlushes);
  await Promise.all(jobs.map((fn) => Promise.resolve().then(fn).catch(() => {})));
}

function dbAuthState(api, sessionPath) {
  const { initAuthCreds, BufferJSON, proto } = api;
  const phone = path.basename(sessionPath);
  const credsKey = `auth:${phone}:creds`;
  const keysKey = `auth:${phone}:keys`;

  let creds;
  let keysData;

  let timer = null;
  let dirty = false;

  const writeKeys = async () => {
    if (!dirty) return;
    dirty = false;
    try {
      await kv.set(keysKey, JSON.stringify(keysData, BufferJSON.replacer));
    } catch (e) {
      dirty = true;
      console.error('[authState] keys write failed:', e.message);
    }
  };

  const scheduleWrite = () => {
    dirty = true;
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      writeKeys().catch(() => {});
    }, 700);
    if (timer.unref) timer.unref();
  };

  const saveCreds = async () => {
    try {
      await kv.set(credsKey, JSON.stringify(creds, BufferJSON.replacer));
    } catch (e) {
      console.error('[authState] creds write failed:', e.message);
    }
    // Creds and keys belong to the same pairing: a crash between the two would
    // leave a registered session with stale keys, which is a Bad MAC loop.
    await writeKeys().catch(() => {});
  };

  const keys = {
    get: async (type, ids) => {
      const out = {};
      for (const id of ids) {
        let value = keysData[type] ? keysData[type][id] : undefined;
        if (type === 'app-state-sync-key' && value) {
          value = proto.Message.AppStateSyncKeyData.fromObject(value);
        }
        if (value !== undefined && value !== null) out[id] = value;
      }
      return out;
    },
    set: async (data) => {
      for (const type of Object.keys(data)) {
        if (!keysData[type]) keysData[type] = {};
        for (const id of Object.keys(data[type])) {
          const value = data[type][id];
          if (value === null || value === undefined) delete keysData[type][id];
          else keysData[type][id] = value;
        }
        if (Object.keys(keysData[type]).length === 0) delete keysData[type];
      }
      scheduleWrite();
    },
    clear: async () => {
      keysData = {};
      scheduleWrite();
    },
  };

  return (async () => {
    const [rawCreds, rawKeys] = await Promise.all([kv.get(credsKey), kv.get(keysKey)]);
    creds = rawCreds ? JSON.parse(rawCreds, BufferJSON.reviver) : initAuthCreds();
    try {
      keysData = rawKeys ? JSON.parse(rawKeys, BufferJSON.reviver) : {};
    } catch (e) {
      console.error('[authState] keys unreadable, starting clean:', e.message);
      keysData = {};
    }

    pendingFlushes.add(saveCreds);
    pendingFlushes.add(writeKeys);

    return { state: { creds, keys }, saveCreds };
  })();
}

/**
 * Auth state for one session.
 *
 * Uses Postgres when DATABASE_URL is set and reachable, otherwise Baileys'
 * multi-file state (which is what a local run without Postgres should do).
 *
 * @param {object} api  the mzazibaileys namespace (initAuthCreds, BufferJSON, proto, useMultiFileAuthState)
 * @param {string} sessionPath  ./database/sessions/<number>
 */
async function useAuthState(api, sessionPath) {
  if (kv.enabled()) {
    try {
      return await dbAuthState(api, sessionPath);
    } catch (e) {
      console.error(
        `[authState] DB state unavailable for ${path.basename(sessionPath)} (${e.message}) — falling back to files`
      );
    }
  }
  if (typeof api.useMultiFileAuthState !== 'function') {
    throw new Error('No auth state backend available (no DB, no useMultiFileAuthState)');
  }
  return api.useMultiFileAuthState(sessionPath);
}

module.exports = { useAuthState, flushAll };
