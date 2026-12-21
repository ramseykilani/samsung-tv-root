/*
 * framed — declarative TV controls. Each control is one focusable row:
 *   Up/Down move between rows (nav engine), Left/Right adjust the value, Enter confirms/acts.
 * spec: { id, name, type: 'range'|'choice'|'swatch'|'action', value, min, max, step, unit,
 *         options:[{value,label,color,disabled}], help, format(v), hidden, readOnly,
 *         note, gated, fault }
 * render(container, specs, onChange(id, value, spec)) -> { get, set, setHidden, el(id),
 *         setNote, setGated, setFault }
 * note: a visible reason line (.control__note); gated: reachable but unusable, reason in
 * the note; fault: breach bar + note, OK retries via onChange(id, true, spec, {retry:true}).
 */
window.framed = window.framed || {};
(function (F) {
  function h(tag, cls, text) {
    var el = document.createElement(tag);
    if (cls) el.className = cls;
    if (text != null) el.textContent = text;
    return el;
  }

  function render(container, specs, onChange) {
    // Rebuilding rows destroys the focused element (e.g. changing a filter
    // re-renders its own control). Remember which control held the cursor and
    // put it back on the replacement row, or focus recovery dumps the viewer
    // at the top of the screen.
    var prevFocusId = null;
    if (document.activeElement && container.contains(document.activeElement)) {
      prevFocusId = document.activeElement.getAttribute('data-control-id');
    }
    container.innerHTML = '';
    var rows = {};

    specs.forEach(function (spec) {
      var row = h('div', 'control control--' + spec.type);
      row.setAttribute('data-control-id', spec.id);
      // Single catalogs and seasons are labels. Only adjustable rows take focus.
      if (!spec.readOnly) {
        row.setAttribute('data-focusable', '');
        row.setAttribute('tabindex', '-1');
        row.setAttribute('role', spec.type === 'action' ? 'button' : 'slider');
        row.setAttribute('aria-label', spec.name);
        if (spec.type !== 'action') row.setAttribute('data-adjust', 'horizontal');
      }
      if (spec.hidden) row.hidden = true;
      if (spec.gated) row.setAttribute('data-gated', 'true');
      if (spec.fault) row.setAttribute('data-fault', 'true');

      var name = h('span', 'control__name', spec.name);
      var value = h('span', 'control__value');
      row.appendChild(name); row.appendChild(value);
      if (spec.help) row.appendChild(h('div', 'control__help', spec.help));

      var state = { spec: spec, row: row, value: spec.value, valueEl: value, noteEl: null };
      if (spec.note != null) {
        row.classList.add('control--noted');
        state.noteEl = h('div', 'control__note');
        state.noteEl.innerHTML = spec.note;
        row.appendChild(state.noteEl);
      }
      rows[spec.id] = state;

      if (spec.type === 'range') {
        row.setAttribute('aria-valuemin', spec.min);
        row.setAttribute('aria-valuemax', spec.max);
        var track = h('div', 'control__track');
        var bar = h('div', 'range');
        var fill = h('div', 'range__fill');
        var thumb = h('div', 'range__thumb');
        bar.appendChild(fill); bar.appendChild(thumb);
        track.appendChild(bar); row.appendChild(track);
        state.fill = fill; state.thumb = thumb;
      } else if (!spec.readOnly && (spec.type === 'choice' || spec.type === 'swatch')) {
        row.setAttribute('aria-valuemin', 1);
        row.setAttribute('aria-valuemax', spec.options.length);
      } else if (spec.type === 'action') {
        value.textContent = spec.label || (spec.gated ? '' : 'OK');
      }

      row.addEventListener('framed:adjust', function (e) {
        if (spec.gated) { onChange(spec.id, state.value, spec, { rejected: true }); return; }
        adjust(state, e.detail.delta, e.detail.fast);
      });
      row.addEventListener('click', function () {
        if (spec.gated) { onChange(spec.id, state.value, spec, { rejected: true }); return; }
        if (spec.fault) { onChange(spec.id, true, spec, { retry: true }); return; }
        if (spec.type === 'action') onChange(spec.id, true, spec);
        // OK confirms the current value without advancing or wrapping it.
      });

      paint(state);
      container.appendChild(row);
    });

    function snap(spec, v) {
      var step = spec.step || 1;
      v = Math.round(v / step) * step;
      return Math.max(spec.min, Math.min(spec.max, v));
    }

    function adjust(state, delta, fast) {
      var spec = state.spec;
      if (spec.type === 'range') {
        var step = (spec.step || 1) * (fast ? (spec.fastStep || 2) : 1);
        var v = snap(spec, state.value + delta * step);
        return commit(state, v);
      } else if (spec.type === 'choice' || spec.type === 'swatch') {
        var next = adjacent(spec.options, indexOf(spec.options, state.value), delta);
        if (next) return commit(state, next.value);
      }
      return false;
    }

    function adjacent(opts, index, delta) {
      if (!delta) return null;
      for (var i = index + delta; i >= 0 && i < opts.length; i += delta) {
        if (!opts[i].disabled) return opts[i];
      }
      return null;
    }

    function indexOf(opts, v) {
      for (var i = 0; i < opts.length; i++) if (opts[i].value === v) return i;
      return 0;
    }

    function commit(state, v) {
      if (v === state.value) return false;
      state.value = v;
      paint(state);
      onChange(state.spec.id, v, state.spec);
      return true;
    }

    function paint(state) {
      var spec = state.spec;
      if (spec.type === 'range') {
        var t = (state.value - spec.min) / (spec.max - spec.min || 1);
        state.fill.style.width = (t * 100) + '%';
        state.thumb.style.left = (t * 100) + '%';
        state.valueEl.textContent = spec.format ? spec.format(state.value) : (state.value + (spec.unit || ''));
        state.row.setAttribute('aria-valuenow', state.value);
        state.row.setAttribute('aria-valuetext', state.valueEl.textContent);
      } else if (spec.type === 'choice' || spec.type === 'swatch') {
        var index = indexOf(spec.options, state.value);
        var cur = spec.options[index];
        state.valueEl.textContent = cur ? cur.label : '';
        if (spec.readOnly) return;
        if (spec.type === 'swatch') state.valueEl.style.setProperty('--swatch', cur && cur.color || 'transparent');
        state.row.setAttribute('aria-valuenow', index + 1);
        state.row.setAttribute('aria-valuetext', state.valueEl.textContent);
        state.row.classList.toggle('has-prev', !!adjacent(spec.options, index, -1));
        state.row.classList.toggle('has-next', !!adjacent(spec.options, index, 1));
      }
    }

    if (prevFocusId && rows[prevFocusId] && !rows[prevFocusId].spec.readOnly && !rows[prevFocusId].row.hidden &&
        (!document.activeElement || document.activeElement === document.body || !container.contains(document.activeElement))) {
      F.nav.focus(rows[prevFocusId].row);
    }

    function setNote(id, note) {
      var st = rows[id];
      if (!st) return;
      if (note == null || note === '') {
        if (st.noteEl) { st.noteEl.remove(); st.noteEl = null; }
        st.row.classList.remove('control--noted');
        return;
      }
      if (!st.noteEl) {
        st.row.classList.add('control--noted');
        st.noteEl = h('div', 'control__note');
        st.row.appendChild(st.noteEl);
      }
      st.noteEl.innerHTML = note;
    }
    function setGated(id, gated, note) {
      var st = rows[id];
      if (!st) return;
      st.spec.gated = !!gated;
      if (gated) st.row.setAttribute('data-gated', 'true'); else st.row.removeAttribute('data-gated');
      if (note !== undefined) setNote(id, note);
    }
    function setFault(id, fault, note) {
      var st = rows[id];
      if (!st) return;
      st.spec.fault = !!fault;
      if (fault) st.row.setAttribute('data-fault', 'true'); else st.row.removeAttribute('data-fault');
      if (note !== undefined) setNote(id, note);
    }

    return {
      get: function (id) { return rows[id] ? rows[id].value : undefined; },
      set: function (id, v) { if (rows[id]) { rows[id].value = v; paint(rows[id]); } },
      setHidden: function (id, hidden) { if (rows[id]) rows[id].row.hidden = !!hidden; },
      el: function (id) { return rows[id] ? rows[id].row : null; },
      setNote: setNote,
      setGated: setGated,
      setFault: setFault
    };
  }

  F.controls = { render: render };
})(window.framed);
