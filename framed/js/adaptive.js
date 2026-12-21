(function (F) {
  var core = F.adaptiveCore, sensor = null, running = false, generation = 0;
  var pollTimer = null, paintTimer = null, paintInterval = 0;
  var fadeStarted = 0, fadeFrom = null, fadeTarget = null, current = null, error = '';
  var lastMatrix = '', lastStatus = '', filterApplied = false;
  var FADE_MS = 450;
  var matrix = document.getElementById('adaptive-color-matrix');
  var stage = document.getElementById('art-stage');
  var statusEl = document.getElementById('ambient-status');
  var artStatusEl = document.getElementById('art-ambient-status');
  function readStore() {
    return F.store.peek ? F.store.peek('settings', {}) : F.store.get('settings', {});
  }
  function settings() {
    var s = readStore();
    if (!s.adaptiveDefaulted) {   // one-time migration: adaptive brightness/tone on by default
      if (F.store.merge) F.store.merge('settings', { adaptiveBrightness: 'on', adaptiveTone: 'on', adaptiveDefaulted: true }, {});
      s = readStore();
    }
    return s;
  }
  function enabled(s) { s = s || settings(); return s.adaptiveBrightness === 'on' || s.adaptiveTone === 'on'; }
  function artVisible() { return F.router && F.router.current() === 'art'; }
  function paint(immediate) {
    var s = settings();
    var now = Date.now(), target = core.target(s, sensor, now);
    if (immediate || !current) {
      current = target; fadeFrom = target; fadeTarget = target; fadeStarted = now;
    } else {
      // Finish the old curve up to this instant before redirecting it. Repeated
      // samples of the same target must not restart the fade.
      current = core.step(fadeFrom, fadeTarget, (now - fadeStarted) / FADE_MS);
      if (target.brightness !== fadeTarget.brightness || target.warm !== fadeTarget.warm) {
        fadeFrom = current; fadeTarget = target; fadeStarted = now;
      }
      current.fresh = target.fresh;
    }
    var values = core.matrix(current);
    if (values !== lastMatrix) { matrix.setAttribute('values', values); lastMatrix = values; }
    if (!filterApplied) { stage.style.filter = 'url(#adaptive-art-filter)'; filterApplied = true; }
    var text = !enabled(s) ? 'Manual' : target.fresh ? Math.round(sensor.lux) + ' lux · ' + sensor.cct_kelvin + ' K' : (s.adaptiveBrightness === 'on' ? 'Sensor unavailable · 15% brightness' : 'Sensor unavailable · manual brightness');
    if (text !== lastStatus) {
      lastStatus = text;
      var st = statusEl || document.getElementById('ambient-status');
      if (st) { statusEl = st; st.textContent = text; }
      var ast = artStatusEl || document.getElementById('art-ambient-status');
      if (ast) { artStatusEl = ast; ast.textContent = text; }
    }
  }
  function poll(epoch) {
    if (!running || epoch !== generation) return;
    var promise = enabled() && window.__tvBridge.readAmbient ? window.__tvBridge.readAmbient() : Promise.resolve(null);
    promise.then(function (s) {
      if (!running || epoch !== generation) return;
      if (s && !core.valid(s)) throw new Error('Invalid sensor data');
      if (s) {
        s.receivedAt = Date.now(); sensor = s; error = '';
        paint(!artVisible());
        schedulePaint();
      }
    }).catch(function (e) { if (epoch === generation) error = e.message; }).then(function () {
      if (running && epoch === generation) pollTimer = setTimeout(function () { poll(epoch); }, 3000);
    });
  }
  // Keep the last reading and output across navigation and visibility changes.
  // Its original timestamp still governs expiry; stopping does not refresh it.
  function stop() {
    running = false; generation++;
    clearTimeout(pollTimer); pollTimer = null;
    clearInterval(paintTimer); paintTimer = null; paintInterval = 0;
  }
  function start() {
    // Navigation shares the app's existing sensor loop. Prepare the current
    // target synchronously before Art's first frame, without restarting polling.
    if (running) { paint(true); schedulePaint(); return; }
    stop(); if (document.hidden) return;
    // Resume at the displayed value, without counting time spent off-screen as
    // a smoothing step or snapping to the fallback before the next read arrives.
    running = true; fadeFrom = current; fadeStarted = Date.now(); paint(false); poll(generation);
    schedulePaint();
  }
  function fading() {
    return current && fadeTarget && (current.brightness !== fadeTarget.brightness || current.warm !== fadeTarget.warm);
  }
  function schedulePaint() {
    if (!running) { clearInterval(paintTimer); paintTimer = null; paintInterval = 0; return; }
    var want = (artVisible() && fading()) ? 16 : 200;
    if (paintTimer && paintInterval === want) return;
    clearInterval(paintTimer);
    paintInterval = want;
    paintTimer = setInterval(function () { paint(!artVisible()); schedulePaint(); }, want);
  }
  document.addEventListener('visibilitychange', function () {
    if (document.hidden) stop(); else start();
  });
  window.addEventListener('framed:settings', function () { paint(true); schedulePaint(); });
  F.adaptive = { start: start, stop: stop, apply: function () { paint(true); schedulePaint(); },
    state: function () { return { sensor: sensor, output: current, error: error }; } };
  // Warm up on the launcher as well as Art; only app suspension pauses reads.
  start();
})(window.framed);
