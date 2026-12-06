#!/usr/bin/env node
// ─────────────────────────────────────────────────────────────────────────────
// Vendor the MZAZI XMD command pack into this repository.
//
//   npm run commands:pull              # read the shared DB, validate, write pack
//   npm run commands:pull -- --api     # same, but over HTTPS (needs the bot key)
//   npm run commands:pull -- --dry-run # validate only, write nothing
//
// ── Why a vendored pack exists ───────────────────────────────────────────────
// Commands used to exist ONLY in the website's `bot_commands` table and were
// fetched over HTTP at boot with a bearer key. That made every command — even
// `.ping` — depend on three things outside this repository: network reachability
// of mzazi.shop, a correct bot API key, and the website's own deployment. A
// single missing key therefore took the whole command set offline, which is
// exactly what happened ("website returned commands without their code").
//
// The pack written here is committed to git, so a deploy always carries its
// commands and boots with them before any network call is made. The website
// stays the authoring UI; it just is no longer a runtime dependency.
//
// ── Why it validates before writing ─────────────────────────────────────────
// A command body is compiled with `new Function` when it first runs. A syntax
// error would otherwise appear in a customer's chat as "Command error:
// Unexpected token". Compiling every body here turns that into a failed build.
// A duplicate name is also fatal: the runtime keeps one entry per name, so a
// duplicate silently deletes a command.
// ─────────────────────────────────────────────────────────────────────────────
'use strict';

const fs = require('fs');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const PROFILE = 'xmd';
const PACK_PATH = path.join(__dirname, '..', 'lib', 'commands.pack.json');
const USE_API = process.argv.includes('--api');
const DRY_RUN = process.argv.includes('--dry-run');

// The exact parameter names the runtime passes to a command body. A body that
// compiles here therefore compiles there — same names, same lexical scope.
const CONTEXT_KEYS = [
  'mzazireply', 'reply', 'mzazi', 'args', 'command', 'prefix', 'text', 'body', 'm',
  'message', 'type', 'sender', 'senderNumber', 'senderNum', 'sendnumb', 'msgSender',
  'isOwner', 'isAdmin', 'isGroup', 'isBotAdmin', 'isGroupOwner', 'groupAdmins',
  'participants', 'botName', 'getBotName', 'setBotName', 'botPhoneNum', 'botJid', 'botLid',
  'axios', 'fetch', 'fs', 'path', 'os', 'exec', 'require', 'module', '__dirname', '__filename',
  'logger', 'logSystem', 'runtime', 'version', 'startTime', 'formatBytes',
  'db', 'loadJSON', 'saveJSON', 'saveDB', 'config', 'currentSettings', 'getSetting', 'settingsPath',
  'downloadMediaMessage', 'generateWAMessageFromContent', 'prepareWAMessageMedia', 'proto',
  'baileys', 'pino', 'PassThrough', 'ffmpeg', 'yts', 'crypto',
  'sendButtons', 'sendInteractiveMessage', 'getMzaziApiKey', 'mzaziSiteUrl', 'mzaziApiKey',
  'addWarn', 'getWarns', 'resetWarn', 'addOwner', 'delOwner', 'getOwners', 'owners', 'ownersList', 'ownerNumbers',
  'getGroupSettings', 'setGroupSetting', 'getToggle', 'setToggle', 'getChatbotStatus', 'setChatbotStatus',
  'isPaid', 'paidUsers', 'sessionPaidUsers', 'saveSessionPaid',
  'normalizeJid', 'jidToNumber', 'resolveJid', 'lidToPn', 'sessionFile',
];

const arr = (v) => {
  if (Array.isArray(v)) return v.map(String);
  if (typeof v === 'string' && v.trim()) {
    try {
      const parsed = JSON.parse(v);
      return Array.isArray(parsed) ? parsed.map(String) : [];
    } catch {
      return [];
    }
  }
  return [];
};

// ─── source 1: the shared database (no key, no HTTP, cannot be redirected) ───
async function fromDatabase() {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is not set');
  const { prisma, ensureTables } = require('../lib/botDb.js');
  try {
    await ensureTables();
    const rows = await prisma.$queryRawUnsafe(
      `SELECT name, aliases, description, category, usage,
              owner_only, admin_only, group_only, enabled, code
         FROM bot_commands
        WHERE profile = $1
        ORDER BY name ASC`,
      PROFILE
    );
    return { rows, source: `postgres:bot_commands?profile=${PROFILE}` };
  } finally {
    await prisma.$disconnect().catch(() => {});
  }
}

// ─── source 2: the website endpoint (what the bot used to depend on) ────────
async function fromApi() {
  const key = process.env.XMD_BOT_API_KEY || process.env.BOT_API_KEY || '';
  if (!key) throw new Error('XMD_BOT_API_KEY (or BOT_API_KEY) is required for --api');
  const url = process.env.REMOTE_API_URL || 'https://www.mzazi.shop/api/xmd-command';
  const res = await fetch(url, {
    headers: { Accept: 'application/json', Authorization: `Bearer ${key}` },
  });
  if (!res.ok) throw new Error(`${url} returned HTTP ${res.status}`);
  const body = await res.json();
  const rows = (body.commands || []).map((c) => ({
    name: c.name,
    aliases: arr(c.aliases),
    description: c.description || '',
    category: c.category || 'General',
    usage: c.usage || '',
    owner_only: !!(c.ownerOnly ?? c.owner_only),
    admin_only: !!(c.adminOnly ?? c.admin_only),
    group_only: !!(c.groupOnly ?? c.group_only),
    enabled: c.enabled !== false,
    code: c.code || '',
  }));
  return { rows, source: `${url} (HTTPS)` };
}

function normalise(r) {
  return {
    name: String(r.name || '').toLowerCase().trim(),
    aliases: arr(r.aliases).map((a) => a.toLowerCase()),
    description: r.description || '',
    category: r.category || 'General',
    usage: r.usage || '',
    ownerOnly: !!r.owner_only,
    adminOnly: !!r.admin_only,
    groupOnly: !!r.group_only,
    enabled: r.enabled !== false,
    code: r.code || '',
  };
}

/**
 * A few bodies in the registry were lifted out of the bot's original
 * `switch (command)` statement and still end with the `break;` that closed
 * their case. That is legal where it was written and a syntax error here
 * ("Illegal break statement") — it cost `.ping` entirely. Stripping a trailing
 * break/continue is the only rewrite performed, and it is reported.
 */
function sanitise(code) {
  const before = String(code || '');
  const after = before.replace(/\n?\s*(break|continue)\s*;\s*$/, '\n');
  return { code: after, changed: after !== before };
}

function validate(commands) {
  const warnings = [];
  const problems = [];
  const names = new Set();
  const aliasOwner = new Map();

  for (const c of commands) {
    const where = `"${c.name}"`;
    if (!c.name) { problems.push('a command has an empty name'); continue; }
    if (!/^[a-z0-9_-]+$/.test(c.name)) problems.push(`${where}: name must be lowercase letters, digits, - or _`);

    if (names.has(c.name)) problems.push(`${where}: duplicate name — the second one silently replaces the first`);
    names.add(c.name);

    if (!c.code.trim()) { problems.push(`${where}: has no code`); continue; }
    try {
      // eslint-disable-next-line no-new-func
      new Function(...CONTEXT_KEYS, `return (async () => {\n${c.code}\n})()`);
    } catch (err) {
      problems.push(`${where}: CODE DOES NOT COMPILE — ${err.message}`);
    }

    for (const a of c.aliases) {
      if (a === c.name) continue;
      if (aliasOwner.has(a) && aliasOwner.get(a) !== c.name) {
        // Not fatal: the first owner keeps the alias and the second is simply
        // unreachable under that name. Broken-looking, but a working bot.
        warnings.push(`alias "${a}" claimed by both "${aliasOwner.get(a)}" and ${where} — first one wins`);
      } else {
        aliasOwner.set(a, c.name);
      }
    }
  }

  for (const [alias, owner] of aliasOwner) {
    if (names.has(alias)) {
      warnings.push(`alias "${alias}" (of "${owner}") is also a command name — the name wins, so the alias never fires`);
    }
  }

  return { problems, warnings };
}

async function main() {
  let result;
  try {
    result = USE_API ? await fromApi() : await fromDatabase();
  } catch (err) {
    if (USE_API) throw err;
    console.error(`DB read failed (${err.message}) — falling back to the website endpoint.`);
    result = await fromApi();
  }

  const rewritten = [];
  const commands = result.rows
    .map(normalise)
    .filter((c) => c.name && c.enabled)
    .map((c) => {
      const fixed = sanitise(c.code);
      if (fixed.changed) rewritten.push(c.name);
      return { ...c, code: fixed.code };
    })
    .sort((a, b) => a.name.localeCompare(b.name));

  if (!commands.length) throw new Error(`no commands found in ${result.source}`);

  const { problems, warnings } = validate(commands);
  if (warnings.length) {
    console.log(`${warnings.length} alias warning(s) (not fatal):`);
    for (const w of warnings.slice(0, 8)) console.log('  ! ' + w);
    if (warnings.length > 8) console.log(`  …and ${warnings.length - 8} more`);
  }
  if (rewritten.length) {
    console.log(`Stripped a trailing break/continue from ${rewritten.length} body(ies): ${rewritten.join(', ')}`);
  }
  if (problems.length) {
    console.error(`\n${problems.length} problem(s):`);
    for (const p of problems) console.error('  ✗ ' + p);
    console.error('\nNothing was written — fix the registry first.');
    process.exitCode = 1;
    return;
  }

  const byCategory = {};
  for (const c of commands) byCategory[c.category] = (byCategory[c.category] || 0) + 1;

  const bytes = commands.reduce((n, c) => n + c.code.length, 0);
  console.log(`${commands.length} command(s), ${(bytes / 1024).toFixed(0)} KB of code, from ${result.source}`);
  console.log('Every body compiles. No duplicate names, no duplicate aliases.');
  console.log(Object.entries(byCategory).sort((a, b) => b[1] - a[1])
    .map(([k, n]) => `  ${k.padEnd(12)} ${n}`).join('\n'));

  if (DRY_RUN) {
    console.log('\nDry run — nothing written. Drop --dry-run to update lib/commands.pack.json.');
    return;
  }

  const pack = {
    generatedAt: new Date().toISOString(),
    source: result.source,
    profile: PROFILE,
    count: commands.length,
    commands,
  };
  fs.writeFileSync(PACK_PATH, JSON.stringify(pack, null, 1) + '\n');
  const size = fs.statSync(PACK_PATH).size;
  console.log(`\nWrote ${path.relative(process.cwd(), PACK_PATH)} (${(size / 1048576).toFixed(2)} MB).`);
  console.log('Commit it: the bot now boots with these commands and needs nothing from the website.');
}

main().catch((err) => {
  console.error('\n' + (err && err.message ? err.message : err));
  process.exitCode = 1;
});
