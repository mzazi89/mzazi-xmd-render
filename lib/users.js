// ─────────────────────────────────────────────────────────────────────────────
// ACCOUNTS — real login/signup, not a shared panel password.
//
// Tables are created on boot with CREATE TABLE IF NOT EXISTS; there is no
// migration step to run on Render.
//
//   app_users         id, email (unique), password_hash, created_at, last_login_at
//   app_sessions      opaque session tokens, stored hashed, 30-day expiry
//   app_number_owner  which account paired which WhatsApp number
//
// Passwords use scrypt from Node's own crypto (no native dependency, no bcrypt
// build step), stored as scrypt$N$r$p$salt$hash and compared in constant time.
// ─────────────────────────────────────────────────────────────────────────────
'use strict';

const crypto = require('crypto');
const kv = require('./kv');

const N = 16384;
const R = 8;
const P = 1;
const KEYLEN = 64;
const SESSION_DAYS = 30;

const scryptAsync = (password, salt, keylen, opts) =>
  new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, keylen, opts, (err, derived) =>
      err ? reject(err) : resolve(derived)
    );
  });

async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const derived = await scryptAsync(password, salt, KEYLEN, { N, r: R, p: P });
  return `scrypt$${N}$${R}$${P}$${salt.toString('hex')}$${derived.toString('hex')}`;
}

async function verifyPassword(password, stored) {
  try {
    const [scheme, n, r, p, saltHex, hashHex] = String(stored).split('$');
    if (scheme !== 'scrypt') return false;
    const salt = Buffer.from(saltHex, 'hex');
    const expected = Buffer.from(hashHex, 'hex');
    const derived = await scryptAsync(password, salt, expected.length, {
      N: parseInt(n, 10),
      r: parseInt(r, 10),
      p: parseInt(p, 10),
    });
    return derived.length === expected.length && crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

async function init() {
  if (!kv.enabled()) return false;
  await kv.query(`
    CREATE TABLE IF NOT EXISTS app_users (
      id            text PRIMARY KEY,
      email         text NOT NULL UNIQUE,
      password_hash text NOT NULL,
      created_at    timestamptz NOT NULL DEFAULT now(),
      last_login_at timestamptz
    )
  `);
  await kv.query(`
    CREATE TABLE IF NOT EXISTS app_sessions (
      token_hash text PRIMARY KEY,
      user_id    text NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
      created_at timestamptz NOT NULL DEFAULT now(),
      expires_at timestamptz NOT NULL
    )
  `);
  await kv.query(`
    CREATE TABLE IF NOT EXISTS app_number_owner (
      number     text PRIMARY KEY,
      user_id    text NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
      created_at timestamptz NOT NULL DEFAULT now()
    )
  `);
  await kv.query('CREATE INDEX IF NOT EXISTS app_sessions_user_idx ON app_sessions (user_id)');
  return true;
}

function normaliseEmail(email) {
  return String(email || '').trim().toLowerCase();
}

function validEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email);
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

async function createUser(email, password) {
  const clean = normaliseEmail(email);
  if (!validEmail(clean)) throw Object.assign(new Error('Enter a valid email address.'), { status: 400 });
  if (String(password || '').length < 8) {
    throw Object.assign(new Error('Password must be at least 8 characters.'), { status: 400 });
  }
  const existing = await findByEmail(clean);
  if (existing) {
    throw Object.assign(new Error('An account with that email already exists.'), { status: 409 });
  }
  const id = crypto.randomUUID();
  const passwordHash = await hashPassword(password);
  await kv.query(
    'INSERT INTO app_users (id, email, password_hash) VALUES ($1, $2, $3)',
    [id, clean, passwordHash]
  );
  return { id, email: clean };
}

async function findByEmail(email) {
  const r = await kv.query('SELECT * FROM app_users WHERE email = $1', [normaliseEmail(email)]);
  return r.rows[0] || null;
}

async function findById(id) {
  const r = await kv.query('SELECT * FROM app_users WHERE id = $1', [id]);
  return r.rows[0] || null;
}

async function authenticate(email, password) {
  const user = await findByEmail(email);
  // Hash even when the account is missing, so a wrong email and a wrong password
  // take the same time and cannot be told apart from the response time.
  const hash = user ? user.password_hash : `scrypt$${N}$${R}$${P}$${'0'.repeat(32)}$${'0'.repeat(128)}`;
  const ok = await verifyPassword(password, hash);
  if (!user || !ok) return null;
  await kv.query('UPDATE app_users SET last_login_at = now() WHERE id = $1', [user.id]);
  return { id: user.id, email: user.email };
}

async function createSession(userId) {
  const token = crypto.randomBytes(32).toString('hex');
  const expires = new Date(Date.now() + SESSION_DAYS * 24 * 60 * 60 * 1000);
  await kv.query(
    'INSERT INTO app_sessions (token_hash, user_id, expires_at) VALUES ($1, $2, $3)',
    [sha256(token), userId, expires]
  );
  return { token, expires };
}

async function userForToken(token) {
  if (!token) return null;
  const r = await kv.query(
    `SELECT u.id, u.email, u.created_at
       FROM app_sessions s JOIN app_users u ON u.id = s.user_id
      WHERE s.token_hash = $1 AND s.expires_at > now()`,
    [sha256(token)]
  );
  return r.rows[0] || null;
}

async function destroySession(token) {
  if (!token) return;
  await kv.query('DELETE FROM app_sessions WHERE token_hash = $1', [sha256(token)]);
}

async function countUsers() {
  const r = await kv.query('SELECT count(*)::int AS n FROM app_users');
  return r.rows[0].n;
}

// ─── Number ownership ────────────────────────────────────────────────────────
async function setNumberOwner(number, userId) {
  await kv.query(
    `INSERT INTO app_number_owner (number, user_id) VALUES ($1, $2)
     ON CONFLICT (number) DO UPDATE SET user_id = EXCLUDED.user_id`,
    [String(number), userId]
  );
}

async function numbersForUser(userId) {
  const r = await kv.query('SELECT number FROM app_number_owner WHERE user_id = $1', [userId]);
  return r.rows.map((row) => row.number);
}

async function ownerOf(number) {
  const r = await kv.query('SELECT user_id FROM app_number_owner WHERE number = $1', [String(number)]);
  return r.rows[0] ? r.rows[0].user_id : null;
}

async function removeNumberOwner(number) {
  await kv.query('DELETE FROM app_number_owner WHERE number = $1', [String(number)]);
}

module.exports = {
  init,
  createUser,
  findByEmail,
  findById,
  authenticate,
  createSession,
  userForToken,
  destroySession,
  countUsers,
  setNumberOwner,
  numbersForUser,
  ownerOf,
  removeNumberOwner,
  SESSION_DAYS,
};
