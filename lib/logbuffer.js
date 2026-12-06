// ─────────────────────────────────────────────────────────────────────────────
// LOG CAPTURE — keep the last N Baileys log lines in memory.
//
// Pairing failures happen inside the WhatsApp socket, where Baileys logs the
// reason and returns nothing to the caller. With the logger at "silent" those
// lines vanish, which is why a failing pairing looked like a successful one.
// This keeps them readable at /api/diag/pair.
// ─────────────────────────────────────────────────────────────────────────────
'use strict';

const pino = require('pino');

const MAX = 300;
const buffer = [];

function write(line) {
  buffer.push(String(line).trim());
  if (buffer.length > MAX) buffer.splice(0, buffer.length - MAX);
}

function makeLogger() {
  const level = process.env.BAILEYS_LOG_LEVEL || 'error';
  const stream = {
    write(line) {
      write(line);
      if (level !== 'silent') process.stdout.write(line);
    },
  };
  return pino({ level }, stream);
}

function drain() {
  return buffer.splice(0, buffer.length);
}

function tail(n = 40) {
  return buffer.slice(-n);
}

module.exports = { makeLogger, drain, tail };
