// ─────────────────────────────────────────────────────────────────────────────
// YouTube credentials that survive a redeploy.
//
// YouTube answers this server's IP with HTTP 403 / "Sign in to confirm you're
// not a bot" for every player client, so `.play` cannot extract audio without a
// credential. yt-dlp can use one: `--cookies cookies.txt` and/or `--proxy`.
//
// The files it expects live in lib/bin/, which is ephemeral on Render — a
// cookies.txt uploaded today is gone after the next deploy and the command
// breaks again with no obvious reason. So the values are kept in Postgres
// (bot_kv) and written back to lib/bin/ at boot.
//
// They are set through /api/diag/yt-credentials, which requires the DIAG_TOKEN
// header: the panel has no owner role, and a cookie file is account-grade
// material that must not be writable by every signed-up user.
// ─────────────────────────────────────────────────────────────────────────────
'use strict';

const fs = require('fs');
const path = require('path');
const kv = require('./kv');

const BIN_DIR = path.join(__dirname, 'bin');
const FILES = {
  cookies: path.join(BIN_DIR, 'cookies.txt'),
  proxy: path.join(BIN_DIR, 'proxy.txt'),
};

const KEY = (what) => `yt:${what}`;

function ensureBin() {
  try {
    fs.mkdirSync(BIN_DIR, { recursive: true });
  } catch (e) {
    /* already there */
  }
}

/** Netscape cookie jars start with this header, or are tab separated lines. */
function looksLikeCookies(text) {
  const s = String(text || '');
  if (/^#\s*(Netscape\s+)?HTTP Cookie File/i.test(s.trim())) return true;
  return s.split('\n').some((line) => line.split('\t').length >= 6);
}

async function get(what) {
  if (!kv.enabled()) return null;
  try {
    return (await kv.get(KEY(what))) || null;
  } catch (e) {
    return null;
  }
}

/** Store a value and write it where yt-dlp looks for it. */
async function set(what, value) {
  if (!FILES[what]) throw new Error(`unknown credential "${what}"`);
  const clean = String(value || '').trim();
  if (!clean) throw new Error('value is empty');

  if (what === 'cookies' && !looksLikeCookies(clean)) {
    throw new Error('that does not look like a cookies.txt (Netscape format expected)');
  }
  if (what === 'proxy' && !/^(https?|socks4|socks5):\/\//i.test(clean)) {
    throw new Error('proxy must start with http://, https://, socks4:// or socks5://');
  }

  ensureBin();
  fs.writeFileSync(FILES[what], clean + '\n', { mode: 0o600 });

  if (kv.enabled()) {
    await kv.set(KEY(what), clean);
    return { saved: true, persisted: true, bytes: clean.length };
  }
  return { saved: true, persisted: false, bytes: clean.length, note: 'DATABASE_URL is not set — file only, lost on restart' };
}

async function clear(what) {
  if (!FILES[what]) throw new Error(`unknown credential "${what}"`);
  try {
    fs.unlinkSync(FILES[what]);
  } catch (e) {
    /* already gone */
  }
  if (kv.enabled()) await kv.del(KEY(what));
  return { cleared: true };
}

/** Write whatever is stored back to disk. Called once at boot. */
async function materialize() {
  ensureBin();
  const out = { cookies: false, proxy: false };
  for (const what of Object.keys(FILES)) {
    const value = await get(what);
    if (!value) continue;
    try {
      fs.writeFileSync(FILES[what], value + '\n', { mode: 0o600 });
      out[what] = true;
    } catch (e) {
      /* a read-only disk still leaves the in-memory value for later */
    }
  }
  return out;
}

/** Status for diagnostics — never returns the cookie text itself. */
async function status() {
  const cookies = await get('cookies');
  const proxy = await get('proxy');
  return {
    cookies: cookies
      ? { set: true, bytes: cookies.length, lines: cookies.split('\n').length }
      : { set: false, fileOnDisk: fs.existsSync(FILES.cookies) },
    proxy: proxy ? { set: true, value: proxy } : { set: false },
    paths: { cookies: FILES.cookies, proxy: FILES.proxy },
  };
}

module.exports = { set, get, clear, materialize, status, looksLikeCookies, FILES };
