/* framed — tiny namespaced localStorage store with in-memory fallback. */
window.framed = window.framed || {};
(function (F) {
  var PREFIX = 'framed.';
  var mem = {};
  var parsed = {};
  var dirty = {};
  var flushTimers = {};
  var ok = (function () {
    try { localStorage.setItem(PREFIX + '__probe', '1'); localStorage.removeItem(PREFIX + '__probe'); return true; }
    catch (e) { return false; }
  })();

  function writeRaw(key, raw) {
    if (ok) localStorage.setItem(PREFIX + key, raw); else mem[key] = raw;
  }

  function flushKey(key) {
    if (flushTimers[key]) { clearTimeout(flushTimers[key]); delete flushTimers[key]; }
    if (!dirty.hasOwnProperty(key)) return;
    var raw = dirty[key];
    delete dirty[key];
    try { writeRaw(key, raw); } catch (e) { /* storage unavailable or full */ }
  }

  function flushAll() {
    var keys = Object.keys(dirty);
    for (var i = 0; i < keys.length; i++) flushKey(keys[i]);
  }

  if (typeof window !== 'undefined' && window.addEventListener) {
    window.addEventListener('pagehide', flushAll);
    window.addEventListener('beforeunload', flushAll);
    window.addEventListener('storage', function (e) {
      if (!e || !e.key || e.key.indexOf(PREFIX) !== 0) return;
      var k = e.key.slice(PREFIX.length);
      delete mem[k];
      delete parsed[k];
    });
  }
  if (typeof document !== 'undefined' && document.addEventListener) {
    document.addEventListener('visibilitychange', function () {
      if (document.hidden) flushAll();
    });
  }

  function readRaw(key) {
    if (mem.hasOwnProperty(key)) return mem[key];
    var raw = ok ? localStorage.getItem(PREFIX + key) : null;
    if (raw != null) mem[key] = raw;
    return raw;
  }

  function mergeObject(cur, patch, defaults) {
    var out = {};
    var k;
    for (k in defaults) if (defaults.hasOwnProperty(k)) out[k] = defaults[k];
    for (k in cur) if (cur.hasOwnProperty(k)) out[k] = cur[k];
    for (k in patch) if (patch.hasOwnProperty(k)) out[k] = patch[k];
    return out;
  }

  F.store = {
    get: function (key, fallback) {
      var raw = readRaw(key);
      if (raw == null) return fallback;
      try { return JSON.parse(raw); } catch (e) { return fallback; }
    },
    // Fast read-only access for hot loops (card rendering, adaptive polling,
    // brightness stepping): avoids repeated localStorage IPC and JSON.parse.
    // Callers must not mutate the returned object.
    peek: function (key, fallback) {
      if (parsed.hasOwnProperty(key)) return parsed[key];
      var raw = readRaw(key);
      if (raw == null) return fallback;
      try {
        var value = JSON.parse(raw);
        parsed[key] = value;
        return value;
      } catch (e) { return fallback; }
    },
    set: function (key, value) {
      var raw = JSON.stringify(value);
      if (flushTimers[key]) { clearTimeout(flushTimers[key]); delete flushTimers[key]; }
      delete dirty[key];
      writeRaw(key, raw);
      mem[key] = raw;
      delete parsed[key];
      return value;
    },
    // Update in-memory state immediately and coalesce disk persistence so rapid
    // keypresses (e.g. brightness stepping) never stall the main thread.
    setDeferred: function (key, value, delayMs) {
      var raw = JSON.stringify(value);
      mem[key] = raw;
      delete parsed[key];
      if (!ok) return value;
      dirty[key] = raw;
      if (flushTimers[key]) clearTimeout(flushTimers[key]);
      flushTimers[key] = setTimeout(function () { flushKey(key); }, delayMs == null ? 250 : delayMs);
      return value;
    },
    merge: function (key, patch, defaults) {
      return F.store.set(key, mergeObject(F.store.peek(key, {}), patch, defaults));
    },
    mergeDeferred: function (key, patch, defaults, delayMs) {
      return F.store.setDeferred(key, mergeObject(F.store.peek(key, {}), patch, defaults), delayMs);
    },
    flush: flushAll,
    persistent: ok
  };
})(window.framed);
