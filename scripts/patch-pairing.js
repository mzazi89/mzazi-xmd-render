#!/usr/bin/env node
// ─────────────────────────────────────────────────────────────────────────────
// FIX: the mzazibaileys fork ships a hardcoded pairing code.
//
//   const pairingCode = customPairingCode ?? (process.env.MZAZI_PAIRING_CODE || 'MZAZIBOT');
//
// The pairing code is not chosen by WhatsApp — the companion generates it and
// the phone derives the same key from the characters you type (Crockford base32,
// 8 characters, via `derivePairingCodeKey`). The fork's branded "MZAZIBOT" looks
// right but is not valid Crockford (I and O are excluded from the alphabet), so
// the phone derives a different key and WhatsApp answers
// "Couldn't link device — check the phone number is correct".
//
// This script rewrites that one line to do what upstream Baileys does:
//
//   bytesToCrockford(randomBytes(5))   → a real, random, 8-character code
//
// It runs from postinstall, is idempotent, syntax-checks the patched file, and
// fails the build loudly if the pattern disappears in a future fork version.
// ─────────────────────────────────────────────────────────────────────────────
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const TARGET = path.join(__dirname, '..', 'node_modules', 'mzazibaileys', 'lib', 'Socket', 'socket.js');

const MARKER = '// xmd-real-pairing';

const ORIGINAL =
  "        const pairingCode = customPairingCode ?? (process.env.MZAZI_PAIRING_CODE || 'MZAZIBOT');";

const REPLACEMENT = `        // xmd-real-pairing — upstream Baileys generates a random Crockford code and
        // the phone derives the same key from the characters the user types. A fixed
        // branded string (e.g. MZAZIBOT) is not valid Crockford, so the key never
        // matches and WhatsApp reports "Couldn't link device".
        const pairingCode =
            customPairingCode && /^[0-9A-HJ-NP-TV-Z]{8}$/.test(customPairingCode)
                ? customPairingCode
                : bytesToCrockford(randomBytes(5));`;

function syntaxCheck(file) {
  // The file is an ES module; --check parses as ESM only for .mjs, so test a copy.
  const tmp = path.join(os.tmpdir(), `patch-pairing-${process.pid}.mjs`);
  fs.copyFileSync(file, tmp);
  try {
    execFileSync(process.execPath, ['--check', tmp], { stdio: 'pipe' });
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function main() {
  if (!fs.existsSync(TARGET)) {
    console.log('[patch-pairing] mzazibaileys not installed yet — nothing to do');
    return;
  }

  let source = fs.readFileSync(TARGET, 'utf8');

  if (source.includes(MARKER)) {
    console.log('[patch-pairing] already applied');
    return;
  }

  // Upstream Baileys: no branding to remove, it already generates a real code.
  if (!source.includes(ORIGINAL) && source.includes('bytesToCrockford(randomBytes(5))')) {
    console.log('[patch-pairing] upstream Baileys detected — real codes already, nothing to patch');
    syntaxCheck(TARGET);
    return;
  }

  if (!source.includes(ORIGINAL)) {
    throw new Error(
      '[patch-pairing] could not find the hardcoded pairing code in ' +
        TARGET +
        '. The fork changed; re-check requestPairingCode() before deploying — a branded ' +
        'code cannot be linked by WhatsApp.'
    );
  }

  fs.writeFileSync(TARGET, source.replace(ORIGINAL, REPLACEMENT));

  const patched = fs.readFileSync(TARGET, 'utf8');
  if (!patched.includes(MARKER) || patched.includes("'MZAZIBOT'")) {
    throw new Error('[patch-pairing] patch verification failed');
  }
  syntaxCheck(TARGET);

  console.log('[patch-pairing] pairing code is now generated for real (Crockford, 8 chars)');
}

main();
