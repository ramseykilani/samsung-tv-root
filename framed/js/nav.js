/*
 * framed — d-pad focus engine.
 *
 * Focus lives on elements marked [data-focusable] inside the current *scope* (the active
 * screen, or a modal panel). Arrow keys pick the geometrically nearest focusable in that
 * direction; Enter clicks; Back (Tizen 10009 / Backspace / Escape) bubbles to the router.
 * Elements with data-adjust="horizontal" consume Left/Right as a value change
 * (a 'framed:adjust' CustomEvent with detail.delta = ±1) instead of moving focus —
 * staying on that row at either limit. At a grid's edge, Left continues to the row
 * above and Right to the row below.
 */
window.framed = window.framed || {};
(function (F) {
  var KEY = {
    LEFT: 37, UP: 38, RIGHT: 39, DOWN: 40, ENTER: 13,
    BACKSPACE: 8, ESC: 27, TIZEN_RETURN: 10009, TIZEN_EXIT: 10182
  };
  var DIR = { 37: 'left', 38: 'up', 39: 'right', 40: 'down' };

  var scope = null;
  var lastFocused = null;
  var backHandler = null;
  var keyIntercept = null;
  var memory = []; // [{scope, el}] remembered focus per scope element
  var stepQueue = [];
  var steppedThisFrame = false;
  var stepRaf = 0;
  var MAX_STEP_QUEUE = 8;
  var SCROLL_PAD = 24;

  function hasHiddenAncestor(el) {
    var n = el.parentElement;
    while (n && n !== document.body) {
      if (n.hidden) return true;
      n = n.parentElement;
    }
    return false;
  }

  function isVisible(el) {
    if (!el || el.hidden || el.getAttribute('aria-disabled') === 'true' || el.disabled) return false;
    var r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) return false;
    return !hasHiddenAncestor(el);
  }

  function focusables(root) {
    root = root || scope || document;
    var list = root.querySelectorAll('[data-focusable]');
    var out = [];
    for (var i = 0; i < list.length; i++) if (isVisible(list[i])) out.push(list[i]);
    return out;
  }

  function remember(el) {
    if (!scope || !el) return;
    for (var i = 0; i < memory.length; i++) {
      if (memory[i].scope === scope) { memory[i].el = el; return; }
    }
    memory.push({ scope: scope, el: el });
  }
  function recall(sc) {
    for (var i = 0; i < memory.length; i++) if (memory[i].scope === sc) return memory[i].el;
    return null;
  }

  function clearStepQueue() {
    stepQueue.length = 0;
    steppedThisFrame = false;
    if (stepRaf && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(stepRaf);
    stepRaf = 0;
  }

  function planScroll(el, preRect) {
    var r = preRect || el.getBoundingClientRect();
    var moves = [];
    var n = el.parentElement;
    while (n && n !== document.body) {
      var canY = n.scrollHeight > n.clientHeight + 1;
      var canX = n.scrollWidth > n.clientWidth + 1;
      if (canY || canX) {
        var c = n.getBoundingClientRect();
        var dy = 0, dx = 0;
        if (canY) {
          if (r.top < c.top + SCROLL_PAD) dy = r.top - (c.top + SCROLL_PAD);
          else if (r.bottom > c.bottom - SCROLL_PAD) dy = r.bottom - (c.bottom - SCROLL_PAD);
        }
        if (canX) {
          if (r.left < c.left + SCROLL_PAD) dx = r.left - (c.left + SCROLL_PAD);
          else if (r.right > c.right - SCROLL_PAD) dx = r.right - (c.right - SCROLL_PAD);
        }
        if (dx || dy) moves.push({ el: n, dx: dx, dy: dy });
      }
      n = n.parentElement;
    }
    var outsideWindow = r.top < 4 || r.left < 4 || r.bottom > window.innerHeight - 4 || r.right > window.innerWidth - 4;
    return { moves: moves, fallback: outsideWindow && !moves.length };
  }

  function focus(el, opts) {
    if (!el) return false;
    opts = opts || {};
    if (el.getAttribute('tabindex') == null) el.setAttribute('tabindex', '-1');
    // Measure layout BEFORE focus() so toggling .is-focused / .has-cursor in
    // focusout/focusin never forces a synchronous reflow on every keypress.
    var scrollPlan = !opts.noScroll ? planScroll(el, opts.rect) : null;
    try { el.focus({ preventScroll: true }); } catch (e) { el.focus(); }
    if (document.activeElement !== el) return false;
    if (scrollPlan) {
      if (scrollPlan.moves.length) {
        for (var i = 0; i < scrollPlan.moves.length; i++) {
          var m = scrollPlan.moves[i];
          if (m.dy) m.el.scrollTop += m.dy;
          if (m.dx) m.el.scrollLeft += m.dx;
        }
      } else if (scrollPlan.fallback && el.scrollIntoView) {
        try { el.scrollIntoView({ block: 'nearest', inline: 'nearest' }); } catch (e2) { /* old engines */ }
      }
    }
    return true;
  }

  function focusFirst() {
    var list = focusables();
    return focus(list[0]);
  }

  function setScope(el, opts) {
    opts = opts || {};
    clearStepQueue();
    scope = el;
    var target = (opts.remember !== false && recall(el)) || opts.initial || null;
    if (!target || !isVisible(target) || !el.contains(target)) target = focusables(el)[0];
    if (target) focus(target);
    return target;
  }

  function current() {
    var a = document.activeElement;
    if (a && a !== document.body && scope && scope.contains(a) && a.hasAttribute('data-focusable')) return a;
    return null;
  }

  function toBox(r) {
    return { l: r.left, t: r.top, r: r.right, b: r.bottom, cx: (r.left + r.right) / 2, cy: (r.top + r.bottom) / 2, w: r.width, h: r.height, raw: r };
  }

  function pick(cur, dir) {
    var a = toBox(cur.getBoundingClientRect());
    var root = scope || document;
    var list = root.querySelectorAll('[data-focusable]');
    var best = null, bestRect = null, bestScore = Infinity;
    for (var i = 0; i < list.length; i++) {
      var c = list[i];
      if (c === cur || c.hidden || c.disabled || c.getAttribute('aria-disabled') === 'true') continue;
      var raw = c.getBoundingClientRect();
      if (raw.width === 0 && raw.height === 0) continue;
      if (hasHiddenAncestor(c)) continue;
      var b = toBox(raw);
      var primary, offset, overlap;
      if (dir === 'left' || dir === 'right') {
        primary = dir === 'left' ? a.l - b.r : b.l - a.r;
        if (primary < -Math.min(a.w, b.w) * 0.5) continue;      // not actually in that direction
        if (dir === 'left' ? b.cx > a.cx : b.cx < a.cx) continue;
        overlap = Math.min(a.b, b.b) - Math.max(a.t, b.t);
        offset = Math.abs(a.cy - b.cy);
      } else {
        primary = dir === 'up' ? a.t - b.b : b.t - a.b;
        if (primary < -Math.min(a.h, b.h) * 0.5) continue;
        if (dir === 'up' ? b.cy > a.cy : b.cy < a.cy) continue;
        overlap = Math.min(a.r, b.r) - Math.max(a.l, b.l);
        offset = Math.abs(a.cx - b.cx);
      }
      primary = Math.max(primary, 0);
      var score = primary + offset * 0.6 + (overlap > 0 ? 0 : 2000 + offset);
      if (score < bestScore) { bestScore = score; best = c; bestRect = raw; }
    }
    return best ? { el: best, rect: bestRect } : null;
  }

  function move(dir) {
    var cur = current();
    if (!cur) { focus(recall(scope)) || focusFirst(); return true; }
    var next = pick(cur, dir);
    // At a grid's edge, Left continues to the row above and Right to the row
    // below, so lateral movement is never a dead end on the outermost column.
    if (!next && dir === 'left') next = pick(cur, 'up');
    if (!next && dir === 'right') next = pick(cur, 'down');
    if (next) { focus(next.el, { rect: next.rect }); return true; }
    return false; // edge — stay put (focus never lost)
  }

  function runDirectional(dir, repeat) {
    var cur = current();
    if (cur && cur.getAttribute('data-adjust') === 'horizontal' && (dir === 'left' || dir === 'right')) {
      var detail = { delta: dir === 'right' ? 1 : -1, fast: !!repeat };
      cur.dispatchEvent(new CustomEvent('framed:adjust', { detail: detail, bubbles: true }));
      return;
    }
    move(dir);
  }

  function flushStepQueue() {
    while (stepQueue.length) {
      var next = stepQueue.shift();
      runDirectional(next.dir, next.repeat);
    }
    steppedThisFrame = false;
    if (stepRaf && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(stepRaf);
    stepRaf = 0;
  }

  function scheduleStepFrame() {
    if (stepRaf) return;
    if (typeof requestAnimationFrame !== 'function') {
      steppedThisFrame = false;
      return;
    }
    stepRaf = requestAnimationFrame(function () {
      stepRaf = 0;
      if (stepQueue.length) {
        var next = stepQueue.shift();
        runDirectional(next.dir, next.repeat);
        scheduleStepFrame();
      } else {
        steppedThisFrame = false;
      }
    });
  }

  function enqueueDirectional(dir, repeat) {
    if (!steppedThisFrame && !stepQueue.length) {
      runDirectional(dir, repeat);
      if (typeof requestAnimationFrame === 'function') {
        steppedThisFrame = true;
        scheduleStepFrame();
      }
      return;
    }
    if (repeat) {
      // Bound held-key repeat backlog to one frame so release stops immediately.
      if (!stepQueue.length) stepQueue.push({ dir: dir, repeat: true });
      else if (stepQueue[stepQueue.length - 1].repeat) stepQueue[stepQueue.length - 1].dir = dir;
    } else if (stepQueue.length < MAX_STEP_QUEUE) {
      stepQueue.push({ dir: dir, repeat: false });
    }
    scheduleStepFrame();
  }

  function activate(el) {
    if (!el) return;
    el.classList.add('is-pressed');
    setTimeout(function () { el.classList.remove('is-pressed'); }, 110);
    el.click();
  }

  function isBackKey(e) {
    return e.keyCode === KEY.TIZEN_RETURN || e.keyCode === KEY.BACKSPACE || e.keyCode === KEY.ESC || e.key === 'XF86Back' || e.key === 'GoBack';
  }

  function onKeyDown(e) {
    if (e.defaultPrevented) return;
    if (F.brightness && F.brightness.onKey(e)) { e.preventDefault(); return; }
    var tag = (e.target && e.target.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea') return;

    // A held OK must not activate the next screen or undo a toggle.
    if (e.keyCode === KEY.ENTER && e.repeat) { e.preventDefault(); return; }
    if (e.key === 'Tab') {
      e.preventDefault();
      var list = focusables();
      var index = list.indexOf(current());
      if (list.length) focus(list[(index + (e.shiftKey ? -1 : 1) + list.length) % list.length]);
      return;
    }
    if (keyIntercept && keyIntercept(e) === true) { e.preventDefault(); return; }

    if (isBackKey(e)) {
      e.preventDefault();
      clearStepQueue();
      if (backHandler) backHandler();
      return;
    }
    if (e.keyCode === KEY.ENTER) {
      e.preventDefault();
      // Finish any queued directional steps before clicking so fast Down+OK
      // always activates the intended item.
      if (stepQueue.length) flushStepQueue();
      var cur = current();
      activate(cur || focusables()[0]);
      return;
    }
    var dir = DIR[e.keyCode];
    if (!dir) return;
    e.preventDefault();
    enqueueDirectional(dir, e.repeat);
  }

  function onFocusIn(e) {
    var el = e.target;
    if (!(el instanceof Element) || !el.hasAttribute('data-focusable')) return;
    if (lastFocused && lastFocused !== el) lastFocused.classList.remove('is-focused');
    el.classList.add('is-focused');
    lastFocused = el;
    remember(el);
  }
  function onFocusOut(e) {
    var el = e.target;
    if (el instanceof Element) el.classList.remove('is-focused');
    var rel = e.relatedTarget;
    if (rel instanceof Element && scope && scope.contains(rel) && rel.hasAttribute('data-focusable')) return;
    // If focus fell to <body>, pull it back on the next tick so focus context is never lost.
    setTimeout(function () {
      if (document.activeElement === document.body || document.activeElement == null) {
        var back = recall(scope);
        if (back && isVisible(back)) focus(back, { noScroll: true }); else focusFirst();
      }
    }, 0);
  }

  // Scrolling or rebuilding under a stationary pointer fires mouseover.
  // Only actual movement should take focus away from the remote.
  var pointerTimer;
  function onPointerMove(e) {
    var el = e.target instanceof Element ? e.target.closest('[data-focusable]') : null;
    if (el && scope && scope.contains(el) && el !== document.activeElement && isVisible(el)) {
      focus(el, { noScroll: true });
    }
    document.body.classList.add('has-pointer');
    clearTimeout(pointerTimer);
    pointerTimer = setTimeout(function () { document.body.classList.remove('has-pointer'); }, 3000);
  }

  function init() {
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('focusin', onFocusIn);
    document.addEventListener('focusout', onFocusOut);
    document.addEventListener('mousemove', onPointerMove);
    // Tizen: register additional remote keys we care about (optional; arrows/Enter/Return are default).
    try {
      if (window.tizen && tizen.tvinputdevice) {
        ['ChannelUp', 'ChannelDown', 'MediaPlayPause', 'MediaPlay', 'MediaPause', 'MediaStop', 'MediaRewind', 'MediaFastForward', 'ColorF0Red', 'ColorF1Green'].forEach(function (k) {
          try { tizen.tvinputdevice.registerKey(k); } catch (e) { /* key not on this remote */ }
        });
      }
    } catch (e) { /* not Tizen */ }
  }

  F.nav = {
    KEY: KEY,
    init: init,
    setScope: setScope,
    focus: focus,
    focusFirst: focusFirst,
    focusables: focusables,
    move: move,
    current: current,
    flush: flushStepQueue,
    onBack: function (fn) { backHandler = fn; },
    setKeyIntercept: function (fn) { keyIntercept = fn; },
    isBackKey: isBackKey
  };
})(window.framed);
