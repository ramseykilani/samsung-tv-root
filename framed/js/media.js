/*
 * framed — MEDIA SOURCE SEAM. "Our own Stremio": catalogs, metadata and streams fetched
 * from Stremio-protocol addons over HTTP, same conventions as js/library.js.
 *
 * Addon protocol (https://github.com/Stremio/stremio-addon-sdk):
 *   GET <base>/manifest.json                 -> { resources: [...], types: [...], catalogs: [...] }
 *   GET <base>/catalog/<type>/<id>.json      -> { metas: [{ id, type, name, poster, ... }] }
 *   GET <base>/meta/<type>/<id>.json         -> { meta: { name, poster, description, year, ... } }
 *   GET <base>/stream/<type>/<id>.json       -> { streams: [{ name, title, url|infoHash|externalUrl }] }
 *
 * API used by the screens:
 *   F.media.catalogs(cb)  -> cb([{ addon, type, id, label }])   aggregated across addons
 *   F.media.catalog(cat, cb)  -> cb(items | null)   metas for one catalog
 *   F.media.meta(cat, id, cb) -> cb(meta | null)    full metadata for one item
 *   F.media.streams(type, id, cb) -> cb(streams[])  normalized, every stream-capable addon
 *   F.media.open(cat, item) / F.media.item()        browse -> detail handoff
 *   F.media.start(stream, ctx) / F.media.playing()  detail -> player handoff (ctx = { cat, item, episodeId, episodeLabel })
 *   F.media.picked() / F.media.pick(i)              persisted catalog selection ("framed.media")
 *   F.media.search(query, cb) -> cb(items)          addon `search` extra where offered, else a filtered catalog fetch
 *   F.media.toggleSaved(cat, item) / isSaved / savedItems()   the viewer's own library ("framed.watch".saved)
 *   F.media.recordProgress(pos, dur) / progressFor… / continueItems()  resume points ("framed.watch".progress)
 *
 * Streams are normalized to { name, label, sub, url, playable }. Anything that is not a
 * direct http(s) URL (infoHash torrents, ytId, externalUrl) comes back playable:false —
 * Tizen's <video> cannot resolve them and the detail screen offers a quiet refusal.
 *
 * Offline/degraded: every fetch has a timeout and fails the same way as library.js —
 * one console.info line, callback gets null/[], no error UI, the rest of the app keeps working.
 */
window.framed = window.framed || {};
(function (F) {
  /* ======== CONFIG — edit here ========
   * Each entry is a Stremio addon base URL (the thing that ends before /manifest.json).
   * Order = the order catalogs and stream results appear in. Public defaults:
   *   Cinemeta — official movie/series catalogs + metadata.
   *   Torrentio — stream results; its sources are torrents (unplayable on TV, kept for parity).
   *   OpenSubtitles v3 — external subtitles for movies and series.
   *   Local demo — bundled offline catalog under addons/demo/ so the section works with no network.
   *
   * Personal/debrid addon URLs (e.g. a Torrentio URL configured with a debrid key at
   * torrentio.strem.fun/configure) contain secrets — keep them out of git by dropping a
   * gitignored 'addons.local.json' next to index.html:
   *   {"addons": [{"name": "Torrentio", "base": "<your configured url>"}]}
   * Local entries replace same-name defaults; unknown names are prepended.
   */
  var DEFAULT_ADDONS = [
    { name: 'Cinemeta', base: 'https://v3-cinemeta.strem.io' },
    { name: 'Torrentio', base: 'https://torrentio.strem.fun' },
    { name: 'OpenSubtitles v3', base: 'https://opensubtitles-v3.strem.io' },
    { name: 'Local demo', base: 'addons/demo' }
  ];
  // Installed set = defaults (minus any the viewer disabled) + addons installed
  // from the Addons shelf, persisted in "framed.media" { customAddons, disabledAddons }.
  var MEDIA_ADDONS = DEFAULT_ADDONS.slice();
  var localAddonsData = null;        // cached addons.local.json entries (or null if absent/not loaded)
  var localAddonsQueue = null;       // pending callbacks while the file is being fetched
  var addonsVersion = 0;

  function storePeek(key, fallback) {
    return F.store.peek ? F.store.peek(key, fallback) : F.store.get(key, fallback);
  }
  function storeSetDeferred(key, value, delayMs) {
    if (F.store.setDeferred) return F.store.setDeferred(key, value, delayMs);
    if (F.store.set) return F.store.set(key, value);
    return value;
  }

  // Merge cached local overrides into a working addon list.
  // Same-name entries replace; unknown names prepend; disabled names are skipped.
  function applyLocalOverrides(list, disabled) {
    var locals = localAddonsData;
    var fresh = [];
    for (var i = 0; i < locals.length; i++) {
      var l = locals[i];
      if (!l || !l.base || !l.name) continue;
      if (disabled.indexOf(l.name) !== -1) continue;
      var replaced = false;
      for (var j = 0; j < list.length; j++) {
        if (list[j].name === l.name) { list[j] = { name: l.name, base: l.base }; replaced = true; break; }
      }
      if (!replaced) fresh.push({ name: l.name, base: l.base });
    }
    for (var k = fresh.length - 1; k >= 0; k--) list.unshift(fresh[k]);
  }

  function addonSignature() {
    var parts = [];
    for (var i = 0; i < MEDIA_ADDONS.length; i++) parts.push(MEDIA_ADDONS[i].name + '=' + MEDIA_ADDONS[i].base);
    return parts.join('|');
  }

  function applyAddonPrefs() {
    var prefs = storePeek('media', { catalog: 0 });
    var disabled = prefs.disabledAddons || [];
    // Work on copies so DEFAULT_ADDONS objects are never mutated.
    var out = DEFAULT_ADDONS.filter(function (a) { return disabled.indexOf(a.name) === -1; })
      .map(function (a) { return { name: a.name, base: a.base }; });
    (prefs.customAddons || []).forEach(function (a) { if (a && a.base && a.name) out.push({ name: a.name, base: a.base }); });
    if (localAddonsData) applyLocalOverrides(out, disabled);
    MEDIA_ADDONS = out;
    manifests = {};
    manifestInflight = {};
    catalogCache = {};
    catalogInflight = {};
    lastCatalogs = null;
    addonsVersion++;
  }
  var MEDIA_TIMEOUT_MS = 6000;      // per-request budget before an addon counts as unreachable
  var MEDIA_MAX_STREAMS = 40;       // stream rows offered per item
  var CATALOG_TTL_MS = 5 * 60 * 1000;
  var CACHE_MAX_CATS = 4;
  var CACHE_MAX_ITEMS = 12;
  /* ================================== */

  var manifests = {};               // base -> manifest object | false (failed) | undefined (not asked)
  var manifestInflight = {};        // base -> [cb, ...]
  var catalogCache = {};            // key -> { at, items }
  var catalogInflight = {};         // key -> [cb, ...]
  var lastCatalogs = null;          // most recent resolved catalog descriptors
  var warmed = false;
  var current = null;               // { cat, item } handed from browse to detail
  var currentStream = null;         // stream handed from detail to player
  var playingCtx = null;            // { cat, item, episodeId, episodeLabel } for resume bookkeeping
  var localAddonsLoaded = false;    // addons.local.json merge applied (or file absent)
  var WATCH_DEFAULTS = { saved: [], progress: {}, watched: {}, searches: [],
    prefs: { subLang: '', audioLang: '', subSize: 100, subPosition: 6, subBackground: 'off', speed: 1, autoplayNext: true, endBehavior: null } };

  applyAddonPrefs();

  var WATCHED_CAP = 500;

  function watch() { return F.store.get('watch', WATCH_DEFAULTS); }
  function watchPeek() { return storePeek('watch', WATCH_DEFAULTS); }
  function saveWatch(w) {
    try {
      return F.store.set('watch', w);
    } catch (e) {
      // localStorage quota exceeded — evict oldest watched entries and retry once
      try {
        evictWatched(w, Math.max(50, Math.floor(WATCHED_CAP / 4)));
        return F.store.set('watch', w);
      } catch (e2) {
        note('saveWatch failed after eviction: ' + (e2 && e2.message || e2));
      }
    }
    return w;
  }
  function evictWatched(w, count) {
    var all = w.watched || {};
    var keys = Object.keys(all);
    if (keys.length <= count) return;
    keys.sort(function (a, b) { return (all[b].at || 0) - (all[a].at || 0); });
    for (var i = count; i < keys.length; i++) delete all[keys[i]];
    w.watched = all;
  }
  function progressKey(type, id) { return (type || 'movie') + ':' + id; }

  // Catalogs and items are handed around live ({ addon:{base}, … }); anything persisted
  // (library, resume points) needs a plain, revivable snapshot instead.
  function snapshotCat(cat) {
    if (!cat) return null;
    if (cat.addonBase) return { addonName: cat.addonName || '', addonBase: cat.addonBase, type: cat.type, id: cat.id, label: cat.label }; // already a snapshot
    return { addonName: cat.addon ? cat.addon.name : '', addonBase: cat.addon ? cat.addon.base : '', type: cat.type, id: cat.id, label: cat.label };
  }
  function reviveCat(snap) {
    if (!snap || !snap.addonBase) return null;
    return { addon: { name: snap.addonName || snap.addonBase, base: snap.addonBase }, type: snap.type, id: snap.id, label: snap.label };
  }
  function snapshotItem(cat, item) {
    if (!item) return null;
    if (!cat && item.cat) return item; // already a snapshot
    return {
      id: item.id, type: item.type || (cat && cat.type) || 'movie', name: item.name,
      poster: item.poster || null, year: item.year || item.releaseInfo || '',
      description: item.description || '', cat: snapshotCat(cat)
    };
  }

  function note(msg) { console.info('[framed] media: ' + msg); }

  function addonUrl(base, path) {
    return base.replace(/\/+$/, '') + '/' + path;
  }

  function catKey(cat, extra) {
    if (!cat || !cat.addon) return '';
    return cat.addon.base + '|' + cat.type + '|' + cat.id + '|' + (extra || '');
  }

  function readBoardCache() {
    var blob = storePeek('mediaCache', null);
    if (!blob || blob.sig !== addonSignature()) return null;
    return blob;
  }

  function writeBoardCache(catList, key, items) {
    try {
      var prev = readBoardCache();
      var blob = prev ? { sig: prev.sig, cats: prev.cats ? prev.cats.slice() : [], rows: Object.assign({}, prev.rows || {}) }
        : { sig: addonSignature(), cats: [], rows: {} };
      if (catList && catList.length) {
        blob.cats = catList.slice(0, 24).map(function (c) {
          return {
            addon: { name: c.addon.name, base: c.addon.base },
            type: c.type, id: c.id, label: c.label,
            searchable: !!c.searchable, pageable: !!c.pageable,
            filters: c.filters || []
          };
        });
      }
      if (key && items && items.length) {
        var rowKeys = Object.keys(blob.rows);
        if (!blob.rows[key] && rowKeys.length >= CACHE_MAX_CATS) delete blob.rows[rowKeys[0]];
        blob.rows[key] = items.slice(0, CACHE_MAX_ITEMS).map(function (it) {
          return { id: it.id, type: it.type, name: it.name, poster: it.poster || null, year: it.year || '', description: '' };
        });
      }
      storeSetDeferred('mediaCache', blob, 400);
    } catch (e) { /* cache is best-effort */ }
  }

  // GET JSON with timeout; cb(json) or cb(null) on any failure (one console.info, no UI).
  function getJSON(url, cb) {
    var done = false;
    function fail(why) { if (!done) { done = true; note('unreachable ' + url + ' (' + why + ')'); cb(null); } }
    try {
      var xhr = new XMLHttpRequest();
      xhr.open('GET', url, true);
      xhr.timeout = MEDIA_TIMEOUT_MS;
      xhr.onload = function () {
        if (done) return;
        if (xhr.status < 200 || xhr.status >= 300) return fail('HTTP ' + xhr.status);
        var json = null;
        try { json = JSON.parse(xhr.responseText); } catch (e) { /* malformed */ }
        if (json == null) return fail('bad JSON');
        done = true;
        cb(json);
      };
      xhr.onerror = function () { fail('network error'); };
      xhr.ontimeout = function () { fail('timeout after ' + MEDIA_TIMEOUT_MS + ' ms'); };
      xhr.send();
    } catch (e) { fail(e && e.message || 'exception'); }
  }

  function loadManifest(addon, cb) {
    var cached = manifests[addon.base];
    if (cached !== undefined) return cb(cached || null);
    if (manifestInflight[addon.base]) {
      manifestInflight[addon.base].push(cb);
      return;
    }
    var ver = addonsVersion;
    manifestInflight[addon.base] = [cb];
    getJSON(addonUrl(addon.base, 'manifest.json'), function (m) {
      var res = m && m.id ? m : false;
      if (ver === addonsVersion) manifests[addon.base] = res;
      var q = manifestInflight[addon.base] || [];
      delete manifestInflight[addon.base];
      for (var i = 0; i < q.length; i++) q[i](res || null);
    });
  }

  function hasResource(manifest, res) {
    var r = manifest && manifest.resources;
    if (!r) return false;
    for (var i = 0; i < r.length; i++) {
      if (r[i] === res) return true;
      if (r[i] && r[i].name === res) return true; // object-form resources
    }
    return false;
  }

  // Flatten per-addon-index buckets back into MEDIA_ADDONS order.
  function flatten(per) {
    var out = [];
    for (var i = 0; i < MEDIA_ADDONS.length; i++) {
      if (per[i]) for (var j = 0; j < per[i].length; j++) out.push(per[i][j]);
    }
    return out;
  }

  // Merge gitignored addons.local.json once: same-name entries replace defaults,
  // unknown names prepend. Silent no-op when the file is absent (keep-off-the-air key store).
  // The loaded entries are cached in localAddonsData so applyAddonPrefs() can
  // re-apply them after an install/remove rebuilds MEDIA_ADDONS.
  function withLocalAddons(cb) {
    if (localAddonsLoaded) return cb();
    if (localAddonsQueue) { localAddonsQueue.push(cb); return; }
    localAddonsQueue = [cb];
    getJSON('addons.local.json', function (json) {
      var locals = json && json.addons;
      if (locals && locals.length) {
        localAddonsData = locals;
        applyAddonPrefs();
        note('addons.local.json applied');
      }
      localAddonsLoaded = true;
      var cbs = localAddonsQueue;
      localAddonsQueue = null;
      for (var i = 0; i < cbs.length; i++) cbs[i]();
    });
  }

  // Aggregate catalogs across addons that declare the 'catalog' resource.
  // Optional onPartial(list) fires as soon as each catalog-bearing addon answers,
  // so Watch does not stall waiting on stream/subtitle-only addons.
  function catalogs(cb, onPartial) {
    withLocalAddons(function () {
      var per = {};
      var pending = MEDIA_ADDONS.length;
      if (!pending) return cb([]);
      var ver = addonsVersion;
      MEDIA_ADDONS.forEach(function (addon, ai) {
        loadManifest(addon, function (m) {
          var added = false;
          if (m && hasResource(m, 'catalog') && m.catalogs && m.catalogs.length) {
            per[ai] = [];
            m.catalogs.forEach(function (c) {
              if (!c || !c.type || !c.id) return;
              var extras = [], filters = [];
              var ex = c.extra || [];
              for (var k = 0; k < ex.length; k++) {
                var name = typeof ex[k] === 'string' ? ex[k] : ex[k] && ex[k].name;
                if (name) extras.push(name);
                // Discover-style filters: any declared extra with options (genre, year…)
                if (typeof ex[k] === 'object' && ex[k] && ex[k].name && ex[k].options && ex[k].options.length &&
                    ex[k].name !== 'search' && ex[k].name !== 'skip') {
                  filters.push({ name: ex[k].name, options: ex[k].options.slice() });
                }
              }
              (c.extraSupported || []).forEach(function (n) { if (extras.indexOf(n) === -1) extras.push(n); });
              if (!filters.length && c.genres && c.genres.length && extras.indexOf('genre') !== -1) {
                filters.push({ name: 'genre', options: c.genres.slice() });
              }
              per[ai].push({ addon: addon, type: c.type, id: c.id, label: (c.name || c.id) + ' · ' + c.type, searchable: extras.indexOf('search') !== -1, pageable: extras.indexOf('skip') !== -1, filters: filters });
              added = true;
            });
          }
          var left = --pending;
          if (added && left > 0 && onPartial) onPartial(flatten(per));
          if (left === 0) {
            var all = flatten(per);
            if (ver === addonsVersion) {
              lastCatalogs = all;
              if (all.length) writeBoardCache(all, null, null);
            }
            cb(all);
          }
        });
      });
    });
  }

  function cachedCatalogs() {
    if (lastCatalogs && lastCatalogs.length) return lastCatalogs.slice();
    var blob = readBoardCache();
    return blob && blob.cats && blob.cats.length ? blob.cats.slice() : null;
  }

  function cachedCatalog(cat, extra) {
    var key = catKey(cat, extra);
    if (!key) return null;
    var hit = catalogCache[key];
    if (hit && hit.items) return hit.items;
    if (!extra) {
      var blob = readBoardCache();
      if (blob && blob.rows && blob.rows[key]) return blob.rows[key];
    }
    return null;
  }

  // One catalog's metas -> normalized items. `extra` is the protocol's optional
  // trailing segment, e.g. "search=the%20matrix" on catalogs that declare it.
  function catalog(cat, cb, extra) {
    if (!cat) return cb(null);
    var key = catKey(cat, extra);
    var hit = key && catalogCache[key];
    if (hit && (Date.now() - hit.at) < CATALOG_TTL_MS) return cb(hit.items);
    if (key && catalogInflight[key]) {
      catalogInflight[key].push(cb);
      return;
    }
    var ver = addonsVersion;
    if (key) catalogInflight[key] = [cb];
    var path = 'catalog/' + encodeURIComponent(cat.type) + '/' + encodeURIComponent(cat.id) +
      (extra ? '/' + extra : '') + '.json';
    getJSON(addonUrl(cat.addon.base, path), function (json) {
      var metas = json && json.metas;
      var out = null;
      if (metas && metas.length) {
        out = [];
        for (var i = 0; i < metas.length; i++) {
          var m = metas[i];
          if (!m || !m.id || !m.name) continue;
          out.push({
            id: m.id,
            type: m.type || cat.type,
            name: m.name,
            poster: m.poster || null,
            year: m.releaseInfo || m.year || '',
            description: m.description || '',
            raw: m
          });
        }
        if (!out.length) out = null;
      }
      if (out && key && ver === addonsVersion) {
        catalogCache[key] = { at: Date.now(), items: out };
        if (!extra) writeBoardCache(null, key, out);
      }
      var q = key ? (catalogInflight[key] || []) : [cb];
      if (key) delete catalogInflight[key];
      for (var j = 0; j < q.length; j++) q[j](out);
    });
  }

  // Silently warm manifests and the first Board catalogs while the user is on Launcher.
  function warm() {
    if (warmed) return;
    warmed = true;
    var fetched = {};
    function prefetch(list) {
      var limit = Math.min(CACHE_MAX_CATS, list.length);
      for (var i = 0; i < limit; i++) {
        var k = catKey(list[i]);
        if (k && !fetched[k]) {
          fetched[k] = true;
          catalog(list[i], function () {});
        }
      }
    }
    catalogs(prefetch, prefetch);
  }

  // Full meta for one item (detail screen).
  function meta(cat, id, cb) {
    if (!cat || !id) return cb(null);
    var path = 'meta/' + encodeURIComponent(cat.type) + '/' + encodeURIComponent(id) + '.json';
    getJSON(addonUrl(cat.addon.base, path), function (json) {
      cb(json && json.meta ? json.meta : null);
    });
  }

  // Row contract (design/pass-2 markup §3): { q, name, size, file, flag, playable, ready,
  // kind, reason } — plus url/addon/binge/raw. Debrid tags ([TB+], "TorBox" …) rename the
  // source to "<addon> via TorBox" and decide Ready vs "TorBox fetches it first"; the tag
  // itself is never printed. DTS/DTS-HD/TrueHD is the real silent-audio offender on
  // Samsung panels (Dolby decodes fine): flagged on the row and named in refusals.
  var DEBRID_RE = /\b(torbox|real-?debrid|alldebrid|premiumize|easydebrid|debrid-?link|offcloud)\b|\[(tb|rd|ad|pm|ed|dl|oc)\+?\]/i;
  var READY_RE = /\[(tb|rd|ad|pm|ed|dl|oc)\+\]|\bcached\b|\binstant\b/i;
  var DTS_RE = /\b(dts([-:]?(hd|x|es))?|truehd)\b/i;
  function normalizeStream(addon, s) {
    if (!s) return null;
    // direct URLs only — http(s) absolute or app/LAN-relative; reject magnet/torrent indirection
    var url = (typeof s.url === 'string' && s.url && !/^(magnet|stremio|intent):/i.test(s.url)) ? s.url : null;
    var title = s.title || s.description || '';
    var hint = s.behaviorHints || {};
    var playable = !!url && !hint.notWebReady;
    var kind = url ? 'http' : (s.infoHash ? 'torrent' : (s.externalUrl ? 'external' : (s.ytId ? 'ytId' : (hint.notWebReady ? 'notWebReady' : 'unknown'))));
    var hay = (s.name || '') + ' ' + title;
    var debrid = DEBRID_RE.test(hay);
    var ready = playable && debrid && READY_RE.test(hay);
    var name = (debrid && !/torbox|debrid/i.test(addon.name)) ? addon.name + ' via TorBox' : addon.name;
    var qm = /(\d{3,4}p|4k|2160|1080|720|480)/i.exec(title || '');
    var q = qm ? (/2160|4k/i.test(qm[1]) ? '4K' : qm[1].toLowerCase()) : '—';
    var sm = /💾\s*([0-9.]+\s*(?:GB|MB|TB|GiB|MiB|TiB))/i.exec(title);
    var size = sm ? sm[1] : '';
    var file = String(title).split('\n')[0];
    var flags = [];
    if (playable) {
      if (debrid) flags.push(ready ? 'Ready' : 'TorBox fetches it first');
      if (/\b(hdr|hdr10|dolby[ -]?vision|\bdv\b)/i.test(hay)) flags.push('HDR');
      var dm = DTS_RE.exec(hay);
      // Atmos alone is fine (usually DD+ / E-AC3 which the TV decodes);
      // only flag when DTS or TrueHD is present (DTS_RE catches those).
      if (dm) flags.push('sound may not play (' + (/truehd/i.test(dm[1]) ? 'TrueHD' : 'DTS') + ')');
    }
    var flag = flags.join(' · ');
    var reason = playable ? '' :
      kind === 'torrent' ? 'Torrent · needs a debrid service' :
      kind === 'external' ? 'Plays outside framed only' :
      kind === 'ytId' ? 'YouTube link · open in YouTube' :
      kind === 'notWebReady' ? "The TV's player can't open this link" : 'No direct file link';
    var reasonSentence = playable ? '' :
      kind === 'torrent' ? 'This is a torrent. A debrid service such as TorBox makes torrents playable.' :
      kind === 'external' ? 'This source opens in another app, not in framed.' :
      kind === 'ytId' ? 'This is a YouTube link. Open it in the YouTube app.' :
      "The TV's player can't open this source's link.";
    var dts = playable && DTS_RE.test(hay);
    return { addon: addon.name, name: name, q: q, size: size, file: file, flag: flag, reason: reason,
      reasonSentence: reasonSentence, playable: playable, ready: ready, debrid: debrid, dts: dts,
      kind: kind, url: url, binge: hint.bingeGroup || null, raw: s };
  }

  // Streams for an item, from every addon that declares the 'stream' resource.
  // The returned array carries a .meta object { asked, answered } so the UI can
  // distinguish "addons answered but found nothing" from "all addons failed."
  function streams(type, id, cb) {
    var per = {};
    var pending = MEDIA_ADDONS.length;
    var asked = 0, answered = 0, failed = 0;
    function done() {
      if (--pending === 0) {
        var result = flatten(per).slice(0, MEDIA_MAX_STREAMS);
        result.meta = { asked: asked, answered: answered, failed: failed };
        cb(result);
      }
    }
    if (!pending || !id) { var empty = []; empty.meta = { asked: 0, answered: 0, failed: 0 }; return cb(empty); }
    MEDIA_ADDONS.forEach(function (addon, ai) {
      loadManifest(addon, function (m) {
        if (m && hasResource(m, 'stream')) {
          asked++;
          var path = 'stream/' + encodeURIComponent(type) + '/' + encodeURIComponent(id) + '.json';
          getJSON(addonUrl(addon.base, path), function (json) {
            if (json) answered++;
            var ss = json && json.streams;
            if (ss && ss.length) {
              per[ai] = [];
              for (var i = 0; i < ss.length; i++) {
                var n = normalizeStream(addon, ss[i]);
                if (n) per[ai].push(n);
              }
            }
            done();
          });
        } else { if (!m) failed++; done(); }
      });
    });
  }

  // Persisted catalog pick: just the index, nothing worth more.
  function pick(i) { F.store.merge('media', { catalog: i }, { catalog: 0 }); }

  /* ---------- the viewer's own library + resume points ("framed.watch") ---------- */

  function isSaved(type, id) {
    var list = watchPeek().saved || [];
    for (var i = 0; i < list.length; i++) if (list[i].type === type && list[i].id === id) return true;
    return false;
  }

  // Returns true when the item is saved after the call.
  function toggleSaved(cat, item) {
    var snap = snapshotItem(cat, item);
    if (!snap || !snap.id) return false;
    var w = watch();
    var list = w.saved || [];
    for (var i = 0; i < list.length; i++) {
      if (list[i].type === snap.type && list[i].id === snap.id) {
        list.splice(i, 1);
        w.saved = list; saveWatch(w);
        return false;
      }
    }
    list.unshift(snap);
    w.saved = list.slice(0, 200);
    saveWatch(w);
    return true;
  }

  // Snapshots newest-first; cat is revived on open (see screens/media.js openSnapshot).
  function savedItems() { return (watchPeek().saved || []).slice(); }

  // Called by the player (throttled there). Finished titles (>92% or <10 s left) drop
  // off Continue Watching but stay in history-free oblivion — no separate watched list.
  function recordProgress(pos, dur) {
    if (!playingCtx || !playingCtx.item || !(dur > 0)) return;
    var it = playingCtx.item;
    var videoId = playingCtx.episodeId || it.id;
    var w = watch();
    var all = w.progress || {};
    var finished = pos >= dur * 0.92 || dur - pos < 10;
    if (pos < 5 && !finished) return; // a stray open is not a resume point
    if (finished) {
      delete all[progressKey(it.type, videoId)];
      var watchedAll = w.watched || {};
      watchedAll[progressKey(it.type, videoId)] = {
        at: Date.now(),
        id: it.id, type: it.type || 'movie',
        episodeId: playingCtx.episodeId || null,
        episodeLabel: playingCtx.episodeLabel || ''
      };
      // cap the watched set
      var wKeys = Object.keys(watchedAll);
      if (wKeys.length > WATCHED_CAP) {
        wKeys.sort(function (a, b) { return (watchedAll[b].at || 0) - (watchedAll[a].at || 0); });
        for (var wi = WATCHED_CAP; wi < wKeys.length; wi++) delete watchedAll[wKeys[wi]];
      }
      w.watched = watchedAll;
    }
    else all[progressKey(it.type, videoId)] = {
      pos: Math.floor(pos), dur: Math.floor(dur), at: Date.now(),
      episodeId: playingCtx.episodeId || null, episodeLabel: playingCtx.episodeLabel || '',
      item: { id: it.id, type: it.type || 'movie', name: it.name,
        poster: it.poster || null, cat: snapshotCat(playingCtx.cat) }
    };
    // keep the shelf small and fresh: newest 40
    var keys = Object.keys(all).sort(function (a, b) { return (all[b].at || 0) - (all[a].at || 0); });
    for (var i = 40; i < keys.length; i++) delete all[keys[i]];
    w.progress = all; saveWatch(w);
  }

  function progressFor(type, id) {
    var all = watchPeek().progress || {};
    if (id && all[progressKey(type, id)]) return all[progressKey(type, id)];
    // latest entry belonging to this title (e.g. any episode of a series)
    var best = null;
    for (var k in all) {
      if (all[k].item && all[k].item.id === id && (!best || (all[k].at || 0) > (best.at || 0))) best = all[k];
    }
    return best;
  }

  // [{ item(snapshot), progress }] newest first — the Continue Watching shelf.
  function continueItems() {
    var all = watchPeek().progress || {};
    return Object.keys(all).map(function (k) { return all[k]; })
      .filter(function (p) { return p && p.item && p.dur > 0 && p.pos > 0; })
      .sort(function (a, b) { return (b.at || 0) - (a.at || 0); })
      .map(function (p) { return { item: p.item, progress: p }; });
  }

  function clearProgress(type, id) {
    var w = watch();
    if (w.progress) { delete w.progress[progressKey(type, id)]; saveWatch(w); }
  }

  // Drop every resume point belonging to a title (Continue Watching "dismiss").
  function clearProgressForItem(type, id) {
    var w = watch();
    var all = w.progress || {};
    for (var k in all) {
      if (k === progressKey(type, id) || (all[k].item && all[k].item.id === id)) delete all[k];
    }
    w.progress = all; saveWatch(w);
  }

  /* ---------- watched state (Stremio's watched indicator / mark as watched) ---------- */

  function isWatched(type, id) { return !!(watchPeek().watched || {})[progressKey(type, id)]; }

  function setWatched(cat, item, videoId, on) {
    if (!item) return false;
    var w = watch();
    var all = w.watched || {};
    var key = progressKey(item.type, videoId || item.id);
    if (on) all[key] = { at: Date.now(), id: item.id, type: item.type || 'movie' };
    else delete all[key];
    w.watched = all; saveWatch(w);
    if (on) clearProgress(item.type, videoId || item.id);
    return on;
  }

  function toggleWatched(cat, item, videoId) {
    return setWatched(cat, item, videoId, !isWatched(item && item.type, videoId || (item && item.id)));
  }

  // Stremio adds anything you actually play to the library; My List doubles as it.
  function ensureSaved(cat, item) {
    var snap = snapshotItem(cat, item);
    if (!snap || !snap.id || isSaved(snap.type, snap.id)) return;
    var w = watch();
    var list = w.saved || [];
    list.unshift(snap);
    w.saved = list.slice(0, 200);
    saveWatch(w);
  }

  /* ---------- player prefs + search history ---------- */

  function prefs() {
    var p = (watchPeek().prefs || {});
    var out = { subLang: '', audioLang: '', subSize: 100, subPosition: 6, subBackground: 'off', speed: 1, autoplayNext: true, endBehavior: null };
    for (var k in out) if (p[k] !== undefined) out[k] = p[k];
    if (!out.endBehavior) out.endBehavior = out.autoplayNext ? 'auto' : 'ask';
    return out;
  }
  function setPrefs(patch) {
    var w = watch();
    var p = prefs();
    for (var k in patch) p[k] = patch[k];
    w.prefs = p; saveWatch(w);
    return p;
  }

  function searches() { return (watchPeek().searches || []).slice(); }
  function pushSearch(q) {
    q = String(q || '').trim();
    if (!q) return;
    var w = watch();
    var list = (w.searches || []).filter(function (s) { return s.toLowerCase() !== q.toLowerCase(); });
    list.unshift(q);
    w.searches = list.slice(0, 8); saveWatch(w);
  }

  /* ---------- subtitles (addon `subtitles` resource) ---------- */

  // Respect both manifest-wide and resource-specific type/ID restrictions.
  function supportsSubtitles(m, type, id) {
    if (!m) return false;
    return (m.resources || []).some(function (r) {
      if (r !== 'subtitles' && (!r || r.name !== 'subtitles')) return false;
      var types = r.types || m.types;
      var prefixes = r.idPrefixes || m.idPrefixes;
      return (!types || types.indexOf(type) !== -1) &&
        (!prefixes || prefixes.some(function (prefix) { return id.indexOf(prefix) === 0; }));
    });
  }

  function subtitles(type, id, cb) {
    if (!id) return cb([]);
    withLocalAddons(function () {
      var per = {};
      var pending = MEDIA_ADDONS.length;
      function done() { if (--pending === 0) cb(flatten(per)); }
      if (!pending || !id) return cb([]);
      MEDIA_ADDONS.forEach(function (addon, ai) {
        loadManifest(addon, function (m) {
          if (supportsSubtitles(m, type, id)) {
            var path = 'subtitles/' + encodeURIComponent(type) + '/' + encodeURIComponent(id) + '.json';
            getJSON(addonUrl(addon.base, path), function (json) {
              var ss = json && json.subtitles;
              if (ss && ss.length) {
                per[ai] = [];
                for (var i = 0; i < ss.length; i++) {
                  if (ss[i] && ss[i].url) per[ai].push({ lang: ss[i].lang || '', url: ss[i].url, addon: addon.name });
                }
              }
              done();
            });
          } else done();
        });
      });
    });
  }

  /* ---------- addon management (Stremio's Addons page, TV edition) ---------- */

  function resourceNames(m) {
    return (m && m.resources || []).map(function (r) { return typeof r === 'string' ? r : r && r.name; }).filter(Boolean);
  }

  // Active addons with manifest detail, for the Addons shelf.
  function addonList(cb) {
    withLocalAddons(function () {
      var out = [], pending = MEDIA_ADDONS.length;
      if (!pending) return cb([]);
      MEDIA_ADDONS.forEach(function (addon, ai) {
        loadManifest(addon, function (m) {
          out[ai] = {
            name: addon.name, base: addon.base,
            custom: DEFAULT_ADDONS.every(function (d) { return d.name !== addon.name; }),
            version: (m && m.version) || '', description: (m && m.description) || '',
            resources: resourceNames(m), types: (m && m.types) || [],
            reachable: !!m
          };
          if (--pending === 0) cb(out.filter(Boolean));
        });
      });
    });
  }

  function disabledAddons() { return (storePeek('media', { catalog: 0 }).disabledAddons || []).slice(); }

  // Install by manifest/base URL. cb(ok, nameOrWhy).
  function addAddon(input, cb) {
    var base = String(input || '').trim().replace(/\s+/g, '').replace(/\/manifest\.json$/i, '').replace(/\/+$/, '');
    if (!/^https?:\/\//i.test(base)) return cb(false, 'That does not look like an addon URL');
    getJSON(addonUrl(base, 'manifest.json'), function (m) {
      if (!m || !m.id) return cb(false, 'No addon answered at that URL');
      var name = m.name || base.replace(/^https?:\/\//, '').split('/')[0];
      var prefs = F.store.get('media', { catalog: 0 });
      var customs = (prefs.customAddons || []).filter(function (a) { return a.base !== base; });
      customs.push({ name: name, base: base });
      var disabled = (prefs.disabledAddons || []).filter(function (n) { return n !== name; });
      F.store.set('media', { catalog: prefs.catalog || 0, view: prefs.view, customAddons: customs, disabledAddons: disabled });
      applyAddonPrefs();
      cb(true, name);
    });
  }

  // Custom addons are removed; bundled defaults are disabled (restorable).
  function removeAddon(descriptor) {
    var prefs = F.store.get('media', { catalog: 0 });
    var customs = (prefs.customAddons || []).filter(function (a) { return a.base !== descriptor.base; });
    var disabled = prefs.disabledAddons || [];
    if (customs.length === (prefs.customAddons || []).length && disabled.indexOf(descriptor.name) === -1) disabled.push(descriptor.name);
    F.store.set('media', { catalog: prefs.catalog || 0, view: prefs.view, customAddons: customs, disabledAddons: disabled });
    applyAddonPrefs();
  }

  function restoreAddon(name) {
    var prefs = F.store.get('media', { catalog: 0 });
    var disabled = (prefs.disabledAddons || []).filter(function (n) { return n !== name; });
    F.store.set('media', { catalog: prefs.catalog || 0, view: prefs.view, customAddons: prefs.customAddons || [], disabledAddons: disabled });
    applyAddonPrefs();
  }

  /* ---------- search ---------- */

  // Keep options stable as filters change, including on an empty intersection.
  function searchFilters(results, selected) {
    var fields = [
      ['type', 'Type', 'All types'],
      ['genre', 'Genre', 'All genres'],
      ['style', 'Style / tag', 'All styles'],
      ['year', 'Release year', 'All years']
    ];
    var labels = {};
    fields.forEach(function (field) { labels[field[0]] = Object.create(null); });
    var rows = results.map(function (entry) {
      var item = entry.item, raw = item.raw || {};
      var year = String(item.year || '').match(/\d{4}/);
      function collect(id, values) {
        var keys = [];
        values.forEach(function (value) {
          if (typeof value !== 'string') return;
          value.split(',').forEach(function (part) {
            var label = part.trim(), key = label.toLowerCase();
            if (!key) return;
            if (id === 'type') {
              if (key === 'movie') label = 'Movies';
              if (key === 'series') label = 'TV shows';
            }
            labels[id][key] = labels[id][key] || label;
            keys.push(key);
          });
        });
        return keys;
      }
      return {
        type: collect('type', [item.type]),
        genre: collect('genre', [].concat(raw.genres, raw.genre)),
        style: collect('style', [].concat(raw.styles, raw.style, raw.tags)),
        year: collect('year', year ? [year[0]] : [])
      };
    });
    var specs = [];
    fields.forEach(function (field) {
      var id = field[0], keys = Object.keys(labels[id]).sort();
      if (id === 'year') keys.reverse();
      if (!keys.length || (keys.length === 1 && rows.every(function (row) {
        return row[id].length;
      }))) return;
      var options = keys.map(function (key) { return { value: key, label: labels[id][key] }; });
      options.unshift({ value: '', label: field[2] });
      specs.push({ id: id, name: field[1], type: 'choice', options: options,
        value: labels[id][selected[id]] ? selected[id] : '' });
    });
    return {
      specs: specs,
      matches: function () {
        return results.filter(function (entry, i) {
          return specs.every(function (spec) {
            return !spec.value || rows[i][spec.id].indexOf(spec.value) !== -1;
          });
        });
      }
    };
  }

  // Every catalog is asked. Catalogs declaring the `search` extra get the protocol
  // request; the rest (including the bundled demo, whose JSON is static) are fetched
  // whole and filtered by title here, so search works with zero network too.
  function search(query, cb) {
    var q = String(query || '').trim().toLowerCase();
    if (!q) return cb([]);
    catalogs(function (cats) {
      if (!cats.length) return cb([]);
      // One searchable catalog per addon+type is enough (the rest are genre/year
      // re-sorts of the same titles); every non-searchable catalog is filtered locally.
      var asked = {}, ask = [];
      cats.forEach(function (c) {
        var key = (c.addon.base || c.addon.name) + '|' + c.type;
        if (c.searchable && asked[key]) return;
        asked[key] = true;
        ask.push(c);
      });
      cats = ask;
      var per = {}, pending = cats.length, seen = {};
      function keep(cat, items, filterLocal) {
        var out = [];
        (items || []).forEach(function (it) {
          if (filterLocal && it.name.toLowerCase().indexOf(q) === -1) return;
          var key = progressKey(it.type, it.id);
          if (seen[key]) return;
          seen[key] = true;
          out.push({ cat: cat, item: it });
        });
        return out;
      }
      cats.forEach(function (cat, ci) {
        function done(items, filterLocal) {
          per[ci] = keep(cat, items, filterLocal);
          if (--pending === 0) { // per-catalog buckets, in catalog order (not flatten(): that is per-addon)
            var out = [];
            cats.forEach(function (c, i) { (per[i] || []).forEach(function (e) { out.push(e); }); });
            cb(out);
          }
        }
        if (cat.searchable) {
          catalog(cat, function (items) {
            if (items) done(items, false);
            else catalog(cat, function (all) { done(all, true); }); // addon ignored the extra: fall back
          }, 'search=' + encodeURIComponent(q));
        } else {
          catalog(cat, function (all) { done(all, true); });
        }
      });
    });
  }

  F.media = {
    catalogs: catalogs,
    cachedCatalogs: cachedCatalogs,
    catalog: catalog,
    cachedCatalog: cachedCatalog,
    catKey: catKey,
    warm: warm,
    addonsVersion: function () { return addonsVersion; },
    meta: meta,
    streams: streams,
    search: search,
    searchFilters: searchFilters,
    addonCount: function () { return MEDIA_ADDONS.length; },
    // a debrid addon (TorBox etc.) is installed: torrents can actually play
    debridConfigured: function () {
      return MEDIA_ADDONS.some(function (a) {
        return DEBRID_RE.test(String(a.name || '') + ' ' + String(a.base || ''));
      });
    },
    // hand a live (cat,item) or a persisted snapshot to the detail screen
    open: function (cat, item, episodeId) {
      if (!cat && item && item.cat) { cat = reviveCat(item.cat); item = snapshotItem(null, item); }
      current = { cat: cat, item: item, episodeId: episodeId || null };
    },
    item: function () { return current; },
    start: function (stream, ctx) { currentStream = stream; playingCtx = ctx || playingCtx; },
    playing: function () { return currentStream; },
    playingContext: function () { return playingCtx; },
    snapshotItem: snapshotItem,
    reviveCat: reviveCat,
    isSaved: isSaved,
    toggleSaved: toggleSaved,
    savedItems: savedItems,
    ensureSaved: ensureSaved,
    recordProgress: recordProgress,
    progressFor: progressFor,
    continueItems: continueItems,
    clearProgress: clearProgress,
    clearProgressForItem: clearProgressForItem,
    isWatched: isWatched,
    setWatched: setWatched,
    toggleWatched: toggleWatched,
    subtitles: subtitles,
    prefs: prefs,
    setPrefs: setPrefs,
    searches: searches,
    pushSearch: pushSearch,
    addonList: addonList,
    disabledAddons: disabledAddons,
    addAddon: addAddon,
    removeAddon: removeAddon,
    restoreAddon: restoreAddon,
    pick: pick,
    picked: function () { return storePeek('media', { catalog: 0 }).catalog || 0; }
  };
})(window.framed);
