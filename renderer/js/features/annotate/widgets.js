// Small controls of the annotate property bar: popover, colour button (palette + custom + "none"), range,
// number, toggle, segmented, select and the font picker (search + live preview of every family).
//
// Every control is { el, set(value), setDisabled?(bool) }. Controls never steal the focus of the in-place text
// editor: buttons cancel `mousedown`, so a style can be changed while typing.

import { el } from '../../core/util.js';
import { isHex } from './common.js';

let openPopover = null;

export function closePopover() {
  if (openPopover) openPopover.close();
}

/**
 * Shows `content` below `anchor`. Closes on an outside press, Esc, window blur / resize. Returns { el, close }.
 * opts: { className?, onClose?, focus?: Element, keepFocus?: bool (cancel mousedown inside the popover) }
 */
export function showPopover(anchor, content, opts = {}) {
  closePopover();
  const node = el('div.annot-popover', { class: opts.className || '', role: 'dialog' }, content);
  document.body.append(node);
  const place = () => {
    const a = anchor.getBoundingClientRect();
    const r = node.getBoundingClientRect();
    let left = a.left;
    let top = a.bottom + 6;
    if (left + r.width > window.innerWidth - 8) left = Math.max(8, window.innerWidth - r.width - 8);
    if (top + r.height > window.innerHeight - 8) top = Math.max(8, a.top - r.height - 6);
    node.style.left = `${Math.round(left)}px`;
    node.style.top = `${Math.round(top)}px`;
  };
  place();
  let closed = false;
  const onPointerDown = (e) => {
    if (node.contains(e.target) || anchor.contains(e.target)) return;
    close();
  };
  const onKeyDown = (e) => {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    e.stopPropagation();
    close();
    if (opts.restoreFocus !== false && typeof anchor.focus === 'function' && node.contains(document.activeElement)) anchor.focus({ preventScroll: true });
  };
  function close() {
    if (closed) return;
    closed = true;
    if (openPopover === api) openPopover = null;
    document.removeEventListener('pointerdown', onPointerDown, true);
    document.removeEventListener('keydown', onKeyDown, true);
    window.removeEventListener('blur', close);
    window.removeEventListener('resize', close);
    node.remove();
    anchor.classList.remove('is-open');
    anchor.setAttribute('aria-expanded', 'false');
    if (typeof opts.onClose === 'function') opts.onClose();
  }
  if (opts.keepFocus) {
    node.addEventListener('mousedown', (e) => {
      if (!e.target.closest('input, select, textarea')) e.preventDefault();
    });
  }
  document.addEventListener('pointerdown', onPointerDown, true);
  document.addEventListener('keydown', onKeyDown, true);
  window.addEventListener('blur', close);
  window.addEventListener('resize', close);
  anchor.classList.add('is-open');
  anchor.setAttribute('aria-expanded', 'true');
  const api = { el: node, close, place };
  openPopover = api;
  if (opts.focus) opts.focus.focus({ preventScroll: true });
  return api;
}

/** Keeps the focus where it is when a (non-input) control is pressed — the text being typed stays in edit mode. */
export function keepFocus(node) {
  node.addEventListener('mousedown', (e) => {
    if (!e.target.closest('input, select, textarea')) e.preventDefault();
  });
  return node;
}

// ------------------------------------------------------------------ colour
/**
 * Colour button with a palette popover.
 *   { ctx, name, tip, icon?, palette, value, allowNone?, noneLabel?, onLive(hex), onCommit(hex | null) }
 * onLive fires while the native picker is being dragged; onCommit once per chosen colour.
 */
export function colorControl(opts) {
  const { ctx } = opts;
  let value = opts.value || null;
  const chip = el('span.annot-chip');
  const button = el('button.btn.btn-sm.annot-color', { type: 'button', dataset: { prop: opts.name }, 'aria-haspopup': 'dialog', 'aria-expanded': 'false' });
  if (opts.icon) button.append(ctx.ui.icon(opts.icon, { size: 15 }));
  button.append(chip, ctx.ui.icon('chevron-down', { size: 12, class: 'annot-caret' }));
  ctx.ui.setTip(button, opts.tip);
  button.setAttribute('aria-label', opts.tip);

  const paint = () => {
    chip.classList.toggle('is-none', !value);
    chip.style.setProperty('--chip', value || 'transparent');
  };
  paint();

  button.addEventListener('click', () => {
    if (button.classList.contains('is-open')) {
      closePopover();
      return;
    }
    const grid = el('div.annot-swatches');
    const swatches = [];
    const mark = () => {
      for (const s of swatches) s.classList.toggle('is-active', !!value && s.dataset.color.toLowerCase() === String(value).toLowerCase());
      if (noneBtn) noneBtn.classList.toggle('is-active', !value);
    };
    for (const color of opts.palette) {
      const s = el('button.swatch', { type: 'button', dataset: { color }, style: { '--swatch': color }, 'aria-label': `Color ${color}` });
      s.addEventListener('click', () => {
        value = color;
        paint();
        popover.close();
        opts.onCommit(color);
      });
      swatches.push(s);
      grid.append(s);
    }
    let noneBtn = null;
    if (opts.allowNone) {
      noneBtn = el('button.btn.btn-sm.annot-none', { type: 'button', dataset: { color: 'none' } }, el('span.annot-chip.is-none'), el('span', { text: opts.noneLabel || 'No color' }));
      noneBtn.addEventListener('click', () => {
        value = null;
        paint();
        popover.close();
        opts.onCommit(null);
      });
    }
    const custom = el('input.color-input', { type: 'color', value: isHex(value) ? value : '#000000', 'aria-label': 'More colors' });
    custom.addEventListener('input', () => {
      value = custom.value;
      paint();
      mark();
      (opts.onLive || opts.onCommit)(custom.value);
    });
    custom.addEventListener('change', () => {
      value = custom.value;
      paint();
      opts.onCommit(custom.value);
    });
    const body = el('div.annot-color-pop', grid, noneBtn, el('label.annot-custom', custom, el('span', { text: 'More colors…' })));
    mark();
    const popover = showPopover(button, body, { keepFocus: true });
  });

  return {
    el: keepFocus(button),
    set(v) {
      value = v || null;
      paint();
    },
    setDisabled(disabled) {
      button.disabled = !!disabled;
    },
  };
}

// ------------------------------------------------------------------ range (slider)
/** { ctx, name, tip, icon?, min, max, step, value, format(v) → text, onLive(v), onCommit(v) } */
export function rangeControl(opts) {
  const input = el('input.range', { type: 'range', min: String(opts.min), max: String(opts.max), step: String(opts.step), 'aria-label': opts.tip, dataset: { prop: opts.name } });
  const text = el('span.annot-range-value');
  const wrap = el('div.annot-range', { dataset: { prop: opts.name } });
  if (opts.icon) wrap.append(opts.ctx.ui.icon(opts.icon, { size: 15 }));
  else if (opts.label) wrap.append(el('span.propbar-label', { text: opts.label }));
  wrap.append(input, text);
  opts.ctx.ui.setTip(wrap, opts.tip);
  const paint = () => {
    const v = Number(input.value);
    input.style.setProperty('--range-fill', `${((v - opts.min) / (opts.max - opts.min)) * 100}%`);
    text.textContent = opts.format ? opts.format(v) : String(v);
  };
  input.value = String(opts.value);
  paint();
  input.addEventListener('input', () => {
    paint();
    opts.onLive(Number(input.value));
  });
  input.addEventListener('change', () => {
    paint();
    opts.onCommit(Number(input.value));
  });
  // The keys that move a slider are global shortcuts too (Left / Right = previous / next page, Home, End, …):
  // while the slider has the focus they belong to the slider.
  input.addEventListener('keydown', (e) => {
    if (!e.ctrlKey && !e.altKey && !e.metaKey && /^(Arrow(Left|Right|Up|Down)|Home|End|PageUp|PageDown)$/.test(e.key)) e.stopPropagation();
  });
  return {
    el: wrap,
    input,
    set(v) {
      if (document.activeElement === input && input.matches(':active')) return;
      input.value = String(v);
      paint();
    },
    setDisabled(disabled) {
      input.disabled = !!disabled;
    },
  };
}

// ------------------------------------------------------------------ number
/** { ctx, name, tip, min, max, step, value, onCommit(v) } */
export function numberControl(opts) {
  const input = el('input.input.input-sm.annot-number', { type: 'number', min: String(opts.min), max: String(opts.max), step: String(opts.step), 'aria-label': opts.tip, dataset: { prop: opts.name } });
  input.value = String(opts.value);
  opts.ctx.ui.setTip(input, opts.tip);
  let last = Number(opts.value);
  const commit = () => {
    let v = Number(input.value);
    if (!Number.isFinite(v) || input.value.trim() === '') {
      input.value = String(last);
      return;
    }
    v = Math.min(opts.max, Math.max(opts.min, v));
    input.value = String(v);
    if (v === last) return;
    last = v;
    opts.onCommit(v);
  };
  input.addEventListener('change', commit);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      commit();
      input.blur();
    }
    e.stopPropagation();
  });
  return {
    el: input,
    set(v) {
      if (document.activeElement === input) return;
      last = Number(v);
      input.value = String(v);
    },
    setDisabled(disabled) {
      input.disabled = !!disabled;
    },
  };
}

// ------------------------------------------------------------------ toggle / segmented / select
/** { ctx, name, tip, icon, value, onChange(bool), label? } */
export function toggleControl(opts) {
  let value = !!opts.value;
  const button = el('button.btn.btn-icon.btn-sm', { type: 'button', dataset: { prop: opts.name } }, opts.ctx.ui.icon(opts.icon, { size: 16 }));
  if (opts.label) {
    button.classList.remove('btn-icon');
    button.classList.add('btn-ghost', 'annot-toggle-label');
    button.append(el('span', { text: opts.label }));
  }
  opts.ctx.ui.setTip(button, opts.tip, opts.kbd || null);
  button.setAttribute('aria-label', opts.tip);
  const paint = () => {
    button.classList.toggle('is-active', value);
    button.setAttribute('aria-pressed', String(value));
  };
  paint();
  button.addEventListener('click', () => {
    value = !value;
    paint();
    opts.onChange(value);
  });
  return {
    el: keepFocus(button),
    set(v) {
      value = !!v;
      paint();
    },
    setDisabled(disabled) {
      button.disabled = !!disabled;
    },
  };
}

/** { ctx, name, options: [{ value, icon, tip }], value, onChange(value) } */
export function segmentedControl(opts) {
  let value = opts.value;
  const wrap = el('div.segmented.annot-seg', { role: 'radiogroup', dataset: { prop: opts.name } });
  const buttons = opts.options.map((o) => {
    const b = el('button', { type: 'button', role: 'radio', dataset: { value: String(o.value) } }, o.icon ? opts.ctx.ui.icon(o.icon, { size: 15 }) : el('span', { text: o.label }));
    opts.ctx.ui.setTip(b, o.tip);
    b.setAttribute('aria-label', o.tip);
    b.addEventListener('click', () => {
      if (value === o.value) return;
      value = o.value;
      paint();
      opts.onChange(value);
    });
    wrap.append(b);
    return { b, o };
  });
  const paint = () => {
    for (const { b, o } of buttons) b.setAttribute('aria-checked', String(o.value === value));
  };
  paint();
  return {
    el: keepFocus(wrap),
    set(v) {
      value = v;
      paint();
    },
    setDisabled(disabled) {
      for (const { b } of buttons) b.disabled = !!disabled;
    },
  };
}

/** { ctx, name, tip, options: [{ value, label }], value, onChange(value) } */
export function selectControl(opts) {
  const select = el('select.select.select-sm.annot-select', { 'aria-label': opts.tip, dataset: { prop: opts.name } });
  for (const o of opts.options) select.append(el('option', { value: String(o.value), text: o.label }));
  const ensure = (v) => {
    if (![...select.options].some((o) => o.value === String(v))) select.append(el('option', { value: String(v), text: opts.formatOther ? opts.formatOther(v) : String(v) }));
    select.value = String(v);
  };
  ensure(opts.value);
  opts.ctx.ui.setTip(select, opts.tip);
  select.addEventListener('change', () => {
    const chosen = opts.options.find((o) => String(o.value) === select.value);
    opts.onChange(chosen ? chosen.value : select.value);
  });
  return {
    el: select,
    set(v) {
      if (document.activeElement === select) return;
      ensure(v);
    },
    setDisabled(disabled) {
      select.disabled = !!disabled;
    },
  };
}

/** Plain action button of the property bar: { ctx, name, tip, icon, onClick, danger?, kbd? } */
export function actionButton(opts) {
  const button = el('button.btn.btn-icon.btn-sm', { type: 'button', dataset: { action: opts.name }, class: opts.danger ? 'annot-danger' : '' }, opts.ctx.ui.icon(opts.icon, { size: 16 }));
  opts.ctx.ui.setTip(button, opts.tip, opts.kbd || null);
  button.setAttribute('aria-label', opts.tip);
  button.addEventListener('click', () => opts.onClick());
  return {
    el: keepFocus(button),
    set(active) {
      button.classList.toggle('is-active', !!active);
      button.setAttribute('aria-pressed', String(!!active));
    },
    setDisabled(disabled) {
      button.disabled = !!disabled;
    },
    setTip(tip) {
      opts.ctx.ui.setTip(button, tip, opts.kbd || null);
      button.setAttribute('aria-label', tip);
    },
  };
}

// ------------------------------------------------------------------ font picker
const STANDARD_LABEL = { Helvetica: 'Helvetica (Arial)', Times: 'Times', Courier: 'Courier' };
const STANDARD_CSS = { Helvetica: 'Arial, Helvetica, sans-serif', Times: '"Times New Roman", Times, serif', Courier: '"Courier New", Courier, monospace' };
const cssFamily = (family) => STANDARD_CSS[family] || `"${String(family).replace(/["\\]/g, '')}", sans-serif`;
const fold = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');

/** { ctx, value, onChange(family) } — button showing the family in its own face; popover with search + list. */
export function fontControl(opts) {
  const { ctx } = opts;
  let value = opts.value || 'Helvetica';
  const label = el('span.annot-font-name');
  const button = el('button.btn.btn-sm.annot-font', { type: 'button', dataset: { prop: 'fontFamily' }, 'aria-haspopup': 'listbox', 'aria-expanded': 'false' }, label, ctx.ui.icon('chevron-down', { size: 12, class: 'annot-caret' }));
  ctx.ui.setTip(button, 'Font');
  button.setAttribute('aria-label', 'Font');
  const paint = () => {
    label.textContent = STANDARD_LABEL[value] || value;
    label.style.fontFamily = cssFamily(value);
  };
  paint();

  button.addEventListener('click', async () => {
    if (button.classList.contains('is-open')) {
      closePopover();
      return;
    }
    const search = el('input.input.input-sm', { type: 'search', placeholder: 'Search fonts…', spellcheck: false, autocomplete: 'off', 'aria-label': 'Search fonts' });
    const list = el('div.annot-font-list', { role: 'listbox' });
    const body = el('div.annot-font-pop', el('div.input-affix', ctx.ui.icon('search'), search), list);
    const popover = showPopover(button, body, { focus: search });
    let families = [];
    let active = -1;
    let rows = [];
    const choose = (family) => {
      value = family;
      paint();
      popover.close();
      opts.onChange(family);
    };
    const setActive = (index, scroll = true) => {
      active = index;
      rows.forEach((r, i) => r.classList.toggle('is-focused', i === active));
      if (scroll && rows[active]) rows[active].scrollIntoView({ block: 'nearest' });
    };
    const render = () => {
      const q = fold(search.value.trim());
      const shown = families.filter((f) => !q || fold(f.family).includes(q) || fold(STANDARD_LABEL[f.family] || '').includes(q));
      list.replaceChildren();
      rows = [];
      if (!shown.length) {
        list.append(el('div.annot-font-empty', { text: `No font named “${search.value.trim()}”.` }));
        return;
      }
      let lastStandard = null;
      for (const f of shown) {
        if (f.standard !== lastStandard) {
          list.append(el('div.menu-heading', { text: f.standard ? 'Standard PDF fonts' : 'Installed fonts' }));
          lastStandard = f.standard;
        }
        const row = el('button.annot-font-row', { type: 'button', role: 'option', dataset: { family: f.family }, 'aria-selected': String(f.family === value) }, el('span', { text: STANDARD_LABEL[f.family] || f.family, style: { fontFamily: cssFamily(f.family) } }));
        if (f.family === value) row.classList.add('is-active');
        row.addEventListener('click', () => choose(f.family));
        rows.push(row);
        list.append(row);
      }
      const current = rows.findIndex((r) => r.dataset.family === value);
      setActive(q ? 0 : current, false);
      if (!q && rows[current]) rows[current].scrollIntoView({ block: 'center' });
    };
    search.addEventListener('input', render);
    search.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown') setActive(Math.min(rows.length - 1, active + 1));
      else if (e.key === 'ArrowUp') setActive(Math.max(0, active - 1));
      else if (e.key === 'Enter') {
        if (rows[active]) rows[active].click();
      } else {
        if (e.key !== 'Escape') e.stopPropagation();
        return;
      }
      e.preventDefault();
      e.stopPropagation();
    });
    list.append(el('div.annot-font-empty', { text: 'Loading fonts…' }));
    try {
      families = await ctx.textlayout.families();
    } catch (err) {
      console.warn('[annotate] daftar font tidak dapat dimuat:', err);
      families = ctx.textlayout.STANDARD_FAMILIES.map((family) => ({ family, standard: true }));
    }
    if (!families.some((f) => f.family === value)) families.push({ family: value, standard: false });
    render();
    popover.place();
  });

  return {
    el: button,
    set(v) {
      value = v || 'Helvetica';
      paint();
    },
    setDisabled(disabled) {
      button.disabled = !!disabled;
    },
  };
}
