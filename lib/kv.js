// ─────────────────────────────────────────────────────────────────────────────
// KEY/VALUE STORE (Postgres / Neon) — small durable store for things that must
// survive a Render restart: WhatsApp auth credentials and the paired-session
// registry.
//
// Render's free plan has NO persistent disk: anything written under the repo is
// gone on every deploy/restart. A paired WhatsApp session that lived only on
// disk would have to be re-linked every time — so creds and the session list
// live in the database instead.
//
// Without DATABASE_URL the module reports `enabled() === false` and callers fall
// back to files (local development still works).
// ─────────────────────────────────────────────────────────────────────────────
'use strict';

let Pool = null;
let pool = null;
let tableReady = false;
let lastError = '';

const connectionString = (process.env.DATABASE_URL || '').trim();

function enabled() {
  return Boolean(connectionString);
}

function initError() {
  return lastError;
}

function getPool() {
  if (pool) return pool;
  if (!enabled()) throw new Error('DATABASE_URL is not set');
  if (!Pool) ({ Pool } = require('pg'));
  pool = new Pool({
    connectionString,
    ssl: { rejectUnauthorized: false },
    max: 4,
    idleTimeoutMillis: 30 * 1000,
    connectionTimeoutMillis: 15 * 1000,
  });
  // A pool-level error must not take the process down.
  pool.on('error', (e) => {
    lastError = e.message;
    console.error('[kv] pool error:', e.message);
  });
  return pool;
}

async function ensureTable() {
  if (tableReady) return;
  const p = getPool();
  await p.query(`
    CREATE TABLE IF NOT EXISTS bot_kv (
      key        text PRIMARY KEY,
      value      text NOT NULL,
      updated_at timestamptz NOT NULL DEFAULT now()
    )
  `);
  tableReady = true;
}

async function init() {
  if (!enabled()) {
    console.log('[kv] DATABASE_URL not set — using files only');
    return false;
  }
  try {
    await ensureTable();
    await getPool().query('SELECT 1');
    console.log('[kv] Postgres store ready');
    return true;
  } catch (e) {
    lastError = e.message;
    tableReady = false;
    console.error('[kv] init failed:', e.message);
    return false;
  }
}

async function get(key) {
  if (!enabled()) return null;
  await ensureTable();
  const r = await getPool().query('SELECT value FROM bot_kv WHERE key = $1', [key]);
  return r.rows.length ? r.rows[0].value : null;
}

async function set(key, value) {
  if (!enabled()) return false;
  await ensureTable();
  await getPool().query(
    `INSERT INTO bot_kv (key, value, updated_at) VALUES ($1, $2, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [key, value]
  );
  return true;
}

async function del(key) {
  if (!enabled()) return false;
  await ensureTable();
  await getPool().query('DELETE FROM bot_kv WHERE key = $1', [key]);
  return true;
}

async function list(prefix) {
  if (!enabled()) return [];
  await ensureTable();
  const r = await getPool().query(
    'SELECT key, value FROM bot_kv WHERE key LIKE $1',
    [`${prefix}%`]
  );
  return r.rows;
}

/** Run a query on the shared pool (used by lib/users.js). */
async function query(text, params) {
  if (!enabled()) throw new Error('DATABASE_URL is not set');
  return getPool().query(text, params);
}

module.exports = { enabled, init, initError, get, set, del, list, query };
