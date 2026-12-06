import * as b from 'mzazibaileys';
import pino from 'pino';

const phone = process.argv[2];
const { state, saveCreds } = await b.useMultiFileAuthState('/tmp/probe-session-' + Date.now());
const sock = b.makeWASocket({
  auth: { creds: state.creds, keys: b.makeCacheableSignalKeyStore(state.keys, pino({ level: 'silent' })) },
  logger: pino({ level: 'silent' }),
  printQRInTerminal: false,
  browser: ['Mac', 'Chrome', '20.0.00'],
  markOnlineOnConnect: false,
});
sock.ev.on('creds.update', saveCreds);
sock.ev.on('connection.update', (u) => {
  if (u.connection === 'close') {
    const e = u.lastDisconnect?.error;
    console.log('[close] status:', e?.output?.statusCode, '| msg:', e?.message, '| data:', JSON.stringify(e?.data || {}).slice(0, 300));
  } else if (u.connection) {
    console.log('[conn]', u.connection);
  }
});
process.on('exit', () => {});
setTimeout(() => process.exit(0), 20000);
