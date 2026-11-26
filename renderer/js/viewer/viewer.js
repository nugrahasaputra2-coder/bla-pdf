// ctx.viewer — continuous, virtualised page viewer (ARCHITECTURE.md §4.6, real API in §8 "F2").
//
// Layout is computed analytically (every page size is known from the DocModel), so scrolling through
// hundreds of pages never measures the DOM: each page is an absolutely positioned placeholder box, and only
// pages near the viewport get layers (canvas, text, annotations, object host). See pageview.js.
//
// Zoom: `viewer.zoom` 1 = 100 % (1 pt = 1/72 inch = 96/72 CSS px); `viewer.scale` = CSS px per pt.

import { el, clamp, rafThrottle } from '../core/util.js';
import { isDocModel } from '../core/docmodel.js';
import { pageVisualSize, pageToVisualMatrix, applyToPoint } from '../core/geometry.js';
import { PageView } from './pageview.js';
import { createLinks } from './linkservice.js';
import { createThumbnails } from './thumbnails.js';
import { createOutline } from './outline.js';
import { createSearch } from './search.js';
import { createViewerChrome } from './chrome.js';
import { registerViewerCommands } from './commands.js';

export const CSS_UNITS = 96 / 72;
export const MIN_ZOOM = 0.1;
export const MAX_ZOOM = 8;
export const ZOOM_STEPS = [0.1, 0.25, 0.33, 0.5, 0.67, 0.75, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5, 6, 8];
const FIT_MODES = new Set(['fit-width', 'fit-page']);

const PAD_TOP = 16; // space above the first / below the last page
const PAD_X = 20;
const GAP = 12;
const MOUNT_AHEAD = 1; // pages beyond the visible range that get layers (pre-render)
const KEEP_AHEAD = 3; // pages beyond the visible range that keep their layers
const CANVAS_BUDGET = 64 * 1024 * 1024; // total canvas pixels kept alive; invisible pages are evicted first
const ZOOM_SETTLE_MS = 140;

export function createViewer(ctx) {
  // ------------------------------------------------------------------ state
  let doc = null;
  let zoom = 1;
  let zoomMode = 'fit-width';
  let scale = CSS_UNITS;
  const views = new Map(); // pageId → PageView
  const mounted = new Set();
  let order = []; // PageView[] in document order
  let tops = [];
  let maxWidth = 0;
  let bottoms = []; // bottom edge of the row each page sits in (monotonic, also in two-page layout)
  let layoutMode = 'single'; // 'single' | 'double' (two pages side by side)
  let firstVisible = 0;
  let lastVisible = -1;
  let currentIndex = 0;
  let forced = null; // { index, scrollTop } set by scrollToPage until the user scrolls
  let pumping = false;
  let holdUntil = 0;
  let zoomTimer = null;
  let lastEmitted = '';
  let pendingRestore = null; // view state to apply once the scroll element has a size
  let objectPainter = null;
  let idleWaiters = [];
  let backgroundChain = Promise.resolve();

  // ------------------------------------------------------------------ DOM (built once, attached by the view)
  const pagesEl = el('div.bla-pages');
  const scrollEl = el('div.bla-viewer-scroll', { tabindex: '0', 'aria-label': 'Document pages' }, pagesEl);
  const emptyEl = el('div.view-placeholder.bla-viewer-empty');
  const root = el('div.bla-viewer.is-empty', scrollEl, emptyEl);

  const viewer = {
    ctx,
    element: root,
    scrollElement: scrollEl,
    get doc() {
      return doc;
    },
    get zoom() {
      return zoom;
    },
    get zoomMode() {
      return zoomMode;
    },
    get scale() {
      return scale;
    },
    get currentPageIndex() {
      return currentIndex;
    },
    get pageCount() {
      return order.length;
    },
    getPageView: (pageId) => views.get(pageId) || null,
    pageViewFromPoint,
    /** PageViews that currently have layers (near the viewport). */
    mountedPageViews: () => [...mounted],
    /** PageViews intersecting the viewport, top to bottom. */
    visiblePageViews: () => order.slice(firstVisible, lastVisible + 1),
    scrollToPage,
    scrollToObject,
    setZoom,
    /** 'single' | 'double' (two pages side by side) */
    get layout() {
      return layoutMode;
    },
    setLayout,
    zoomIn: (opts) => stepZoom(1, opts),
    zoomOut: (opts) => stepZoom(-1, opts),
    getSelectedText,
    textItemsAt,
    renderPageToCanvas,
    /**
     * The object layer registers how objects are drawn onto a 2D canvas (thumbnails, image export, print):
     * painter(ctx2d, { doc, page, scale }) — the context is already transformed to page space (pt, y down).
     */
    setObjectPainter(fn) {
      objectPainter = typeof fn === 'function' ? fn : null;
    },
    linkServiceFor: (source) => links.serviceFor(source),
    goToDestination: (source, dest) => links.goToDestination(source, dest),
    /** Pages an action like rotate/delete applies to: the multi-selection of the thumbnail panel, else the current page. */
    targetPageIds,
    pageSelection: null, // filled below
    isIdle,
    whenIdle,
    /** Runs a low-priority render job (thumbnails) one at a time, never while visible pages are waiting. */
    background,
    update: () => updateVisible(),
    init,
    CSS_UNITS,
    MIN_ZOOM,
    MAX_ZOOM,
    ZOOM_STEPS,
  };

  const links = createLinks(ctx, viewer);
  /** Destination resolving & external links (see linkservice.js). */
  viewer.links = links;

  // ------------------------------------------------------------------ page selection (shared with thumbnails)
  viewer.pageSelection = {
    get() {
      if (!doc) return [];
      const ids = doc.viewState.pageSelection || [];
      return ids.filter((id) => doc.indexOfPage(id) >= 0);
    },
    set(ids, opts = {}) {
      if (!doc) return;
      const next = [...new Set(ids)].filter((id) => doc.indexOfPage(id) >= 0);
      next.sort((a, b) => doc.indexOfPage(a) - doc.indexOfPage(b));
      const prev = doc.viewState.pageSelection || [];
      if (opts.anchor !== undefined) doc.viewState.pageSelectionAnchor = opts.anchor;
      if (prev.length === next.length && prev.every((id, i) => id === next[i])) return;
      doc.viewState.pageSelection = next;
      ctx.bus.emit('viewer:pageselection', { doc, ids: next });
      ctx.commands.refresh();
    },
    get anchor() {
      return doc ? doc.viewState.pageSelectionAnchor || null : null;
    },
  };

  function targetPageIds() {
    if (!doc || !order.length) return [];
    const selected = viewer.pageSelection.get();
    const panelVisible = ctx.ui.sidebar.active === 'thumbnails' && !ctx.ui.sidebar.collapsed;
    if (panelVisible && selected.length > 1) return selected;
    const current = order[clamp(currentIndex, 0, order.length - 1)];
    return current ? [current.pageId] : [];
  }

  // ------------------------------------------------------------------ layout
  const hasSize = () => scrollEl.clientWidth > 0 && scrollEl.clientHeight > 0;
  const contentWidth = () => Math.max(scrollEl.clientWidth, maxWidth + 2 * PAD_X);
  const pageLeft = (view) => contentWidth() / 2 + view.offsetX;

  function place(view, index, top, offsetX, rowBottom) {
    tops[index] = top;
    bottoms[index] = rowBottom;
    if (view.top !== top) {
      view.top = top;
      view.el.style.top = `${top}px`;
    }
    if (view.offsetX !== offsetX) {
      view.offsetX = offsetX;
      view.el.style.marginLeft = `${offsetX}px`; // pages hang off the centre line (left: 50%)
    }
  }

  function relayout() {
    if (!doc) return;
    order = doc.pages.map((p) => views.get(p.id));
    tops = new Array(order.length);
    bottoms = new Array(order.length);
    const double = layoutMode === 'double';
    let y = PAD_TOP;
    maxWidth = 0;
    for (let i = 0; i < order.length; ) {
      const a = order[i];
      const b = double && i + 1 < order.length ? order[i + 1] : null;
      a.applyLayout(scale);
      if (b) b.applyLayout(scale);
      const rowHeight = Math.max(a.height, b ? b.height : 0);
      if (b) {
        // the pair meets at the centre line; the content must be wide enough for the wider half on both sides
        place(a, i, y, -(a.width + GAP / 2), y + rowHeight);
        place(b, i + 1, y, GAP / 2, y + rowHeight);
        maxWidth = Math.max(maxWidth, 2 * Math.max(a.width, b.width) + GAP);
      } else {
        place(a, i, y, -a.width / 2, y + rowHeight);
        maxWidth = Math.max(maxWidth, a.width);
      }
      y += rowHeight + GAP;
      i += b ? 2 : 1;
    }
    pagesEl.style.height = `${y - GAP + PAD_TOP}px`;
    pagesEl.style.minWidth = `${maxWidth + 2 * PAD_X}px`;
  }

  /** Makes the set of PageViews (and their DOM order) match doc.pages. Existing views keep their layers. */
  function reconcile() {
    const alive = new Set();
    for (const page of doc.pages) {
      alive.add(page.id);
      if (!views.has(page.id)) {
        const view = new PageView(viewer, page);
        views.set(page.id, view);
      }
    }
    for (const [id, view] of views) {
      if (alive.has(id)) continue;
      view.unmount();
      mounted.delete(view);
      view.el.remove();
      views.delete(id);
    }
    let previous = null;
    for (const page of doc.pages) {
      const node = views.get(page.id).el;
      const expected = previous ? previous.nextSibling : pagesEl.firstChild;
      if (node !== expected) pagesEl.insertBefore(node, expected);
      previous = node;
    }
    relayout();
  }

  function clearViews() {
    for (const view of views.values()) view.unmount();
    views.clear();
    mounted.clear();
    order = [];
    tops = [];
    bottoms = [];
    maxWidth = 0;
    firstVisible = 0;
    lastVisible = -1;
    pagesEl.replaceChildren();
    pagesEl.style.height = '0px';
    pagesEl.style.minWidth = '0px';
  }

  /** Index of the first page whose bottom edge is at or below content offset `y`. */
  function indexAt(y) {
    let lo = 0;
    let hi = order.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (bottoms[mid] < y) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  function computeCurrent(top, bottom) {
    if (forced) {
      if (Math.abs(scrollEl.scrollTop - forced.scrollTop) < 2 && forced.index >= firstVisible && forced.index <= lastVisible) return forced.index;
      forced = null;
    }
    let best = firstVisible;
    let bestVisible = -1;
    for (let i = firstVisible; i <= lastVisible; i++) {
      const t = tops[i];
      const h = order[i].height;
      const visible = Math.max(0, Math.min(t + h, bottom) - Math.max(t, top));
      if (visible >= h * 0.5) return i;
      if (visible > bestVisible) {
        best = i;
        bestVisible = visible;
      }
    }
    return best;
  }

  /** Recomputes which pages are visible, mounts / unmounts layers, and schedules rendering. */
  function updateVisible() {
    if (!doc || !order.length || !hasSize()) return;
    const top = scrollEl.scrollTop;
    const bottom = top + scrollEl.clientHeight;
    const first = indexAt(top);
    let last = first;
    while (last + 1 < order.length && tops[last + 1] < bottom) last += 1;
    firstVisible = first;
    lastVisible = last;

    const mountFrom = Math.max(0, first - MOUNT_AHEAD);
    const mountTo = Math.min(order.length - 1, last + MOUNT_AHEAD);
    for (let i = mountFrom; i <= mountTo; i++) {
      const view = order[i];
      if (!view.mounted) {
        view.mount();
        mounted.add(view);
      }
    }
    const keepFrom = first - KEEP_AHEAD;
    const keepTo = last + KEEP_AHEAD;
    let pixels = 0;
    for (const view of mounted) {
      const i = view.pageIndex;
      if (i < keepFrom || i > keepTo) {
        view.unmount();
        mounted.delete(view);
      } else {
        pixels += view.canvasPixels;
      }
    }
    if (pixels > CANVAS_BUDGET) {
      // Evict the farthest invisible pages until the budget holds again.
      const candidates = [...mounted]
        .filter((v) => v.pageIndex < first || v.pageIndex > last)
        .sort((a, b) => Math.abs(b.pageIndex - currentIndex) - Math.abs(a.pageIndex - currentIndex));
      for (const view of candidates) {
        if (pixels <= CANVAS_BUDGET) break;
        pixels -= view.canvasPixels;
        view.unmount();
        mounted.delete(view);
      }
    }

    currentIndex = computeCurrent(top, bottom);
    pump();
    scheduleDetails();
    emitViewChanged();
  }

  /** Re-renders the visible area of high-zoom pages sharply (PageView.scheduleDetail) once motion stops. */
  function scheduleDetails() {
    if (firstVisible < 0 || !order.length) return;
    const r = scrollEl.getBoundingClientRect();
    const clip = { left: r.left, top: r.top, right: r.left + scrollEl.clientWidth, bottom: r.top + scrollEl.clientHeight };
    for (let i = firstVisible; i <= lastVisible && i < order.length; i++) order[i].scheduleDetail(clip);
  }

  const onScroll = rafThrottle(updateVisible);

  function emitViewChanged(force) {
    const key = `${doc ? doc.id : ''}|${currentIndex}|${zoom.toFixed(4)}|${zoomMode}|${order.length}|${layoutMode}`;
    if (!force && key === lastEmitted) return;
    lastEmitted = key;
    ctx.bus.emit('view:changed', { doc, pageIndex: currentIndex, zoom, zoomMode, pageCount: order.length, layout: layoutMode });
    ctx.commands.refresh();
  }

  // ------------------------------------------------------------------ rendering queue
  function pickNext(skip) {
    if (performance.now() < holdUntil) return null;
    const center = scrollEl.scrollTop + scrollEl.clientHeight / 2;
    let best = null;
    let bestScore = Infinity;
    for (const view of mounted) {
      if (skip.has(view) || !view.needsRender()) continue;
      const i = view.pageIndex;
      if (i < 0) continue;
      const visible = i >= firstVisible && i <= lastVisible;
      const score = (visible ? 0 : 1e9) + Math.abs(tops[i] + view.height / 2 - center);
      if (score < bestScore) {
        best = view;
        bestScore = score;
      }
    }
    return best;
  }

  async function pump() {
    if (pumping) return;
    pumping = true;
    const skip = new Set();
    try {
      for (;;) {
        const view = pickNext(skip);
        if (!view) break;
        const result = await view.renderCanvas();
        if (result !== 'done') skip.add(view);
      }
    } finally {
      pumping = false;
      scheduleDetails();
      if (isIdle()) flushIdle();
    }
  }

  function holdRenders() {
    for (const view of mounted) view.cancelRender();
    holdUntil = performance.now() + ZOOM_SETTLE_MS;
    clearTimeout(zoomTimer);
    zoomTimer = setTimeout(() => {
      zoomTimer = null;
      pump().then(() => {
        if (isIdle()) flushIdle();
      });
    }, ZOOM_SETTLE_MS + 4);
  }

  /** True when every mounted page shows a canvas rendered for the current zoom (and text layers are ready). */
  function isIdle() {
    if (pumping || zoomTimer) return false;
    for (const view of mounted) {
      if (view.renderState === 'rendering' || view.needsRender() || view.textState === 'rendering' || view.annotationState === 'loading') return false;
    }
    return true;
  }

  function flushIdle() {
    const waiters = idleWaiters;
    idleWaiters = [];
    for (const resolve of waiters) resolve();
  }

  function whenIdle() {
    if (isIdle()) return Promise.resolve();
    return new Promise((resolve) => {
      idleWaiters.push(resolve);
      const poll = () => {
        if (isIdle()) flushIdle();
        else if (idleWaiters.includes(resolve)) setTimeout(poll, 50);
      };
      setTimeout(poll, 50);
    });
  }

  function background(task) {
    const run = async () => {
      if (pumping || zoomTimer) await whenIdle();
      return task();
    };
    const result = backgroundChain.then(run, run);
    backgroundChain = result.catch(() => {});
    return result;
  }

  // ------------------------------------------------------------------ scroll helpers
  function setScroll(top, left) {
    if (typeof top === 'number') scrollEl.scrollTop = Math.max(0, top);
    if (typeof left === 'number') scrollEl.scrollLeft = Math.max(0, left);
  }

  function captureViewState() {
    if (!doc || !order.length) return null;
    if (!hasSize()) return pendingRestore || doc.viewState.viewer || null;
    const top = scrollEl.scrollTop;
    const i = indexAt(top + 1);
    const view = order[i];
    const maxLeft = scrollEl.scrollWidth - scrollEl.clientWidth;
    return {
      zoom,
      zoomMode,
      pageId: view.pageId,
      pageIndex: i,
      frac: (top - tops[i]) / view.height,
      leftFrac: maxLeft > 0 ? scrollEl.scrollLeft / maxLeft : 0.5,
    };
  }

  function applyViewState(state) {
    if (!doc || !order.length) return;
    if (FIT_MODES.has(zoomMode)) {
      currentIndex = state ? clamp(resolveIndex(state), 0, order.length - 1) : 0;
      const fit = computeFit(zoomMode);
      if (Math.abs(fit - zoom) > 1e-4) {
        zoom = fit;
        scale = zoom * CSS_UNITS;
        relayout();
      }
    }
    if (state) {
      const i = clamp(resolveIndex(state), 0, order.length - 1);
      const maxLeft = scrollEl.scrollWidth - scrollEl.clientWidth;
      setScroll(tops[i] + (state.frac || 0) * order[i].height, maxLeft > 0 ? (state.leftFrac ?? 0.5) * maxLeft : 0);
    } else {
      setScroll(0, Math.max(0, (scrollEl.scrollWidth - scrollEl.clientWidth) / 2));
    }
    forced = null;
    updateVisible();
    emitViewChanged(true);
  }

  function resolveIndex(state) {
    const byId = state.pageId ? doc.indexOfPage(state.pageId) : -1;
    return byId >= 0 ? byId : state.pageIndex || 0;
  }

  // ------------------------------------------------------------------ document binding
  function defaultZoom() {
    const saved = ctx.settings.get('viewer.zoom', 'fit-width');
    if (FIT_MODES.has(saved) || saved === 'actual') return { zoomMode: saved, zoom: 1 };
    if (typeof saved === 'number' && saved > 0) return { zoomMode: 'custom', zoom: clamp(saved, MIN_ZOOM, MAX_ZOOM) };
    return { zoomMode: 'fit-width', zoom: 1 };
  }

  function setDoc(next) {
    const target = isDocModel(next) && !next.disposed ? next : null;
    if (target === doc) return;
    if (doc && !doc.disposed) doc.viewState.viewer = captureViewState();
    clearViews();
    clearTimeout(zoomTimer);
    zoomTimer = null;
    holdUntil = 0;
    forced = null;
    pendingRestore = null;
    doc = target;
    root.classList.toggle('is-empty', !doc);
    const selection = window.getSelection();
    if (selection && selection.rangeCount) selection.removeAllRanges();
    if (!doc) {
      currentIndex = 0;
      emitViewChanged(true);
      return;
    }
    const saved = doc.viewState.viewer || null;
    const initial = saved || defaultZoom();
    zoomMode = initial.zoomMode;
    zoom = clamp(initial.zoom || 1, MIN_ZOOM, MAX_ZOOM);
    scale = zoom * CSS_UNITS;
    currentIndex = saved ? clamp(resolveIndex(saved), 0, doc.pages.length - 1) : 0;
    reconcile();
    if (hasSize()) applyViewState(saved);
    else {
      pendingRestore = saved || { pageIndex: 0, frac: 0 };
      emitViewChanged(true);
    }
  }

  function onPagesChanged() {
    if (!doc) return;
    if (!hasSize()) {
      reconcile();
      currentIndex = clamp(currentIndex, 0, order.length - 1);
      emitViewChanged(true);
      return;
    }
    // Keep the page being read where it is on screen (it also stays the current page).
    const top = scrollEl.scrollTop;
    const anchorIndex = clamp(currentIndex, 0, Math.max(0, order.length - 1));
    const anchorView = order[anchorIndex] || null;
    const anchor = anchorView ? { view: anchorView, index: anchorIndex, delta: top - tops[anchorIndex], w: anchorView.width, h: anchorView.height } : null;
    const zoomBefore = zoom;
    reconcile();
    if (FIT_MODES.has(zoomMode)) {
      const stillThere = anchor ? anchor.view.pageIndex : -1;
      currentIndex = clamp(stillThere >= 0 ? stillThere : currentIndex, 0, order.length - 1);
      const fit = computeFit(zoomMode);
      if (Math.abs(fit - zoom) > 1e-4) {
        zoom = fit;
        scale = zoom * CSS_UNITS;
        relayout();
        holdRenders();
      }
    }
    forced = null;
    if (anchor) {
      let index = anchor.view.pageIndex;
      let delta = anchor.delta;
      if (index < 0) {
        // The page is gone: show whatever took its place from the top.
        index = clamp(anchor.index, 0, order.length - 1);
        delta = -PAD_TOP;
      } else if (anchor.view.width !== anchor.w || anchor.view.height !== anchor.h || zoom !== zoomBefore) {
        // The page changed shape (rotated / cropped) or the fit zoom changed: show it from its top edge,
        // unless its top edge was already on screen.
        delta = delta > 0 || FIT_MODES.has(zoomMode) ? -PAD_TOP : delta;
      }
      setScroll(tops[index] + delta);
      forced = { index, scrollTop: scrollEl.scrollTop };
    }
    updateVisible();
    emitViewChanged(true);
  }

  // ------------------------------------------------------------------ navigation
  /**
   * Scrolls to a page. Without a point the page top is aligned to the top of the viewport.
   * opts: { x, y } page-space point to reveal · align: 'top' (default) | 'center' · ifNeeded: do not move when
   * the point is already comfortably visible.
   */
  function scrollToPage(index, opts = {}) {
    if (!doc || !order.length) return;
    const i = clamp(Math.round(Number(index) || 0), 0, order.length - 1);
    if (!hasSize()) {
      pendingRestore = { ...(pendingRestore || {}), pageId: order[i].pageId, pageIndex: i, frac: 0 };
      currentIndex = i;
      emitViewChanged();
      return;
    }
    const view = order[i];
    let top = tops[i] - PAD_TOP;
    let left = null;
    if (typeof opts.x === 'number' || typeof opts.y === 'number') {
      const p = applyToPoint(pageToVisualMatrix(view.page, scale), opts.x || 0, opts.y || 0);
      const py = tops[i] + p.y;
      const px = pageLeft(view) + p.x;
      const viewTop = scrollEl.scrollTop;
      const viewH = scrollEl.clientHeight;
      if (opts.ifNeeded && py >= viewTop + 48 && py <= viewTop + viewH - 96) top = viewTop;
      else top = opts.align === 'center' ? py - viewH / 2 : py - PAD_TOP;
      const viewLeft = scrollEl.scrollLeft;
      if (px < viewLeft + 24 || px > viewLeft + scrollEl.clientWidth - 24) left = px - scrollEl.clientWidth / 2;
    }
    setScroll(top, left);
    forced = { index: i, scrollTop: scrollEl.scrollTop };
    updateVisible();
  }

  function scrollToObject(id) {
    if (!doc) return false;
    const found = doc.findObject(id);
    if (!found) return false;
    const obj = found.obj;
    const x = typeof obj.x === 'number' ? obj.x + (obj.w || 0) / 2 : 0;
    const y = typeof obj.y === 'number' ? obj.y + (obj.h || 0) / 2 : 0;
    scrollToPage(doc.indexOfPage(found.page.id), { x, y, align: 'center', ifNeeded: true });
    return true;
  }

  function pageViewFromPoint(clientX, clientY) {
    if (!doc || lastVisible < firstVisible) return null;
    for (let i = Math.max(0, firstVisible - 1); i <= Math.min(order.length - 1, lastVisible + 1); i++) {
      const rect = order[i].el.getBoundingClientRect();
      if (clientX >= rect.left && clientX <= rect.right && clientY >= rect.top && clientY <= rect.bottom) return order[i];
    }
    return null;
  }

  // ------------------------------------------------------------------ zoom
  function computeFit(mode) {
    if (!order.length || !hasSize()) return zoom;
    const index = clamp(currentIndex, 0, order.length - 1);
    const vis = pageVisualSize(order[index].page);
    let widthPt = vis.w;
    let heightPt = vis.h;
    let fixedPx = 2 * PAD_X;
    if (layoutMode === 'double') {
      // fit the whole row: both halves are as wide as the wider page of the pair
      const partner = order[index % 2 === 0 ? index + 1 : index - 1];
      const other = partner ? pageVisualSize(partner.page) : vis;
      widthPt = 2 * Math.max(vis.w, other.w);
      heightPt = Math.max(vis.h, other.h);
      fixedPx += GAP;
    }
    const byWidth = (scrollEl.clientWidth - fixedPx) / (widthPt * CSS_UNITS);
    if (mode === 'fit-width') return clamp(byWidth, MIN_ZOOM, MAX_ZOOM);
    const byHeight = (scrollEl.clientHeight - 2 * PAD_TOP) / (heightPt * CSS_UNITS);
    return clamp(Math.min(byWidth, byHeight), MIN_ZOOM, MAX_ZOOM);
  }

  /** 'single' (one page per row) or 'double' (two pages side by side). Remembered as a user preference. */
  function setLayout(mode) {
    const next = mode === 'double' ? 'double' : 'single';
    if (next === layoutMode) return;
    layoutMode = next;
    ctx.settings.set('viewer.layout', layoutMode);
    if (doc && order.length) {
      const keep = currentIndex;
      relayout();
      if (hasSize()) {
        if (FIT_MODES.has(zoomMode)) {
          const fit = computeFit(zoomMode);
          if (Math.abs(fit - zoom) > 1e-4) {
            zoom = fit;
            scale = zoom * CSS_UNITS;
            relayout();
            holdRenders();
          }
        }
        scrollToPage(keep);
        updateVisible();
      }
    }
    emitViewChanged(true);
  }

  function applyZoom(nextZoom, mode, point) {
    const target = clamp(Math.round(nextZoom * 10000) / 10000, MIN_ZOOM, MAX_ZOOM);
    zoomMode = mode;
    if (!doc || Math.abs(target - zoom) < 1e-4) {
      emitViewChanged();
      return;
    }
    let anchor = null;
    if (hasSize() && order.length) {
      const rect = scrollEl.getBoundingClientRect();
      const offX = point ? point.clientX - rect.left : scrollEl.clientWidth / 2;
      const offY = point ? point.clientY - rect.top : 0;
      const cy = scrollEl.scrollTop + offY;
      const i = indexAt(cy);
      const view = order[i];
      anchor = {
        view,
        u: (scrollEl.scrollLeft + offX - pageLeft(view)) / scale,
        v: (cy - tops[i]) / scale,
        offX,
        offY,
        atTop: !point && scrollEl.scrollTop <= PAD_TOP,
      };
    }
    zoom = target;
    scale = zoom * CSS_UNITS;
    relayout();
    if (anchor) {
      const i = anchor.view.pageIndex;
      if (i >= 0) setScroll(anchor.atTop ? 0 : tops[i] + anchor.v * scale - anchor.offY, pageLeft(anchor.view) + anchor.u * scale - anchor.offX);
    }
    forced = null;
    holdRenders();
    updateVisible();
    emitViewChanged();
  }

  /**
   * setZoom(0.5 … 8 | 'fit-width' | 'fit-page' | 'actual', { clientX, clientY }?) — the optional point stays
   * fixed on screen (zoom around the cursor); without it the top edge of the viewport stays in place.
   */
  function setZoom(value, opts = {}) {
    const point = typeof opts.clientX === 'number' && typeof opts.clientY === 'number' ? opts : null;
    if (FIT_MODES.has(value)) {
      const keep = currentIndex;
      applyZoom(computeFit(value), value, null);
      if (value === 'fit-page') scrollToPage(keep);
    } else if (value === 'actual') {
      applyZoom(1, 'actual', point);
    } else if (typeof value === 'number' && value > 0) {
      applyZoom(value, 'custom', point);
    } else {
      return;
    }
    if (opts.remember !== false) ctx.settings.set('viewer.zoom', zoomMode === 'custom' ? zoom : zoomMode);
  }

  function stepZoom(direction, opts) {
    const eps = 1e-3;
    let target;
    if (direction > 0) target = ZOOM_STEPS.find((s) => s > zoom + eps) || MAX_ZOOM;
    else target = [...ZOOM_STEPS].reverse().find((s) => s < zoom - eps) || MIN_ZOOM;
    setZoom(target, opts);
  }

  function refit() {
    if (!doc || !FIT_MODES.has(zoomMode) || !hasSize()) return;
    const fit = computeFit(zoomMode);
    if (Math.abs(fit - zoom) > 1e-4) applyZoom(fit, zoomMode, null);
  }

  // ------------------------------------------------------------------ text
  /** Merges per-glyph-run rectangles into one quad per line (page space). */
  function mergeLineRects(rects) {
    // 1. group rectangles that share a text line (vertical overlap of at least half the smaller height)
    const lines = [];
    const sorted = rects.filter((r) => r.w > 0.2 && r.h > 0.2).sort((a, b) => a.y + a.h / 2 - (b.y + b.h / 2) || a.x - b.x);
    for (const r of sorted) {
      const line = lines.find((l) => Math.min(l.y + l.h, r.y + r.h) - Math.max(l.y, r.y) > Math.min(l.h, r.h) * 0.5);
      if (!line) {
        lines.push({ y: r.y, h: r.h, items: [r] });
        continue;
      }
      const bottom = Math.max(line.y + line.h, r.y + r.h);
      line.y = Math.min(line.y, r.y);
      line.h = bottom - line.y;
      line.items.push(r);
    }
    // 2. inside a line, join neighbours unless a wide gap separates them (columns stay separate quads)
    const quads = [];
    for (const line of lines) {
      line.items.sort((a, b) => a.x - b.x);
      let current = null;
      for (const r of line.items) {
        if (current && r.x <= current.x + current.w + Math.max(current.h, r.h) * 0.9) {
          const right = Math.max(current.x + current.w, r.x + r.w);
          const bottom = Math.max(current.y + current.h, r.y + r.h);
          current.y = Math.min(current.y, r.y);
          current.w = right - current.x;
          current.h = bottom - current.y;
        } else {
          current = { x: r.x, y: r.y, w: r.w, h: r.h };
          quads.push(current);
        }
      }
    }
    return quads;
  }

  /** Current text selection → { text, quadsByPage: Map<pageId, [{x,y,w,h}]> } (one quad per line, page space). */
  function getSelectedText() {
    const result = { text: '', quadsByPage: new Map() };
    const selection = window.getSelection();
    if (!doc || !selection || selection.isCollapsed || !selection.rangeCount) return result;
    for (let n = 0; n < selection.rangeCount; n++) {
      const range = selection.getRangeAt(n);
      for (const view of mounted) {
        const layer = view.textLayerEl;
        if (!layer || !range.intersectsNode(layer)) continue;
        const rects = [];
        const walker = document.createTreeWalker(layer, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          if (!range.intersectsNode(node)) continue;
          const part = document.createRange();
          part.setStart(node, node === range.startContainer ? range.startOffset : 0);
          part.setEnd(node, node === range.endContainer ? range.endOffset : node.length);
          if (part.collapsed) continue;
          for (const cr of part.getClientRects()) {
            if (cr.width > 0.5 && cr.height > 0.5) rects.push(view.clientRectToPage(cr));
          }
        }
        if (!rects.length) continue;
        const previous = result.quadsByPage.get(view.pageId) || [];
        result.quadsByPage.set(view.pageId, mergeLineRects([...previous, ...rects]));
      }
    }
    if (result.quadsByPage.size) result.text = selection.toString();
    return result;
  }

  /**
   * Text runs of a page with their boxes in page space (async: needs the page's text content).
   * → [{ str, x, y, w, h, fontSize, fontName, fontFamily, angle, hasEOL, index }]
   */
  async function textItemsAt(pageId, targetDoc = doc) {
    const page = targetDoc ? targetDoc.pageById(pageId) : null;
    const source = page ? targetDoc.sourceOf(page) : null;
    if (!source) return [];
    const [pdfPage, content] = await Promise.all([source.getPage(page.sourceIndex), source.textContent(page.sourceIndex)]);
    const viewport = pdfPage.getViewport({ scale: 1 });
    const out = [];
    content.items.forEach((item, index) => {
      if (typeof item.str !== 'string' || !item.str) return;
      const t = item.transform;
      const fontHeight = Math.hypot(t[2], t[3]) || item.height || 0;
      const dirLen = Math.hypot(t[0], t[1]) || 1;
      const dx = t[0] / dirLen;
      const dy = t[1] / dirLen;
      const upLen = Math.hypot(t[2], t[3]) || 1;
      const ux = t[2] / upLen;
      const uy = t[3] / upLen;
      const height = item.height || fontHeight;
      const descent = height * 0.22;
      // Corners of the run in PDF user space: baseline start, shifted down by the descent, then width × height.
      const bx = t[4] - ux * descent;
      const by = t[5] - uy * descent;
      const corners = [
        [bx, by],
        [bx + dx * item.width, by + dy * item.width],
        [bx + ux * height, by + uy * height],
        [bx + dx * item.width + ux * height, by + dy * item.width + uy * height],
      ].map(([x, y]) => viewport.convertToViewportPoint(x, y));
      const xs = corners.map((c) => c[0]);
      const ys = corners.map((c) => c[1]);
      const style = content.styles ? content.styles[item.fontName] : null;
      const [ax, ay] = viewport.convertToViewportPoint(t[4], t[5]);
      const [bx2, by2] = viewport.convertToViewportPoint(t[4] + dx, t[5] + dy);
      out.push({
        str: item.str,
        x: Math.min(...xs),
        y: Math.min(...ys),
        w: Math.max(...xs) - Math.min(...xs),
        h: Math.max(...ys) - Math.min(...ys),
        fontSize: fontHeight,
        fontName: item.fontName,
        fontFamily: style ? style.fontFamily : '',
        angle: Math.round((Math.atan2(by2 - ay, bx2 - ax) * 180) / Math.PI),
        hasEOL: !!item.hasEOL,
        index,
      });
    });
    return out;
  }

  // ------------------------------------------------------------------ off-screen rendering
  /**
   * Renders a page as displayed (crop + rotation applied) onto a new canvas.
   * opts: { scale (px per pt, default 1) | dpi, maxPixels?, withObjects?, forms?: true (draw filled form values),
   *         background?: '#fff' }
   * Works for any DocModel, also one that is not shown in the viewer.
   */
  async function renderPageToCanvas(targetDoc, pageId, opts = {}) {
    const page = targetDoc && typeof targetDoc.pageById === 'function' ? targetDoc.pageById(pageId) : null;
    if (!page) throw new Error('Page not found.');
    let s = opts.dpi ? opts.dpi / 72 : Number(opts.scale) || 1;
    const vis = pageVisualSize(page);
    if (opts.maxPixels && vis.w * vis.h * s * s > opts.maxPixels) s = Math.sqrt(opts.maxPixels / (vis.w * vis.h));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(vis.w * s));
    canvas.height = Math.max(1, Math.round(vis.h * s));
    const g = canvas.getContext('2d');
    g.fillStyle = opts.background || '#ffffff';
    g.fillRect(0, 0, canvas.width, canvas.height);
    const unit = pageToVisualMatrix(page, 1);
    const source = targetDoc.sourceOf(page);
    if (source) {
      const pdfPage = await source.getPage(page.sourceIndex);
      const lib = ctx.pdfjs.lib;
      // The viewport renders page space at `s` px/pt; the extra transform applies crop + user rotation.
      await pdfPage.render({
        canvas,
        viewport: pdfPage.getViewport({ scale: s }),
        transform: [unit[0], unit[1], unit[2], unit[3], unit[4] * s, unit[5] * s],
        annotationMode: opts.forms === false ? lib.AnnotationMode.ENABLE : lib.AnnotationMode.ENABLE_STORAGE,
        background: opts.background || '#ffffff',
      }).promise;
    }
    if (opts.withObjects && objectPainter && page.objects.length) {
      const m = pageToVisualMatrix(page, s);
      g.save();
      g.setTransform(m[0], m[1], m[2], m[3], m[4], m[5]);
      try {
        await objectPainter(g, { doc: targetDoc, page, scale: s });
      } finally {
        g.restore();
      }
    }
    return canvas;
  }

  // ------------------------------------------------------------------ input
  function onWheel(e) {
    if (!doc || !e.ctrlKey) return;
    e.preventDefault();
    const factor = clamp(Math.exp(-e.deltaY * 0.001), 0.8, 1.25);
    setZoom(zoom * factor, { clientX: e.clientX, clientY: e.clientY });
  }

  function onKeyDown(e) {
    if (e.defaultPrevented || !doc || !hasSize() || e.ctrlKey || e.altKey || e.metaKey) return;
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
    if (document.querySelector('dialog[open]') || (ctx.ui.isMenuOpen && ctx.ui.isMenuOpen())) return;
    const target = e.target;
    // Inside the scroll element the browser scrolls natively; elsewhere only when nothing else has the focus.
    if (target && target !== document.body && target !== document.documentElement) return;
    e.preventDefault();
    scrollEl.scrollTop += e.key === 'ArrowDown' ? 60 : -60;
  }

  function onContextMenu(e) {
    if (e.defaultPrevented || !doc) return;
    if (e.target.closest('input, textarea, select')) return; // form fields keep the edit menu of the shell
    e.preventDefault();
    const selection = window.getSelection();
    const text = selection && !selection.isCollapsed ? selection.toString() : '';
    ctx.ui.contextMenu(
      [
        {
          label: 'Copy',
          icon: 'copy',
          shortcut: 'Ctrl+C',
          disabled: !text,
          run: () => navigator.clipboard.writeText(text).catch(() => ctx.ui.toast('The text could not be copied to the clipboard.', { type: 'error' })),
        },
        { separator: true },
        { command: 'tool.select' },
        { command: 'tool.hand' },
        { separator: true },
        { command: 'view.zoomIn' },
        { command: 'view.zoomOut' },
        { command: 'view.fitWidth' },
        { command: 'view.fitPage' },
        { separator: true },
        { command: 'page.rotateCw' },
        { command: 'page.rotateCcw' },
      ],
      e.clientX,
      e.clientY
    );
  }

  // ------------------------------------------------------------------ init
  function init() {
    layoutMode = ctx.settings.get('viewer.layout') === 'double' ? 'double' : 'single';
    emptyEl.append(ctx.ui.icon('file-text'), el('strong', { text: 'No document' }), el('span', { text: 'Open a PDF file to view it here.' }));

    scrollEl.addEventListener('scroll', onScroll, { passive: true });
    scrollEl.addEventListener('wheel', onWheel, { passive: false });
    scrollEl.addEventListener('contextmenu', onContextMenu);
    // Links inside the annotation layer must never navigate the window.
    scrollEl.addEventListener('click', (e) => {
      if (e.target.closest && e.target.closest('.annotationLayer a')) e.preventDefault();
    });
    window.addEventListener('keydown', onKeyDown);
    new ResizeObserver(() => {
      if (!doc || !hasSize()) return;
      if (pendingRestore) {
        const state = pendingRestore;
        pendingRestore = null;
        applyViewState(state);
        return;
      }
      refit();
      updateVisible();
    }).observe(scrollEl);

    ctx.tools.attachSurface(scrollEl);

    ctx.ui.registerView({
      id: 'viewer',
      title: 'Document',
      chrome: 'full',
      render(container) {
        container.classList.add('bla-viewer-view');
        container.append(root);
      },
      onShow(active) {
        setDoc(active);
      },
      onHide() {
        if (doc && hasSize()) pendingRestore = captureViewState();
      },
    });

    ctx.bus.on('doc:activated', (e) => setDoc(e ? e.doc : null));
    ctx.bus.on('doc:closed', (e) => {
      if (e && e.doc === doc) setDoc(null);
    });
    ctx.bus.on('doc:changed', (e) => {
      if (!e || e.doc !== doc) return;
      if (e.kind === 'pages') onPagesChanged();
    });

    viewer.thumbnails = createThumbnails(ctx, viewer);
    viewer.outline = createOutline(ctx, viewer);
    viewer.search = createSearch(ctx, viewer);
    viewer.chrome = createViewerChrome(ctx, viewer);
    registerViewerCommands(ctx, viewer);
  }

  return viewer;
}
