// Potong Halaman (page.crop) — interactive crop tool.
//
// The user drags a rectangle on a page (8 handles; drag inside = move; drag elsewhere = new rectangle) or types
// the four margins in the property bar, then applies it to this page / all / odd / even / a range.
// The rectangle lives in the VISUAL space of the UNCROPPED page (the page as displayed: built-in /Rotate and the
// user rotation applied, crop ignored), so "Atas" is always the top edge the user sees. `marginsToCrop` turns the
// margins into a page-space rect for doc.setCrop — correct on rotated pages and on pages of other sizes.
// A crop only sets the CropBox: nothing is removed from the file and "Hapus Potongan" brings everything back.

import { pageVisualSize, pageToVisualMatrix, applyToPoint, transformRect, normalizeRotation } from '../../core/geometry.js';

const SIDES = ['top', 'right', 'bottom', 'left'];
const SIDE_LABELS = { top: 'Top', bottom: 'Bottom', left: 'Left', right: 'Right' };
const INPUT_ORDER = ['top', 'bottom', 'left', 'right'];
const HANDLES = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];
export const MIN_CROP = 18; // pt: smallest page side that may remain

/** Margins as displayed (visual sides, pt) → crop rect in page space for `page` (its own crop is ignored). */
export function marginsToCrop(page, margins) {
  const k = normalizeRotation(page.rotation || 0) / 90;
  const m = {};
  SIDES.forEach((side, i) => {
    m[SIDES[(((i - k) % 4) + 4) % 4]] = Math.max(0, Number(margins[side]) || 0);
  });
  return { x: m.left, y: m.top, w: page.width - m.left - m.right, h: page.height - m.top - m.bottom };
}

/** Inverse of marginsToCrop: the page's crop (or none) → margins per visual side (pt). */
export function cropToMargins(page) {
  const c = page.crop;
  const pm = c ? { top: c.y, left: c.x, right: page.width - c.x - c.w, bottom: page.height - c.y - c.h } : { top: 0, right: 0, bottom: 0, left: 0 };
  const k = normalizeRotation(page.rotation || 0) / 90;
  const out = {};
  SIDES.forEach((side, i) => {
    out[side] = pm[SIDES[(((i - k) % 4) + 4) % 4]];
  });
  return out;
}

const uncropped = (page) => ({ width: page.width, height: page.height, rotation: page.rotation || 0 });

export function createCrop(ctx, common) {
  const { util, ui } = ctx;
  const { el } = util;
  const u = common.units;

  /** { doc, pageId, rect: {x,y,w,h} visual pt of the uncropped page, touched, drag } while the tool is active */
  let state = null;
  let layer = null; // { root, rect, label, host }
  let bar = null;

  const pageOf = () => (state && !state.doc.disposed ? state.doc.pageById(state.pageId) : null);
  const fullSize = (page) => pageVisualSize(uncropped(page));
  /** Part of the uncropped page that is currently displayed, in its visual space. */
  const visibleRegion = (page) => {
    const size = fullSize(page);
    if (!page.crop) return { x: 0, y: 0, w: size.w, h: size.h };
    return transformRect(pageToVisualMatrix(uncropped(page), 1), page.crop);
  };
  const toVisual = (page, x, y) => applyToPoint(pageToVisualMatrix(uncropped(page), 1), x, y);
  const marginsOf = (page, rect) => {
    const size = fullSize(page);
    return { top: rect.y, left: rect.x, right: size.w - rect.x - rect.w, bottom: size.h - rect.y - rect.h };
  };
  const rectOf = (page, m) => {
    const size = fullSize(page);
    return { x: m.left, y: m.top, w: size.w - m.left - m.right, h: size.h - m.top - m.bottom };
  };

  // ------------------------------------------------------------------ overlay on the page
  function ensureLayer() {
    const page = pageOf();
    const view = page && ctx.viewer.doc === state.doc ? ctx.viewer.getPageView(page.id) : null;
    if (!view || !view.el) {
      dropLayer();
      return null;
    }
    if (!layer) {
      const rect = el('div.tl-crop-rect', HANDLES.map((h) => el('i.tl-crop-handle', { dataset: { handle: h } })));
      const label = el('span.tl-crop-size');
      rect.append(label);
      layer = { root: el('div.tl-crop-layer', rect), rect, label, host: null };
    }
    if (layer.host !== view.el || !layer.root.isConnected) {
      view.el.append(layer.root);
      layer.host = view.el;
    }
    return layer;
  }
  function dropLayer() {
    if (layer) layer.root.remove();
    layer = null;
  }

  function paint() {
    if (!state) return;
    const page = pageOf();
    if (!page) return;
    const l = ensureLayer();
    const r = state.rect;
    if (l) {
      const vis = visibleRegion(page);
      const pct = (v, total) => `${(v / total) * 100}%`;
      Object.assign(l.rect.style, { left: pct(r.x - vis.x, vis.w), top: pct(r.y - vis.y, vis.h), width: pct(r.w, vis.w), height: pct(r.h, vis.h) });
      l.label.textContent = u.size(r.w, r.h);
      l.rect.classList.toggle('is-small', r.w * ctx.viewer.scale < 150 || r.h * ctx.viewer.scale < 40);
    }
    paintBar();
  }

  // ------------------------------------------------------------------ rectangle changes
  function clampRect(page, rect) {
    const size = fullSize(page);
    const x = util.clamp(rect.x, 0, size.w - MIN_CROP);
    const y = util.clamp(rect.y, 0, size.h - MIN_CROP);
    return { x, y, w: util.clamp(rect.w, MIN_CROP, size.w - x), h: util.clamp(rect.h, MIN_CROP, size.h - y) };
  }

  function setTarget(page, opts = {}) {
    state.pageId = page.id;
    state.rect = page.crop ? visibleRegion(page) : rectOf(page, { top: 0, right: 0, bottom: 0, left: 0 });
    state.touched = !!opts.touched;
    if (layer && layer.host) dropLayer();
    paint();
  }

  /** Margins in pt (visual sides). Values that would leave less than MIN_CROP are clamped. */
  function setMargins(margins) {
    const page = pageOf();
    if (!page) return;
    const size = fullSize(page);
    const m = { ...marginsOf(page, state.rect) };
    for (const side of SIDES) if (margins[side] !== undefined && Number.isFinite(Number(margins[side]))) m[side] = Math.max(0, Number(margins[side]));
    m.left = Math.min(m.left, size.w - MIN_CROP);
    m.right = Math.min(m.right, size.w - MIN_CROP - m.left);
    m.top = Math.min(m.top, size.h - MIN_CROP);
    m.bottom = Math.min(m.bottom, size.h - MIN_CROP - m.top);
    state.rect = rectOf(page, m);
    state.touched = true;
    paint();
  }

  // ------------------------------------------------------------------ property bar
  function buildBar() {
    const inputs = {};
    const groups = INPUT_ORDER.map((side) => {
      const input = el('input.input.tl-crop-input', { type: 'number', min: 0, step: u.step, dataset: { side }, 'aria-label': `Margin ${SIDE_LABELS[side].toLowerCase()} (${u.label})` });
      input.addEventListener('change', () => {
        setMargins({ [side]: u.toPt(input.value) });
      });
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          setMargins({ [side]: u.toPt(input.value) });
          apply();
        }
      });
      inputs[side] = input;
      return el('label.propbar-group', el('span.propbar-label', { text: SIDE_LABELS[side] }), input);
    });
    const size = el('span.tl-crop-result');
    const scope = el('select.select', { 'aria-label': 'Apply to', dataset: { field: 'scope' } });
    const range = el('input.input.tl-crop-range', { type: 'text', placeholder: 'e.g. 1-3, 7', hidden: true, 'aria-label': 'Page range', dataset: { field: 'range' } });
    scope.addEventListener('change', () => {
      range.hidden = scope.value !== 'range';
      if (!range.hidden) range.focus();
      range.classList.remove('is-invalid');
    });
    range.addEventListener('input', () => range.classList.remove('is-invalid'));
    range.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        apply();
      }
    });
    const applyBtn = el('button.btn.btn-primary.btn-sm', { type: 'button', dataset: { action: 'apply' } }, ui.icon('check'), el('span', { text: 'Apply' }));
    const removeBtn = el('button.btn.btn-sm', { type: 'button', dataset: { action: 'remove' } }, el('span', { text: 'Remove Crop' }));
    const cancelBtn = el('button.btn.btn-ghost.btn-sm', { type: 'button', dataset: { action: 'cancel' } }, el('span', { text: 'Cancel' }));
    ui.setTip(applyBtn, 'Crop pages to the box', 'Enter');
    ui.setTip(removeBtn, 'Show the full page again on the selected pages');
    ui.setTip(cancelBtn, 'Exit without cropping', 'Esc');
    applyBtn.addEventListener('click', () => apply());
    removeBtn.addEventListener('click', () => remove());
    cancelBtn.addEventListener('click', () => ctx.tools.reset());
    const root = el(
      'div.tl-crop-bar',
      el('span.propbar-label.tl-crop-title', ui.icon('crop'), el('span', { text: 'Crop Pages' })),
      el('span.propbar-sep'),
      el('span.propbar-label', { text: `Margin (${u.label})` }),
      groups,
      size,
      el('span.propbar-sep'),
      el('label.propbar-group', el('span.propbar-label', { text: 'Apply to' }), scope),
      range,
      el('span.tl-crop-spacer'),
      el('div.propbar-group', removeBtn, cancelBtn, applyBtn)
    );
    return { root, inputs, size, scope, range, removeBtn, unit: u.key };
  }

  function paintBar() {
    if (!state || !bar) return;
    const page = pageOf();
    if (!page) return;
    const doc = state.doc;
    const index = doc.indexOfPage(page.id);
    const m = marginsOf(page, state.rect);
    for (const side of SIDES) {
      const input = bar.inputs[side];
      if (document.activeElement !== input || state.drag) input.value = String(Math.max(0, u.fromPt(m[side])));
    }
    bar.size.textContent = `Result: ${u.size(state.rect.w, state.rect.h)}`;
    const options = [
      ['current', `This page (${index + 1})`],
      ['all', doc.pageCount > 1 ? `All pages (${doc.pageCount})` : 'All pages'],
      ['odd', 'Odd pages'],
      ['even', 'Even pages'],
      ['range', 'Page range…'],
    ];
    const key = options.map((o) => o[1]).join('|');
    if (bar.scope.dataset.key !== key) {
      const keep = bar.scope.value || 'current';
      bar.scope.replaceChildren(...options.map(([value, text]) => el('option', { value, text })));
      bar.scope.value = keep;
      bar.scope.dataset.key = key;
    }
    bar.removeBtn.disabled = !doc.pages.some((p) => p.crop);
  }

  // ------------------------------------------------------------------ apply / remove
  /** → 0-based indexes for the bar's (or the given) scope; null when the range text is invalid. */
  function scopeIndices(opts = {}) {
    const doc = state.doc;
    const scope = opts.scope || (bar ? bar.scope.value : 'current') || 'current';
    if (scope === 'current') return [doc.indexOfPage(state.pageId)];
    if (scope === 'range') {
      const list = util.parsePageRanges(opts.range !== undefined ? opts.range : bar ? bar.range.value : '', doc.pageCount);
      return list && list.length ? list : null;
    }
    return common.resolveScope(doc, { scope });
  }

  function badRange() {
    if (bar) {
      bar.range.hidden = false;
      bar.range.classList.add('is-invalid');
      bar.range.focus();
    }
    ui.toast(`Enter page numbers 1–${state.doc.pageCount}, e.g. 1-3, 7.`, { type: 'error' });
    return null;
  }

  /** Applies the rectangle. opts: { scope?: 'current'|'all'|'odd'|'even'|'range', range? } → { pages } | null */
  function apply(opts = {}) {
    if (!state) return null;
    const doc = state.doc;
    const page = pageOf();
    if (!page) return null;
    const indices = scopeIndices(opts);
    if (!indices) return badRange();
    const m = marginsOf(page, state.rect);
    for (const side of SIDES) m[side] = Math.max(0, util.round(m[side], 3));
    const none = SIDES.every((s) => m[s] < 0.05);
    const crops = [];
    for (const i of indices) {
      const p = doc.pages[i];
      const rect = marginsToCrop(uncropped(p), m);
      if (!none && (rect.w < MIN_CROP || rect.h < MIN_CROP)) {
        ui.toast(`Margins too large for page ${i + 1} — that page is smaller than this one.`, { type: 'error', timeout: 7000 });
        return null;
      }
      crops.push([p.id, none ? null : rect]);
    }
    doc.transact(none ? 'Remove crop' : 'Crop pages', () => {
      for (const [id, rect] of crops) doc.setCrop([id], rect);
    });
    const undo = { label: 'Undo', run: () => doc.undo() };
    ui.toast(none ? 'Crop removed — the full page is shown again.' : crops.length === 1 ? `Page ${indices[0] + 1} cropped.` : `${crops.length} pages cropped.`, { type: 'success', action: undo });
    ctx.tools.reset();
    return { pages: crops.length, removed: none };
  }

  /** Removes the crop of the pages in scope. → number of pages restored | null */
  function remove(opts = {}) {
    const doc = state ? state.doc : common.activeDoc();
    if (!doc) return null;
    let ids;
    if (state) {
      const indices = scopeIndices(opts);
      if (!indices) return badRange();
      ids = indices.map((i) => doc.pages[i]).filter((p) => p.crop).map((p) => p.id);
    } else {
      ids = doc.pages.filter((p) => p.crop).map((p) => p.id);
    }
    if (!ids.length) {
      ui.toast('The selected pages are not cropped.', { type: 'info' });
      return 0;
    }
    doc.transact('Remove crop', () => doc.setCrop(ids, null));
    ui.toast(ids.length === 1 ? 'Crop removed — the full page is shown again.' : `Crop removed from ${ids.length} page(s).`, { type: 'success', action: { label: 'Undo', run: () => doc.undo() } });
    if (state) ctx.tools.reset();
    return ids.length;
  }

  // ------------------------------------------------------------------ the tool
  function onActivate() {
    const doc = ctx.viewer.doc;
    if (!doc || doc.disposed) {
      queueMicrotask(() => ctx.tools.reset());
      return;
    }
    ctx.selection.clear();
    const page = doc.pages[util.clamp(ctx.viewer.currentPageIndex, 0, doc.pageCount - 1)];
    state = { doc, pageId: page.id, rect: null, touched: false, drag: null };
    if (!bar || bar.unit !== u.key) bar = buildBar();
    bar.scope.value = 'current';
    bar.range.hidden = true;
    bar.range.value = '';
    setTarget(page);
    ui.propbar.set(bar.root);
    ui.statusbar.setText('Drag on the page to set the area to keep, then click Apply.');
  }

  function onDeactivate() {
    dropLayer();
    if (bar && ui.propbar.get() === bar.root) ui.propbar.clear();
    state = null;
    ui.statusbar.setText('');
  }

  function onPointerDown(e, hit) {
    if (!state || !hit.page || !hit.pageView) return;
    e.preventDefault();
    if (document.activeElement && document.activeElement.blur && bar && bar.root.contains(document.activeElement)) document.activeElement.blur();
    const handle = e.target && e.target.closest ? e.target.closest('.tl-crop-handle') : null;
    const onRect = e.target && e.target.closest ? e.target.closest('.tl-crop-rect') : null;
    if (hit.page.id !== state.pageId) setTarget(hit.page);
    const page = pageOf();
    const p = toVisual(page, hit.x, hit.y);
    if (handle && onRect) state.drag = { mode: 'resize', handle: handle.dataset.handle, start: { ...state.rect } };
    else if (onRect) state.drag = { mode: 'move', dx: p.x - state.rect.x, dy: p.y - state.rect.y, start: { ...state.rect } };
    else state.drag = { mode: 'new', ax: p.x, ay: p.y, start: { ...state.rect }, moved: false };
    if (layer) layer.root.classList.add('is-dragging');
  }

  function dragTo(hit) {
    const page = pageOf();
    const d = state.drag;
    if (!page || !d || hit.x == null) return;
    const size = fullSize(page);
    const vis = visibleRegion(page);
    const raw = toVisual(page, hit.x, hit.y);
    // the pointer cannot leave what is displayed
    const p = { x: util.clamp(raw.x, vis.x, vis.x + vis.w), y: util.clamp(raw.y, vis.y, vis.y + vis.h) };
    if (d.mode === 'move') {
      state.rect = { ...d.start, x: util.clamp(p.x - d.dx, 0, size.w - d.start.w), y: util.clamp(p.y - d.dy, 0, size.h - d.start.h) };
    } else if (d.mode === 'new') {
      if (!d.moved && Math.hypot(p.x - d.ax, p.y - d.ay) * ctx.viewer.scale < 4) return;
      d.moved = true;
      const x = Math.min(d.ax, p.x);
      const y = Math.min(d.ay, p.y);
      state.rect = { x, y, w: Math.max(1, Math.abs(p.x - d.ax)), h: Math.max(1, Math.abs(p.y - d.ay)) };
    } else {
      let { x, y, w, h } = d.start;
      let x2 = x + w;
      let y2 = y + h;
      if (d.handle.includes('w')) x = Math.min(p.x, x2 - MIN_CROP);
      if (d.handle.includes('e')) x2 = Math.max(p.x, x + MIN_CROP);
      if (d.handle.includes('n')) y = Math.min(p.y, y2 - MIN_CROP);
      if (d.handle.includes('s')) y2 = Math.max(p.y, y + MIN_CROP);
      state.rect = { x, y, w: x2 - x, h: y2 - y };
    }
    state.touched = true;
    paint();
  }

  function onPointerMove(e, hit) {
    if (state && state.drag && hit.dragging) dragTo(hit);
  }

  function onPointerUp(e, hit) {
    if (!state || !state.drag) return;
    const d = state.drag;
    if (hit && hit.x != null) dragTo(hit);
    state.drag = null;
    if (layer) layer.root.classList.remove('is-dragging');
    const page = pageOf();
    if (!page) return;
    if (d.mode === 'new' && (!d.moved || state.rect.w < MIN_CROP || state.rect.h < MIN_CROP)) {
      state.rect = d.start; // a click or a sliver: keep what was there
      if (d.moved) ui.toast(`Area too small — keep at least ${u.format(MIN_CROP)} ${u.label} per side.`, { type: 'info', timeout: 3500 });
    } else {
      state.rect = clampRect(page, state.rect);
    }
    paint();
  }

  ctx.tools.register({
    id: 'crop',
    title: 'Crop Pages',
    icon: 'crop',
    onActivate,
    onDeactivate,
    onPointerDown,
    onPointerMove,
    onPointerUp,
    onKeyDown: (e) => {
      if (!state) return false;
      if (e.key === 'Enter') {
        apply();
        return true;
      }
      const step = e.shiftKey ? 10 : 1;
      const delta = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[e.key];
      if (delta && !e.ctrlKey && !e.altKey) {
        const page = pageOf();
        const size = fullSize(page);
        state.rect = { ...state.rect, x: util.clamp(state.rect.x + delta[0], 0, size.w - state.rect.w), y: util.clamp(state.rect.y + delta[1], 0, size.h - state.rect.h) };
        state.touched = true;
        paint();
        return true;
      }
      return false;
    },
  });

  // ------------------------------------------------------------------ keeping in sync with the viewer / document
  const repaintSoon = () => {
    if (state) queueMicrotask(() => state && paint());
  };
  ctx.bus.on('pageview:mounted', repaintSoon);
  ctx.bus.on('pageview:layout', repaintSoon);
  ctx.bus.on('view:changed', (e) => {
    if (!state || state.drag) return;
    // until the user has drawn something the rectangle follows the page being read
    if (!state.touched && e && e.doc === state.doc) {
      const page = state.doc.pages[ctx.viewer.currentPageIndex];
      if (page && page.id !== state.pageId) setTarget(page);
    }
    repaintSoon();
  });
  ctx.bus.on('doc:changed', (e) => {
    if (!state || !e || e.doc !== state.doc || e.kind !== 'pages') return;
    const page = pageOf();
    if (!page) {
      ctx.tools.reset();
      return;
    }
    setTarget(page); // undo / redo / rotation while the tool is up: start again from the page as it is now
  });
  for (const evt of ['doc:activated', 'doc:closed', 'ui:view']) {
    ctx.bus.on(evt, () => {
      if (state && (ctx.ui.currentView !== 'viewer' || ctx.viewer.doc !== state.doc || state.doc.disposed)) ctx.tools.reset();
    });
  }

  function start() {
    if (ctx.tools.active === 'crop') {
      ctx.tools.reset();
      return false;
    }
    if (ui.currentView !== 'viewer') ui.showDocumentView();
    return ctx.tools.activate('crop');
  }

  function register() {
    const viewerDoc = () => (ui.currentView === 'viewer' && ctx.viewer.doc && !ctx.viewer.doc.disposed ? ctx.viewer.doc : null);
    ctx.commands.register({
      id: 'page.crop',
      title: 'Crop Pages',
      icon: 'crop',
      shortcut: 'C',
      menu: { path: 'Page', order: 130, label: '&Crop Pages…', separatorBefore: true },
      enabled: () => !!viewerDoc(),
      checked: () => ctx.tools.active === 'crop',
      run: () => start(),
    });
    ctx.commands.register({
      id: 'page.removeCrop',
      title: 'Remove Page Crop',
      icon: 'maximize',
      menu: { path: 'Page', order: 132 },
      enabled: () => !!common.activeDoc() && common.activeDoc().pages.some((p) => p.crop),
      run: () => {
        if (ctx.tools.active === 'crop') ctx.tools.reset();
        return remove();
      },
    });
    ui.toolsPanel.add({ command: 'page.crop', category: 'Organize', description: 'Trim page edges or keep part of a page', keywords: 'crop trim margin potong pangkas tepi', home: false, order: 300 });
  }

  return {
    register,
    start,
    apply,
    remove,
    setMargins,
    /** JSON-safe snapshot for tests: { active, pageIndex, rect, margins (pt), size } */
    state: () => {
      const page = pageOf();
      if (!state || !page) return { active: false };
      const size = fullSize(page);
      return { active: true, pageIndex: state.doc.indexOfPage(page.id), rect: { ...state.rect }, margins: marginsOf(page, state.rect), size, touched: state.touched };
    },
  };
}
