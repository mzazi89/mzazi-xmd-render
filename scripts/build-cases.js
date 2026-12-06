#!/usr/bin/env node
// ─────────────────────────────────────────────────────────────────────────────
// Build the in-file command switch.
//
//   npm run cases:build            # rewrite the generated region of case.js
//   npm run cases:build -- --check # verify it is current, write nothing
//
// Every command lives in lib/commands.pack.json (see scripts/pull-commands.js).
// This script turns that pack into literal `case 'name': { … }` blocks inside
// case.js, in the form the dispatcher expects:
//
//     case 'ping': {
//         const latency = Date.now() - startTime;
//         …
//     }
//     break;
//
// Why generate instead of hand-write: 1257 commands, 1.3 MB of bodies. Hand
// editing is not reviewable, and a single mismatched brace would take the whole
// bot down — every command, not one.
//
// Why bodies are NOT re-indented: their text contains template literals holding
// the actual WhatsApp message cards. Re-indenting a line inside a backtick
// literal changes what the customer reads, so the bodies are copied byte for
// byte and only the `case` labels are placed by this script.
// ─────────────────────────────────────────────────────────────────────────────
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const PACK = path.join(ROOT, 'lib', 'commands.pack.json');
const CASE = path.join(ROOT, 'case.js');
const CHECK_ONLY = process.argv.includes('--check');

const BEGIN = '          // ─── BEGIN GENERATED COMMAND CASES ───────────────────────────────────────';
const END = '          // ─── END GENERATED COMMAND CASES ─────────────────────────────────────────';

// The anchor the generated switch replaces. Present in case.js exactly once.
const ANCHOR = '          await runRemoteCommand(remoteCmd, buildCommandContext());';

// Same parameter names the old `new Function(...)` path used, so a body that
// compiled there compiles here.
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

function readPack() {
  const pack = JSON.parse(fs.readFileSync(PACK, 'utf8'));
  const commands = (pack.commands || []).filter(
    (c) => c && c.name && c.enabled !== false && typeof c.code === 'string' && c.code.trim()
  );
  if (!commands.length) throw new Error('lib/commands.pack.json has no usable commands');
  return { pack, commands };
}

/**
 * One command → its case labels and its block.
 *
 * Aliases become extra labels on the SAME block, exactly like the runtime
 * lookup did: `case 'upper': case 'uppercase': { … } break;`. An alias that is
 * also a command name is dropped here — the name wins in the old lookup, and
 * emitting both would make the case list lie about which body runs.
 */
function renderCase(cmd, names) {
  const labels = [cmd.name, ...(cmd.aliases || []).filter((a) => a && a !== cmd.name && !names.has(a))];
  const head = labels.map((l) => `            case ${JSON.stringify(l)}:`).join('\n');
  // Bodies are reproduced verbatim: see the header note about template literals.
  const body = cmd.code.replace(/\s+$/, '');
  return `${head} {\n${body}\n            }\n            break;`;
}

function render(commands) {
  const names = new Set(commands.map((c) => c.name));
  const labelWidth = String(commands.length).length;

  const out = [];
  out.push(BEGIN);
  out.push('          // Generated file region — do not edit by hand.');
  out.push(`          // ${commands.length} command(s), built by \`npm run cases:build\` from`);
  out.push('          // lib/commands.pack.json. A command that is edited in the admin panel reaches');
  out.push('          // this file only through `npm run commands:pull && npm run cases:build`;');
  out.push('          // until then it still runs from the live row in the default branch below.');
  out.push('          //');
  out.push('          // Bodies are deliberately not re-indented: they contain template literals');
  out.push('          // holding the message cards, where leading spaces are visible text.');
  out.push('          //');
  out.push('          // ── scope the command bodies used to get from the old evaluator ──────');
  out.push('          // Commands used to run through `new Function(...)` with a patch header');
  out.push('          // that declared a few names for them. In this shared scope those names');
  out.push('          // must exist too, or every body that touches them dies with');
  out.push('          // "X is not defined". Keep the list to what the header provided.');
  out.push('          const mzaziSiteUrl = config.mzaziSiteUrl || "https://mzazi.shop";');
  out.push('          const mzaziApiKey = config.mzaziApiKey || "";');
  out.push('');
  out.push('          // Optional deps: a missing one must break only the commands that use');
  out.push('          // it, never the whole switch (that is what happened when the header');
  out.push('          // required ytmusic-api eagerly — all 1257 commands failed).');
  out.push('          let sharp;');
  out.push('          try { sharp = require("sharp"); } catch (e) { sharp = null; }');
  out.push('          let YTMusic;');
  out.push('          try { YTMusic = require("ytmusic-api"); } catch (e) {');
  out.push('            YTMusic = class { constructor() { throw new Error("ytmusic-api is not installed (npm install ytmusic-api)"); } };');
  out.push('          }');
  out.push('');
  out.push('          // Baileys\' jidDecode returns undefined for anything without an "@",');
  out.push('          // and several bodies destructure it directly:');
  out.push('          //   const { user } = jidDecode(jid)  →  "Cannot destructure property');
  out.push('          //   \'user\' of \'jidDecode(...)\' as it is undefined". The evaluator');
  out.push('          // used to shim this; keep the shim.');
  out.push('          const jidDecode = (jid) => {');
  out.push('            if (!jid || typeof jid !== "string") return { user: "unknown", server: "unknown" };');
  out.push('            const i = jid.indexOf("@");');
  out.push('            if (i < 0) return { user: jid, server: "unknown" };');
  out.push('            return { user: jid.slice(0, i) || "unknown", server: jid.slice(i + 1) || "unknown" };');
  out.push('          };');
  out.push('');
  out.push('          // Baileys messages have no `chat` field — that is a convention of other');
  out.push('          // serializers. The old header filled it in per command, because');
  out.push('          // `!m.chat` silently no-opped every hosted command. Fill it once here:');
  out.push('          // without it `mzazi.sendMessage(m.chat, …)` passes undefined down to');
  out.push('          // Baileys, which decodes it and throws TypeError before sending.');
  out.push('          if (m && !m.chat) m.chat = (m.key && m.key.remoteJid) || (typeof sender !== "undefined" ? sender : undefined);');
  out.push('');
  out.push('          switch (command) {');

  for (const cmd of commands) {
    out.push(renderCase(cmd, names));
  }

  out.push('            default: {');
  out.push('              // Not in this switch: either a command authored since the last build,');
  out.push('              // or one from the live sync. Run its row the way it ran before.');
  out.push('              await runRemoteCommand(remoteCmd, buildCommandContext());');
  out.push('            }');
  out.push('            break;');
  out.push('          }');
  out.push(END);

  return out.join('\n') + '\n';
}

function splice(source, block) {
  const start = source.indexOf(BEGIN);
  const end = source.indexOf(END);

  if (start !== -1 && end !== -1 && end > start) {
    return source.slice(0, start) + block + source.slice(end + END.length + 1);
  }

  // First build: the anchor is the old single-line executor call.
  const anchorAt = source.indexOf(ANCHOR);
  if (anchorAt === -1) {
    throw new Error(
      'anchor not found — case.js no longer contains the executor call and has no generated region'
    );
  }
  if (source.indexOf(ANCHOR, anchorAt + 1) !== -1) {
    throw new Error('anchor is ambiguous — it appears more than once in case.js');
  }
  return source.slice(0, anchorAt) + block + source.slice(anchorAt + ANCHOR.length);
}

/** Syntax-check the switch exactly as it will be parsed, without writing it. */
function verify(block) {
  // Strip the marker comments (they contain no code) and compile the rest as an
  // async function body with every context name as a parameter.
  const code = block
    .split('\n')
    .filter((l) => !l.trim().startsWith('//'))
    .join('\n');
  // eslint-disable-next-line no-new-func
  new Function(
    ...CONTEXT_KEYS,
    'remoteCmd', 'buildCommandContext', 'runRemoteCommand', 'config',
    `return (async () => {\n${code}\n})()`
  );
}

function main() {
  const { pack, commands } = readPack();
  const block = render(commands);

  verify(block);

  const source = fs.readFileSync(CASE, 'utf8');
  const next = splice(source, block);

  const kb = (n) => `${(n / 1024).toFixed(0)} KB`;
  console.log(`pack: ${commands.length} commands, ${kb(pack.commands.reduce((n, c) => n + (c.code || '').length, 0))} of code`);
  console.log(`switch: ${block.split('\n').length} lines, ${kb(block.length)} — compiles`);
  console.log(`case.js: ${kb(source.length)} → ${kb(next.length)}`);

  if (CHECK_ONLY) {
    console.log(next === source ? '\ncase.js is current.' : '\ncase.js is STALE — run npm run cases:build.');
    process.exitCode = next === source ? 0 : 1;
    return;
  }

  if (next === source) {
    console.log('\nNothing changed.');
    return;
  }

  fs.writeFileSync(CASE, next);
  console.log('\nWrote case.js. Run `node --check case.js` before committing.');
}

try {
  main();
} catch (err) {
  console.error('\n' + (err && err.message ? err.message : err));
  process.exitCode = 1;
}
