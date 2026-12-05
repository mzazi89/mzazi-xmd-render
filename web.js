// ─────────────────────────────────────────────────────────────────────────────
// MZAZI XMD — Render entry point + web pairing panel.
//
// This is the same bot as index.js (same whatsapp.js, same case.js, same command
// set) started without the Telegram side:
//
//   index.js   Telegram bot  →  pairing codes typed into Telegram
//   web.js     this file     →  pairing codes issued on the panel page
//
// What the web entry adds:
//   • GET  /              the pairing panel (one number at a time)
//   • POST /api/pair      phone number → WhatsApp pairing code
//   • GET  /api/state     live connection state for the panel
//   • POST /api/unpair    unlink the paired number (removes it from the phone)
//   • GET  /health        health check / Render keep-alive target
//
// Sessions survive restarts because credentials live in Postgres (lib/authState)
// — Render's free plan has no disk.
// ─────────────────────────────────────────────────────────────────────────────
require('dotenv').config();
require('./lib/logGuard');

const fs = require('fs');
const path = require('path');
const express = require('express');

const config = require('./settings');
const kv = require('./lib/kv');
const authState = require('./lib/authState');
const sessionStore = require('./lib/sessionStore');
const { validatePhoneNumber, formatPairingCode } = require('./helper/generate');

const {
  connectToWhatsApp,
  requestPairingCode,
  activeSessions,
  sessionTelemetry,
} = require('./whatsapp');

const PORT = parseInt(process.env.PORT || '3000', 10);
const PANEL_PASSWORD = (process.env.PANEL_PASSWORD || '').trim();
const MAX_SESSIONS = Math.max(1, parseInt(process.env.MAX_SESSIONS || '1', 10));

const startedAt = Date.now();

// One pairing in flight at a time: each request opens a WhatsApp socket and asks
// for a code, and a burst of them looks like an attack from the number.
let pairingInFlight = null; // { phone, at }

// Phones currently being (re)connected, so the watchdog cannot open a second
// socket for the same number.
const connecting = new Set();

function log(...args) {
  console.log('[web]', ...args);
}

// ─── Auth (panel password) ───────────────────────────────────────────────────
function panelKeyFrom(req) {
  return String(
    req.get('x-panel-key') || req.query.key || (req.body && req.body.key) || ''
  ).trim();
}

function requirePanelKey(req, res, next) {
  if (!PANEL_PASSWORD) return next(); // open panel: local/dev runs only
  if (panelKeyFrom(req) === PANEL_PASSWORD) return next();
  return res.status(401).json({ error: 'Panel password required' });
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

async function startSession(number) {
  if (connecting.has(number) || activeSessions.has(number)) return;
  connecting.add(number);
  try {
    log(`starting session ${number}`);
    await connectToWhatsApp(number, null);
  } catch (e) {
    log(`session ${number} failed to start: ${e.message}`);
  } finally {
    // Hold the guard briefly: connectToWhatsApp returns before the socket opens.
    setTimeout(() => connecting.delete(number), 20000).unref?.();
  }
}

// ─── HTTP app ────────────────────────────────────────────────────────────────
const app = express();
app.use(express.json({ limit: '32kb' }));
app.use((req, res, next) => {
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Referrer-Policy', 'no-referrer');
  next();
});

app.get('/health', async (req, res) => {
  const rows = registry();
  res.json({
    status: 'ok',
    service: 'MZAZI XMD',
    version: '1.0.0',
    uptime: Math.floor((Date.now() - startedAt) / 1000),
    db: kv.enabled() ? (kv.initError() ? 'error' : 'postgres') : 'none',
    keepAlive: SELF_URL || null,
    sessions: rows.map((r) => ({ number: r.number, online: r.online })),
    time: new Date().toISOString(),
  });
});

// ─── Diagnostics ─────────────────────────────────────────────────────────────
// Loads the parts that only fail at message time (the command engine pulls in
// native modules) so a broken deployment is visible before a number is paired.
app.get('/api/diag', requirePanelKey, async (req, res) => {
  const out = { node: process.version, db: kv.enabled() ? 'postgres' : 'none' };
  const probe = (name, fn) => {
    try {
      const value = fn();
      out[name] = value === undefined ? 'ok' : value;
    } catch (e) {
      out[name] = 'error: ' + e.message;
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
  res.json(out);
});

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'pair.html'));
});

app.get('/api/state', requirePanelKey, async (req, res) => {
  const rows = registry();
  res.json({
    service: config.botName,
    protected: Boolean(PANEL_PASSWORD),
    db: kv.enabled() ? (kv.initError() ? 'error' : 'postgres') : 'none',
    uptime: Math.floor((Date.now() - startedAt) / 1000),
    sessions: rows,
    pairing: pairingInFlight
      ? { phone: pairingInFlight.phone, requestedAt: pairingInFlight.at }
      : null,
  });
});

app.post('/api/pair', requirePanelKey, async (req, res) => {
  const raw = String((req.body && req.body.phone) || '').replace(/[^0-9]/g, '');
  const phone = validatePhoneNumber(raw);
  if (!phone) {
    return res.status(400).json({
      error:
        'Enter the number in full international format, digits only — country code first, no + and no leading 0. Example: 254712345678',
    });
  }

  const rows = registry();
  const already = rows.find((r) => String(r.number) === phone);
  if (already && already.online) {
    return res.json({ already: true, phone, message: 'This number is already connected.' });
  }

  // One number at a time on this deployment.
  const others = rows.filter((r) => String(r.number) !== phone && r.active !== false);
  if (others.length >= MAX_SESSIONS) {
    return res.status(409).json({
      error: `This deployment is already paired with +${others[0].number}. Unlink it first — one number at a time.`,
    });
  }

  if (pairingInFlight && Date.now() - pairingInFlight.at < 25000) {
    return res.status(429).json({
      error: `A code was just requested for +${pairingInFlight.phone}. Give it a moment before asking again.`,
    });
  }

  if (await hasCreds(phone)) {
    // Credentials exist and the socket is not online: a fresh code cannot be
    // issued for a registered session — it has to be unlinked first.
    return res.status(409).json({
      error:
        'This number already has a stored session. If it is not connecting, unlink it first, then pair again.',
    });
  }

  pairingInFlight = { phone, at: Date.now() };
  try {
    const code = await requestPairingCode(phone, null, {
      notifyTelegram: false,
      onPaired: async (conn, number) => {
        log(`number ${number} accepted the code — starting full session`);
        await sessionStore.add(number);
        await sessionStore.setActive(number, true);
        // This socket only carried the pairing handshake. Close it and let the
        // close handler bring up the real session with all handlers attached.
        setTimeout(() => {
          try {
            conn.end(undefined);
          } catch {}
        }, 1200);
        // The close handler in whatsapp.js normally brings the real session up.
        // Only start one if it has not, and never alongside it: two sockets on
        // one credential pair is a Bad MAC loop.
        setTimeout(() => {
          if (!activeSessions.has(number)) startSession(number);
        }, 12000);
      },
    });
    res.json({
      ok: true,
      phone,
      code,
      formatted: formatPairingCode(String(code).replace(/-/g, '')),
    });
  } catch (e) {
    log(`pair failed for ${phone}: ${e.message}`);
    res.status(500).json({
      error:
        e.message === 'This number is already registered.'
          ? 'This number is already registered on WhatsApp. Open WhatsApp → Linked devices and unlink the old entry, then try again.'
          : e.message || 'Could not request a pairing code.',
    });
  } finally {
    setTimeout(() => {
      if (pairingInFlight && pairingInFlight.phone === phone) pairingInFlight = null;
    }, 180000).unref?.();
  }
});

app.post('/api/unpair', requirePanelKey, async (req, res) => {
  const number = String((req.body && req.body.phone) || '').replace(/[^0-9]/g, '');
  const target = number || (registry()[0] || {}).number;
  if (!target) return res.status(400).json({ error: 'No paired number to unlink.' });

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
  activeSessions.delete(target);
  sessionTelemetry.delete(target);

  if (kv.enabled()) {
    await kv.del(`auth:${target}:creds`).catch(() => {});
    await kv.del(`auth:${target}:keys`).catch(() => {});
  }
  try {
    fs.rmSync(`./database/sessions/${target}`, { recursive: true, force: true });
  } catch {}

  await sessionStore.remove(target);
  log(`unlinked ${target}`);
  res.json({ ok: true, phone: target });
});

app.use((req, res) => res.status(404).json({ error: 'not found' }));

// ─── Boot ────────────────────────────────────────────────────────────────────
async function boot() {
  fs.mkdirSync('./database', { recursive: true });
  fs.mkdirSync('./database/sessions', { recursive: true });

  await kv.init();
  await sessionStore.restore();
  sessionStore.startMirror();

  const rows = sessionStore.list();
  if (rows.length) log(`restored ${rows.length} paired number(s) from the database`);

  app.listen(PORT, () => {
    log(`listening on :${PORT}${PANEL_PASSWORD ? ' (panel password set)' : ''}`);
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
    const pairing = pairingInFlight && pairingInFlight.phone === row.number;
    if (pairing && Date.now() - pairingInFlight.at < 240000) continue;
    if (activeSessions.has(row.number) || connecting.has(row.number)) continue;
    liveState(row.number);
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
// Render sends SIGTERM before killing the container; flush credentials first so a
// deploy cannot lose the handshake that just completed.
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
