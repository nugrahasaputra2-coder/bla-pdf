// "Fill & Sign" — quick fill tools shown in the property bar while the mode is on:
//   Teks (type anywhere) · Tanggal hari ini · ✓ · ✗ · ● · ○ · garis · kotak isi
// Text and dates are `text` objects; the marks are vector objects (`ink` / `shape`) placed with a click. Every
// tool is sticky until Esc. A−/A+ changes the size of the selected fill objects and of the next ones.
//
// Marks carry `meta: { fill: '<tool>', size }` so that A−/A+ and the colour swatches can find them again.

import { el } from '../../core/util.js';
import { objectBox, resizePatch } from '../../core/objects.js';
import { INKS } from './imaging.js';

const TEXT_SIZES = [8, 9, 10, 11, 12, 14, 16, 18, 20, 24, 28, 32, 36];
const MARK_SIZES = [6, 8, 10, 12, 14, 16, 18, 20, 24, 28, 32, 40, 48];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const pad2 = (n) => String(n).padStart(2, '0');

export const DATE_FORMATS = [
  { id: 'long', format: (d) => `${MONTHS[d.getMonth()]} ${d.getDate()}, ${d.getFullYear()}` },
  { id: 'full', format: (d) => `${DAYS[d.getDay()]}, ${MONTHS[d.getMonth()]} ${d.getDate()}, ${d.getFullYear()}` },
  { id: 'short', format: (d) => `${d.getDate()} ${MONTHS_SHORT[d.getMonth()]} ${d.getFullYear()}` },
  { id: 'dmy-slash', format: (d) => `${pad2(d.getDate())}/${pad2(d.getMonth() + 1)}/${d.getFullYear()}` },
  { id: 'dmy-dash', format: (d) => `${pad2(d.getDate())}-${pad2(d.getMonth() + 1)}-${d.getFullYear()}` },
  { id: 'dmy-dot', format: (d) => `${pad2(d.getDate())}.${pad2(d.getMonth() + 1)}.${d.getFullYear()}` },
  { id: 'iso', format: (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}` },
];

export function formatDate(date, formatId) {
  const fmt = DATE_FORMATS.find((f) => f.id === formatId) || DATE_FORMATS[0];
  return fmt.format(date);
}

const TOOLS = [
  { id: 'text', icon: 'type', tip: 'Text — click anywhere and type', label: 'Text' },
  { id: 'date', icon: 'calendar', tip: 'Today’s date', label: 'Date' },
  { id: 'check', icon: 'check', tip: 'Check mark', mark: true },
  { id: 'cross', icon: 'x', tip: 'Cross mark', mark: true },
  { id: 'dot', icon: 'circle', tip: 'Dot', mark: true, solid: 'dot' },
  { id: 'circle', icon: 'circle', tip: 'Circle', mark: true },
  { id: 'line', icon: 'minus', tip: 'Line — drag to draw a line', mark: true },
  { id: 'box', icon: 'square', tip: 'Fill box', mark: true, solid: 'box' },
];
const TOOL_TITLE = { text: 'Text', date: 'Date', check: 'Check Mark', cross: 'Cross Mark', dot: 'Dot', circle: 'Circle', line: 'Line', box: 'Fill Box' };
const ADD_LABEL = { line: 'Add line' };
const HINTS = {
  none: 'Choose a tool, then click on the page',
  text: 'Click on the page and type · Esc = done',
  line: 'Drag to draw a line · Esc = done',
  mark: 'Click to place · Esc = done',
};
const TEXT_TOOL = 'sign.fill.text';
const LINE_TOOL = 'sign.fill.line';
const PLACE_TOOL = 'overlay.place';
const NEUTRAL_TOOLS = new Set(['select', 'hand', PLACE_TOOL, TEXT_TOOL, LINE_TOOL]);

const nextIn = (list, value, dir) => {
  if (dir > 0) return list.find((v) => v > value + 1e-6) ?? list[list.length - 1];
  return [...list].reverse().find((v) => v < value - 1e-6) ?? list[0];
};

export function createFill(ctx, hooks = {}) {
  const { ui, settings, util, bus } = ctx;
  const saved = settings.get('sign.fill', {}) || {};
  const prefs = {
    color: INKS.some((i) => i.color === saved.color) ? saved.color : INKS[0].color,
    textSize: TEXT_SIZES.includes(Number(saved.textSize)) ? Number(saved.textSize) : 12,
    markSize: MARK_SIZES.includes(Number(saved.markSize)) ? Number(saved.markSize) : 14,
    dateFormat: DATE_FORMATS.some((f) => f.id === saved.dateFormat) ? saved.dateFormat : 'long',
  };
  const persist = () => settings.set('sign.fill', { ...prefs });
  const state = { active: false, tool: null, token: 0 };
  let expected = null; // { toolId, name } while one of our own activations is in flight

  const activeDoc = () => (ctx.docs.active && ctx.docs.active.isDocModel ? ctx.docs.active : null);
  const viewing = () => !!activeDoc() && ui.currentView === 'viewer';
  const focusViewer = () => ctx.viewer.scrollElement.focus({ preventScroll: true });

  // ------------------------------------------------------------------ object templates (at the origin)
  function markTemplate(id) {
    const s = prefs.markSize;
    const color = prefs.color;
    const meta = { fill: id, size: s };
    const thin = Math.max(0.8, Math.round(s * 0.09 * 10) / 10);
    switch (id) {
      case 'check': {
        const paths = [
          [{ x: 0.06 * s, y: 0.56 * s }, { x: 0.36 * s, y: 0.86 * s }],
          [{ x: 0.36 * s, y: 0.86 * s }, { x: 0.94 * s, y: 0.14 * s }],
        ];
        return { type: 'ink', paths, color, width: Math.max(1, s * 0.13), x: 0.06 * s, y: 0.14 * s, w: 0.88 * s, h: 0.72 * s, meta };
      }
      case 'cross': {
        const paths = [
          [{ x: 0.12 * s, y: 0.12 * s }, { x: 0.88 * s, y: 0.88 * s }],
          [{ x: 0.88 * s, y: 0.12 * s }, { x: 0.12 * s, y: 0.88 * s }],
        ];
        return { type: 'ink', paths, color, width: Math.max(1, s * 0.13), x: 0.12 * s, y: 0.12 * s, w: 0.76 * s, h: 0.76 * s, meta };
      }
      case 'dot':
        return { type: 'shape', shape: 'ellipse', x: 0, y: 0, w: s * 0.6, h: s * 0.6, fill: color, stroke: null, strokeWidth: 0, meta };
      case 'circle':
        return { type: 'shape', shape: 'ellipse', x: 0, y: 0, w: s * 1.25, h: s * 1.25, fill: null, stroke: color, strokeWidth: thin, meta };
      case 'box':
        return { type: 'shape', shape: 'rect', x: 0, y: 0, w: s * 0.75, h: s * 0.75, fill: color, stroke: null, strokeWidth: 0, meta };
      default:
        return null;
    }
  }

  async function dateTemplate() {
    const obj = {
      type: 'text', text: formatDate(new Date(), prefs.dateFormat), x: 0, y: 0, w: 0, autoWidth: true,
      fontFamily: 'Helvetica', fontSize: prefs.textSize, color: prefs.color, bold: false, italic: false, align: 'left',
      meta: { fill: 'date' },
    };
    Object.assign(obj, await ctx.textlayout.fit(obj));
    return obj;
  }

  // ------------------------------------------------------------------ our own tools: text and line
  let pendingEdit = null;
  let downOnPage = false;
  ctx.tools.register({
    id: TEXT_TOOL,
    title: 'Fill Text',
    icon: 'type',
    cursor: 'text',
    sticky: true,
    onPointerDown(e, hit) {
      downOnPage = !!hit.pageView;
      // finish the text being typed explicitly, so that its commit is over before the next one starts
      pendingEdit = ctx.overlay.editing ? ctx.overlay.endTextEdit(true) : null;
    },
    async onPointerUp(e, hit) {
      const view = hit.overPageView;
      const started = downOnPage;
      downOnPage = false;
      if (!started || !view) return;
      try {
        if (pendingEdit) await pendingEdit;
        pendingEdit = null;
        const doc = activeDoc();
        if (!doc || ctx.tools.active !== TEXT_TOOL) return;
        // a click on an existing text edits it instead of stacking a new one on top
        const existing = hit.objectId ? doc.findObject(hit.objectId) : null;
        if (existing && existing.obj.type === 'text') {
          await ctx.overlay.beginTextEdit(existing.obj.id);
          return;
        }
        const p = view.clientToPage(e.clientX, e.clientY);
        const lineHeight = prefs.textSize * 1.25;
        await ctx.overlay.startNewText({
          pageId: view.pageId, x: p.x, y: p.y - lineHeight / 2,
          fontFamily: 'Helvetica', fontSize: prefs.textSize, color: prefs.color, bold: false, italic: false, align: 'left', bg: undefined,
          meta: { fill: 'text' },
        });
      } catch (err) {
        ui.toast(util.errorMessage(err), { type: 'error' });
      }
    },
  });

  let lineDrag = null; // { view, a, b, node }
  const clampToPage = (page, p) => ({ x: util.clamp(p.x, 0, page.width), y: util.clamp(p.y, 0, page.height) });
  function dropLinePreview() {
    if (lineDrag && lineDrag.node) lineDrag.node.remove();
    lineDrag = null;
  }
  ctx.tools.register({
    id: LINE_TOOL,
    title: 'Line',
    icon: 'minus',
    cursor: 'crosshair',
    sticky: true,
    onPointerDown(e, hit) {
      dropLinePreview();
      if (!hit.pageView) return;
      e.preventDefault();
      const a = clampToPage(hit.page, { x: hit.x, y: hit.y });
      lineDrag = { view: hit.pageView, a, b: a, node: null, client: { x: e.clientX, y: e.clientY } };
    },
    onPointerMove(e, hit) {
      if (!lineDrag || !hit.dragging) return;
      let b = clampToPage(lineDrag.view.page, { x: hit.x, y: hit.y });
      if (e.shiftKey) {
        // Shift: horizontal / vertical / 45°
        const dx = b.x - lineDrag.a.x;
        const dy = b.y - lineDrag.a.y;
        const step = Math.PI / 4;
        const angle = Math.round(Math.atan2(dy, dx) / step) * step;
        const len = Math.hypot(dx, dy);
        b = clampToPage(lineDrag.view.page, { x: lineDrag.a.x + Math.cos(angle) * len, y: lineDrag.a.y + Math.sin(angle) * len });
      }
      lineDrag.b = b;
      const layer = ctx.overlay.layerOf(lineDrag.view);
      if (!layer) return;
      if (!lineDrag.node) {
        lineDrag.node = document.createElementNS('http://www.w3.org/2000/svg', 'line');
        lineDrag.node.setAttribute('stroke-linecap', 'round');
        lineDrag.node.setAttribute('opacity', '0.7');
        layer.gGhost.append(lineDrag.node);
      }
      const n = lineDrag.node;
      n.setAttribute('x1', lineDrag.a.x);
      n.setAttribute('y1', lineDrag.a.y);
      n.setAttribute('x2', b.x);
      n.setAttribute('y2', b.y);
      n.setAttribute('stroke', prefs.color);
      n.setAttribute('stroke-width', lineWidth());
    },
    onPointerUp(e) {
      const drag = lineDrag;
      if (!drag) return;
      dropLinePreview();
      const doc = activeDoc();
      const page = drag.view.page;
      if (!doc || doc.indexOfPage(page.id) < 0) return;
      let { a, b } = drag;
      if (Math.hypot(e.clientX - drag.client.x, e.clientY - drag.client.y) < 4) {
        // a plain click: a short horizontal line (as seen on screen) centred on the click
        const half = (Math.max(prefs.markSize * 4, 40) * drag.view.scale) / 2;
        a = clampToPage(page, drag.view.clientToPage(drag.client.x - half, drag.client.y));
        b = clampToPage(page, drag.view.clientToPage(drag.client.x + half, drag.client.y));
      }
      if (Math.hypot(b.x - a.x, b.y - a.y) < 1) return;
      const obj = {
        type: 'shape', shape: 'line', x1: a.x, y1: a.y, x2: b.x, y2: b.y,
        x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(b.x - a.x), h: Math.abs(b.y - a.y),
        stroke: prefs.color, strokeWidth: lineWidth(), fill: null, meta: { fill: 'line', size: prefs.markSize },
      };
      const stored = doc.transact(ADD_LABEL.line, () => doc.addObject(page.id, obj));
      if (stored) ctx.selection.set([stored.id]);
    },
    onDeactivate: dropLinePreview,
  });
  const lineWidth = () => Math.max(0.8, Math.round(prefs.markSize * 0.09 * 10) / 10);

  // ------------------------------------------------------------------ property bar
  const toolButtons = new Map();
  const toolGroup = el('div.propbar-group.sign-fill-tools', { role: 'group', 'aria-label': 'Fill tools' });
  for (const tool of TOOLS) {
    const btn = el('button.btn.btn-icon.sign-fill-tool', { type: 'button', dataset: { fill: tool.id }, 'aria-pressed': 'false', 'aria-label': TOOL_TITLE[tool.id] }, ui.icon(tool.icon));
    if (tool.solid) btn.classList.add(`sign-solid-${tool.solid}`);
    if (tool.label) {
      btn.classList.add('has-label');
      btn.append(el('span', { text: tool.label }));
    }
    ui.setTip(btn, tool.tip);
    btn.addEventListener('click', () => selectTool(tool.id));
    toolButtons.set(tool.id, btn);
    if (tool.id === 'check') toolGroup.append(el('span.propbar-sep'));
    toolGroup.append(btn);
  }

  const smaller = el('button.btn.btn-sm.sign-size-btn', { type: 'button', dataset: { fillSize: 'down' }, text: 'A−', 'aria-label': 'Smaller' });
  const larger = el('button.btn.btn-sm.sign-size-btn', { type: 'button', dataset: { fillSize: 'up' }, text: 'A+', 'aria-label': 'Larger' });
  const sizeValue = el('span.sign-size-value');
  ui.setTip(smaller, 'Smaller text / mark');
  ui.setTip(larger, 'Larger text / mark');
  smaller.addEventListener('click', () => changeSize(-1));
  larger.addEventListener('click', () => changeSize(1));

  const swatches = INKS.map((ink) => {
    const btn = el('button.swatch', { type: 'button', dataset: { fillColor: ink.color }, style: { '--swatch': ink.color }, 'aria-label': `${ink.label} color` });
    ui.setTip(btn, ink.label);
    btn.addEventListener('click', () => changeColor(ink.color));
    return btn;
  });

  const dateSelect = el('select.select.sign-date-format', { 'aria-label': 'Date format' });
  ui.setTip(dateSelect, 'Date format');
  function fillDateOptions() {
    const today = new Date();
    dateSelect.replaceChildren(...DATE_FORMATS.map((f) => el('option', { value: f.id, text: f.format(today) })));
    dateSelect.value = prefs.dateFormat;
  }
  dateSelect.addEventListener('change', () => {
    prefs.dateFormat = dateSelect.value;
    persist();
    if (state.tool === 'date') startPlacing('date');
    else focusViewer();
  });
  const dateGroup = el('div.propbar-group.sign-date-group', { hidden: true }, el('span.propbar-sep'), el('span.propbar-label', { text: 'Format' }), dateSelect);

  const signBtn = el('button.btn.btn-sm.sign-fill-sign', { type: 'button' }, ui.icon('signature'), el('span', { text: 'Sign' }), ui.icon('chevron-down', { class: 'sign-caret' }));
  ui.setTip(signBtn, 'Place a signature, initials, or stamp');
  signBtn.addEventListener('click', () => typeof hooks.openSignMenu === 'function' && hooks.openSignMenu(signBtn));
  const hint = el('span.sign-fill-hint.muted');
  const closeBtn = el('button.btn.btn-icon.sign-fill-close', { type: 'button', 'aria-label': 'Close the Fill & Sign bar' }, ui.icon('x'));
  ui.setTip(closeBtn, 'Close the Fill & Sign bar');
  closeBtn.addEventListener('click', () => setActive(false));

  const bar = el(
    'div.sign-fill-bar',
    { role: 'toolbar', 'aria-label': 'Fill & Sign' },
    el('span.propbar-label.sign-fill-title', { text: 'Fill & Sign' }),
    el('span.propbar-sep'),
    toolGroup,
    el('span.propbar-sep'),
    el('div.propbar-group.sign-size-group', smaller, sizeValue, larger),
    el('span.propbar-sep'),
    el('div.propbar-group.sign-fill-colors', swatches),
    dateGroup,
    el('span.propbar-sep'),
    signBtn,
    hint,
    closeBtn
  );
  // Buttons of the bar must not steal the focus from a text that is being typed (A+ would otherwise end it).
  bar.addEventListener('mousedown', (e) => {
    if (e.target.closest('button')) e.preventDefault();
  });

  // ------------------------------------------------------------------ selection-aware size / colour
  function fillSelection() {
    const doc = activeDoc();
    const out = { texts: [], marks: [] };
    if (!doc) return out;
    for (const id of ctx.selection.get()) {
      const found = doc.findObject(id);
      if (!found || found.obj.locked) continue;
      const obj = found.obj;
      if (obj.type === 'text') out.texts.push(obj);
      else if ((obj.type === 'ink' || obj.type === 'shape') && obj.meta && obj.meta.fill) out.marks.push(obj);
    }
    return out;
  }

  /** What A−/A+ acts on right now: 'text' or 'mark'. */
  function sizeContext() {
    const sel = fillSelection();
    if (sel.texts.length && !sel.marks.length) return 'text';
    if (sel.marks.length && !sel.texts.length) return 'mark';
    const tool = TOOLS.find((t) => t.id === state.tool);
    return tool && tool.mark ? 'mark' : 'text';
  }

  function markPatch(obj, size) {
    const old = Number(obj.meta && obj.meta.size) > 0 ? Number(obj.meta.size) : objectBox(obj).h || size;
    const f = size / old;
    const box = objectBox(obj);
    const cx = box.x + box.w / 2;
    const cy = box.y + box.h / 2;
    const patch = resizePatch(obj, { x: cx - (box.w * f) / 2, y: cy - (box.h * f) / 2, w: box.w * f, h: box.h * f });
    if (obj.type === 'ink') patch.width = Math.max(0.5, (Number(obj.width) || 1) * f);
    else if (Number(obj.strokeWidth) > 0) patch.strokeWidth = Math.max(0.5, Number(obj.strokeWidth) * f);
    patch.meta = { ...obj.meta, size };
    return patch;
  }

  async function changeSize(direction) {
    const doc = activeDoc();
    if (!doc) return;
    // A text that is being typed: finish it, resize it, and keep typing.
    let resumeId = null;
    if (ctx.overlay.editing) {
      const done = await ctx.overlay.endTextEdit(true);
      if (done && done.id) {
        resumeId = done.id;
        ctx.selection.set([done.id]);
      }
    }
    const context = sizeContext();
    const sel = fillSelection();
    if (context === 'text') {
      const base = sel.texts.length ? Number(sel.texts[0].fontSize) || prefs.textSize : prefs.textSize;
      const next = nextIn(TEXT_SIZES, base, direction);
      prefs.textSize = next;
      if (sel.texts.length) {
        const patches = [];
        for (const obj of sel.texts) {
          if (Number(obj.fontSize) === next) continue;
          const fitted = await ctx.textlayout.fit({ ...obj, fontSize: next });
          patches.push([obj.id, { fontSize: next, w: fitted.w, h: fitted.h }]);
        }
        if (patches.length) {
          doc.transact('Resize text', () => {
            for (const [id, patch] of patches) if (doc.findObject(id)) doc.updateObject(id, patch);
          });
        }
      }
    } else {
      const base = sel.marks.length ? Number(sel.marks[0].meta.size) || prefs.markSize : prefs.markSize;
      const next = nextIn(MARK_SIZES, base, direction);
      prefs.markSize = next;
      const targets = sel.marks.filter((obj) => Number(obj.meta.size) !== next);
      if (targets.length) {
        doc.transact('Resize mark', () => {
          for (const obj of targets) doc.updateObject(obj.id, markPatch(obj, next));
        });
      }
    }
    persist();
    refresh();
    if (resumeId && doc.findObject(resumeId)) await ctx.overlay.beginTextEdit(resumeId);
    else if (state.tool && state.tool !== 'text' && state.tool !== 'line') startPlacing(state.tool);
  }

  function changeColor(color) {
    prefs.color = color;
    persist();
    const doc = activeDoc();
    const sel = fillSelection();
    if (doc && !ctx.overlay.editing && (sel.texts.length || sel.marks.length)) {
      doc.transact('Change color', () => {
        for (const obj of sel.texts) doc.updateObject(obj.id, { color });
        for (const obj of sel.marks) {
          if (obj.type === 'ink') doc.updateObject(obj.id, { color });
          else doc.updateObject(obj.id, { ...(obj.fill ? { fill: color } : {}), ...(obj.stroke ? { stroke: color } : {}) });
        }
      });
    }
    refresh();
    if (state.tool && state.tool !== 'text' && state.tool !== 'line') startPlacing(state.tool);
  }

  // ------------------------------------------------------------------ tools
  function activateOwn(toolId, name) {
    expected = { toolId, name };
    try {
      ctx.tools.activate(toolId);
    } finally {
      expected = null;
    }
  }

  /** (Re)starts sticky click-to-place for a mark or the date with the current size / colour / format. */
  async function startPlacing(name) {
    const token = ++state.token;
    let template;
    try {
      template = name === 'date' ? await dateTemplate() : markTemplate(name);
    } catch (err) {
      ui.toast(util.errorMessage(err), { type: 'error' });
      return;
    }
    if (!template || token !== state.token || !viewing()) return;
    expected = { toolId: PLACE_TOOL, name };
    try {
      ctx.overlay.startPlacement({ obj: template, sticky: true });
    } finally {
      expected = null;
    }
    refresh();
  }

  function selectTool(name) {
    if (!viewing()) return;
    if (!TOOLS.some((t) => t.id === name)) return;
    if (!state.active) setActive(true);
    if (state.tool === name) {
      ctx.tools.reset(); // clicking the active tool again puts it away
      focusViewer();
      return;
    }
    state.token += 1;
    if (name === 'text') activateOwn(TEXT_TOOL, 'text');
    else if (name === 'line') activateOwn(LINE_TOOL, 'line');
    else startPlacing(name);
    focusViewer();
    refresh();
  }

  function refresh() {
    for (const [id, btn] of toolButtons) {
      const on = state.tool === id;
      btn.classList.toggle('is-active', on);
      btn.setAttribute('aria-pressed', String(on));
    }
    const context = sizeContext();
    const sel = fillSelection();
    const size = context === 'text' ? (sel.texts.length ? Number(sel.texts[0].fontSize) || prefs.textSize : prefs.textSize) : sel.marks.length ? Number(sel.marks[0].meta.size) || prefs.markSize : prefs.markSize;
    const list = context === 'text' ? TEXT_SIZES : MARK_SIZES;
    sizeValue.textContent = `${Math.round(size * 10) / 10} pt`;
    smaller.disabled = size <= list[0];
    larger.disabled = size >= list[list.length - 1];
    for (const sw of swatches) sw.classList.toggle('is-active', sw.dataset.fillColor === prefs.color);
    dateGroup.hidden = state.tool !== 'date';
    const tool = TOOLS.find((t) => t.id === state.tool);
    hint.textContent = !tool ? HINTS.none : tool.id === 'text' ? HINTS.text : tool.id === 'line' ? HINTS.line : HINTS.mark;
  }

  // ------------------------------------------------------------------ mode on / off
  function syncBar() {
    const mine = ui.propbar.get() === bar;
    const wanted = state.active && viewing();
    if (wanted) {
      // While the mode is on, the fill bar stays — also when an object gets selected (the object-property bar of
      // the annotation feature would otherwise replace it after every placed mark). Only another feature's own
      // TOOL (pen, highlighter, …) shows its bar instead; ours returns when that tool is put away.
      if (!mine && (!ui.propbar.get() || NEUTRAL_TOOLS.has(ctx.tools.active))) {
        fillDateOptions();
        ui.propbar.set(bar);
      }
    } else if (mine) {
      ui.propbar.clear();
    }
    refresh();
  }

  function setActive(on) {
    const next = !!on && viewing();
    if (next === state.active) {
      syncBar();
      return;
    }
    state.active = next;
    if (next) {
      // a foreign tool (and its bar) gives way to the fill bar
      if (!NEUTRAL_TOOLS.has(ctx.tools.active)) ctx.tools.reset();
      fillDateOptions();
      ui.propbar.set(bar);
    } else {
      if (state.tool) ctx.tools.reset();
      if (ui.propbar.get() === bar) ui.propbar.clear();
    }
    refresh();
    ctx.commands.refresh();
  }

  let resumeAfterHand = null; // mark tool that was up when the hand tool (Space) took over
  bus.on('tool:changed', (e) => {
    const id = e && e.id;
    const before = state.tool;
    if (id === TEXT_TOOL) state.tool = 'text';
    else if (id === LINE_TOOL) state.tool = 'line';
    else if (id === PLACE_TOOL && expected && expected.toolId === id) state.tool = expected.name;
    else if (id === PLACE_TOOL && e.previous === 'hand' && resumeAfterHand && !ctx.overlay.placing) {
      // back from a temporary pan: the object layer dropped the placement, so start it again
      const name = resumeAfterHand;
      state.tool = name;
      queueMicrotask(() => state.tool === name && startPlacing(name));
    } else state.tool = null;
    resumeAfterHand = id === 'hand' && before && before !== 'text' && before !== 'line' ? before : null;
    if (state.tool === null) state.token += 1;
    // other features set / clear their own bar in this same event → look again once they are done
    queueMicrotask(syncBar);
    setTimeout(syncBar, 0);
  });
  // other features react to the same events (and may set their bar a moment later) → look again afterwards
  const syncSoon = () => {
    if (!state.active) return;
    syncBar();
    queueMicrotask(syncBar);
    setTimeout(syncBar, 0);
    setTimeout(syncBar, 60);
  };
  if (ui.elements && ui.elements.propbar && typeof MutationObserver === 'function') {
    // whatever made another bar appear while the mode is on: put ours back (unless a foreign tool is up)
    new MutationObserver(() => {
      if (state.active && ui.propbar.get() !== bar) setTimeout(syncBar, 0);
    }).observe(ui.elements.propbar, { childList: true });
  }
  bus.on('selection:changed', syncSoon);
  bus.on('overlay:textedit', syncSoon);
  bus.on('doc:changed', (e) => e && e.kind === 'objects' && syncSoon());
  bus.on('ui:view', syncBar);
  bus.on('doc:activated', syncBar);
  bus.on('doc:closed', () => {
    if (!ctx.docs.list.length && state.active) {
      state.active = false;
      if (ui.propbar.get() === bar) ui.propbar.clear();
      ctx.commands.refresh();
    }
  });

  return {
    setActive,
    toggle: () => setActive(!state.active),
    selectTool,
    get active() {
      return state.active;
    },
    get tool() {
      return state.tool;
    },
    prefs,
    bar,
    tools: TOOLS.map((t) => ({ id: t.id, title: TOOL_TITLE[t.id], icon: t.icon })),
  };
}
