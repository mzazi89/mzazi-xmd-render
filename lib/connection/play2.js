// =====================================================================
//  play2 — pemutar musik RICH (kartu HTML) by vanXone
//
//  .play2 <judul lagu | link youtube>
//
//  • Lagu langsung bunyi di dalam kartu (audio ditanam di kartu, tanpa unduh) + seek, ±10 detik, ulang, mute
//  • Lirik karaoke SINKRON dengan lagu (LRC dari lrclib.net): baris aktif menyala & ikut bergulir, ketuk baris = loncat ke situ
//    Tidak ada lirik bertimestamp -> tampil lirik biasa (bergulir mengikuti progres) / tulisan "lirik tidak ditemukan"
//  • Tampilan piringan hitam: warna kartu diambil otomatis dari sampul lagu
//
//  Pengaturan opsional di settings.js:
//    global.play2 = { clipSec: 0, kbps: 0, maxKB: 640, fallbackAudio: false, textDelay: 1.2 }
//      clipSec   = 0 -> lagu PENUH di kartu (default). Isi angka (detik) kalau mau dipotong
//      kbps      = 0 -> otomatis (default): lagu kecil dipakai asli, lagu besar dipadatkan sampai muat maxKB dengan durasi PENUH
//      maxKB     = batas ukuran audio di kartu, default 640. Naikkan (mis. 1500) kalau kartu masih terkirim, turunkan kalau tidak muncul
//      fallbackAudio = true -> kirim juga audio biasa setelah kartu (default mati)
// =====================================================================
'use strict'

const axios = require('axios')

const lazy = (p) => { try { return require(p) } catch { return null } }
const yt = lazy('./lib/connection/youtube')
const ffm = lazy('./lib/connection/ffm')
const richui = lazy('./lib/connection/richui')
const scriptmind = lazy('./lib/connection/scriptmind')
const ytultra = lazy('./lib/connection/ytultra')
const dl = lazy('./lib/connection/downloader')

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36'
const cfg = () => Object.assign({ clipSec: 0, kbps: 0, maxKB: 640, fallbackAudio: false }, global.play2 || {})

// ---------------------------------------------------------------- util
const esc = (s = '') => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')
const toSec = (d) => String(d || '').split(':').reverse().reduce((a, v, i) => a + (parseInt(v, 10) || 0) * 60 ** i, 0)
const mmss = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`
const jsonForScript = (o) => JSON.stringify(o).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')

// "Artis - Judul (Official Video) | Lyrics" -> { artist, track }
function splitTitle(title, channel) {
  let t = String(title || '')
    .replace(/[\[(【][^\])】]*(official|video|lyrics?|lirik|audio|mv|clip|visualizer|hd|4k|remaster|live|sound|fyp|tiktok|viral)[^\])】]*[\])】]/gi, ' ')
    .replace(/\b(official\s*(music\s*)?(video|audio)|lyric\s*video|video\s*clip|lirik|lyrics?)\b/gi, ' ')
    .replace(/\s*[|｜•]\s*.*$/, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
  let artist = String(channel || '').replace(/\s*-\s*Topic$/i, '').replace(/VEVO$/i, '').replace(/\s*official\s*$/i, '').trim()
  const m = t.match(/^(.{2,60}?)\s+[-–—]\s+(.{2,100})$/)
  if (m) { artist = m[1].trim(); t = m[2].trim() }
  return { artist, track: t.replace(/\s+(ft|feat)\.?\s.*$/i, '').trim() }
}

// ---------------------------------------------------------------- pencarian video
async function findVideo(query) {
  if (/^https?:\/\//i.test(query)) {
    const id = yt.videoIdFrom(query)
    if (!id) throw new Error('Link YouTube tidak valid.')
    let info = null
    try { info = await yt.infoFromUrl(query) } catch {}
    return { id, url: yt.watchUrl(id), title: info?.title || query, channel: info?.channel || info?.author || '', duration: info?.duration || '' }
  }
  try {
    const yts = require('yt-search')
    const r = await yts(query)
    const v = r.videos && r.videos[0]
    if (v) return { id: v.videoId, url: v.url, title: v.title, channel: v.author?.name || '', duration: v.timestamp || '' }
  } catch {}
  const [it] = await yt.search(query, 1)
  return { id: it.id, url: it.url || yt.watchUrl(it.id), title: it.title, channel: it.channel, duration: it.duration }
}

// ---------------------------------------------------------------- ambil audio (beberapa jalur cadangan)
async function getAudio(video) {
  const tries = []
  const grab = async (u) => {
    const r = await axios.get(u, { responseType: 'arraybuffer', timeout: 120000, maxContentLength: 60 * 1024 * 1024, headers: { 'User-Agent': UA } })
    const b = Buffer.from(r.data)
    if (b.length < 20000) throw new Error('berkas terlalu kecil')
    return b
  }
  if (scriptmind) tries.push(['scriptmind', async () => grab((await scriptmind.resolve(video.url)).audio)])
  if (ytultra) tries.push(['ytultra', async () => {
    const { medias } = await ytultra.fetchMedias(video.url)
    const m = ytultra.pick(medias, { audio: true })
    if (!m) throw new Error('tidak ada audio')
    return grab(m.url)
  }])
  tries.push(['azbry', async () => {
    const res = await axios.get(`https://api.azbry.com/api/download/ytmp3?url=${encodeURIComponent(video.url)}`, { timeout: 45000 })
    const link = res.data?.result?.download
    if (!res.data?.status || !link) throw new Error('API tidak mengembalikan link')
    return grab(link)
  }])
  const fails = []
  for (const [name, fn] of tries) {
    try { return await fn() } catch (e) { fails.push(`${name}: ${e.message}`) }
  }
  throw new Error('Semua sumber audio gagal (' + fails.join('; ') + ')')
}

// potong + kecilkan supaya muat di kartu. Mengembalikan { data: Buffer, sec, ext, mime }
function sniffMime(b) {
  const h = b.slice(0, 12)
  if (h.slice(4, 8).toString('latin1') === 'ftyp') return 'audio/mp4'
  if (h.slice(0, 4).toString('latin1') === 'OggS') return 'audio/ogg'
  if (h[0] === 0x1a && h[1] === 0x45 && h[2] === 0xdf && h[3] === 0xa3) return 'audio/webm'
  if (h.slice(0, 4).toString('latin1') === 'RIFF') return 'audio/wav'
  return 'audio/mpeg'
}

// Batas ukuran audio di kartu (KB). Kartu rich yang terlalu besar DIBUANG diam-diam oleh WhatsApp
// (pesan "terkirim" tapi tidak muncul), jadi lagu panjang dipadatkan supaya muat DENGAN DURASI PENUH.
// Lagu yang sudah kecil dipakai apa adanya. Ubah lewat global.play2 = { maxKB: 1500 } kalau kartu besar masih sampai.
async function makeClip(buf, sec, kbps, maxKB = 640) {
  if (!ffm) {
    throw new Error('FFmpeg tidak ditemukan. Pastikan helper ffm tersedia.')
  }

  let total = 0

  try {
    total = (await ffm.duration(buf)) || 0
  } catch {}

  const len = sec > 0
    ? Math.min(sec, total || sec)
    : total

  let bitrate = Number(kbps) > 0
    ? Number(kbps)
    : Math.floor(
        (maxKB * 1024 * 8) /
        1000 /
        Math.max(10, len || 240) * 0.88
      )

  bitrate = Math.max(32, Math.min(bitrate, 160))

  const trims = sec > 0
    ? ['-t', String(sec)]
    : []

  try {
    const output = await ffm.run(
      buf,
      'mp3',
      (input, out) => [
        '-y',
        '-i', input,
        ...trims,
        '-vn',
        '-map_metadata', '-1',
        '-ac', '2',
        '-ar', '44100',
        '-c:a', 'libmp3lame',
        '-b:a', `${bitrate}k`,
        '-f', 'mp3',
        out
      ],
      300000
    )

    if (!Buffer.isBuffer(output) || output.length < 1000) {
      throw new Error('Hasil konversi MP3 kosong atau rusak.')
    }

    return {
      data: output,
      sec: len,
      mime: 'audio/mpeg',
      ext: 'mp3',
      kbps: bitrate
    }

  } catch (error) {
    console.log('[PLAY2] MP3 Encoding Error:', error)
    throw new Error(`Gagal mengubah audio ke MP3: ${error.message}`)
  }
}

function wa() {
  if (decoding) return decoding

  decoding = new Promise(function(resolve, reject) {
    try {
      var AC = window.AudioContext || window.webkitAudioContext

      if (!AC) {
        return reject(new Error('WebAudio tidak didukung'))
      }

      actx = actx || new AC()

      if (!aGain) {
        aGain = actx.createGain()
        aGain.connect(actx.destination)
      }

      var uri = au.getAttribute('src')

      if (!uri || !uri.startsWith('data:audio/mpeg;base64,')) {
        return reject(new Error('Format audio bukan MP3'))
      }

      var base64 = uri.split(',')[1]
      var binary = atob(base64)
      var bytes = new Uint8Array(binary.length)

      for (var i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i)
      }

      actx.decodeAudioData(
        bytes.buffer,
        function(buffer) {
          abuf = buffer
          resolve(buffer)
        },
        function(error) {
          decoding = null
          reject(error || new Error('MP3 gagal didekode'))
        }
      )

    } catch (error) {
      decoding = null
      reject(error)
    }
  })

  return decoding
}

// ---------------------------------------------------------------- sampul
async function getCover(id) {
  let buf = null
  try { buf = await yt.thumbBuffer(id, 640, 640) } catch {}
  if (!buf) {
    try { buf = Buffer.from((await axios.get(yt.thumbOf(id), { responseType: 'arraybuffer', timeout: 15000 })).data) } catch {}
  }
  if (!buf) return ''
  try {
    const out = await require('sharp')(buf).resize(360, 360, { fit: 'cover' }).jpeg({ quality: 62 }).toBuffer()
    return `data:image/jpeg;base64,${out.toString('base64')}`
  } catch {
    return buf.length < 60000 ? `data:image/jpeg;base64,${buf.toString('base64')}` : ''
  }
}

// ---------------------------------------------------------------- lirik
function parseLrc(lrc) {
  const out = []
  for (const raw of String(lrc || '').split(/\r?\n/)) {
    const stamps = [...raw.matchAll(/\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g)]
    if (!stamps.length) continue
    const text = raw.replace(/\[[^\]]*\]/g, '').trim()
    for (const s of stamps) {
      const frac = s[3] ? Number('0.' + s[3]) : 0
      out.push({ t: Number(s[1]) * 60 + Number(s[2]) + frac, s: text })
    }
  }
  out.sort((a, b) => a.t - b.t)
  return out
}

async function getLyrics(video) {
  const { artist, track } = splitTitle(video.title, video.channel)
  const dur = toSec(video.duration)
  const H = { headers: { 'User-Agent': 'vanXone-play2/1.0' }, timeout: 15000 }
  const pick = (list) => {
    if (!Array.isArray(list) || !list.length) return null
    const withSync = list.filter((x) => x.syncedLyrics)
    const pool = withSync.length ? withSync : list.filter((x) => x.plainLyrics)
    if (!pool.length) return null
    if (dur) pool.sort((a, b) => Math.abs((a.duration || 0) - dur) - Math.abs((b.duration || 0) - dur))
    const best = pool[0]
    if (dur && best.duration && Math.abs(best.duration - dur) > 25) return null // beda terlalu jauh = lagu lain
    return best
  }
  const attempts = [
    () => axios.get('https://lrclib.net/api/get', { ...H, params: { track_name: track, artist_name: artist, duration: dur || undefined } }).then((r) => [r.data]),
    () => axios.get('https://lrclib.net/api/search', { ...H, params: { track_name: track, artist_name: artist } }).then((r) => r.data),
    () => axios.get('https://lrclib.net/api/search', { ...H, params: { q: `${artist} ${track}`.trim() } }).then((r) => r.data),
    () => axios.get('https://lrclib.net/api/search', { ...H, params: { q: String(video.title).slice(0, 80) } }).then((r) => r.data)
  ]
  for (const a of attempts) {
    try {
      const hit = pick(await a())
      if (hit) {
        const synced = hit.syncedLyrics ? parseLrc(hit.syncedLyrics) : []
        if (synced.length >= 3) return { mode: 'sync', lines: synced, title: hit.trackName, artist: hit.artistName }
        if (hit.plainLyrics) return { mode: 'plain', lines: String(hit.plainLyrics).split(/\r?\n/).map((s) => ({ s: s.trim() })), title: hit.trackName, artist: hit.artistName }
      }
    } catch {}
  }
  // cadangan: lirik biasa (tanpa timestamp)
  try {
    const r = await axios.get('https://api-faa.my.id/faa/lyrics', { params: { q: `${artist} ${track}`.trim() }, timeout: 15000 })
    const txt = r.data?.result?.lyrics
    if (r.data?.status && txt) return { mode: 'plain', lines: String(txt).split(/\r?\n/).map((s) => ({ s: s.trim() })) }
  } catch {}
  return { mode: 'none', lines: [] }
}

// ---------------------------------------------------------------- tampilan kartu
function buildHtml(o) {
  const lyr = { mode: o.lyrics.mode, lines: o.lyrics.lines.slice(0, 400) }
  const state = jsonForScript({ lyr, full: o.fullSec || 0, clip: o.clipSec || 0, hasAudio: !!o.audio })
  const modeBadge = { sync: 'SINKRON', plain: 'TEKS', none: 'KOSONG' }[lyr.mode]
  const note = o.clipSec && o.fullSec && o.clipSec < o.fullSec - 3 ? `Cuplikan ${mmss(o.clipSec)} dari ${mmss(o.fullSec)}${o.fullAudioSent ? ' • lagu penuh dikirim di bawah' : ''}` : ''
  return `<style>
:root{--a:#8b5cf6;--b:#22d3ee;--ink:#fff;--mut:#b4b0c4;--sys:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif}
*{margin:0;padding:0;box-sizing:border-box;-webkit-tap-highlight-color:transparent}
html,body{background:transparent;color:var(--ink);font-family:var(--sys)}
.wrap{padding:10px;display:flex;justify-content:center}
.pl{position:relative;width:100%;max-width:346px;border-radius:28px;overflow:hidden;background:#0b0912;box-shadow:0 24px 54px rgba(0,0,0,.65),0 0 0 1px rgba(255,255,255,.1)}
.bg{position:absolute;top:-25%;left:-25%;width:150%;height:150%;object-fit:cover;filter:blur(34px) saturate(1.7);opacity:.62}
.veil{position:absolute;top:0;left:0;right:0;bottom:0;background:linear-gradient(180deg,rgba(8,6,14,.42),rgba(8,6,14,.78) 42%,rgba(6,4,10,.96))}
.glow{position:absolute;width:260px;height:260px;border-radius:50%;left:50%;top:40px;margin-left:-130px;background:var(--a);filter:blur(60px);opacity:.34}
.in{position:relative;padding:18px 18px 16px}
.top{display:flex;align-items:center;justify-content:space-between;margin-bottom:14px}
.np{display:flex;align-items:center;font-size:10px;font-weight:800;letter-spacing:.2em;color:#e9e4ff}
.eq{display:flex;align-items:flex-end;height:14px;margin-right:9px}
.eq i{display:block;width:3px;margin-right:2px;border-radius:2px;background:var(--b);height:4px}
.pl.on .eq i{animation:eq .9s ease-in-out infinite alternate}
.eq i:nth-child(2){animation-delay:-.3s}.eq i:nth-child(3){animation-delay:-.6s}.eq i:nth-child(4){animation-delay:-.15s}
@keyframes eq{from{height:3px}to{height:14px}}
.brand{font-size:10px;font-weight:700;color:var(--mut);letter-spacing:.06em;padding:4px 10px;border-radius:99px;background:rgba(255,255,255,.1);border:1px solid rgba(255,255,255,.14)}
.deck{position:relative;height:216px;display:flex;align-items:center;justify-content:center;margin-bottom:12px}
.disc{position:relative;width:204px;height:204px;border-radius:50%;background:repeating-radial-gradient(circle at 50% 50%,#17141f 0,#17141f 2px,#0c0a12 3px,#0c0a12 5px);box-shadow:0 14px 34px rgba(0,0,0,.65),0 0 0 3px rgba(255,255,255,.06),0 0 36px rgba(139,92,246,.28);animation:spin 7s linear infinite;animation-play-state:paused}
.pl.on .disc{animation-play-state:running}
.disc::before{content:'';position:absolute;top:0;left:0;right:0;bottom:0;border-radius:50%;background:conic-gradient(from 30deg,rgba(255,255,255,0),rgba(255,255,255,.13) 12%,rgba(255,255,255,0) 26%,rgba(255,255,255,0) 50%,rgba(255,255,255,.11) 62%,rgba(255,255,255,0) 76%)}
.lab{position:absolute;top:50%;left:50%;width:92px;height:92px;margin:-46px 0 0 -46px;border-radius:50%;overflow:hidden;border:3px solid #0c0a12;box-shadow:0 0 0 2px rgba(255,255,255,.12)}
.lab img{width:100%;height:100%;object-fit:cover;display:block}
.hole{position:absolute;top:50%;left:50%;width:12px;height:12px;margin:-6px 0 0 -6px;border-radius:50%;background:#0b0912;box-shadow:inset 0 0 0 2px rgba(255,255,255,.25)}
@keyframes spin{to{transform:rotate(360deg)}}
.arm{position:absolute;right:14px;top:-4px;width:6px;height:112px;border-radius:4px;background:linear-gradient(90deg,#9a96aa,#e6e3f0 50%,#8a869a);transform-origin:50% 8px;transform:rotate(-34deg);transition:transform .7s cubic-bezier(.3,.9,.3,1);box-shadow:0 4px 10px rgba(0,0,0,.5)}
.arm::before{content:'';position:absolute;top:-6px;left:-7px;width:20px;height:20px;border-radius:50%;background:#2a2636;border:2px solid #8a869a}
.arm::after{content:'';position:absolute;bottom:-9px;left:-4px;width:14px;height:16px;border-radius:3px;background:#d8d4e6;transform:rotate(8deg)}
.pl.on .arm{transform:rotate(-8deg)}
.meta{text-align:center;margin:2px 4px 12px}
.ti{font-size:19px;font-weight:800;line-height:1.25;max-height:49px;overflow:hidden;word-break:break-word;text-shadow:0 2px 12px rgba(0,0,0,.6)}
.ar{margin-top:3px;font-size:12px;color:var(--mut);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.bar{position:relative;height:26px;display:flex;align-items:center;cursor:pointer;touch-action:none}
.trk{position:relative;width:100%;height:5px;border-radius:5px;background:rgba(255,255,255,.18)}
.fil{position:absolute;left:0;top:0;height:100%;width:0;border-radius:5px;background:linear-gradient(90deg,var(--a),var(--b))}
.kn{position:absolute;top:50%;left:0;width:14px;height:14px;margin:-7px 0 0 -7px;border-radius:50%;background:#fff;box-shadow:0 0 0 4px rgba(255,255,255,.18),0 2px 8px rgba(0,0,0,.5)}
.tm{display:flex;justify-content:space-between;font-size:10.5px;color:var(--mut);font-variant-numeric:tabular-nums;margin-top:1px}
.ct{display:flex;align-items:center;justify-content:center;margin:8px 0 14px}
.bt{width:42px;height:42px;border:0;border-radius:50%;background:rgba(255,255,255,.1);color:#fff;display:flex;align-items:center;justify-content:center;cursor:pointer;margin:0 6px;padding:0}
.bt svg{width:22px;height:22px;fill:currentColor}
.bt:active{transform:scale(.92)}
.bt.sm{width:36px;height:36px;background:transparent;color:var(--mut)}
.bt.sm svg{width:19px;height:19px}
.bt.act{color:var(--b)}
.pp{width:62px;height:62px;margin:0 8px;background:linear-gradient(135deg,var(--a),var(--b));box-shadow:0 10px 26px rgba(0,0,0,.5),0 0 22px var(--a)}
.pp svg{width:28px;height:28px}
.pp .i2{display:none}.pl.on .pp .i1{display:none}.pl.on .pp .i2{display:block}
.tap{position:absolute;left:50%;top:-30px;margin-left:-70px;width:140px;text-align:center;font-size:10.5px;font-weight:700;padding:5px 0;border-radius:99px;background:rgba(0,0,0,.65);border:1px solid rgba(255,255,255,.2);display:none}
.pp-w{position:relative}
.need .tap{display:block}.need .pp{animation:pls 1.4s ease-in-out infinite}
@keyframes pls{50%{transform:scale(1.09)}}
.ly{border-radius:20px;background:rgba(0,0,0,.38);border:1px solid rgba(255,255,255,.1);padding:12px 12px 6px}
.lh{display:flex;align-items:center;justify-content:space-between;margin-bottom:6px}
.lh b{font-size:10px;letter-spacing:.2em}
.lh span{font-size:9px;font-weight:800;letter-spacing:.1em;padding:3px 9px;border-radius:99px;background:rgba(255,255,255,.12);color:var(--b)}
.lw{position:relative;height:178px;overflow:hidden}
.lw::before,.lw::after{content:'';position:absolute;left:0;right:0;height:46px;z-index:2;pointer-events:none}
.lw::before{top:0;background:linear-gradient(180deg,#0a0810,rgba(10,8,16,0))}
.lw::after{bottom:0;background:linear-gradient(0deg,#0a0810,rgba(10,8,16,0))}
.lt{position:absolute;left:0;right:0;top:0;transition:transform .45s cubic-bezier(.3,.8,.3,1)}
.ln{padding:6px 4px;font-size:15px;font-weight:700;line-height:1.35;text-align:center;color:rgba(255,255,255,.34);transition:color .3s,transform .3s,text-shadow .3s;transform:scale(.94);cursor:pointer;word-break:break-word}
.ln.pst{color:rgba(255,255,255,.5)}
.ln.on{color:#fff;transform:scale(1.04);text-shadow:0 0 16px var(--a),0 0 3px rgba(255,255,255,.5)}
.ln.gap{color:var(--b)}
.empty{height:178px;display:flex;align-items:center;justify-content:center;text-align:center;font-size:12px;color:var(--mut);line-height:1.6;padding:0 14px}
.nt{margin-top:8px;text-align:center;font-size:10px;color:var(--mut);letter-spacing:.04em}
@media (prefers-reduced-motion:reduce){*{animation:none!important}}
</style>
<div class="wrap"><div class="pl" id="pl">
${o.cover ? `<img class="bg" src="${o.cover}" alt="">` : ''}<div class="veil"></div><div class="glow"></div>
<div class="in">
 <div class="top"><div class="np"><span class="eq"><i></i><i></i><i></i><i></i></span>SEDANG DIPUTAR</div><div class="brand">${esc(global.botname || 'RazaMods')} Play</div></div>
 <div class="deck"><div class="disc"><div class="lab">${o.cover ? `<img src="${o.cover}" alt="">` : ''}</div><div class="hole"></div></div><div class="arm"></div></div>
 <div class="meta"><div class="ti">${esc(o.title)}</div><div class="ar">${esc(o.artist)}</div></div>
 <div class="bar" id="bar"><div class="trk"><div class="fil" id="fil"></div><div class="kn" id="kn"></div></div></div>
 <div class="tm"><span id="cur">0:00</span><span id="dur">${mmss(o.clipSec || o.fullSec || 0)}</span></div>
 <div class="ct" id="ct">
  <button class="bt sm" id="lp" aria-label="Ulang"><svg viewBox="0 0 24 24"><path d="M7 7h10v3l4-4-4-4v3H5v6h2zm10 10H7v-3l-4 4 4 4v-3h12v-6h-2z"/></svg></button>
  <button class="bt" id="bk" aria-label="Mundur 10 detik"><svg viewBox="0 0 24 24"><path d="M12 5V1L7 6l5 5V7a6 6 0 1 1-6 6H4a8 8 0 1 0 8-8zm-1.1 11h-.9v-4.4l-.9.3v-.7l1.7-.6h.1zm4.3-1.8c0 .3 0 .6-.1.8s-.2.4-.3.5-.3.3-.5.3-.4.1-.6.1-.4 0-.6-.1-.3-.2-.5-.3-.2-.3-.3-.5-.1-.5-.1-.8v-.7c0-.3 0-.6.1-.8s.2-.4.3-.5.3-.3.5-.3.4-.1.6-.1.4 0 .6.1.3.2.5.3.2.3.3.5.1.5.1.8zm-.9-.8v-.5c0-.2 0-.3-.1-.4s-.1-.2-.2-.2-.2-.1-.3-.1-.2 0-.3.1-.1.1-.2.2-.1.2-.1.4v.5c0 .2 0 .3.1.4s.1.2.2.2.2.1.3.1.2 0 .3-.1.1-.1.2-.2.1-.2.1-.4z" transform="translate(0 1)"/></svg></button>
  <div class="pp-w"><div class="tap">Ketuk untuk memutar</div><button class="bt pp" id="pp" aria-label="Putar / jeda"><svg class="i1" viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg><svg class="i2" viewBox="0 0 24 24"><path d="M6 5h4v14H6zm8 0h4v14h-4z"/></svg></button></div>
  <button class="bt" id="fw" aria-label="Maju 10 detik"><svg viewBox="0 0 24 24"><path d="M12 5V1l5 5-5 5V7a6 6 0 1 0 6 6h2a8 8 0 1 1-8-8zm-1.1 11h-.9v-4.4l-.9.3v-.7l1.7-.6h.1zm4.3-1.8c0 .3 0 .6-.1.8s-.2.4-.3.5-.3.3-.5.3-.4.1-.6.1-.4 0-.6-.1-.3-.2-.5-.3-.2-.3-.3-.5-.1-.5-.1-.8v-.7c0-.3 0-.6.1-.8s.2-.4.3-.5.3-.3.5-.3.4-.1.6-.1.4 0 .6.1.3.2.5.3.2.3.3.5.1.5.1.8zm-.9-.8v-.5c0-.2 0-.3-.1-.4s-.1-.2-.2-.2-.2-.1-.3-.1-.2 0-.3.1-.1.1-.2.2-.1.2-.1.4v.5c0 .2 0 .3.1.4s.1.2.2.2.2.1.3.1.2 0 .3-.1.1-.1.2-.2.1-.2.1-.4z" transform="translate(0 1)"/></svg></button>
  <button class="bt sm" id="mt" aria-label="Suara"><svg viewBox="0 0 24 24"><path d="M3 9v6h4l5 5V4L7 9zm13.5 3A4.5 4.5 0 0 0 14 8v8a4.5 4.5 0 0 0 2.5-4zM14 3.2v2.1a7 7 0 0 1 0 13.4v2.1a9 9 0 0 0 0-17.6z"/></svg></button>
 </div>
 <div class="ly"><div class="lh"><b>LIRIK</b><span>${modeBadge}</span></div>
  <div id="lbox">${lyr.mode === 'none' ? '<div class="empty">Lirik tidak ditemukan untuk lagu ini.<br>Nikmati musiknya saja.</div>' : '<div class="lw" id="lw"><div class="lt" id="lt"></div></div>'}</div>
 </div>
 <div class="nt" id="st"></div>${note ? `<div class="nt">${esc(note)}</div>` : ''}
</div>
${o.audio ? `<audio id="au" preload="auto" src="${o.audio}"></audio>` : ''}
</div></div>
<script>(function(){
var D=${state};
var $=function(i){return document.getElementById(i)};
var pl=$('pl'),au=$('au'),fil=$('fil'),kn=$('kn'),cur0=$('cur'),dur0=$('dur'),bar=$('bar');
function f(s){s=Math.max(0,Math.floor(s||0));return Math.floor(s/60)+':'+('0'+(s%60)).slice(-2)}
// warna kartu dari sampul
try{var im=document.querySelector('.lab img');if(im){var go=function(){try{var c=document.createElement('canvas');c.width=c.height=24;var x=c.getContext('2d');x.drawImage(im,0,0,24,24);var d=x.getImageData(0,0,24,24).data,best=null,bs=-1;
for(var i=0;i<d.length;i+=4){var r=d[i],g=d[i+1],b=d[i+2],mx=Math.max(r,g,b),mn=Math.min(r,g,b),sat=(mx-mn)/(mx||1),sc=sat*(mx/255)*(mx>60?1:0);if(sc>bs){bs=sc;best=[r,g,b]}}
if(best&&bs>.12){var m=Math.max.apply(null,best),k=m<170?170/m:1,a=best.map(function(v){return Math.min(255,Math.round(v*k))});
var s=document.documentElement.style;pl.style.setProperty('--a','rgb('+a.join(',')+')');pl.style.setProperty('--b','rgb('+[a[1],a[2],a[0]].map(function(v){return Math.min(255,v+60)}).join(',')+')')}}catch(e){}};
if(im.complete)go();else im.onload=go}}catch(e){}
// lirik
var L=D.lyr.lines||[],lt=$('lt'),lw=$('lw'),els=[],act=-1;
if(lt){L.forEach(function(l,i){var e=document.createElement('div');e.className='ln';e.textContent=l.s||'\\u266a';if(D.lyr.mode==='sync')e.onclick=function(){seek(l.t)};lt.appendChild(e);els.push(e)})}
function center(i){if(!els[i]||!lw)return;var e=els[i];var y=e.offsetTop+e.offsetHeight/2-lw.clientHeight/2;lt.style.transform='translateY('+(-Math.max(0,y))+'px)'}
function setAct(i){if(i===act)return;act=i;els.forEach(function(e,k){e.className='ln'+(k===i?' on':k<i?' pst':'')+(k===i&&!L[k].s?' gap':'')});if(i>=0)center(i)}
function idxAt(t){var lo=0,hi=L.length-1,r=-1;while(lo<=hi){var m=(lo+hi)>>1;if(L[m].t<=t+.2){r=m;lo=m+1}else hi=m-1}return r}
function syncLy(t){if(!lt)return;if(D.lyr.mode==='sync')setAct(idxAt(t));else if(D.lyr.mode==='plain'){var tot=D.full||D.clip||1,p=Math.min(1,t/tot),i=Math.min(L.length-1,Math.floor(p*L.length));setAct(i)}}
// pemutar: 1) elemen <audio>  2) cadangan WebAudio (kalau WebView menolak / diam saja)
var ct=$('ct'),st=$('st'),mode='el',actx=null,abuf=null,asrc=null,aGain=null,aOff=0,aStart=0,aPlaying=false,aLoop=false,aMuted=false,decoding=null,tick=null;
function say(m){if(st)st.textContent=m||''}
function b2ab(uri){var b=atob(uri.slice(uri.indexOf(',')+1)),n=b.length,u=new Uint8Array(n);for(var i=0;i<n;i++)u[i]=b.charCodeAt(i);return u.buffer}
function wa(){
 if(decoding)return decoding;
 decoding=new Promise(function(ok,no){
  try{var AC=window.AudioContext||window.webkitAudioContext;if(!AC)return no(new Error('tanpa WebAudio'));
   actx=actx||new AC();aGain=actx.createGain();aGain.connect(actx.destination);
   var data=b2ab(au.getAttribute('src')),r=actx.decodeAudioData(data,function(b){abuf=b;ok(b)},no);
   if(r&&r.then)r.then(function(b){abuf=b;ok(b)},no)
  }catch(e){no(e)}
 });return decoding}
function dur(){if(mode==='wa')return abuf?abuf.duration:(D.clip||0);var d=au.duration;return isFinite(d)&&d>0?d:(D.clip||D.full||0)}
function cur(){if(mode==='wa')return aPlaying?Math.min(dur(),aOff+(actx.currentTime-aStart)):aOff;return au.currentTime||0}
function isPlaying(){return mode==='wa'?aPlaying:!au.paused}
function waStart(){if(aSrcStop)aSrcStop();asrc=actx.createBufferSource();asrc.buffer=abuf;asrc.connect(aGain);aGain.gain.value=aMuted?0:1;
 var me=asrc;asrc.onended=function(){if(me!==asrc||!aPlaying)return;if(cur()>=dur()-.3){if(aLoop){aOff=0;waStart()}else{aPlaying=false;aOff=0;onEnd()}}};
 asrc.start(0,aOff);aStart=actx.currentTime;aPlaying=true}
function aSrcStop(){try{if(asrc){var s=asrc;asrc=null;s.onended=null;s.stop(0)}}catch(e){}}
function startWA(){mode='wa';say('Memuat audio...');return wa().then(function(){return actx.resume()}).then(function(){waStart();say('');onPlay()})}
function onPlay(){pl.className='pl on';ct.className='ct';if(!tick)tick=setInterval(paint,120)}
function onPause(){pl.className='pl'}
function onEnd(){pl.className='pl';aOff=0;if(mode==='el')au.currentTime=0;paint();setAct(-1);if(lt)lt.style.transform='translateY(0)'}
function paint(){var d=dur(),t=cur(),p=d?Math.min(100,t/d*100):0;fil.style.width=p+'%';kn.style.left=p+'%';cur_.textContent=f(t);if(d)dur_.textContent=f(d);syncLy(t)}
var cur_=cur0,dur_=dur0;
function play(){
 if(!au)return;
 if(mode==='wa'){startWA().catch(function(e){ct.className='ct need';say('Audio gagal: '+(e&&e.name||e))});return}
 var p;try{p=au.play()}catch(e){p=Promise.reject(e)}
 var t0=au.currentTime,chk=function(){setTimeout(function(){if(mode==='el'&&!au.paused&&au.currentTime-t0<.15){au.pause();startWA().catch(function(e){ct.className='ct need';say('Audio gagal: '+(e&&e.name||e))})}},1400)};
 if(p&&p.then)p.then(function(){onPlay();chk()}).catch(function(e){
  if(e&&e.name==='NotAllowedError'&&!userTap){ct.className='ct need';return}
  startWA().catch(function(e2){ct.className='ct need';say('Audio gagal: '+(e2&&e2.name||e2)+' / '+(e&&e.name||e))})})
 else{onPlay();chk()}}
function pause(){if(mode==='wa'){if(aPlaying){aOff=cur();aPlaying=false;aSrcStop()}onPause()}else{au.pause();onPause()}}
function seek(t){if(!au)return;var d=dur();t=Math.max(0,Math.min((d||t)-.05,t));
 if(mode==='wa'){aOff=t;if(aPlaying)waStart();else if(abuf){}}else au.currentTime=t;paint();if(!isPlaying())play()}
var userTap=false;
function tap(el,fn){var last=0;var h=function(e){var n=Date.now();if(n-last<350)return;last=n;userTap=true;try{fn(e)}catch(x){say('Galat: '+x.message)}};el.addEventListener('click',h);el.addEventListener('touchend',function(e){h(e);if(e.cancelable)e.preventDefault()},{passive:false})}
if(au){
 au.addEventListener('play',function(){if(mode==='el')onPlay()});
 au.addEventListener('pause',function(){if(mode==='el')onPause()});
 au.addEventListener('ended',function(){if(mode==='el')onEnd()});
 au.addEventListener('timeupdate',paint);au.addEventListener('loadedmetadata',paint);au.addEventListener('seeked',paint);
 au.addEventListener('error',function(){if(mode==='el'&&!abuf){say('')}});
 tap($('pp'),function(){isPlaying()?pause():play()});
 tap($('bk'),function(){seek(cur()-10)});
 tap($('fw'),function(){seek(cur()+10)});
 tap($('lp'),function(){aLoop=!aLoop;au.loop=aLoop;$('lp').className='bt sm'+(aLoop?' act':'')});
 tap($('mt'),function(){aMuted=!aMuted;au.muted=aMuted;if(aGain)aGain.gain.value=aMuted?0:1;$('mt').className='bt sm'+(aMuted?' act':'')});
 var drag=false;function at(e){var r=bar.getBoundingClientRect(),x=(e.touches?e.touches[0].clientX:e.clientX)-r.left,p=Math.max(0,Math.min(1,x/r.width)),d=dur();var t=p*d;if(mode==='wa'){aOff=t;if(aPlaying)waStart()}else au.currentTime=t;paint()}
 bar.addEventListener('mousedown',function(e){drag=true;userTap=true;at(e)});bar.addEventListener('touchstart',function(e){drag=true;userTap=true;at(e)},{passive:true});
 window.addEventListener('mousemove',function(e){if(drag)at(e)});window.addEventListener('touchmove',function(e){if(drag)at(e)},{passive:true});
 window.addEventListener('mouseup',function(){drag=false});window.addEventListener('touchend',function(){drag=false});
 setTimeout(play,300)
}else{$('pp').style.opacity='.4';ct.className='ct';say('Audio tidak bisa ditanam di kartu ini.')}
setTimeout(function(){center(Math.max(0,act))},300);paint();
})();</script>`
}


// ---------------------------------------------------------------- mode teks: sampul + lagu + lirik "live"
// Lirik dikirim sebagai satu pesan yang DI-EDIT mengikuti detik lagu (dihitung sejak audio terkirim).
// Karena di mode teks tidak ada pemutar, waktunya perkiraan: tekan play begitu audio masuk.
async function textMode({ sock, msg, from, video, track, artist, cover, audioBuf, lyrics, fullSec }) {
  const name = track || video.title
  const caption = `*${name}*\n${artist || video.channel}${video.duration ? ` • ${video.duration}` : ''}\n\nLirik: ${{ sync: 'sinkron (pesan di bawah ikut berganti)', plain: 'teks biasa', none: 'tidak ditemukan' }[lyrics.mode]}`
  if (cover) await sock.sendMessage(from, { image: Buffer.from(cover.split(',')[1], 'base64'), caption }, { quoted: msg })
  else await sock.sendMessage(from, { text: caption }, { quoted: msg })

  await sock.sendMessage(from, { audio: audioBuf, mimetype: 'audio/mpeg', ptt: false, fileName: `${name.slice(0, 80)}.mp3` }, { quoted: msg })
  const t0 = Date.now()
  const L = lyrics.lines

  if (lyrics.mode === 'plain') {
    const txt = L.map((x) => x.s).join('\n').replace(/\n{3,}/g, '\n\n').slice(0, 3500)
    return sock.sendMessage(from, { text: `*LIRIK*\n\n${txt}` })
  }
  if (lyrics.mode !== 'sync') return sock.sendMessage(from, { text: 'Lirik tidak ditemukan untuk lagu ini.' })

  const render = (i) => {
    const g = (k) => (L[k] && L[k].s) || ''
    const rows = []
    if (g(i - 1)) rows.push(`_${g(i - 1)}_`)
    rows.push(`*▶ ${g(i) || '♪'}*`)
    for (const k of [i + 1, i + 2]) if (g(k)) rows.push(g(k))
    return `*LIRIK* • ${name}\n\n${rows.join('\n')}`
  }
  const sent = await sock.sendMessage(from, { text: `*LIRIK* • ${name}\n\nTekan play pada audio di atas, lirik ikut berjalan...` })
  const delay = Number((global.play2 || {}).textDelay) || 1.2 // detik, perkiraan lama audio sampai terbuka
  let shownIdx = -1, lastEdit = 0
  await new Promise((resolve) => {
    const iv = setInterval(async () => {
      const t = (Date.now() - t0) / 1000 - delay
      if (t > (fullSec || L[L.length - 1].t + 15) + 10) { clearInterval(iv); return resolve() }
      let i = -1
      for (let k = 0; k < L.length && L[k].t <= t; k++) i = k
      if (i < 0 || i === shownIdx || Date.now() - lastEdit < 2200) return
      shownIdx = i; lastEdit = Date.now()
      try { await sock.sendMessage(from, { text: render(i), edit: sent.key }) } catch (e) { console.log('[PLAY2] edit lirik gagal:', e.message) }
    }, 400)
  })
}

// ---------------------------------------------------------------- perintah
module.exports = {
  name: 'play',
  command: ['play'],
  category: 'downloader',
  desc: 'Pemutar musik rich: lagu langsung nyala di kartu + lirik sinkron',
  usage: '<judul lagu | link youtube>',
  run: async ({ sock, msg, from, args, prefix, react, reply }) => {
    const query = args.join(' ').trim()
    if (!query) return reply(`Masukkan judul lagu.\nContoh: ${prefix}play2 cinta bawa duka`)
    const c = cfg()
    react && react('⏳')

    try {
      const video = await findVideo(query)
      const { artist, track } = splitTitle(video.title, video.channel)
      const fullSec = toSec(video.duration)

      // audio, sampul, lirik diambil bersamaan
      const [audioBuf, cover, lyrics] = await Promise.all([
        getAudio(video),
        getCover(video.id).catch(() => ''),
        getLyrics(video).catch(() => ({ mode: 'none', lines: [] }))
      ])

      // play2 SELALU memakai kartu rich, walau bot sedang di mode teks (teks hanya cadangan kalau kartu gagal terkirim)
      const richMode = !!(richui && richui.sendHtml)
      let shown = false
      if (richMode) {
        const clip = await makeClip(audioBuf, Number(c.clipSec) > 0 ? Math.max(20, Number(c.clipSec)) : 0, Number(c.kbps) > 0 ? Math.max(12, Number(c.kbps)) : 0, Number(c.maxKB) > 0 ? Number(c.maxKB) : 640)
        const audioUri = clip ? `data:${clip.mime};base64,${clip.data.toString('base64')}` : ''
        const html = buildHtml({
          title: lyrics.title || track || video.title,
          artist: lyrics.artist || artist || video.channel,
          cover, audio: audioUri, lyrics, fullSec,
          clipSec: clip ? clip.sec : 0,
          fullAudioSent: false
        })
        try {
          await richui.sendHtml(sock, from, html, `Play ${track || video.title}`)
          shown = true
        } catch (e) {
          console.log('[PLAY2] kartu gagal terkirim:', e)
          const mb = (Buffer.byteLength(html) / 1048576).toFixed(1)
          await reply(`Kartu gagal terkirim (ukuran kartu ${mb} MB): ${e.message}\nKalau karena terlalu besar, atur global.play2 = { kbps: 64 } (atau 32) di settings.js.`).catch(() => {})
        }
        if (shown && c.fallbackAudio === true) {
          await sock.sendMessage(from, { audio: audioBuf, mimetype: 'audio/mpeg', fileName: `${(track || video.title).slice(0, 80)}.mp3` }, { quoted: msg })
        }
      }
      if (!shown) await textMode({ sock, msg, from, video, track, artist, cover, audioBuf, lyrics, fullSec })
      react && react('✅')
    } catch (err) {
      console.log('[PLAY2]', err)
      await reply(`Gagal memutar lagu: ${err.message}`)
    }
  }
}

// dipakai untuk uji coba di luar bot
module.exports._test = { makeClip, buildHtml, parseLrc, splitTitle, textMode }
