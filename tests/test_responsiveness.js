// Run with: node tests/test_responsiveness.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

function testStoreCachingAndDeferredFlush() {
  let getCalls = 0;
  let setCalls = 0;
  const backing = Object.create(null);
  const listeners = Object.create(null);
  const timers = [];
  const ctx = {
    window: {
      framed: {},
      addEventListener(type, fn) { (listeners[type] ||= []).push(fn); }
    },
    document: {
      hidden: false,
      addEventListener(type, fn) { (listeners[type] ||= []).push(fn); }
    },
    localStorage: {
      getItem(k) { getCalls++; return k in backing ? backing[k] : null; },
      setItem(k, v) { setCalls++; backing[k] = String(v); },
      removeItem(k) { delete backing[k]; }
    },
    setTimeout(fn, ms) {
      const id = timers.length + 1;
      timers.push({ id, fn, ms, cleared: false });
      return id;
    },
    clearTimeout(id) {
      const t = timers.find(x => x.id === id);
      if (t) t.cleared = true;
    }
  };
  ctx.window.localStorage = ctx.localStorage;
  vm.runInNewContext(fs.readFileSync('framed/js/store.js', 'utf8'), ctx);
  const store = ctx.window.framed.store;

  // Probe uses 1 setItem during init.
  const initSets = setCalls;
  store.set('settings', { appBrightness: 100 });
  assert.equal(setCalls, initSets + 1);
  const readsBefore = getCalls;
  for (let i = 0; i < 20; i++) {
    assert.equal(store.peek('settings', {}).appBrightness, 100);
  }
  assert.equal(getCalls, readsBefore, 'peek() must serve from memory without hitting localStorage');

  // Rapid deferred updates update in-memory state immediately with zero disk writes until flush.
  const setsBeforeBurst = setCalls;
  for (let v = 95; v >= 50; v -= 5) {
    store.mergeDeferred('settings', { appBrightness: v }, {}, 250);
    assert.equal(store.get('settings', {}).appBrightness, v);
  }
  assert.equal(setCalls, setsBeforeBurst, 'rapid mergeDeferred must not write synchronously');

  // pagehide flushes immediately so reload never loses state.
  listeners.pagehide.forEach(fn => fn());
  assert.equal(setCalls, setsBeforeBurst + 1, 'pagehide flushes coalesced write once');
  assert.equal(JSON.parse(backing['framed.settings']).appBrightness, 50);
}

function testNavFramePacedQueue() {
  const rafQueue = [];
  const docListeners = Object.create(null);

  class FakeElement {
    constructor(id, top) {
      this.id = id;
      this.top = top;
      this.hidden = false;
      this.disabled = false;
      this.attrs = { 'data-focusable': '', tabindex: '-1' };
      this.classes = new Set();
      this.classList = {
        add: c => this.classes.add(c),
        remove: c => this.classes.delete(c),
        contains: c => this.classes.has(c)
      };
      this.clicks = 0;
      this.parentElement = null;
      this.scrollHeight = 40;
      this.clientHeight = 40;
      this.scrollWidth = 200;
      this.clientWidth = 200;
    }
    hasAttribute(k) { return k in this.attrs; }
    getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
    setAttribute(k, v) { this.attrs[k] = String(v); }
    getBoundingClientRect() {
      return { left: 0, right: 200, top: this.top, bottom: this.top + 40, width: 200, height: 40 };
    }
    focus() { ctx.document.activeElement = this; }
    click() { this.clicks++; }
    contains(other) { return other === this; }
  }

  const items = Array.from({ length: 6 }, (_, i) => new FakeElement('item-' + i, i * 60));
  const scope = {
    contains: el => items.includes(el),
    querySelectorAll: () => items
  };
  items.forEach(el => { el.parentElement = null; });

  const ctx = {
    Element: FakeElement,
    window: { framed: {}, innerWidth: 1920, innerHeight: 1080 },
    document: {
      body: { classList: { contains: () => false, add() {}, remove() {} } },
      activeElement: null,
      addEventListener(type, fn) { (docListeners[type] ||= []).push(fn); }
    },
    CustomEvent: function (name, opts) { this.type = name; this.detail = opts && opts.detail; },
    requestAnimationFrame(fn) { rafQueue.push(fn); return rafQueue.length; },
    cancelAnimationFrame() {},
    setTimeout(fn) { return 1; },
    clearTimeout() {}
  };
  vm.runInNewContext(fs.readFileSync('framed/js/nav.js', 'utf8'), ctx);
  const nav = ctx.window.framed.nav;
  nav.init();
  nav.setScope(scope);
  assert.equal(ctx.document.activeElement.id, 'item-0');

  const press = (keyCode, repeat = false) => {
    const ev = { keyCode, repeat, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, target: ctx.document.activeElement };
    docListeners.keydown.forEach(fn => fn(ev));
  };

  // Press Down 5 times within a single frame: step 1 fires immediately, steps 2..5
  // advance one item per painted frame with zero dropped or skipped intermediate items.
  for (let i = 0; i < 5; i++) press(40, false);
  assert.equal(ctx.document.activeElement.id, 'item-1', 'first press moves immediately');
  for (let expected = 2; expected <= 5; expected++) {
    assert(rafQueue.length > 0, 'queued step scheduled for next frame');
    rafQueue.shift()();
    assert.equal(ctx.document.activeElement.id, 'item-' + expected, 'each frame visits item-' + expected);
  }
  if (rafQueue.length) rafQueue.shift()();

  // Fast Up, Up, Enter flushes pending directional steps before activating.
  press(38, false);
  press(38, false);
  assert.equal(ctx.document.activeElement.id, 'item-4');
  press(13, false);
  assert.equal(ctx.document.activeElement.id, 'item-3', 'Enter flushes pending Up before clicking');
  assert.equal(items[3].clicks, 1, 'Enter clicks the final target item');

  // Held repeats stay bounded to one pending frame so key release stops cleanly.
  for (let i = 0; i < 10; i++) press(40, true);
  assert.equal(ctx.document.activeElement.id, 'item-4');
  let repeatSteps = 0;
  while (rafQueue.length) {
    const before = ctx.document.activeElement.id;
    rafQueue.shift()();
    if (ctx.document.activeElement.id !== before) repeatSteps++;
  }
  assert.equal(repeatSteps, 1, 'held repeats cap backlog to one step');
}

function testMediaProgressiveCatalogsAndCache() {
  const pending = [];
  const requested = [];
  const mem = {};
  const framed = {
    store: {
      get(k, fb) { return k in mem ? JSON.parse(mem[k]) : fb; },
      peek(k, fb) { return k in mem ? JSON.parse(mem[k]) : fb; },
      set(k, v) { mem[k] = JSON.stringify(v); return v; },
      setDeferred(k, v) { mem[k] = JSON.stringify(v); return v; }
    }
  };

  function FakeXHR() {
    this.open = (m, url) => { this.url = url; };
    this.send = () => {
      requested.push(this.url);
      pending.push(this);
    };
  }
  const respond = (urlMatch, status, body) => {
    const idx = pending.findIndex(x => x.url.includes(urlMatch));
    assert(idx !== -1, 'expected pending request matching ' + urlMatch);
    const xhr = pending.splice(idx, 1)[0];
    xhr.status = status;
    xhr.responseText = JSON.stringify(body);
    xhr.onload();
  };

  vm.runInNewContext(fs.readFileSync('framed/js/media.js', 'utf8'), {
    window: { framed },
    console: { info() {} },
    XMLHttpRequest: FakeXHR
  });

  const partials = [];
  let finalCats = null;
  framed.media.catalogs(cs => { finalCats = cs; }, cs => { partials.push(cs); });

  respond('addons.local.json', 404, {});
  // Fast catalog addon answers while Torrentio and OpenSubtitles are still in flight.
  respond('v3-cinemeta.strem.io/manifest.json', 200, {
    id: 'cinemeta',
    resources: ['catalog'],
    catalogs: [{ type: 'movie', id: 'top', name: 'Popular' }]
  });
  assert.equal(partials.length, 1, 'onPartial fires immediately when Cinemeta answers');
  assert.equal(partials[0][0].id, 'top');
  assert.equal(finalCats, null, 'final callback still waits for remaining addons');

  // Deduplicate concurrent requests to the same catalog, then serve warm cache.
  let hits = 0;
  const cat = partials[0][0];
  framed.media.catalog(cat, items => { if (items && items.length === 1) hits++; });
  framed.media.catalog(cat, items => { if (items && items.length === 1) hits++; });
  assert.equal(requested.filter(u => u.includes('/catalog/movie/top.json')).length, 1, 'concurrent catalog fetches deduplicate');
  respond('/catalog/movie/top.json', 200, { metas: [{ id: 'tt1', type: 'movie', name: 'Arrival' }] });
  assert.equal(hits, 2);
  assert.equal(framed.media.cachedCatalog(cat)[0].name, 'Arrival');

  // Subsequent catalog call hits memory cache with zero network requests.
  const countBefore = requested.length;
  let cachedHit = null;
  framed.media.catalog(cat, items => { cachedHit = items; });
  assert.equal(requested.length, countBefore, 'warm catalog serves from cache');
  assert.equal(cachedHit[0].name, 'Arrival');

  // Remaining manifests finish without breaking final callback.
  respond('torrentio.strem.fun/manifest.json', 200, { id: 'torrentio', resources: ['stream'] });
  respond('opensubtitles-v3.strem.io/manifest.json', 200, { id: 'subs', resources: ['subtitles'] });
  respond('addons/demo/manifest.json', 200, { id: 'demo', resources: ['catalog'], catalogs: [{ type: 'movie', id: 'demo', name: 'Demo' }] });
  assert.equal(finalCats.length, 2);
  assert.equal(framed.media.cachedCatalogs().length, 2);
}

function testBrightnessSteppingAndTransform() {
  let now = 1000;
  let diskWrites = 0;
  const mem = {};
  const veil = { style: { opacity: '' } };
  const fill = { style: { transform: '' } };
  const value = { textContent: '' };
  const hud = { hidden: true, attrs: {}, setAttribute(k, v) { this.attrs[k] = String(v); } };
  const ctx = {
    Date: { now: () => now },
    window: {
      framed: {
        router: { current: () => 'launcher' },
        toast() {},
        store: {
          peek(k, fb) { return k in mem ? JSON.parse(mem[k]) : fb; },
          get(k, fb) { return k in mem ? JSON.parse(mem[k]) : fb; },
          mergeDeferred(k, patch) {
            const cur = k in mem ? JSON.parse(mem[k]) : {};
            mem[k] = JSON.stringify(Object.assign(cur, patch));
          },
          merge(k, patch) {
            diskWrites++;
            const cur = k in mem ? JSON.parse(mem[k]) : {};
            mem[k] = JSON.stringify(Object.assign(cur, patch));
          }
        }
      }
    },
    document: {
      hidden: false,
      getElementById(id) {
        return { 'brightness-veil': veil, 'brightness-hud': hud, 'brightness-fill': fill, 'brightness-value': value }[id];
      },
      addEventListener() {}
    },
    setTimeout() { return 1; },
    clearTimeout() {}
  };
  vm.runInNewContext(fs.readFileSync('framed/js/brightness.js', 'utf8'), ctx);
  const br = ctx.window.framed.brightness;

  assert.equal(br.onKey({ keyCode: 428, repeat: false }), true);
  assert.equal(JSON.parse(mem.settings).appBrightness, 95);
  assert.equal(veil.style.opacity, '0.05');
  assert.equal(fill.style.transform, 'scaleX(0.95)');
  assert.equal(diskWrites, 0, 'uses deferred persistence during stepping');

  // Same-tick repeats are throttled; after 50ms repeat steps cleanly.
  for (let i = 0; i < 10; i++) br.onKey({ keyCode: 428, repeat: true });
  assert.equal(JSON.parse(mem.settings).appBrightness, 95);
  now += 50;
  br.onKey({ keyCode: 428, repeat: true });
  assert.equal(JSON.parse(mem.settings).appBrightness, 90);
  assert.equal(fill.style.transform, 'scaleX(0.9)');
}

async function testAdaptiveFastFadeAndImmediatePoll() {
  let now = 10000;
  let screenName = 'art';
  let matrixValues = '';
  let filterWrites = 0;
  let resolvePoll = null;
  const intervals = [];
  const ctx = {
    Date: { now: () => now },
    window: {
      framed: {
        adaptiveCore: require('../framed/js/adaptive-core.js'),
        router: { current: () => screenName },
        store: {
          get() { return { brightness: 100, adaptiveBrightness: 'on', adaptiveTone: 'on', adaptiveDefaulted: true }; }
        }
      },
      __tvBridge: {
        readAmbient() { return new Promise(r => { resolvePoll = r; }); }
      },
      addEventListener() {}
    },
    document: {
      hidden: false,
      getElementById(id) {
        if (id === 'adaptive-color-matrix') return { setAttribute(k, v) { matrixValues = v; } };
        if (id === 'art-stage') return { style: { set filter(v) { filterWrites++; } } };
        if (id === 'art-ambient-status') return { textContent: '' };
        return null;
      },
      addEventListener() {}
    },
    setTimeout() { return 1; },
    clearTimeout() {},
    setInterval(fn, ms) {
      const entry = { id: intervals.length + 1, fn, ms, cleared: false };
      intervals.push(entry);
      return entry.id;
    },
    clearInterval(id) {
      const entry = intervals.find(e => e.id === id);
      if (entry) entry.cleared = true;
    }
  };
  vm.runInNewContext(fs.readFileSync('framed/js/adaptive.js', 'utf8'), ctx);
  assert.equal(filterWrites, 1, 'applies SVG filter once');

  // Deliver a bright reading on Art: should start fading immediately on arrival without waiting 200ms.
  const startBrightness = ctx.window.framed.adaptive.state().output.brightness;
  resolvePoll({ lux: 586, cct_kelvin: 4500, color_reliable: true });
  await Promise.resolve();
  await Promise.resolve();
  const activeIntervals = intervals.filter(e => !e.cleared);
  assert.equal(activeIntervals[activeIntervals.length - 1].ms, 16, 'switches to 16ms fade cadence immediately upon sensor arrival');

  // At 250ms, still mid-fade; at 450ms, settled to exact target.
  now += 250;
  activeIntervals[activeIntervals.length - 1].fn();
  const mid = ctx.window.framed.adaptive.state().output.brightness;
  const target = ctx.window.framed.adaptiveCore.target(
    { brightness: 100, adaptiveBrightness: 'on', adaptiveTone: 'on' },
    ctx.window.framed.adaptive.state().sensor,
    now
  ).brightness;
  assert(mid > startBrightness && mid < target, 'mid-fade at 250ms');
  now += 210;
  intervals.filter(e => !e.cleared).at(-1).fn();
  assert.equal(ctx.window.framed.adaptive.state().output.brightness, target, 'fade completes within 450ms');
  assert.equal(filterWrites, 1, 'never rewrites stage.style.filter redundantly');
  assert(matrixValues.length > 0);
}

(async () => {
  testStoreCachingAndDeferredFlush();
  testNavFramePacedQueue();
  testMediaProgressiveCatalogsAndCache();
  testBrightnessSteppingAndTransform();
  await testAdaptiveFastFadeAndImmediatePoll();
  console.log('Responsiveness: store caching/flush, nav frame pacing, progressive media cache, brightness stepping, and fast adaptive fade passed.');
})().catch(err => { console.error(err); process.exitCode = 1; });
