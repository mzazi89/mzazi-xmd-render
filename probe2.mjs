import * as b from 'mzazibaileys';
import pino from 'pino';

const [phone, osName, browserName, ver] = [process.argv[2], process.argv[3] || 'Mac OS', process.argv[4] || 'Chrome', process.argv[5] || '121.0.0'];
const { version, isLatest } = await b.fetchLatestBaileysVersion();
console.log('latest WA version:', version.join('.'), 'isLatest:', isLatest);

const { state, saveCreds } = await b.useMultiFileAuthState('/tmp/probe2-' + Date.now());
const sock = b.makeWASocket({
  version,
  auth: { creds: state.creds, keys: b.makeCacheableSignalKeyStore(state.keys, pino({ level: 'silent' })) },
  logger: pino({ level: 'silent' }),
  printQRInTerminal: false,
  browser: [osName, browserName, ver],
  markOnlineOnConnect: false,
});
sock.ev.on('creds.update', saveCreds);
sock.ev.on('connection.update', (u) => {
  if (u.connection === 'open') console.log('[open]');
  if (u.connection === 'close') {
    const e = u.lastDisconnect?.error;
    console.log('[close] status:', e?.output?.statusCode, JSON.stringify(e?.data || {}));
  }
});
setTimeout(() => process.exit(0), 18000);
