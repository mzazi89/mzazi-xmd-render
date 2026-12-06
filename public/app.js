/* Shared shell behaviour: hamburger drawer, active nav link, copy + toast. */
(function () {
  var burger = document.getElementById('burger');
  var drawer = document.getElementById('drawer');
  var scrim = document.getElementById('scrim');

  function setDrawer(open) {
    if (!drawer || !burger) return;
    drawer.classList.toggle('open', open);
    drawer.setAttribute('aria-hidden', open ? 'false' : 'true');
    burger.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (scrim) scrim.hidden = !open;
    document.body.style.overflow = open ? 'hidden' : '';
  }

  if (burger && drawer) {
    burger.addEventListener('click', function () {
      setDrawer(!drawer.classList.contains('open'));
    });
    if (scrim) scrim.addEventListener('click', function () { setDrawer(false); });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') setDrawer(false);
    });
  }

  // Highlight the current page in the drawer.
  var path = location.pathname.replace(/\/+$/, '') || '/';
  Array.prototype.forEach.call(document.querySelectorAll('.navLink'), function (a) {
    var href = (a.getAttribute('href') || '/').replace(/\/+$/, '') || '/';
    if (href === path) a.setAttribute('aria-current', 'page');
  });

  // Toast
  var toastEl = document.getElementById('toast');
  var toastTimer = null;
  window.xmdToast = function (message) {
    if (!toastEl) return;
    toastEl.textContent = message;
    toastEl.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { toastEl.classList.remove('show'); }, 2200);
  };

  // Clipboard with a fallback for browsers without the async API.
  window.xmdCopy = function (value, label) {
    var text = String(value || '');
    if (!text) return;
    function done() { window.xmdToast((label || 'Copied') + ': ' + text); }
    if (navigator.clipboard && window.isSecureContext) {
      navigator.clipboard.writeText(text).then(done).catch(fallback);
    } else {
      fallback();
    }
    function fallback() {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy'); done(); }
      catch (e) { window.xmdToast('Could not copy — select the code manually'); }
      document.body.removeChild(ta);
    }
  };

  // Sign-out buttons anywhere on the page.
  Array.prototype.forEach.call(document.querySelectorAll('[data-logout]'), function (btn) {
    btn.addEventListener('click', function () {
      fetch('/api/auth/logout', { method: 'POST' })
        .then(function () { location.replace('/login'); })
        .catch(function () { location.replace('/login'); });
    });
  });
})();
