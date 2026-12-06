// ─────────────────────────────────────────────────────────────────────────────
// PAGE SHELL — one layout, one footer, one hamburger, for every page.
//
// views/layout.html holds the chrome (top bar, drawer, footer); views/<page>.html
// holds only the page body. Pages are rendered on demand so the drawer can show
// who is signed in without leaking that into a static file.
// ─────────────────────────────────────────────────────────────────────────────
'use strict';

const fs = require('fs');
const path = require('path');

const VIEWS = path.join(__dirname, '..', 'views');
const cache = new Map();
const cacheViews = process.env.NODE_ENV === 'production';

function read(name) {
  if (cacheViews && cache.has(name)) return cache.get(name);
  const html = fs.readFileSync(path.join(VIEWS, `${name}.html`), 'utf8');
  cache.set(name, html);
  return html;
}

function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// split/join instead of String.replace: a replacement containing $& or $1 would
// otherwise be interpreted as a pattern reference.
function fill(template, token, value) {
  return template.split(token).join(value);
}

const TITLES = {
  home: 'MZAZI XMD — Home',
  pair: 'MZAZI XMD — Pair a device',
  devices: 'MZAZI XMD — My devices',
  'how-to-link': 'MZAZI XMD — How to link',
  about: 'MZAZI XMD — About us',
  contact: 'MZAZI XMD — Contact us',
  login: 'MZAZI XMD — Sign in',
  signup: 'MZAZI XMD — Create account',
};

function authBlock(user) {
  if (!user) {
    return [
      '<button class="neutral" onclick="location.href=\'/login\'">Sign in</button>',
      '<button class="neutral" onclick="location.href=\'/signup\'">Create account</button>',
    ].join('\n  ');
  }
  return [
    `<div class="drawerUser">Signed in as ${escapeHtml(user.email)}</div>`,
    '<button class="neutral" data-logout>Sign out</button>',
  ].join('\n  ');
}

function render(res, page, options = {}) {
  const user = options.user || null;
  let html = read('layout');
  html = fill(html, '{{title}}', TITLES[page] || 'MZAZI XMD');
  html = fill(html, '{{drawerSub}}', user ? escapeHtml(user.email) : 'Not signed in');
  html = fill(html, '{{authBlock}}', authBlock(user));
  html = fill(html, '{{year}}', String(new Date().getFullYear()));
  html = fill(html, '{{body}}', read(page));
  res.type('html').send(html);
}

module.exports = { render };
