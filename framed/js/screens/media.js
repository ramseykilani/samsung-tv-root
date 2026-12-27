/*
 * framed — Media browse screen, modelled on Stremio's main surfaces:
 *   Board     Continue Watching + My List rows on top, then one row per catalog
 *   Browse    one catalog as a paged poster grid, with the catalog's own genre filter
 *   My List   the saved library, sortable (added / name / last watched) and type-filtered
 *   Continue  titles with a resume point, newest first
 *   Addons    installed addons; install by URL, remove/disable, restore
 * Search (button above the shelves) opens an on-screen keyboard — the remote has
 * no text entry — and asks every addon, not just the visible catalog. Recent
 * searches are offered under the keyboard.
 * Keys on a poster: OK opens · red (or S) saves/removes · green (or W) marks watched.
 * Grids paint a page at a time: a wall of hundreds of posters makes the d-pad
 * engine measure every card on every keypress, which reads as input lag.
 */
window.framed = window.framed || {};
(function (F) {
  var el = document.getElementById('screen-media');
  var catsEl = document.getElementById('media-cats');
  var filterEl = document.getElementById('media-filter');
  var libEl = document.getElementById('media-libtools');
  var shelvesEl = document.getElementById('media-shelves');
  var shelfBtns = shelvesEl.querySelectorAll('[data-shelf]');
  var statusEl = document.getElementById('media-status');
  var gridEl = document.getElementById('media-grid');
  var moreBtn = document.getElementById('media-more');
  var keysEl = document.getElementById('media-keys');
  var queryEl = document.getElementById('media-query');
  var keysGrid = document.getElementById('media-keys-grid');
  var historyEl = document.getElementById('media-key-history');

  var PAGE = 24;
  var BOARD_CATS_PER_BATCH = 4;
  var BOARD_ROW_ITEMS = 12;
  var cats = [];
  var entries = [];        // [{ cat, item }] currently shown (item may be a saved snapshot)
  var rendered = 0;
  var view = 'board';      // 'board' | 'browse' | 'saved' | 'continue' | 'addons'
  var query = '';          // non-empty while search results are shown
  var genre = '';          // active Discover filter for the picked catalog
  var libSort = 'added';
  var libType = 'all';
  var fetchingMore = false;
  var loadToken = 0;       // stale async loads check this before painting
  var boardCatsLoaded = 0;
  var boardPending = 0;
  var boardRows = {};      // catKey -> { wrap, sig }
  var renderedAddonsVersion = -1;
  var kbOpen = false;
  var kbText = '';
  var kbMode = 'search';   // 'search' | 'addon'
  var kbShift = false;
  var returnItem = null;
  var wantInitialFocus = false; // entering Watch should land on content, not the toolbar
  var _returnState = null;      // saved before navigating to detail, restored on re-entry
  var _goingToDetail = false;

  function setStatus(t) { statusEl.textContent = t || ''; }
  // grid recede: .has-cursor is the JS mirror of :focus-within (risk-list engine)
  gridEl.addEventListener('focusin', function () { gridEl.classList.add('has-cursor'); });
  gridEl.addEventListener('focusout', function (e) {
    if (!e.relatedTarget || !gridEl.contains(e.relatedTarget)) gridEl.classList.remove('has-cursor');
  });
  function savedCount() { return F.media.savedItems().length; }
  function continueCount() { return F.media.continueItems().length; }

  function leftWords(p) {
    var sec = Math.max(0, (p.dur || 0) - (p.pos || 0)), min = Math.ceil(sec / 60);
    if (min >= 90) return Math.floor(min / 60) + ' h ' + Math.round(min % 60) + ' min left';
    return min + ' min left';
  }

  function cardSub(it) {
    var bits = [];
    var p = F.media.progressFor(it.type, it.id);
    if (p && p.dur > 0 && p.pos > 0) {
      if (p.episodeLabel) bits.push(p.episodeLabel.split(' · ')[0]);
      bits.push(leftWords(p));
      return bits.join(' · ');
    }
    if (it.type === 'movie' || it.type === 'series') bits.push(it.type === 'movie' ? 'Movie' : 'Series');
    if (it.year) bits.push(it.year);
    if (F.media.isSaved(it.type, it.id)) bits.push('In My List');
    if (F.media.isWatched(it.type, it.id)) bits.push('Watched');
    return bits.join('  ·  ') || it.type || '';
  }

  function refreshCardState(card) {
    if (!card || !card._entry) return;
    var it = card._entry.item;
    if (card._subEl) card._subEl.textContent = cardSub(it);
    var poster = card._posterEl;
    if (!poster) return;
    var p = F.media.progressFor(it.type, it.id);
    var existing = poster.querySelector('.media-card__progress');
    if (p && p.dur > 0 && p.pos > 0) {
      var pct = Math.min(100, Math.round(p.pos / p.dur * 100)) + '%';
      if (existing) {
        var fill = existing.querySelector('.progress__fill');
        if (fill) fill.style.width = pct;
      } else {
        var prog = document.createElement('div');
        prog.className = 'media-card__progress';
        var bar = document.createElement('div');
        bar.className = 'progress';
        var newFill = document.createElement('div');
        newFill.className = 'progress__fill';
        newFill.style.width = pct;
        bar.appendChild(newFill); prog.appendChild(bar); poster.appendChild(prog);
      }
    } else if (existing) {
      existing.remove();
    }
  }

  function paintCard(entry) {
    var it = entry.item;
    var card = document.createElement('button');
    card.className = 'media-card';
    card.setAttribute('data-focusable', '');
    card.setAttribute('tabindex', '-1');
    card._entry = entry;
    var poster = document.createElement('div');
    poster.className = 'media-card__poster';
    if (it.poster) poster.style.backgroundImage = 'url("' + String(it.poster).replace(/"/g, '') + '")';
    card._posterEl = poster;
    var p = F.media.progressFor(it.type, it.id);
    if (p && p.dur > 0 && p.pos > 0) {
      var prog = document.createElement('div');
      prog.className = 'media-card__progress';
      var bar = document.createElement('div');
      bar.className = 'progress';
      var fill = document.createElement('div');
      fill.className = 'progress__fill';
      fill.style.width = Math.min(100, Math.round(p.pos / p.dur * 100)) + '%';
      bar.appendChild(fill); prog.appendChild(bar); poster.appendChild(prog);
    }
    var title = document.createElement('span');
    title.className = 'media-card__title';
    title.textContent = it.name;
    var sub = document.createElement('span');
    sub.className = 'media-card__sub';
    sub.textContent = cardSub(it);
    card._subEl = sub;
    card.appendChild(poster);
    card.appendChild(title);
    card.appendChild(sub);
    card.addEventListener('click', function () {
      returnItem = entry.item;
      F.media.open(entry.cat, entry.item);
      _goingToDetail = true;
      F.router.go('media-item');
    });
    return card;
  }

  function matchesReturnItem(entry) {
    return !!entry && entry.item.type === returnItem.type && entry.item.id === returnItem.id;
  }

  function skeletonCard() {
    var card = document.createElement('div');
    card.className = 'media-card media-card--skeleton';
    card.setAttribute('aria-hidden', 'true');
    var poster = document.createElement('div');
    poster.className = 'media-card__poster';
    var l1 = document.createElement('span');
    l1.className = 'media-skeleton__line';
    var l2 = document.createElement('span');
    l2.className = 'media-skeleton__line media-skeleton__line--short';
    card.appendChild(poster);
    card.appendChild(l1);
    card.appendChild(l2);
    return card;
  }

  function clearSkeletons() {
    var nodes = gridEl.querySelectorAll('[data-skeleton="true"]');
    for (var i = 0; i < nodes.length; i++) nodes[i].remove();
  }

  function appendSkeletonBoardRows(count) {
    var frag = document.createDocumentFragment();
    for (var r = 0; r < count; r++) {
      var wrap = document.createElement('div');
      wrap.className = 'media-row-wrap';
      wrap.setAttribute('data-skeleton', 'true');
      var head = document.createElement('div');
      head.className = 'media-row__title media-row__title--skeleton';
      var row = document.createElement('div');
      row.className = 'media-row';
      for (var c = 0; c < 6; c++) row.appendChild(skeletonCard());
      wrap.appendChild(head);
      wrap.appendChild(row);
      frag.appendChild(wrap);
    }
    gridEl.appendChild(frag);
  }

  function paintSkeletonGrid(count) {
    gridEl.classList.remove('is-board');
    gridEl.innerHTML = '';
    var frag = document.createDocumentFragment();
    for (var i = 0; i < count; i++) {
      var card = skeletonCard();
      card.setAttribute('data-skeleton', 'true');
      frag.appendChild(card);
    }
    gridEl.appendChild(frag);
  }

  function focusFirstCard() {
    if (kbOpen || pendingAddon || !wantInitialFocus) return;
    var first = gridEl.querySelector('[data-focusable]');
    if (!first) return;
    if (returnItem) {
      var match = Array.from(gridEl.querySelectorAll('.media-card')).find(function (card) {
        return card._entry && matchesReturnItem(card._entry);
      });
      // Catalogs populate asynchronously. Wait for the original row on Board.
      if (!match && view === 'board' && !query && boardPending) return;
      if (match) first = match;
    }
    wantInitialFocus = false;
    returnItem = null;
    F.nav.focus(first);
  }

  /* ---------- paged grid (Browse / shelves / search) ---------- */

  function paintPage() {
    clearSkeletons();
    var fromMore = document.activeElement === moreBtn;
    var firstNew = null;
    var end = Math.min(rendered + PAGE, entries.length);
    if (returnItem && !rendered) {
      var index = entries.findIndex(matchesReturnItem);
      if (index >= end) end = Math.min(entries.length, PAGE * Math.ceil((index + 1) / PAGE));
    }
    var frag = document.createDocumentFragment();
    for (var i = rendered; i < end; i++) {
      var card = paintCard(entries[i]);
      if (!firstNew) firstNew = card;
      frag.appendChild(card);
    }
    gridEl.appendChild(frag);
    rendered = end;
    var cat = cats[F.media.picked()];
    moreBtn.hidden = !(rendered < entries.length || (view === 'browse' && !query && cat && cat.pageable));
    if (fromMore && firstNew) {
      F.nav.focus(firstNew);
    }
    if (!F.nav.current()) {
      // focus was on a card this paint replaced: land on the first card, not the toolbar
      var firstCard = gridEl.querySelector('[data-focusable]');
      if (firstCard) F.nav.focus(firstCard); else F.nav.setScope(el, { remember: true });
    }
    focusFirstCard();
  }

  function showEntries(list, emptyMsg) {
    gridEl.classList.remove('is-board');
    renderedAddonsVersion = F.media.addonsVersion ? F.media.addonsVersion() : 0;
    entries = list;
    rendered = 0;
    gridEl.innerHTML = '';
    moreBtn.hidden = true;
    if (!list.length) { setStatus(emptyMsg); return; }
    setStatus('');
    paintPage();
  }

  function dedupe(items) {
    var seen = {}, out = [];
    items.forEach(function (it) {
      var k = it.type + ':' + it.id;
      if (!seen[k]) { seen[k] = true; out.push(it); }
    });
    return out;
  }

  function genreExtra(skip) {
    var parts = [];
    if (genre) parts.push('genre=' + encodeURIComponent(genre));
    if (skip) parts.push('skip=' + skip);
    return parts.join('/');
  }

  function buildFilter(cat) {
    // do not clear filterEl here: controls.render wipes the container itself,
    // and clearing first would destroy the focused row before render can
    // capture and restore it
    var filters = (cat && cat.filters) || [];
    var genreFilter = null;
    filters.forEach(function (f) { if (f.name === 'genre') genreFilter = f; });
    filterEl.hidden = !genreFilter || !genreFilter.options.length || view !== 'browse';
    if (!genreFilter) { genre = ''; filterEl.innerHTML = ''; return; }
    var opts = [{ value: '', label: 'All genres' }].concat(genreFilter.options.map(function (g) { return { value: g, label: g }; }));
    if (!genreFilter.options.length || (genre && genreFilter.options.indexOf(genre) === -1)) genre = '';
    F.controls.render(filterEl, [
      { id: 'genre', name: 'Genre', type: 'choice', value: genre, options: opts }
    ], function (id, v) { genre = v; loadBrowse(F.media.picked()); });
  }

  function loadBrowse(i) {
    var cat = cats[i];
    moreBtn.hidden = true;
    buildFilter(cat);
    if (!cat) { gridEl.innerHTML = ''; setStatus('No catalog available. Add an addon from the Addons shelf.'); return; }
    var extra = genreExtra(0) || undefined;
    var cached = F.media.cachedCatalog ? F.media.cachedCatalog(cat, extra) : null;
    if (cached && cached.length) {
      var dedupedCached = dedupe(cached);
      showEntries(dedupedCached.map(function (it) { return { cat: cat, item: it }; }), '');
      setStatus(dedupedCached.length + ' titles');
    } else {
      paintSkeletonGrid(12);
      setStatus('Loading ' + cat.label + '…');
    }
    var token = ++loadToken;
    F.media.catalog(cat, function (items) {
      if (el.hidden || token !== loadToken) return;
      if (!items || !items.length) {
        if (!cached || !cached.length) {
          gridEl.innerHTML = '';
          setStatus(genre ? 'Nothing in ' + cat.label + ' for that genre.' : 'Nothing to show in this catalog.');
        }
        return;
      }
      items = dedupe(items);
      if (cached && items.length === cached.length && items[0].id === cached[0].id) {
        setStatus(items.length + ' titles');
        return;
      }
      showEntries(items.map(function (it) { return { cat: cat, item: it }; }), '');
      setStatus(items.length + ' titles');
    }, extra);
  }

  /* ---------- Board: Stremio's home rows ---------- */

  function rowSignature(list) {
    var parts = [];
    var limit = Math.min(BOARD_ROW_ITEMS, list.length);
    for (var i = 0; i < limit; i++) parts.push(list[i].item.type + ':' + list[i].item.id);
    return parts.join(',');
  }

  function appendRow(title, list, key) {
    if (!list.length) return;
    clearSkeletons();
    var sig = rowSignature(list);
    if (key && boardRows[key]) {
      if (boardRows[key].sig === sig) return; // already painted with identical titles
      var oldWrap = boardRows[key].wrap;
      var hadFocus = oldWrap && document.activeElement && oldWrap.contains(document.activeElement);
      var newWrap = buildRowElement(title, list);
      if (oldWrap && oldWrap.parentNode === gridEl) gridEl.replaceChild(newWrap, oldWrap);
      else gridEl.appendChild(newWrap);
      boardRows[key] = { wrap: newWrap, sig: sig };
      if (hadFocus) {
        var first = newWrap.querySelector('[data-focusable]');
        if (first) F.nav.focus(first, { noScroll: true });
      }
      return;
    }
    var wrap = buildRowElement(title, list);
    gridEl.appendChild(wrap);
    if (key) boardRows[key] = { wrap: wrap, sig: sig };
    focusFirstCard();
  }

  function buildRowElement(title, list) {
    var wrap = document.createElement('div');
    wrap.className = 'media-row-wrap';
    var head = document.createElement('div');
    head.className = 'media-row__title';
    head.textContent = title;
    var row = document.createElement('div');
    row.className = 'media-row';
    var frag = document.createDocumentFragment();
    var slice = list.slice(0, BOARD_ROW_ITEMS);
    for (var i = 0; i < slice.length; i++) frag.appendChild(paintCard(slice[i]));
    row.appendChild(frag);
    wrap.appendChild(head);
    wrap.appendChild(row);
    return wrap;
  }

  function loadBoardCats(token) {
    var batch = cats.slice(boardCatsLoaded, boardCatsLoaded + BOARD_CATS_PER_BATCH);
    boardCatsLoaded += batch.length;
    boardPending += batch.length;
    batch.forEach(function (cat) {
      var key = F.media.catKey ? F.media.catKey(cat) : (cat.label + ':' + cat.type + ':' + cat.id);
      var cached = F.media.cachedCatalog ? F.media.cachedCatalog(cat) : null;
      if (cached && cached.length) {
        appendRow(cat.label, dedupe(cached).map(function (it) { return { cat: cat, item: it }; }), key);
      }
      F.media.catalog(cat, function (items) {
        if (el.hidden || token !== loadToken) return;
        boardPending--;
        if (items) appendRow(cat.label, dedupe(items).map(function (it) { return { cat: cat, item: it }; }), key);
        focusFirstCard();
      });
    });
    moreBtn.hidden = boardCatsLoaded >= cats.length;
    moreBtn.textContent = 'More catalogs';
    if (moreBtn.hidden && (!document.activeElement || document.activeElement === document.body || document.activeElement === moreBtn)) {
      var cards = gridEl.querySelectorAll('.media-card');
      if (cards.length) F.nav.focus(cards[cards.length - 1]);
    }
  }

  function loadBoard(expectMoreCats) {
    var token = ++loadToken;
    gridEl.classList.add('is-board');
    gridEl.innerHTML = '';
    boardCatsLoaded = 0;
    boardPending = 0;
    boardRows = {};
    renderedAddonsVersion = F.media.addonsVersion ? F.media.addonsVersion() : 0;
    appendRow('Continue Watching', F.media.continueItems().map(function (c) { return { cat: null, item: c.item }; }), '__continue');
    appendRow('My List', F.media.savedItems().map(function (it) { return { cat: null, item: it }; }), '__saved');
    if (cats.length) loadBoardCats(token);
    if (!gridEl.children.length) {
      if (expectMoreCats || cats.length) {
        appendSkeletonBoardRows(2);
        setStatus('');
      } else {
        setStatus('No addons reachable. Check the network, or open the Addons shelf.');
      }
    } else {
      if (expectMoreCats && !cats.length) appendSkeletonBoardRows(1);
      setStatus('');
    }
    focusFirstCard();
  }

  /* ---------- library shelves ---------- */

  var typeGroup = document.getElementById('library-types');
  var libButtons = libEl.querySelectorAll('button');

  function saveLibraryOptions() {
    F.store.merge('media', { libSort: libSort, libType: libType }, { catalog: 0 });
  }

  libEl.addEventListener('click', function (event) {
    var button = event.target.closest('button');
    if (!button || button.getAttribute('aria-pressed') === 'true') return;
    if (button.hasAttribute('data-sort')) libSort = button.getAttribute('data-sort');
    else libType = button.getAttribute('data-type');
    saveLibraryOptions();
    loadShelf();
  });

  function updateLibraryOptions(saved) {
    var movies = saved.some(function (it) { return it.type === 'movie'; });
    var series = saved.some(function (it) { return it.type === 'series'; });
    libEl.hidden = saved.length < 2;
    typeGroup.hidden = !movies || !series;
    if (libType !== 'all' && (typeGroup.hidden || (libType !== 'movie' && libType !== 'series'))) {
      libType = 'all';
      saveLibraryOptions();
    }
    for (var i = 0; i < libButtons.length; i++) {
      var button = libButtons[i];
      var selected = button.getAttribute('data-sort') === libSort || button.getAttribute('data-type') === libType;
      button.setAttribute('aria-pressed', String(selected));
      button.setAttribute('data-selected', String(selected));
    }
  }

  function loadShelf() {
    ++loadToken;
    if (view === 'saved') {
      var saved = F.media.savedItems();
      var total = saved.length;
      updateLibraryOptions(saved);
      if (libType !== 'all') saved = saved.filter(function (it) { return it.type === libType; });
      if (libSort === 'name') saved.sort(function (a, b) { return a.name < b.name ? -1 : 1; });
      if (libSort === 'watched') saved.sort(function (a, b) {
        var pa = F.media.progressFor(a.type, a.id), pb = F.media.progressFor(b.type, b.id);
        return ((pb && pb.at) || 0) - ((pa && pa.at) || 0);
      });
      showEntries(saved.map(function (it) { return { cat: null, item: it }; }),
        'My List is empty. Open a title and choose "Save to My List".');
      if (saved.length < total) setStatus(saved.length + ' of ' + total + ' titles');
      else if (total) setStatus(total + (total === 1 ? ' title' : ' titles') + ' in My List');
      else if (!F.nav.current()) F.nav.focus(shelvesEl.querySelector('[data-shelf="saved"]'));
    } else {
      var cont = F.media.continueItems();
      showEntries(cont.map(function (c) { return { cat: null, item: c.item }; }),
        'Nothing in progress. Start watching something and it will wait here.');
      if (cont.length) setStatus('Pick up where you left off');
    }
  }

  /* ---------- Addons shelf ---------- */

  var confirmEl = document.getElementById('addon-confirm');
  var removeBtn = document.getElementById('addon-remove');
  var pendingAddon = null;

  function confirmRemoval(addon) {
    pendingAddon = addon;
    removeBtn.textContent = addon.custom ? 'Remove' : 'Disable';
    document.getElementById('addon-question').textContent = removeBtn.textContent + ' ' + addon.name + '?';
    confirmEl.hidden = false;
    F.nav.setScope(confirmEl, { remember: false });
  }
  function cancelRemoval() {
    pendingAddon = null;
    confirmEl.hidden = true;
    F.nav.setScope(el);
  }
  document.getElementById('addon-cancel').addEventListener('click', cancelRemoval);
  removeBtn.addEventListener('click', function () {
    var addon = pendingAddon;
    cancelRemoval();
    F.media.removeAddon(addon);
    F.toast(addon.custom ? 'Removed ' + addon.name : 'Disabled ' + addon.name, 'info');
    refreshCats(function () { if (view === 'addons') loadAddons(addon.name); });
  });

  function addonRow(title, sub, onOk) {
    var b = document.createElement('button');
    b.className = 'media-addon';
    b.setAttribute('data-focusable', '');
    b.setAttribute('tabindex', '-1');
    b._title = title;
    var n = document.createElement('span');
    n.className = 'media-addon__name';
    n.textContent = title;
    var s = document.createElement('span');
    s.className = 'media-addon__sub';
    s.textContent = sub;
    b.appendChild(n);
    b.appendChild(s);
    b.addEventListener('click', onOk);
    return b;
  }

  function loadAddons(focusTitle) {
    var token = ++loadToken;
    gridEl.classList.add('is-board');
    gridEl.innerHTML = '';
    moreBtn.hidden = true;
    gridEl.appendChild(addonRow('＋ Install addon from URL…', 'Enter the manifest URL with the on-screen keyboard', function () { openKeyboard('addon'); }));
    setStatus('Loading addons…');
    F.media.addonList(function (list) {
      if (el.hidden || token !== loadToken) return;
      setStatus(list.length + (list.length === 1 ? ' addon installed' : ' addons installed'));
      list.forEach(function (a) {
        var meta = [a.version ? 'v' + a.version : '', a.resources.join(' · '), a.base].filter(Boolean).join('  ·  ');
        gridEl.appendChild(addonRow(
          a.name + (a.custom ? '' : ' (built-in)') + (a.reachable ? '' : ' — unreachable'),
          (a.description ? a.description + '  ·  ' : '') + meta,
          function () { confirmRemoval(a); }));
      });
      F.media.disabledAddons().forEach(function (name) {
        gridEl.appendChild(addonRow(name + ' (disabled)', 'OK re-enables this built-in addon', function () {
          F.media.restoreAddon(name);
          F.toast('Enabled ' + name, 'ok');
          refreshCats(function () { loadAddons(name); });
        }));
      });
      // after a remove/restore the clicked row is gone: land on its replacement
      // (or the first addon row), not back at the top of the screen
      if (focusTitle && !kbOpen && !pendingAddon) {
        var rows = gridEl.querySelectorAll('.media-addon');
        var target = null;
        for (var ri = 0; ri < rows.length; ri++) {
          if (rows[ri]._title === focusTitle || rows[ri]._title.indexOf(focusTitle) === 0) { target = rows[ri]; break; }
        }
        if (target) F.nav.focus(target);
        else if (rows.length > 1) F.nav.focus(rows[1]);
        else if (rows.length) F.nav.focus(rows[0]);
      }
      focusFirstCard();
      if (!kbOpen && !F.nav.current()) F.nav.setScope(el, { remember: true });
    });
  }

  /* ---------- search ---------- */

  var searchSelection = {};
  function runSearch(q, savedFilters) {
    searchSelection = savedFilters || {};
    query = q;
    moreBtn.textContent = 'More titles';
    paintShelves();
    F.media.pushSearch(q);
    catsEl.hidden = true;
    filterEl.hidden = true;
    libEl.hidden = true;
    var token = ++loadToken;
    setStatus('Searching for "' + q + '"…');
    gridEl.innerHTML = '';
    moreBtn.hidden = true;
    F.media.search(q, function (results) {
      if (el.hidden || token !== loadToken) return;
      var filters = F.media.searchFilters(results, searchSelection);
      function refreshResults() {
        var list = filters.matches();
        showEntries(list, results.length ? 'No matches. Change a filter above.' :
          'No titles found for "' + q + '". Back clears the search.');
        if (list.length) setStatus(list.length + (list.length === 1 ? ' result' : ' results') +
          ' for "' + q + '" · Back clears');
      }
      filterEl.hidden = !filters.specs.length;
      F.controls.render(filterEl, filters.specs, function (id, value, spec) {
        searchSelection[id] = spec.value = value;
        wantInitialFocus = false;
        refreshResults();
      });
      refreshResults();
    });
  }

  function clearSearch() {
    query = '';
    wantInitialFocus = false;
    F.nav.focus(shelvesEl.querySelector('[data-shelf="search"]'));
    paintShelves();
    applyView();
  }

  function applyView(expectMoreCats) {
    catsEl.hidden = view !== 'browse' || !!query;
    filterEl.hidden = view !== 'browse' || !!query;
    libEl.hidden = view !== 'saved' || !!query;
    moreBtn.textContent = 'More titles';
    if (query) return;
    if (view === 'board') loadBoard(expectMoreCats);
    else if (view === 'browse') {
      if (!cats.length && expectMoreCats) {
        filterEl.hidden = true;
        moreBtn.hidden = true;
        paintSkeletonGrid(12);
        setStatus('');
      } else {
        loadBrowse(F.media.picked());
      }
    }
    else if (view === 'addons') loadAddons();
    else loadShelf();
  }

  function refreshCats(cb, onPartial) {
    F.media.catalogs(function (cs) {
      cats = cs;
      if (!el.hidden) buildTools();
      if (cb) cb(cs);
    }, onPartial ? function (cs) {
      cats = cs;
      if (!el.hidden) buildTools();
      onPartial(cs);
    } : null);
  }

  // The shelf strip is static HTML: Search + shelves as peer buttons, so ◂ ▸ moves
  // along it (a choice control would consume ◂ ▸ and strand Search). Switching
  // shelf also clears any active search — the results belong to no shelf.
  function setView(v) {
    view = v;
    wantInitialFocus = false;
    returnItem = null;
    query = '';
    F.store.merge('media', { view: v }, { catalog: 0 });
    paintShelves();
    applyView();
  }

  function paintShelves() {
    for (var i = 0; i < shelfBtns.length; i++) {
      var b = shelfBtns[i];
      var shelf = b.getAttribute('data-shelf');
      var selected = String(shelf === (query ? 'search' : view));
      b.setAttribute('data-selected', selected);
      b.setAttribute('aria-pressed', selected);
      if (shelf === 'saved') b.textContent = 'My List (' + savedCount() + ')';
      if (shelf === 'continue') b.textContent = 'Continue (' + continueCount() + ')';
    }
  }

  for (var si = 0; si < shelfBtns.length; si++) {
    (function (btn) {
      btn.addEventListener('click', function () {
        var shelf = btn.getAttribute('data-shelf');
        if (shelf === 'search') openKeyboard('search');
        else setView(shelf);
      });
    })(shelfBtns[si]);
  }

  function buildTools() {
    paintShelves();
    var opts = cats.map(function (c, i) { return { value: i, label: c.label }; });
    var cur = F.media.picked();
    if (cur >= cats.length) cur = 0;
    F.controls.render(catsEl, [
      { id: 'catalog', name: 'Catalog', type: 'choice', value: cur, options: opts, hidden: !opts.length, readOnly: opts.length < 2 }
    ], function (id, v) {
      F.media.pick(v);
      genre = '';
      if (view === 'browse' && !query) loadBrowse(v);
    });
    catsEl.hidden = view !== 'browse' || !!query;
    if (!kbOpen && !F.nav.current()) F.nav.setScope(el, { remember: true });
  }

  /* ---------- on-screen keyboard (search + addon URL entry) ---------- */

  var KEY_ROWS = ['ABCDEFGHIJ', 'KLMNOPQRST', 'UVWXYZ0123', '456789.-/:', '=_|?&%#@+~'];
  var SEARCH_ROWS = ['ABCDEFGHIJ', 'KLMNOPQRST', 'UVWXYZ0123', "456789.-':"];
  var input = document.getElementById('media-input');

  function openInput() {
    input.value = kbText;
    input.hidden = false;
    keysEl.classList.add('is-typing');
    input.focus();
    input.select();
  }

  function closeInput() {
    if (input.hidden) return;
    input.hidden = true;
    keysEl.classList.remove('is-typing');
    if (kbOpen && !el.hidden) F.nav.focus(keysGrid.querySelector('.media-key--input'));
  }

  input.addEventListener('input', function () {
    kbText = input.value;
    paintQuery();
  });
  input.addEventListener('blur', closeInput);
  input.addEventListener('keydown', function (e) {
    if (e.isComposing || e.keyCode === 229) return;
    // Samsung IME Done and Cancel, plus physical keyboard Enter and Escape.
    var done = e.keyCode === 65376 || e.key === 'Enter' || e.keyCode === 13;
    var cancel = e.keyCode === 65385 || (e.keyCode !== 8 && F.nav.isBackKey(e));
    if (!done && !cancel) return;
    e.preventDefault();
    closeInput();
    if (done && kbText.trim()) submitKeyboard();
  });

  function paintQuery() {
    queryEl.textContent = kbText || (kbMode === 'addon' ? 'Addon URL (…/manifest.json)' : 'Search titles…');
    queryEl.scrollLeft = queryEl.scrollWidth;
  }

  function buildKeyboard() {
    keysGrid.innerHTML = '';
    var rows = kbMode === 'search' ? SEARCH_ROWS : KEY_ROWS;
    rows.forEach(function (row) {
      for (var i = 0; i < row.length; i++) {
        (function (ch) {
          var b = document.createElement('button');
          b.className = 'media-key';
          b.setAttribute('data-focusable', '');
          b.setAttribute('tabindex', '-1');
          var isLetter = ch >= 'A' && ch <= 'Z';
          b.textContent = isLetter && !kbShift ? ch.toLowerCase() : ch;
          b.addEventListener('click', function () {
            kbText += isLetter ? (kbShift ? ch : ch.toLowerCase()) : ch;
            paintQuery();
          });
          keysGrid.appendChild(b);
        })(row[i]);
      }
    });
    // Actions sit above the letters. Up from the initial key reaches Search.
    [[kbMode === 'addon' ? 'Install' : 'Search', submitKeyboard],
     ['Space', function () { kbText += ' '; }], ['Delete', function () { kbText = kbText.slice(0, -1); }],
     ['Clear', function () { kbText = ''; }],
     kbMode === 'search' ? ['TV keyboard', openInput] : ['Shift', function () {
       kbShift = !kbShift;
       buildKeyboard();
       F.nav.focus(keysGrid.querySelector('[data-selected]'));
     }]
    ].forEach(function (pair) {
      var b = document.createElement('button');
      b.className = 'media-key media-key--action';
      if (pair[1] === openInput) b.classList.add('media-key--input');
      if (pair[0] === 'Search' || pair[0] === 'Install') b.classList.add('act--fill');
      b.setAttribute('data-focusable', '');
      b.setAttribute('tabindex', '-1');
      b.textContent = pair[0];
      if (pair[0] === 'Shift') b.setAttribute('data-selected', String(kbShift));
      b.addEventListener('click', function () { pair[1](); paintQuery(); });
      keysGrid.appendChild(b);
    });
    historyEl.innerHTML = '';
    if (kbMode === 'search') {
      var hist = F.media.searches();
      if (hist.length) {
        var label = document.createElement('span');
        label.className = 'media-keys__history-label';
        label.textContent = 'Recent:';
        historyEl.appendChild(label);
        hist.forEach(function (term) {
          var chip = document.createElement('button');
          chip.className = 'media-key media-key--chip';
          chip.setAttribute('data-focusable', '');
          chip.setAttribute('tabindex', '-1');
          chip.textContent = term;
          chip.addEventListener('click', function () { kbText = term; submitKeyboard(); });
          historyEl.appendChild(chip);
        });
      }
    }
    paintQuery();
  }

  function openKeyboard(mode) {
    wantInitialFocus = false;
    returnItem = null;
    kbMode = mode || 'search';
    keysEl.setAttribute('aria-label', kbMode === 'addon' ? 'Addon URL' : 'Search titles');
    kbText = kbMode === 'search' ? (query || '') : '';
    kbShift = false;
    buildKeyboard();
    kbOpen = true;
    keysEl.hidden = false;
    keysEl.querySelector('.media-keys').scrollTop = 0;
    F.nav.setScope(keysEl, { remember: false });
  }

  function closeKeyboard() {
    kbOpen = false;
    keysEl.hidden = true;
    F.nav.setScope(el, { remember: true });
  }

  function submitKeyboard() {
    var text = kbText.trim();
    var mode = kbMode;
    if (!text) { F.nav.focus(keysGrid.firstElementChild); return; }
    closeKeyboard();
    if (mode === 'addon') {
      setStatus('Contacting addon…');
      F.media.addAddon(text, function (ok, msg) {
        F.toast(ok ? 'Installed ' + msg : msg, ok ? 'ok' : 'error');
        if (ok) refreshCats(function () { if (view === 'addons') loadAddons(msg); });
        else if (view === 'addons') loadAddons();
      });
    } else { wantInitialFocus = true; runSearch(text); }
  }

  moreBtn.addEventListener('click', function () {
    if (!query && view === 'board') { loadBoardCats(loadToken); return; }
    if (rendered < entries.length) { paintPage(); return; }
    // catalog exhausted locally — addons that declare `skip` can serve another page
    var cat = cats[F.media.picked()];
    if (view !== 'browse' || query || !cat || !cat.pageable || fetchingMore) return;
    fetchingMore = true;
    var token = loadToken;
    setStatus('Loading more…');
    F.media.catalog(cat, function (items) {
      fetchingMore = false;
      if (el.hidden || token !== loadToken) return;
      if (!items || !items.length) {
        moreBtn.hidden = true;
        setStatus('That is everything in this catalog.');
        // the button just hid itself under the cursor: keep focus in the grid
        if (!document.activeElement || document.activeElement === document.body || document.activeElement === moreBtn) {
          var cards = gridEl.querySelectorAll('.media-card');
          if (cards.length) F.nav.focus(cards[cards.length - 1]);
        }
        return;
      }
      var seen = {};
      entries.forEach(function (e) { seen[e.item.type + ':' + e.item.id] = true; });
      dedupe(items).forEach(function (it) { if (!seen[it.type + ':' + it.id]) entries.push({ cat: cat, item: it }); });
      setStatus('');
      paintPage();
    }, genreExtra(entries.length) || undefined);
  });

  // Red (or S): save/remove the focused poster. Green (or W): mark watched/unwatched.
  function focusedEntry() {
    var cur = F.nav.current();
    return cur && cur._entry ? { card: cur, entry: cur._entry } : null;
  }

  function toggleFocusedSaved() {
    var f = focusedEntry();
    if (!f) return false;
    var now = F.media.toggleSaved(f.entry.cat, f.entry.item);
    if (f.card._subEl) f.card._subEl.textContent = cardSub(f.entry.item);
    F.toast(now ? 'Saved to My List' : 'Removed from My List', now ? 'ok' : 'info');
    if (!query && view === 'saved' && !now) loadShelf();
    paintShelves(); // shelf counts in the labels
    return true;
  }

  function toggleFocusedWatched() {
    var f = focusedEntry();
    if (!f) return false;
    var now = F.media.toggleWatched(f.entry.cat, f.entry.item);
    if (f.card._subEl) f.card._subEl.textContent = cardSub(f.entry.item);
    F.toast(now ? 'Marked as watched' : 'Marked as unwatched', now ? 'ok' : 'info');
    return true;
  }

  function refreshVisibleCards() {
    var cards = gridEl.querySelectorAll('.media-card');
    for (var i = 0; i < cards.length; i++) refreshCardState(cards[i]);
  }

  function syncBoardPersonalRows() {
    var cont = F.media.continueItems().map(function (c) { return { cat: null, item: c.item }; });
    var saved = F.media.savedItems().map(function (it) { return { cat: null, item: it }; });
    var wantCont = cont.length > 0, hasCont = !!boardRows.__continue;
    var wantSaved = saved.length > 0, hasSaved = !!boardRows.__saved;
    if (wantCont !== hasCont || wantSaved !== hasSaved) return false;
    if (wantCont) appendRow('Continue Watching', cont, '__continue');
    if (wantSaved) appendRow('My List', saved, '__saved');
    return true;
  }

  F.router.register('media', {
    el: el,
    enter: function () {
      var restoring = _returnState;
      if (!restoring) returnItem = null;
      _returnState = null;
      kbOpen = false;
      closeInput();
      keysEl.hidden = true;
      var currentAddonsVer = F.media.addonsVersion ? F.media.addonsVersion() : 0;

      // Returning from Detail/Player: keep the existing DOM and scroll position
      // intact for an instant 0ms back transition, refreshing only card badges.
      pendingAddon = null;
      confirmEl.hidden = true;
      if (restoring && gridEl.children.length > 0 && renderedAddonsVersion === currentAddonsVer &&
          restoring.view === view && (restoring.query || '') === query) {
        paintShelves();
        // A detail action may remove the last title of a type or change the sort order.
        if (!query && view === 'saved') {
          wantInitialFocus = true;
          F.nav.setScope(el, { remember: false, initial: shelvesEl.querySelector('[data-shelf="saved"]') });
          loadShelf();
          return;
        }
        var kept = !!query || view !== 'board' || syncBoardPersonalRows();
        if (kept) {
          refreshVisibleCards();
          var targetCard = returnItem ? Array.from(gridEl.querySelectorAll('.media-card')).find(function (card) {
            return card._entry && matchesReturnItem(card._entry);
          }) : null;
          returnItem = null;
          F.nav.setScope(el, targetCard ? { remember: false, initial: targetCard } : { remember: true });
          return;
        }
      }

      if (restoring) {
        view = restoring.view;
        genre = restoring.genre;
        libSort = restoring.libSort;
        libType = restoring.libType;
      } else {
        var stored = F.store.peek ? F.store.peek('media', { catalog: 0 }) : F.store.get('media', { catalog: 0 });
        view = stored.view || 'board';
        libSort = stored.libSort || 'added';
        libType = stored.libType || 'all';
        genre = '';
      }
      wantInitialFocus = true;
      query = '';
      var savedQuery = restoring ? (restoring.query || '') : '';
      var initialShelf = shelvesEl.querySelector('[data-shelf="search"]');

      // Seed from warm memory or persisted Board cache so Frame 1 renders immediately.
      var cached = F.media.cachedCatalogs ? F.media.cachedCatalogs() : null;
      if (cached && cached.length) cats = cached;
      paintShelves();
      if (cats.length) buildTools();

      // Set scope before rendering. Cached content can take focus synchronously.
      F.nav.setScope(el, { remember: false, initial: initialShelf });
      if (savedQuery) {
        runSearch(savedQuery, restoring.searchSelection);
        return;
      }

      var expectMore = !cats.length && (view === 'board' || view === 'browse');
      applyView(expectMore);
      var enterToken = loadToken;

      function syncLiveCats(isFinal) {
        if (el.hidden) return;
        if (view === 'board' && !query && enterToken === loadToken) {
          if (cats.length && boardCatsLoaded < Math.min(BOARD_CATS_PER_BATCH, cats.length)) {
            loadBoardCats(enterToken);
          } else if (cats.length) {
            moreBtn.hidden = boardCatsLoaded >= cats.length;
          }
          if (isFinal) {
            clearSkeletons();
            if (!gridEl.children.length && !cats.length) {
              setStatus('No addons reachable. Check the network, or open the Addons shelf.');
            }
          }
        } else if (view === 'browse' && !query && enterToken === loadToken) {
          if (cats.length && gridEl.querySelector('[data-skeleton="true"]')) {
            loadBrowse(F.media.picked());
          } else if (isFinal && !cats.length) {
            gridEl.innerHTML = '';
            setStatus('No addons reachable. Check the network, or open the Addons shelf.');
          }
        }
      }

      refreshCats(function () { syncLiveCats(true); }, function () { syncLiveCats(false); });
    },
    leave: function () {
      if (_goingToDetail) {
        _goingToDetail = false;
        _returnState = {
          view: view, query: query, genre: genre, searchSelection: searchSelection,
          libSort: libSort, libType: libType
        };
      }
    },
    back: function () {
      if (pendingAddon) { cancelRemoval(); return true; }
      if (kbOpen) { closeKeyboard(); return true; }
      if (query) { clearSearch(); return true; }
      return false; // router takes us home
    },
    onKey: function (e) {
      if (kbOpen) {
        if (e.keyCode === 8 || e.key === 'Backspace') {
          kbText = kbText.slice(0, -1);
        } else if (e.key && e.key.length === 1 && !e.ctrlKey && !e.altKey && !e.metaKey) {
          kbText += e.key;
        } else return false;
        paintQuery();
        return true;
      }
      if (pendingAddon) return false;
      // Once the viewer moves on, late results must not steal the cursor.
      if (e.keyCode >= 37 && e.keyCode <= 40 && shelvesEl.contains(document.activeElement)) {
        wantInitialFocus = false;
      }
      var f = focusedEntry();
      if (!f) return false;
      if (e.keyCode === 403 || (e.key && e.key.toLowerCase() === 's')) return toggleFocusedSaved();
      if (e.keyCode === 404 || (e.key && e.key.toLowerCase() === 'w')) return toggleFocusedWatched();
      return false;
    }
  });
})(window.framed);
