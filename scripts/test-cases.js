const fs = require('fs');
const path = require('path');
const CASE = path.join(__dirname, '..', 'case.js');
const src = fs.readFileSync(CASE, 'utf8');
const B = '          // ─── BEGIN GENERATED COMMAND CASES';
const E = '          // ─── END GENERATED COMMAND CASES';
const block = src.slice(src.indexOf(B), src.indexOf(E));
const code = block.split('\n').filter(l => !l.trim().startsWith('//')).join('\n');

const KEYS = ['mzazireply','reply','mzazi','args','command','prefix','text','body','m','message','type','sender','senderNumber','isOwner','isAdmin','isGroup','axios','fetch','fs','path','os','exec','require','logger','logSystem','runtime','version','startTime','formatBytes','db','loadJSON','saveJSON','config','crypto','yts','sharp','jidDecode','mzaziSiteUrl','mzaziApiKey','runRemoteCommand','remoteCmd','buildCommandContext'];

async function run(cmd, extra = {}) {
  const fn = new Function(...KEYS, `return (async () => { ${code} })()`);
  const out = [];
  const ctx = {
    command: cmd, prefix: '.', args: [], text: '', body: '',
    mzazireply: async (t) => out.push(String(t)),
    startTime: Date.now() - 1234,
    require, module, __dirname: '/root/work/build', __filename: '/root/work/build/x.js',
    fs: require('fs'), path: require('path'), crypto: require('crypto'), axios: require('axios'),
    config: { mzaziSiteUrl: 'https://mzazi.shop', mzaziApiKey: '' },
    runRemoteCommand: async () => out.push('<<remote fallback>>'),
    buildCommandContext: () => ({}),
    remoteCmd: {},
    ...extra,
  };
  await fn(...KEYS.map(k => ctx[k]));
  return out.join('\n---\n');
}

(async () => {
  console.log('=== ping ===');
  console.log((await run('ping')).slice(0, 400));
  console.log('\n=== uppercase (alias -> upper body) ===');
  console.log(await run('uppercase', { args: ['hello', 'world'], text: 'hello world' }));
  console.log('\n=== unknown command -> falls through to the live row ===');
  console.log(await run('definitely-not-a-command'));
})();
