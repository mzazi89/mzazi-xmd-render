// Minimal config adapter for the downloader stack.
//
// `lib/connection/ytdlp.js` (the yt-dlp wrapper: on-demand binary install,
// player-client rotation when YouTube answers with a bot check, optional
// cookies/proxy) was inherited from another bot and does
// `require('../config')`. That file did not exist here, so the module threw
// MODULE_NOT_FOUND on load and every function behind it — including the
// strategy ladder that survives a blocked IP — was dead code.
//
// Only ytdlp.js requires it, and it reads just `downloader.*`, so this adapter
// stays deliberately small and env-driven. Cookies are read from
// lib/bin/cookies.txt by the wrapper itself when set with `.ytcookies`.
'use strict';

const num = (value, fallback) => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

module.exports = {
  downloader: {
    maxMB: num(process.env.DOWNLOAD_MAX_MB, 80),
    ytdlp: {
      path: process.env.YTDLP_PATH || '',
      cookies: process.env.YTDLP_COOKIES || '',
      proxy: process.env.YTDLP_PROXY || '',
      // Auto-install downloads the official static binary into lib/bin on first
      // use. Set YTDLP_AUTO_INSTALL=0 to require a pre-installed binary instead.
      autoInstall: process.env.YTDLP_AUTO_INSTALL !== '0',
      maxMinutes: num(process.env.YTDLP_MAX_MINUTES, 30),
    },
  },
};
