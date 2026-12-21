/*
 * framed — Settings screen: framed-level settings only (home art, app brightness, about).
 * Art-level settings (brightness, adaptive, slideshow, start-in,
 * frame/matte/fit, pixel shift) live in the Art screen's controls panel, where
 * each change previews on the art itself — see screens/art.js buildControls.
 * Manual brightness is still pushed through window.__tvBridge at boot so
 * the TV matches what the user last chose; values persist under "framed.settings".
 */
window.framed = window.framed || {};
(function (F) {
  var el = document.getElementById('screen-settings');
  var DEFAULTS = { brightness: 100, adaptiveBrightness: 'on', adaptiveTone: 'on', theme: 'mhach', homeTv: 'on', startScreen: 'launcher' };
  var s = F.store.merge('settings', {}, DEFAULTS);

  var preview = document.getElementById('settings-preview');
  var homeControls;
  F.settingsBrightness = function (level) {
    if (homeControls) homeControls.set('appBrightness', level);
  };
  function previewArt() { if (!el.hidden) F.homePreview(preview); }
  window.addEventListener('resize', previewArt);

  var aboutBridge = document.getElementById('about-bridge');
  var aboutLibrary = document.getElementById('about-library');

  window.addEventListener('framed:library', function () { if (!el.hidden) { paintAbout(); previewArt(); } });

  function paintAbout() {
    var st = window.__tvBridge.getState();
    aboutBridge.textContent = st.platform;
    var left = F.library.rejected();
    var count = F.library.list().length;
    aboutLibrary.textContent = count + (count === 1 ? ' picture, ' : ' pictures, ') + F.library.source() +
      (left ? ' · ' + left + ' left out (not 16:9)' : '');
  }

  function build() {
    s = F.store.merge('settings', {}, DEFAULTS);
    if (!s.adaptiveDefaulted) {   // same one-time migration as adaptive.js
      s = F.store.merge('settings', { adaptiveBrightness: 'on', adaptiveTone: 'on', adaptiveDefaulted: true }, DEFAULTS);
    }

    // home miniature: drawn inside the TV's own bezel, or the art alone (read by launcher.js).
    homeControls = F.controls.render(document.getElementById('settings-home'), [
      { id: 'homeTv', name: 'Home art', type: 'choice', value: s.homeTv, options: [
        { value: 'on', label: 'TV frame' }, { value: 'off', label: 'Art only' }] },
      { id: 'appBrightness', name: 'App brightness', type: 'range', value: F.brightness.level(),
        min: 5, max: 100, step: 5, unit: '%', note: 'Art has its own brightness setting.' }
    ], function (id, v) {
      if (id === 'appBrightness') { F.brightness.set(v); return; }
      s = F.store.merge('settings', { homeTv: v }, DEFAULTS);
      previewArt();
    });
  }

  // Keep this row mounted so Back from Art restores the shortcut.
  F.controls.render(document.getElementById('settings-links'), [
    { id: 'artSettings', name: 'Art settings', type: 'action', label: '›',
      note: 'Adjust brightness, frames and slideshow timing.' }
  ], function () { F.art.openSettings(); });

  // push persisted values into the bridge at boot so the TV matches what the user last chose
  window.__tvBridge.setBrightness(s.brightness);

  F.router.register('settings', {
    el: el,
    enter: function () {
      build();
      paintAbout();
      previewArt();
      F.nav.setScope(el, { initial: el.querySelector('[data-control-id="homeTv"]') });
    }
  });
})(window.framed);
