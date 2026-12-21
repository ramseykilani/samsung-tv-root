/* framed — Launcher screen: the home row. */
window.framed = window.framed || {};
(function (F) {
  /* ======== CONFIG — edit here ======== */
  // Tizen app ids for external launcher tiles (data-kind="external", keyed by data-app).
  // "moonlight" = the Moonlight Tizen client (package MoonLightS, app MoonLightS.MoonlightWasm)
  // — install + Sunshine pairing steps are in README.md "Stream from PC".
  var EXTERNAL_APP_IDS = {
    moonlight: 'MoonLightS.MoonlightWasm',
    youtube: '111299001912'
  };
  /* =================================== */
  var el = document.getElementById('screen-launcher');
  var clock = document.getElementById('mast-clock');
  var date = document.getElementById('mast-date');
  var artPreview = document.getElementById('home-art');
  var home = artPreview.parentElement;
  var clockTimer;

  // Share the live miniature with Settings so the preview matches the launcher.
  F.homePreview = function (container) {
    if (artPreview.parentElement !== container) {
      container.appendChild(artPreview);
      artPreview.setAttribute('aria-label', container === home ? 'Open Art' : 'Open Art settings');
    }
    paintArt();
  };
  artPreview.addEventListener('click', function () {
    if (F.router.current() === 'settings') F.art.openSettings();
    else F.router.go('art');
  });
  var DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  var MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

  function tick() {
    var d = new Date();
    var hh = d.getHours(), mm = d.getMinutes();
    clock.textContent = (hh < 10 ? '0' : '') + hh + ':' + (mm < 10 ? '0' : '') + mm;
    date.textContent = DAYS[d.getDay()] + ' ' + d.getDate() + ' ' + MONTHS[d.getMonth()];
  }

  function paintArt() {
    // Settings → Home art: inside the TV's bezel (default) or the art alone
    artPreview.classList.toggle('home__art--tv', F.store.get('settings', {}).homeTv !== 'off');
    F.art.paintInto(document.getElementById('home-stage'), document.getElementById('home-frame'), document.getElementById('home-image'));
  }

  // the miniature brightens while Art is the focused app (the house lights come up on it)
  el.addEventListener('focusin', function (e) {
    var tile = e.target instanceof Element ? e.target.closest('.tile') : null;
    var app = tile && tile.getAttribute('data-app');
    artPreview.classList.toggle('is-lit', e.target === artPreview || app === 'art');
    if (app === 'media' && F.media && F.media.warm) F.media.warm();
  });
  window.addEventListener('resize', function () { if (!el.hidden) paintArt(); });

  el.addEventListener('click', function (e) {
    var tile = e.target instanceof Element ? e.target.closest('.tile') : null;
    if (!tile) return;
    var app = tile.getAttribute('data-app');
    if (tile.getAttribute('data-kind') === 'screen') F.router.go(app);
    else {
      var label = tile.querySelector('.tile__label');
      var name = (label && label.textContent) || app;
      if (window.__tvBridge && !window.__tvBridge.getState().isStub) {
        F.toast('Opening ' + name + '…', 'info', 1800);
      }
      try {
        var p = window.__tvBridge.launch(EXTERNAL_APP_IDS[app] || app);
        if (p && typeof p.then === 'function') {
          p.then(function (r) {
            if (r && r.ok === false) F.toast('Couldn\'t open ' + name, 'warn');
          }).catch(function () {
            F.toast('Couldn\'t open ' + name, 'warn');
          });
        }
      } catch (e) {
        F.toast('Couldn\'t open ' + name, 'warn');
      }
    }
  });

  F.router.register('launcher', {
    el: el,
    enter: function () {
      tick();
      F.homePreview(home);
      clearInterval(clockTimer);
      clockTimer = setInterval(tick, 15000);
      F.nav.setScope(el);
    },
    leave: function () { clearInterval(clockTimer); },
    back: function () { return true; } // home: back does nothing
  });
})(window.framed);
