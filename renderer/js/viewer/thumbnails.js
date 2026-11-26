// "Halaman" side panel: virtualised page thumbnails.
//
//  * Only the cells near the panel's viewport exist in the DOM; images are rendered lazily, one at a time, through
//    viewer.background() so they never delay the pages being read. Rendered canvases are cached per document.
//  * Click = go to page; Ctrl/Shift+click = multi-select (viewer.pageSelection); drag = reorder (doc.movePages);
//    right-click = page menu; Del = delete (with confirmation); arrows / Home / End move the selection.

import { el, clamp, rafThrottle, debounce } from '../core/util.js';
import { isDocModel } from '../core/docmodel.js';
import { pageVisualSize } from '../core/geometry.js';

const THUMB_W = 124; // largest image box
const THUMB_H = 164;
const CELL_W = 144;
const CELL_H = THUMB_H + 36;
const PAD = 8;
const CACHE_LIMIT = 260;
const DRAG_THRESHOLD = 6;

export function createThumbnails(ctx, viewer) {
  let doc = null;
  let scroller = null;
  let grid = null;
  let indicator = null;
  let resizeObserver = null;
  let cols = 1;
  let rows = 0;
  let offsetX = 0;
  const cells = new Map(); // pageId → { el, frame, label, shown }
  const caches = new Map(); // docId → Map<pageId, { rev, sig, canvas }>
  const revs = new Map(); // pageId → number, bumped when the page content (objects / form values) changes
  const pending = new Set();
  let lastPageIndex = -1; // page index the panel last synchronised with
  let press = null; // pointer pressed on a cell (possible drag)
  let suppressClick = false;
  let autoScroll = 0;

  const ops = () => viewer.pageOps;
  const selection = () => viewer.pageSelection;
  const revOf = (page) => revs.get(page.id) || 0;
  const sigOf = (page) => `${page.rotation}|${page.crop ? [page.crop.x, page.crop.y, page.crop.w, page.crop.h].join(',') : ''}|${page.width}x${page.height}`;

  function frameSize(page) {
    const vis = pageVisualSize(page);
    let w = THUMB_W;
    let h = (THUMB_W * vis.h) / vis.w;
    if (h > THUMB_H) {
      h = THUMB_H;
      w = (THUMB_H * vis.w) / vis.h;
    }
    return { w: Math.max(8, Math.round(w)), h: Math.max(8, Math.round(h)) };
  }

  function cacheFor(target) {
    let cache = caches.get(target.id);
    if (!cache) {
      cache = new Map();
      caches.set(target.id, cache);
    }
    return cache;
  }

  // ------------------------------------------------------------------ images
  function showCanvas(cell, entry) {
    if (cell.shown === entry) return;
    cell.shown = entry;
    cell.frame.replaceChildren(entry.canvas);
    cell.el.classList.add('has-image');
  }

  function requestThumb(page) {
    const target = doc;
    const rev = revOf(page);
    const sig = sigOf(page);
    const key = `${page.id}|${rev}|${sig}`;
    if (pending.has(key)) return;
    pending.add(key);
    viewer
      .background(async () => {
        // Skip work that became pointless while waiting in the queue.
        if (target.disposed || doc !== target || !cells.has(page.id) || target.indexOfPage(page.id) < 0) return null;
        if (revOf(page) !== rev || sigOf(page) !== sig) return null;
        const size = frameSize(page);
        const vis = pageVisualSize(page);
        const scale = (size.w * Math.max(1, window.devicePixelRatio || 1)) / vis.w;
        return viewer.renderPageToCanvas(target, page.id, { scale, withObjects: true });
      })
      .then((canvas) => {
        pending.delete(key);
        if (!canvas || target.disposed) return;
        const cache = cacheFor(target);
        cache.delete(page.id);
        cache.set(page.id, { rev, sig, canvas });
        while (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value);
        const cell = doc === target ? cells.get(page.id) : null;
        if (cell && revOf(page) === rev && sigOf(page) === sig) showCanvas(cell, cache.get(page.id));
        else if (cell) ensureThumb(page, cell);
      })
      .catch((err) => {
        pending.delete(key);
        if (!target.disposed) console.warn('[thumbnail] failed to render:', err);
      });
  }

  function ensureThumb(page, cell) {
    const entry = cacheFor(doc).get(page.id);
    if (entry) {
      showCanvas(cell, entry); // possibly outdated: shown until the fresh one arrives
      if (entry.rev === revOf(page) && entry.sig === sigOf(page)) return;
    }
    requestThumb(page);
  }

  // ------------------------------------------------------------------ layout
  function cellPosition(index) {
    return { left: offsetX + (index % cols) * CELL_W, top: PAD + Math.floor(index / cols) * CELL_H };
  }

  function createCell(page) {
    const frame = el('div.bla-thumb-frame');
    const label = el('div.bla-thumb-label');
    const node = el('div.bla-thumb', { role: 'option', dataset: { pageId: page.id } }, el('div.bla-thumb-box', frame), label);
    grid.append(node);
    const cell = { el: node, frame, label, shown: null };
    cells.set(page.id, cell);
    return cell;
  }

  function paintCell(page, index, cell, selected) {
    const pos = cellPosition(index);
    const size = frameSize(page);
    const style = cell.el.style;
    style.left = `${pos.left}px`;
    style.top = `${pos.top}px`;
    cell.frame.style.width = `${size.w}px`;
    cell.frame.style.height = `${size.h}px`;
    cell.label.textContent = String(index + 1);
    const isSelected = selected.has(page.id);
    cell.el.classList.toggle('is-selected', isSelected);
    cell.el.classList.toggle('is-current', index === viewer.currentPageIndex);
    cell.el.setAttribute('aria-selected', String(isSelected));
    cell.el.setAttribute('aria-label', `Page ${index + 1}`);
  }

  function renderVisible() {
    if (!doc || !scroller || !scroller.clientHeight) return;
    const count = doc.pages.length;
    const top = scroller.scrollTop;
    const bottom = top + scroller.clientHeight;
    const firstRow = Math.max(0, Math.floor((top - PAD) / CELL_H) - 1);
    const lastRow = Math.min(rows - 1, Math.floor((bottom - PAD) / CELL_H) + 1);
    const from = firstRow * cols;
    const to = Math.min(count - 1, (lastRow + 1) * cols - 1);
    const selected = new Set(selection().get());
    const wanted = new Set();
    for (let i = from; i <= to; i++) {
      const page = doc.pages[i];
      wanted.add(page.id);
      const cell = cells.get(page.id) || createCell(page);
      paintCell(page, i, cell, selected);
      ensureThumb(page, cell);
    }
    for (const [id, cell] of cells) {
      if (wanted.has(id)) continue;
      cell.el.remove();
      cells.delete(id);
    }
  }

  function layout() {
    if (!doc || !scroller) return;
    const width = scroller.clientWidth;
    if (!width) return;
    cols = Math.max(1, Math.floor((width - 2 * PAD) / CELL_W));
    offsetX = Math.max(PAD, (width - cols * CELL_W) / 2);
    rows = Math.ceil(doc.pages.length / cols);
    grid.style.height = `${rows * CELL_H + 2 * PAD}px`;
    renderVisible();
  }

  function ensureVisible(index) {
    if (!scroller || !scroller.clientHeight || index < 0) return;
    const pos = cellPosition(index);
    if (pos.top - PAD < scroller.scrollTop) scroller.scrollTop = pos.top - PAD;
    else if (pos.top + CELL_H + PAD > scroller.scrollTop + scroller.clientHeight) scroller.scrollTop = pos.top + CELL_H + PAD - scroller.clientHeight;
  }

  // ------------------------------------------------------------------ selection
  function selectedOrCurrent() {
    const ids = selection().get();
    if (ids.length) return ids;
    const page = doc.pages[viewer.currentPageIndex];
    return page ? [page.id] : [];
  }

  function selectRange(fromId, toId) {
    const a = doc.indexOfPage(fromId);
    const b = doc.indexOfPage(toId);
    if (a < 0 || b < 0) return [toId];
    const ids = [];
    for (let i = Math.min(a, b); i <= Math.max(a, b); i++) ids.push(doc.pages[i].id);
    return ids;
  }

  function selectSingle(index, { jump = true } = {}) {
    const page = doc.pages[clamp(index, 0, doc.pages.length - 1)];
    if (!page) return;
    selection().set([page.id], { anchor: page.id });
    if (jump) viewer.scrollToPage(doc.indexOfPage(page.id));
    ensureVisible(doc.indexOfPage(page.id));
  }

  function onClick(e) {
    if (suppressClick) return;
    const node = e.target.closest('.bla-thumb');
    if (!node || !doc) return;
    const id = node.dataset.pageId;
    const index = doc.indexOfPage(id);
    if (index < 0) return;
    if (e.shiftKey) {
      const anchor = selection().anchor || (doc.pages[viewer.currentPageIndex] || {}).id || id;
      selection().set(selectRange(anchor, id), { anchor });
    } else if (e.ctrlKey || e.metaKey) {
      const ids = selection().get();
      const next = ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id];
      if (next.length) selection().set(next, { anchor: id });
    } else {
      selection().set([id], { anchor: id });
      viewer.scrollToPage(index);
    }
  }

  function onContextMenu(e) {
    e.preventDefault();
    const node = e.target.closest('.bla-thumb');
    if (!node || !doc) return;
    const id = node.dataset.pageId;
    if (!selection().get().includes(id)) selection().set([id], { anchor: id });
    const target = doc;
    const ids = selection().get();
    const many = ids.length > 1;
    const extract = ctx.commands.get('page.extract');
    ctx.ui.contextMenu(
      [
        { label: 'Rotate Clockwise', icon: 'rotate-cw', run: () => ops().rotate(target, ids, 90) },
        { label: 'Rotate Counterclockwise', icon: 'rotate-ccw', run: () => ops().rotate(target, ids, -90) },
        { separator: true },
        { label: 'Insert Blank Page Before', icon: 'file-plus', run: () => ops().insertBlank(target, ids[0], 'before') },
        { label: 'Insert Blank Page After', run: () => ops().insertBlank(target, ids[ids.length - 1], 'after') },
        { label: many ? `Duplicate ${ids.length} Pages` : 'Duplicate', icon: 'copy', run: () => ops().duplicate(target, ids) },
        ...(extract
          ? [{ label: many ? `Extract ${ids.length} Pages…` : 'Extract…', icon: 'extract', run: () => ctx.commands.run('page.extract', { pageIds: ids, source: 'ui' }).catch(() => {}) }]
          : []),
        { separator: true },
        { label: many ? `Delete ${ids.length} Pages` : 'Delete', icon: 'trash-2', shortcut: 'Del', danger: true, disabled: target.pages.length <= 1, run: () => ops().remove(target, ids) },
      ],
      e.clientX,
      e.clientY
    );
  }

  function onKeyDown(e) {
    if (!doc || e.altKey) return;
    const count = doc.pages.length;
    const ids = selectedOrCurrent();
    const lead = ids.length ? doc.indexOfPage(ids[ids.length - 1]) : viewer.currentPageIndex;
    let handled = true;
    const move = (index) => {
      const next = clamp(index, 0, count - 1);
      if (e.shiftKey) {
        const anchor = selection().anchor || ids[0];
        selection().set(selectRange(anchor, doc.pages[next].id), { anchor });
        ensureVisible(next);
      } else {
        selectSingle(next);
      }
    };
    if (e.key === 'Escape' && press && press.started) cancelDrag();
    else if (e.key === 'Delete') ops().remove(doc, ids);
    else if (e.key === 'ArrowDown') move(lead + cols);
    else if (e.key === 'ArrowUp') move(lead - cols);
    else if (e.key === 'ArrowRight') move(lead + 1);
    else if (e.key === 'ArrowLeft') move(lead - 1);
    else if (e.key === 'Home') move(0);
    else if (e.key === 'End') move(count - 1);
    else if (e.key === 'PageDown') move(lead + Math.max(1, Math.floor(scroller.clientHeight / CELL_H)) * cols);
    else if (e.key === 'PageUp') move(lead - Math.max(1, Math.floor(scroller.clientHeight / CELL_H)) * cols);
    else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') selection().set(doc.pages.map((p) => p.id));
    else if (e.key === 'Enter' || e.key === ' ') viewer.scrollToPage(doc.indexOfPage(ids[0]));
    else handled = false;
    if (handled) {
      e.preventDefault();
      e.stopPropagation();
    }
  }

  // ------------------------------------------------------------------ drag to reorder
  function gapAt(clientX, clientY) {
    const rect = grid.getBoundingClientRect();
    const count = doc.pages.length;
    const y = clientY - rect.top - PAD;
    if (cols === 1) return clamp(Math.round(y / CELL_H), 0, count);
    const row = clamp(Math.floor(y / CELL_H), 0, Math.max(0, rows - 1));
    const col = clamp(Math.round((clientX - rect.left - offsetX) / CELL_W), 0, cols);
    return clamp(row * cols + col, 0, count);
  }

  function paintIndicator(gap) {
    if (!indicator) return;
    const style = indicator.style;
    if (cols === 1) {
      indicator.className = 'bla-thumb-drop is-horizontal';
      style.left = `${offsetX + 10}px`;
      style.width = `${CELL_W - 20}px`;
      style.top = `${PAD + gap * CELL_H - 2}px`;
      style.height = '';
    } else {
      const count = doc.pages.length;
      const atRowEnd = gap > 0 && (gap % cols === 0 || gap === count) && gap !== 0;
      const index = atRowEnd ? gap - 1 : gap;
      const pos = cellPosition(index);
      indicator.className = 'bla-thumb-drop is-vertical';
      style.left = `${pos.left + (atRowEnd ? CELL_W : 0) - 2}px`;
      style.top = `${pos.top + 4}px`;
      style.height = `${THUMB_H + 8}px`;
      style.width = '';
    }
  }

  function stopAutoScroll() {
    if (autoScroll) clearInterval(autoScroll);
    autoScroll = 0;
  }

  function cancelDrag() {
    stopAutoScroll();
    if (press && press.started && scroller) {
      scroller.classList.remove('is-dragging');
      try {
        scroller.releasePointerCapture(press.pointerId);
      } catch {
        /* capture already released */
      }
    }
    if (indicator) indicator.remove();
    indicator = null;
    press = null;
  }

  function onPointerDown(e) {
    if (e.button !== 0 || !doc) return;
    const node = e.target.closest('.bla-thumb');
    if (!node) return;
    press = { id: node.dataset.pageId, x: e.clientX, y: e.clientY, pointerId: e.pointerId, started: false, gap: -1, lastX: e.clientX, lastY: e.clientY };
  }

  function onPointerMove(e) {
    if (!press || !doc) return;
    if (!press.started) {
      if (Math.hypot(e.clientX - press.x, e.clientY - press.y) < DRAG_THRESHOLD) return;
      if (doc.pages.length < 2) return;
      press.started = true;
      if (!selection().get().includes(press.id)) selection().set([press.id], { anchor: press.id });
      scroller.setPointerCapture(press.pointerId);
      scroller.classList.add('is-dragging');
      indicator = el('div.bla-thumb-drop');
      grid.append(indicator);
    }
    press.lastX = e.clientX;
    press.lastY = e.clientY;
    press.gap = gapAt(e.clientX, e.clientY);
    paintIndicator(press.gap);
    // Scroll while the pointer rests near the top / bottom edge.
    const box = scroller.getBoundingClientRect();
    const speed = e.clientY < box.top + 28 ? -14 : e.clientY > box.bottom - 28 ? 14 : 0;
    stopAutoScroll();
    if (speed) {
      autoScroll = setInterval(() => {
        if (!press || !press.started) return stopAutoScroll();
        scroller.scrollTop += speed;
        press.gap = gapAt(press.lastX, press.lastY);
        paintIndicator(press.gap);
        return undefined;
      }, 16);
    }
  }

  function onPointerUp() {
    if (!press) return;
    const { started, gap } = press;
    const target = doc;
    cancelDrag();
    if (!started || !target) return;
    // The click that follows this pointerup must not change the selection.
    suppressClick = true;
    setTimeout(() => {
      suppressClick = false;
    }, 0);
    if (gap < 0) return;
    const ids = selection().get();
    if (ids.length) target.movePages(ids, gap);
  }

  // ------------------------------------------------------------------ panel lifecycle
  function teardown() {
    cancelDrag();
    if (resizeObserver) resizeObserver.disconnect();
    resizeObserver = null;
    cells.clear();
    scroller = null;
    grid = null;
    doc = null;
  }

  function render(container, panelDoc) {
    teardown();
    if (!isDocModel(panelDoc)) {
      container.append(el('div.empty-state', ctx.ui.icon('layout-grid'), el('span', { text: 'Open a document to see its pages.' })));
      return;
    }
    doc = panelDoc;
    lastPageIndex = viewer.currentPageIndex;
    grid = el('div.bla-thumbs-grid');
    scroller = el('div.bla-thumbs', { tabindex: '0', role: 'listbox', 'aria-label': 'Page list', 'aria-multiselectable': 'true' }, grid);
    container.append(scroller);
    scroller.addEventListener('scroll', rafThrottle(renderVisible), { passive: true });
    scroller.addEventListener('click', onClick);
    scroller.addEventListener('contextmenu', onContextMenu);
    scroller.addEventListener('keydown', onKeyDown);
    scroller.addEventListener('pointerdown', onPointerDown);
    scroller.addEventListener('pointermove', onPointerMove);
    scroller.addEventListener('pointerup', onPointerUp);
    scroller.addEventListener('pointercancel', cancelDrag);
    resizeObserver = new ResizeObserver(() => layout());
    resizeObserver.observe(scroller);
    if (!selection().get().length) {
      const page = doc.pages[viewer.currentPageIndex];
      if (page) selection().set([page.id], { anchor: page.id });
    }
    layout();
    ensureVisible(viewer.currentPageIndex);
    renderVisible();
  }

  ctx.ui.sidebar.registerPanel({
    id: 'thumbnails',
    title: 'Pages',
    icon: 'layout-grid',
    order: 10,
    render,
    onHide: teardown,
  });

  // ------------------------------------------------------------------ events
  ctx.bus.on('view:changed', (e) => {
    if (!doc || !e || e.doc !== doc) return;
    if (e.pageIndex === lastPageIndex) return;
    lastPageIndex = e.pageIndex;
    // A single selection follows the page being read; a multi-selection is left alone.
    const page = doc.pages[e.pageIndex];
    if (page && selection().get().length <= 1) selection().set([page.id], { anchor: page.id });
    if (!press) ensureVisible(e.pageIndex);
    renderVisible();
  });
  ctx.bus.on('viewer:pageselection', (e) => {
    if (doc && e && e.doc === doc) renderVisible();
  });

  // Form edits arrive per keystroke: collect the affected pages and refresh their thumbnails once typing pauses.
  const formIds = new Set();
  const bumpForms = debounce(() => {
    for (const id of formIds) revs.set(id, (revs.get(id) || 0) + 1);
    formIds.clear();
    renderVisible();
  }, 500);

  ctx.bus.on('doc:changed', (e) => {
    if (!e || !e.doc) return;
    if (e.kind === 'objects') {
      for (const id of e.pageIds || []) revs.set(id, (revs.get(id) || 0) + 1);
    } else if (e.kind === 'form') {
      for (const id of e.pageIds || []) formIds.add(id);
      bumpForms();
      return;
    }
    if (e.doc !== doc) return;
    if (e.kind === 'pages') {
      lastPageIndex = -1;
      layout();
    } else if (e.kind === 'objects') {
      renderVisible();
    }
  });
  ctx.bus.on('doc:closed', (e) => {
    if (!e || !e.doc) return;
    const cache = caches.get(e.doc.id);
    if (cache) {
      for (const entry of cache.values()) {
        entry.canvas.width = 0;
        entry.canvas.height = 0;
      }
      caches.delete(e.doc.id);
    }
    if (Array.isArray(e.doc.pages)) for (const page of e.doc.pages) revs.delete(page.id);
  });

  return {
    /** Re-renders the visible thumbnails (e.g. after the object painter was registered). */
    refresh() {
      if (!doc) return;
      for (const page of doc.pages) revs.set(page.id, (revs.get(page.id) || 0) + 1);
      renderVisible();
    },
    get columns() {
      return cols;
    },
  };
}
