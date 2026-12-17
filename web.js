// ─────────────────────────────────────────────────────────────────────────────
// MZAZI XMD — Render entry point, web pairing panel and accounts.
//
// Same bot as index.js (same whatsapp.js, same case.js, same command set) started
// without Telegram:
//
//   index.js   Telegram bot  →  pairing codes typed into Telegram
//   web.js     this file     →  accounts + pairing codes on the website
//
// Pages
//   GET  /login  /signup      real accounts (email + scrypt password, 30-day cookie)
//   GET  /                    dashboard: pair a number, watch its state, unlink it
// API
//   POST /api/auth/signup     POST /api/auth/login     POST /api/auth/logout
//   GET  /api/me              GET  /api/state
//   POST /api/pair            POST /api/unpair
//   GET  /health              GET  /api/diag
//
// Sessions survive restarts because credentials live in Postgres (lib/authState)
// — Render's free plan has no disk.
// ─────────────────────────────────────────────────────────────────────────────
require('dotenv').config();
require('./lib/logGuard');

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');

const config = require('./settings');
const kv = require('./lib/kv');
const authState = require('./lib/authState');
const sessionStore = require('./lib/sessionStore');
const users = require('./lib/users');
const layout = require('./lib/layout');
const logbuffer = require('./lib/logbuffer');
const { validatePhoneNumber, formatPairingCode } = require('./helper/generate');
const { syncRemoteCommands } = require('./lib/remoteCommands');

const {
  connectToWhatsApp,
  requestPairingCode,
  activeSessions,
  sessionTelemetry,
  resetConnectionNotice,
} = require('./whatsapp');

const PORT = parseInt(process.env.PORT || '3000', 10);
const MAX_SESSIONS = Math.max(1, parseInt(process.env.MAX_SESSIONS || '3', 10));
const NUMBERS_PER_USER = Math.max(1, parseInt(process.env.NUMBERS_PER_USER || '10', 10));
const ALLOW_SIGNUP = String(process.env.ALLOW_SIGNUP || '1') !== '0';
// Each linked number keeps a WhatsApp socket alive. Ten of those do not fit in the
// free plan's 512 MB, so new pairings stop before the process is killed and every
// device goes offline with it.
const MEMORY_LIMIT_MB = Math.max(200, parseInt(process.env.MEMORY_LIMIT_MB || '430', 10));
const COOKIE = 'xmd_session';

// WhatsApp's pairing codes go stale in about a minute: typing one late is
// answered with "Couldn't link device — get a new code". Show that truth rather
// than a comfortable two minutes.
const PAIR_TTL_MS = 60 * 1000;
const PAIR_REUSE_MS = 20 * 1000;

const startedAt = Date.now();

// One pairing attempt per number at a time, with the code kept so a page reload
// shows the same code instead of an empty form.
const pairing = new Map(); // number -> { phone, code, at, userId }
// The socket that asked for the code, so a superseded attempt can be closed.
const pairingSockets = new Map(); // number -> conn

// Sockets being (re)opened by this layer, so the watchdog cannot double up.
const connecting = new Set();

function log(...args) {
  console.log('[web]', ...args);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ─── Cookies ─────────────────────────────────────────────────────────────────
function readCookie(req, name) {
  const header = req.headers.cookie;
  if (!header) return '';
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    if (part.slice(0, idx).trim() === name) return decodeURIComponent(part.slice(idx + 1).trim());
  }
  return '';
}

function setCookie(req, res, name, value, maxAgeSeconds) {
  const secure = req.secure || String(req.get('x-forwarded-proto') || '').includes('https');
  const bits = [
    `${name}=${encodeURIComponent(value)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAgeSeconds}`,
  ];
  if (secure) bits.push('Secure');
  res.append('Set-Cookie', bits.join('; '));
}

// ─── Auth middleware ─────────────────────────────────────────────────────────
async function currentUser(req) {
  const token = readCookie(req, COOKIE);
  if (!token) return null;
  const user = await users.userForToken(token);
  if (!user) return null;
  req.sessionToken = token;
  return user;
}

function requireUserApi(req, res, next) {
  currentUser(req)
    .then((user) => {
      if (!user) return res.status(401).json({ error: 'Not signed in' });
      req.user = user;
      next();
    })
    .catch(next);
}

function requireUserPage(req, res, next) {
  currentUser(req)
    .then((user) => {
      if (!user) return res.redirect('/login');
      req.user = user;
      next();
    })
    .catch(next);
}

// ─── Session helpers ─────────────────────────────────────────────────────────
function liveState(number) {
  const t = sessionTelemetry.get(number) || {};
  const socket = activeSessions.has(number);
  return {
    number,
    online: Boolean(t.online) && socket,
    socket,
    lastSeen: t.lastSeen || null,
    battery: typeof t.battery === 'number' ? t.battery : null,
  };
}

function registry() {
  return sessionStore.list().map((row) => ({ ...row, ...liveState(row.number) }));
}

async function hasCreds(number) {
  if (!kv.enabled()) return fs.existsSync(`./database/sessions/${number}/creds.json`);
  try {
    return Boolean(await kv.get(`auth:${number}:creds`));
  } catch {
    return false;
  }
}

/** Remove every trace of a session that never finished pairing. */
async function wipeSession(number) {
  for (const conn of [activeSessions.get(number), pairingSockets.get(number)]) {
    if (!conn) continue;
    try {
      conn.end(undefined);
    } catch {}
  }
  pairingSockets.delete(number);
  activeSessions.delete(number);
  sessionTelemetry.delete(number);
  if (kv.enabled()) {
    await kv.del(`auth:${number}:creds`).catch(() => {});
    await kv.del(`auth:${number}:keys`).catch(() => {});
  }
  // Unlinking forgets that the welcome card was delivered, so linking the same
  // number again greets the user once rather than staying silent forever.
  await resetConnectionNotice(number).catch(() => {});
  try {
    fs.rmSync(`./database/sessions/${number}`, { recursive: true, force: true });
  } catch {}
}

async function startSession(number) {
  if (connecting.has(number) || activeSessions.has(number)) return;
  connecting.add(number);
  try {
    log(`starting session ${number}`);
    await connectToWhatsApp(number, null);
  } catch (e) {
    log(`session ${number} failed to start: ${e.message}`);
  } finally {
    setTimeout(() => connecting.delete(number), 20000).unref?.();
  }
}

/** Codes come back as ABCD-EFGH; the fork brands them, so normalise for display. */
function asDisplayCode(code) {
  const plain = String(code || '').replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  return plain.length === 8 ? formatPairingCode(plain) : plain || String(code || '');
}

// ─── Simple login throttle ───────────────────────────────────────────────────
const attempts = new Map(); // key -> { count, until }
function throttled(key) {
  const rec = attempts.get(key);
  if (!rec) return false;
  if (Date.now() > rec.until) {
    attempts.delete(key);
    return false;
  }
  return rec.count >= 8;
}
function noteFailure(key) {
  const rec = attempts.get(key) || { count: 0, until: Date.now() + 10 * 60 * 1000 };
  rec.count += 1;
  rec.until = Date.now() + 10 * 60 * 1000;
  attempts.set(key, rec);
}
function clearFailures(key) {
  attempts.delete(key);
}

// ─── HTTP app ────────────────────────────────────────────────────────────────
const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '32kb' }));
app.use(express.static(path.join(__dirname, 'public'), { index: false, maxAge: '1h' }));
app.use((req, res, next) => {
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Referrer-Policy', 'no-referrer');
  next();
});

app.get('/health', async (req, res) => {
  const rows = registry();
  // The command registry lives on mzazi.shop and is fetched over HTTP with a
  // bearer key, so a key/config problem shows up here instead of only in a
  // WhatsApp DM. Counts and timestamps only — never the key itself.
  let commands = { source: 'unknown' };
  try {
    const status = require('./lib/remoteCommands').getRemoteStatus();
    commands = {
      source: status.source,
      url: status.url || null,
      keyConfigured: status.keyConfigured,
      signatureVerified: status.signatureVerified,
      count: status.count,
      localPack: status.localPack,
      syncedAt: status.syncedAt || null,
      lastError: status.lastError || null,
    };
  } catch (e) {
    commands = { source: 'error', lastError: e.message.split('\n')[0] };
  }
  res.json({
    status: 'ok',
    service: 'MZAZI XMD',
    version: '1.2.0',
    uptime: Math.floor((Date.now() - startedAt) / 1000),
    db: kv.enabled() ? (kv.initError() ? 'error' : 'postgres') : 'none',
    keepAlive: SELF_URL || null,
    commands,
    sessions: rows.map((r) => ({ number: r.number, online: r.online })),
    time: new Date().toISOString(),
  });
});

// ─── Pages ───────────────────────────────────────────────────────────────────
// Every page uses views/layout.html (top bar, hamburger drawer, footer), so the
// chrome cannot drift between pages.
function pageRoute(name, options = {}) {
  const needsAuth = Boolean(options.auth);
  return (req, res, next) => {
    currentUser(req)
      .then((user) => {
        if (needsAuth && !user) return res.redirect('/login');
        if (!needsAuth && user && (name === 'login' || name === 'signup')) return res.redirect('/');
        layout.render(res, name, { user });
      })
      .catch(next);
  };
}

app.get('/', pageRoute('home', { auth: true }));
app.get('/pair', pageRoute('pair', { auth: true }));
app.get('/devices', pageRoute('devices', { auth: true }));
app.get('/login', pageRoute('login'));
app.get('/signup', pageRoute('signup'));
app.get('/how-to-link', pageRoute('how-to-link'));
app.get('/about', pageRoute('about'));
app.get('/contact', pageRoute('contact'));

// ─── Auth API ────────────────────────────────────────────────────────────────
app.get('/api/auth/config', (req, res) => {
  res.json({ signup: ALLOW_SIGNUP });
});

app.post('/api/auth/signup', async (req, res) => {
  if (!ALLOW_SIGNUP) return res.status(403).json({ error: 'Signups are closed on this deployment.' });
  const email = String((req.body && req.body.email) || '');
  const password = String((req.body && req.body.password) || '');
  const ip = req.ip || 'unknown';
  if (throttled(`signup:${ip}`)) {
    return res.status(429).json({ error: 'Too many attempts. Try again in a few minutes.' });
  }
  try {
    const created = await users.createUser(email, password);
    const session = await users.createSession(created.id);
    setCookie(req, res, COOKIE, session.token, users.SESSION_DAYS * 24 * 3600);
    log(`new account ${created.email}`);
    res.json({ ok: true, user: { email: created.email } });
  } catch (e) {
    noteFailure(`signup:${ip}`);
    res.status(e.status || 500).json({ error: e.message || 'Could not create the account.' });
  }
});

app.post('/api/auth/login', async (req, res) => {
  const email = String((req.body && req.body.email) || '');
  const password = String((req.body && req.body.password) || '');
  const key = `login:${req.ip || 'unknown'}:${email.toLowerCase()}`;
  if (throttled(key)) {
    return res.status(429).json({ error: 'Too many attempts. Try again in a few minutes.' });
  }
  try {
    const user = await users.authenticate(email, password);
    if (!user) {
      noteFailure(key);
      return res.status(401).json({ error: 'Wrong email or password.' });
    }
    clearFailures(key);
    const session = await users.createSession(user.id);
    setCookie(req, res, COOKIE, session.token, users.SESSION_DAYS * 24 * 3600);
    res.json({ ok: true, user });
  } catch (e) {
    res.status(500).json({ error: 'Could not sign in right now.' });
  }
});

app.post('/api/auth/logout', async (req, res) => {
  const token = readCookie(req, COOKIE);
  await users.destroySession(token).catch(() => {});
  setCookie(req, res, COOKIE, '', 0);
  res.json({ ok: true });
});

app.get('/api/me', requireUserApi, (req, res) => {
  res.json({ user: { id: req.user.id, email: req.user.email }, allowSignup: ALLOW_SIGNUP });
});

// ─── State ───────────────────────────────────────────────────────────────────
function pendingFor(number) {
  const entry = pairing.get(String(number));
  if (!entry) return null;
  const age = Date.now() - entry.at;
  if (age >= PAIR_TTL_MS) return null;
  return {
    phone: entry.phone,
    code: entry.code,
    requestedAt: entry.at,
    expiresIn: Math.max(0, Math.round((PAIR_TTL_MS - age) / 1000)),
  };
}

app.get('/api/state', requireUserApi, async (req, res) => {
  const owned = await users.numbersForUser(req.user.id);
  const rows = registry().filter((r) => owned.includes(String(r.number)));

  // A code that was never typed leaves an ownership row behind. Without this the
  // account would slowly lose slots to numbers that were never linked.
  const linked = new Set(rows.map((r) => String(r.number)));
  for (const number of owned) {
    if (linked.has(String(number))) continue;
    if (pendingFor(number)) continue;
    await users.removeNumberOwner(String(number)).catch(() => {});
  }

  const devices = rows.map((r) => ({ ...r, pending: pendingFor(r.number) }));
  // Newest first: with several attempts open, the page must show the code the
  // user just asked for, not the oldest one still ticking.
  const mine = Array.from(pairing.values())
    .filter((p) => p.userId === req.user.id && Date.now() - p.at < PAIR_TTL_MS)
    .sort((a, b) => b.at - a.at)[0];

  res.json({
    service: config.botName,
    user: { email: req.user.email },
    db: kv.enabled() ? (kv.initError() ? 'error' : 'postgres') : 'none',
    uptime: Math.floor((Date.now() - startedAt) / 1000),
    limits: {
      numbersPerUser: NUMBERS_PER_USER,
      maxSessions: MAX_SESSIONS,
      memoryLimitMb: MEMORY_LIMIT_MB,
      used: devices.length,
    },
    devices,
    sessions: devices,
    pairing: mine ? pendingFor(mine.phone) : null,
  });
});

// ─── Pairing ─────────────────────────────────────────────────────────────────
app.post('/api/pair', requireUserApi, async (req, res) => {
  const raw = String((req.body && req.body.phone) || '').replace(/[^0-9]/g, '');
  const phone = validatePhoneNumber(raw);
  if (!phone) {
    return res.status(400).json({
      error:
        'Enter the number in full international format, digits only — country code first, no + and no leading 0. Example: 254712345678',
    });
  }

  const ownedByUser = await users.numbersForUser(req.user.id);
  const linkedCount = registry().filter((r) => ownedByUser.includes(String(r.number))).length;
  if (!ownedByUser.includes(phone) && linkedCount >= NUMBERS_PER_USER) {
    return res.status(409).json({
      error: `This account already has ${NUMBERS_PER_USER} devices linked. Unlink one from My devices before pairing another.`,
    });
  }

  const ownerId = await users.ownerOf(phone);
  if (ownerId && ownerId !== req.user.id) {
    return res.status(409).json({ error: 'That number is linked to another account.' });
  }

  const rows = registry();
  const mine = rows.find((r) => String(r.number) === phone);
  if (mine && mine.online) {
    await users.setNumberOwner(phone, req.user.id);
    return res.json({ already: true, phone, code: null, message: 'This number is already connected.' });
  }

  const rssMb = process.memoryUsage().rss / (1024 * 1024);
  if (!mine && rssMb > MEMORY_LIMIT_MB) {
    return res.status(503).json({
      error: `The server is using ${Math.round(rssMb)} MB of its ${MEMORY_LIMIT_MB} MB budget. Unlink a device, or raise MEMORY_LIMIT_MB after moving to a larger instance.`,
    });
  }

  if (rows.length >= MAX_SESSIONS && !mine) {
    return res.status(409).json({
      error: 'This deployment is at its session limit. Unlink a number first.',
    });
  }

  // Same number asked again while a code is still live: hand back the code
  // instead of refusing. Reloading the page should never feel like an error.
  const pending = pairing.get(phone);
  if (pending && Date.now() - pending.at < PAIR_REUSE_MS) {
    return res.json({
      ok: true,
      phone,
      code: pending.code,
      formatted: asDisplayCode(pending.code),
      expiresIn: Math.max(0, Math.round((PAIR_TTL_MS - (Date.now() - pending.at)) / 1000)),
      reused: true,
    });
  }

  try {
    // A previous attempt that never completed leaves unregistered credentials
    // behind; WhatsApp closes the socket immediately for those ("Connection
    // Closed"), so start from a clean slate every time.
    if (await hasCreds(phone)) {
      const registered = activeSessions.has(phone);
      if (!registered) {
        log(`clearing unfinished pairing state for ${phone}`);
        await wipeSession(phone);
      }
    } else if (pairingSockets.has(phone)) {
      // A live socket with no stored credentials: it belongs to an attempt whose
      // code has expired. Close it, otherwise two companions race for the number.
      try {
        pairingSockets.get(phone).end(undefined);
      } catch {}
      pairingSockets.delete(phone);
    }

    let code = null;
    let lastError = null;
    for (let attempt = 1; attempt <= 2 && !code; attempt++) {
      try {
        code = await requestPairingCode(phone, null, {
          notifyTelegram: false,
          onSocket: (conn) => pairingSockets.set(phone, conn),
          onPaired: async (conn, number) => {
            log(`number ${number} accepted the code — starting full session`);
            await sessionStore.add(number);
            await sessionStore.setActive(number, true);
            await users.setNumberOwner(number, req.user.id).catch(() => {});
            pairing.delete(number);
            pairingSockets.delete(number);
            // This socket only carried the pairing handshake; close it and let
            // the close handler bring up the real session with all handlers.
            setTimeout(() => {
              try {
                conn.end(undefined);
              } catch {}
            }, 1200);
            setTimeout(() => {
              if (!activeSessions.has(number)) startSession(number);
            }, 12000);
          },
        });
      } catch (e) {
        lastError = e;
        const retryable = /closed|timed out|timeout|Connection Failure|ECONNRESET/i.test(e.message || '');
        if (!retryable || attempt === 2) throw e;
        log(`pairing attempt ${attempt} failed for ${phone} (${e.message}) — retrying once`);
        await wipeSession(phone);
        await sleep(4000);
      }
    }

    const display = asDisplayCode(code);
    pairing.set(phone, { phone, code: display, at: Date.now(), userId: req.user.id });
    await users.setNumberOwner(phone, req.user.id);
    log(`pairing code issued for ${phone}`);
    res.json({
      ok: true,
      phone,
      code: display,
      formatted: display,
      expiresIn: Math.round(PAIR_TTL_MS / 1000),
    });
  } catch (e) {
    log(`pair failed for ${phone}: ${e.message}`);
    pairing.delete(phone);
    await users.removeNumberOwner(phone).catch(() => {});
    res.status(502).json({
      error:
        e.message === 'This number is already registered.'
          ? 'WhatsApp says this number is already linked. Open WhatsApp → Linked devices, remove the old entry, then try again.'
          : `WhatsApp refused the pairing code (${e.message}). Check the number and try again in a minute.`,
    });
  }
});

app.post('/api/unpair', requireUserApi, async (req, res) => {
  const requested = String((req.body && req.body.phone) || '').replace(/[^0-9]/g, '');
  const owned = await users.numbersForUser(req.user.id);
  const target = requested || owned[0];
  if (!target || !owned.includes(String(target))) {
    return res.status(404).json({ error: 'No paired number on this account.' });
  }

  const conn = activeSessions.get(target);
  if (conn) {
    try {
      await conn.logout();
    } catch {
      try {
        conn.end(undefined);
      } catch {}
    }
  }
  await wipeSession(target);
  pairing.delete(String(target));
  pairingSockets.delete(String(target));
  await sessionStore.remove(String(target));
  await users.removeNumberOwner(String(target)).catch(() => {});
  log(`unlinked ${target} for ${req.user.email}`);
  res.json({ ok: true, phone: String(target) });
});

// ─── Diagnostics ─────────────────────────────────────────────────────────────
// Loads the parts that only fail at message time (the command engine pulls in
// native modules) so a broken deployment is visible before a number is paired.
app.get('/api/diag', requireUserApi, async (req, res) => {
  const out = { node: process.version, db: kv.enabled() ? 'postgres' : 'none' };
  const probe = (name, fn) => {
    try {
      const value = fn();
      out[name] = value === undefined ? 'ok' : value;
    } catch (e) {
      out[name] = 'error: ' + e.message.split('\n')[0];
    }
  };
  probe('case', () => {
    const c = require('./case');
    return typeof c === 'function' ? 'ok' : 'loaded:' + typeof c;
  });
  probe('canvas', () => (require('canvas'), 'ok'));
  probe('sharp', () => (require('sharp'), 'ok'));
  probe('baileys', () => {
    const b = require('mzazibaileys');
    return b.makeWASocket ? 'ok' : 'loaded';
  });
  try {
    const prisma = require('./lib/prismaClient');
    await prisma.$queryRawUnsafe('SELECT 1');
    out.prisma = 'ok';
  } catch (e) {
    out.prisma = 'error: ' + e.message.split('\n')[0];
  }
  try {
    out.users = await users.countUsers();
  } catch (e) {
    out.users = 'error: ' + e.message.split('\n')[0];
  }
  res.json(out);
});

function diagAllowed(req) {
  const token = process.env.DIAG_TOKEN;
  return Boolean(token) && req.get('x-diag-token') === token;
}

// ─── YouTube credentials (cookies / proxy) ──────────────────────────────────
// Token-protected: the panel has no owner role, and these are account-grade
// values. GET reports status only — the cookie text is never echoed back.
app.get('/api/diag/yt-credentials', async (req, res) => {
  if (!diagAllowed(req)) return res.status(404).json({ error: 'not found' });
  try {
    res.json({ ok: true, ...(await require('./lib/ytCredentials').status()) });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// A YouTube cookie jar is bigger than the 32 kB default body limit.
app.post('/api/diag/yt-credentials', express.json({ limit: '1mb' }), async (req, res) => {
  if (!diagAllowed(req)) return res.status(404).json({ error: 'not found' });
  const { cookies, proxy } = req.body || {};
  if (!cookies && !proxy) return res.status(400).json({ ok: false, error: 'send cookies and/or proxy' });

  const creds = require('./lib/ytCredentials');
  const saved = {};
  try {
    if (cookies) saved.cookies = await creds.set('cookies', cookies);
    if (proxy) saved.proxy = await creds.set('proxy', proxy);
    res.json({ ok: true, saved });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message, saved });
  }
});

app.delete('/api/diag/yt-credentials', async (req, res) => {
  if (!diagAllowed(req)) return res.status(404).json({ error: 'not found' });
  const what = String(req.query.what || '');
  if (!['cookies', 'proxy'].includes(what)) {
    return res.status(400).json({ ok: false, error: 'what=cookies|proxy' });
  }
  try {
    res.json({ ok: true, ...(await require('./lib/ytCredentials').clear(what)) });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ─── Audio diagnostic ───────────────────────────────────────────────────────
// `.play` depends on YouTube handing this server a usable audio URL, and that
// answer depends on the egress IP. This runs the resolver without touching
// WhatsApp so a failure can be read as data instead of guessed at from a chat
// message. Token-protected like the pairing probe: it costs requests.
app.get('/api/diag/audio', async (req, res) => {
  const token = process.env.DIAG_TOKEN;
  if (!token || req.get('x-diag-token') !== token) return res.status(404).json({ error: 'not found' });

  const query = String(req.query.q || 'Faded Alan Walker').slice(0, 120);
  const started = Date.now();
  try {
    const result = await require('./lib/ytAudio').resolveAudio(query);
    res.json({
      ok: true,
      query,
      title: result.title,
      channel: result.channel,
      duration: result.duration,
      client: result.client,
      mime: result.mime,
      bitrate: result.bitrate,
      bytes: result.buffer.length,
      truncated: result.truncated,
      ms: Date.now() - started,
    });
  } catch (e) {
    res.json({ ok: false, query, error: e.message, ms: Date.now() - started });
  }
});

// ─── Pairing diagnostic ─────────────────────────────────────────────────────
// Runs one real pairing attempt against a number and returns what the WhatsApp
// socket said while doing it. Guarded by DIAG_TOKEN because it can be pointed at
// any number.
app.get('/api/diag/pair', async (req, res) => {
  const token = String(process.env.DIAG_TOKEN || '');
  if (!token || req.get('x-diag-token') !== token) return res.status(404).json({ error: 'not found' });

  const phone = validatePhoneNumber(String(req.query.phone || '').replace(/[^0-9]/g, ''));
  if (!phone) return res.status(400).json({ error: 'phone required' });

  logbuffer.drain();
  const updates = [];
  const started = Date.now();
  let conn = null;

  // Stale credentials from an earlier attempt make the server answer 401, which
  // looks like a different bug. Always diagnose from a clean slate.
  await wipeSession(phone);

  try {
    const code = await requestPairingCode(phone, null, {
      notifyTelegram: false,
      onSocket: (socket) => {
        conn = socket;
        socket.ev.on('connection.update', (u) => {
          updates.push({
            at: Date.now() - started,
            connection: u.connection || null,
            statusCode: u.lastDisconnect?.error?.output?.statusCode || null,
            reason: u.lastDisconnect?.error?.message || null,
            qr: Boolean(u.qr),
          });
        });
      },
    });

    // Give the socket time to log whatever the server answered.
    await sleep(6000);

    res.json({
      ok: true,
      phone,
      code,
      socketOpen: Boolean(conn && conn.ws && conn.ws.isOpen),
      updates,
      log: logbuffer.tail(60),
    });
  } catch (e) {
    res.status(502).json({
      ok: false,
      phone,
      error: e.message,
      statusCode: e.output?.statusCode || null,
      updates,
      log: logbuffer.tail(60),
    });
  }
});

app.use((req, res) => res.status(404).json({ error: 'not found' }));

// ─── Boot ────────────────────────────────────────────────────────────────────
async function boot() {
  fs.mkdirSync('./database', { recursive: true });
  fs.mkdirSync('./database/sessions', { recursive: true });

  await kv.init();
  await users.init();

  // Cookies/proxy for YouTube live in Postgres because lib/bin/ is wiped on
  // every deploy; write them back before any session can run .play.
  try {
    const restored = await require('./lib/ytCredentials').materialize();
    if (restored.cookies || restored.proxy) {
      log(`youtube credentials restored (${Object.entries(restored).filter(([, v]) => v).map(([k]) => k).join(', ')})`);
    }
  } catch (e) {
    log(`youtube credentials not restored: ${e.message}`);
  }

  // The command registry lives on mzazi.shop, and nothing else in this entry
  // point ever fetched it — so every number paired here booted with an empty
  // command set and `.ping` answered "Commands are not loaded yet" until the
  // owner ran `.synccmd` by hand. index.js has always synced at boot; do the
  // same here, and keep re-syncing on the same 30-minute cadence.
  syncRemoteCommands()
    .then((r) => {
      if (r.ok) log(`command registry synced (${r.data.commands.length})`);
      else log(`command registry sync failed: ${r.error}`);
    })
    .catch(() => {});
  setInterval(() => {
    syncRemoteCommands().catch(() => {});
  }, 30 * 60 * 1000).unref?.();

  await sessionStore.restore();
  sessionStore.startMirror();

  // Report heartbeat + pick up website pairing requests (bot_control). The web
  // entry point used to skip this, so the account was online on its own panel
  // while mzazi.shop still believed MZAZI XMD was offline and refused to queue
  // a pairing. Started after the store is restored so the first heartbeat
  // already lists the right numbers.
  try {
    require('./lib/botTelemetry').start();
    log('site telemetry started (heartbeat + bot_control)');
  } catch (e) {
    log(`site telemetry failed to start: ${e.message}`);
  }

  const rows = sessionStore.list();
  if (rows.length) log(`restored ${rows.length} paired number(s) from the database`);

  app.listen(PORT, () => {
    log(`listening on :${PORT} (accounts: signup ${ALLOW_SIGNUP ? 'open' : 'closed'})`);
  });

  // Sessions boot in the background so the panel answers immediately.
  for (const row of rows) {
    if (row.active === false) continue;
    if (!(await hasCreds(row.number))) {
      log(`no stored credentials for ${row.number} — marking inactive`);
      await sessionStore.setActive(row.number, false);
      continue;
    }
    startSession(row.number);
  }
}

// ─── Watchdog ────────────────────────────────────────────────────────────────
// A dropped socket that never fired its close handler, or a container restart
// mid-reconnect, would otherwise leave the number silently offline.
setInterval(() => {
  for (const row of sessionStore.list()) {
    if (row.active === false) continue;
    const pending = pairing.get(String(row.number));
    if (pending && Date.now() - pending.at < 4 * 60 * 1000) continue;
    if (activeSessions.has(row.number) || connecting.has(row.number)) continue;
    startSession(row.number);
  }
}, 45000).unref?.();

// ─── Keep-alive ──────────────────────────────────────────────────────────────
// Render's free plan sleeps after 15 minutes without traffic; a sleeping bot is
// an offline bot. Pinging our own public URL counts as traffic.
const SELF_URL = process.env.RENDER_EXTERNAL_URL || process.env.SELF_URL || '';
if (SELF_URL) {
  const http = require('http');
  const https = require('https');
  const ping = () => {
    const url = `${SELF_URL.replace(/\/$/, '')}/health`;
    const lib = url.startsWith('https') ? https : http;
    const req = lib.get(url, (r) => r.resume());
    req.on('error', () => {});
    req.setTimeout(20000, () => req.destroy());
  };
  setTimeout(ping, 60000).unref?.();
  setInterval(ping, 10 * 60 * 1000).unref?.();
  log(`keep-alive pings → ${SELF_URL}`);
}

// ─── Shutdown ────────────────────────────────────────────────────────────────
async function shutdown(signal) {
  log(`${signal} — flushing credentials`);
  try {
    await authState.flushAll();
    await kv.set('sessions:list', JSON.stringify(sessionStore.list())).catch(() => {});
  } catch {}
  setTimeout(() => process.exit(0), 500).unref?.();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

process.on('unhandledRejection', (e) => log('unhandled rejection:', (e && e.message) || e));
process.on('uncaughtException', (e) => log('uncaught exception:', (e && e.message) || e));

boot().catch((e) => {
  console.error('[web] boot failed:', e);
  process.exit(1);
});
