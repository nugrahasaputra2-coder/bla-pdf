// PageView — one page inside the viewer (ARCHITECTURE.md §4.6, real API in §8 "F2").
//
//   <div.bla-page data-page-id>                 displayed box: crop + user rotation applied, sized in CSS px
//     <div.bla-page-inner>                      PAGE SPACE box (page.width × page.height × scale), CSS matrix
//       <div.bla-page-canvas><canvas/>          pdf.js raster (HiDPI, capped), drawn in display orientation
//         <div.bla-page-detail><canvas/>        high zoom only: the visible area re-rendered at full density
//       <div.bla-page-marks>                    search highlights (percent units)
//       <div.textLayer>                         pdf.js text layer (selection / copy)
//       <div.annotationLayer>                   pdf.js annotation layer (form fields, links)
//       <div.bla-objects data-page-id>          host of the object layer — empty, filled by the object layer
//
// Everything inside .bla-page-inner is laid out in page space and follows zoom through CSS only (percent
// sizes + the --scale-factor variable), so zooming never rebuilds layers: only the canvas is re-rendered.
// The user rotation / crop is a CSS matrix on .bla-page-inner, therefore page-space content (objects included)
// rotates with the page as one unit. Only the raster is re-rendered after a rotation so text stays crisp.
//
// Bus events: pageview:mounted {pageView, doc} · pageview:unmounted {pageView} · pageview:layout {pageView}
//             pageview:rendered {pageView} · pageview:textlayer {pageView} · pageview:annotations {pageView}

import { el } from '../core/util.js';
import { pageVisualSize, pageToVisualMatrix, visualToPageMatrix, applyToPoint, toCssMatrix } from '../core/geometry.js';
import { PDFJS_BASE } from '../core/pdfjs-env.js';

/** Upper bound for one page canvas (pixels). Beyond it the page is rendered at a lower density and stretched. */
export const MAX_CANVAS_PIXELS = 16 * 1024 * 1024;
/** Upper bound for the "detail" canvas that re-renders only the visible part of a page at full sharpness. */
export const MAX_DETAIL_PIXELS = 32 * 1024 * 1024;
/** Quiet time after scroll / zoom before the visible area is re-rendered sharply (ms). */
const DETAIL_DELAY_MS = 120;

// ---- text selection helper (after pdf.js TextLayerBuilder): while a selection touches a text layer its
// `.endOfContent` element covers the layer so the selection does not jump when the pointer crosses gaps.
const selectableLayers = new Map(); // textLayer div → endOfContent div
let selectionWired = false;

function wireSelectionOnce() {
  if (selectionWired) return;
  selectionWired = true;
  let pointerDown = false;
  const reset = (end, layer) => {
    layer.append(end);
    layer.classList.remove('selecting');
  };
  const resetAll = () => selectableLayers.forEach(reset);
  document.addEventListener('pointerdown', () => {
    pointerDown = true;
  });
  document.addEventListener('pointerup', () => {
    pointerDown = false;
    resetAll();
  });
  window.addEventListener('blur', () => {
    pointerDown = false;
    resetAll();
  });
  document.addEventListener('keyup', () => {
    if (!pointerDown) resetAll();
  });
  document.addEventListener('selectionchange', () => {
    if (!selectableLayers.size) return;
    const selection = document.getSelection();
    if (!selection || selection.rangeCount === 0) {
      resetAll();
      return;
    }
    const active = new Set();
    for (let i = 0; i < selection.rangeCount; i++) {
      const range = selection.getRangeAt(i);
      if (range.collapsed && !pointerDown) continue;
      for (const layer of selectableLayers.keys()) {
        if (!active.has(layer) && range.intersectsNode(layer)) active.add(layer);
      }
    }
    for (const [layer, end] of selectableLayers) {
      if (active.has(layer)) layer.classList.add('selecting');
      else reset(end, layer);
    }
  });
}

export class PageView {
  constructor(viewer, page) {
    this.viewer = viewer;
    this.page = page;
    this.pageId = page.id;
    this.scale = viewer.scale;
    this.el = el('div.bla-page', { dataset: { pageId: page.id } });
    this.inner = null;
    this.canvasHost = null;
    this.marksEl = null;
    this.textLayerEl = null;
    this.annotationLayerEl = null;
    /** Host element of the object layer (exists while mounted). */
    this.objectsEl = null;
    this.mounted = false;
    this.width = 0; // displayed size, CSS px
    this.height = 0;
    this.innerW = 0; // page-space box, CSS px
    this.innerH = 0;
    this.top = -1; // content offset, set by the viewer's layout
    this.offsetX = NaN; // horizontal offset from the centre line, set by the viewer's layout

    this.canvas = null;
    this.canvasKey = '';
    this.renderState = 'none'; // none | rendering | done | error
    this.textState = 'none'; // none | rendering | done | error
    this.annotationState = 'none'; // none | loading | done | empty | error
    this._renderTask = null;
    this._renderToken = 0;
    this._mountToken = 0;
    this._textLayer = null;
    this._annotationLayer = null;
    // Appearance canvases of annotations that pdf.js draws separately (check marks, radio dots, read-only
    // fields). They are filled by page.render() and moved into the annotation layer by the layer itself, and
    // they are drawn in the annotation's own orientation, so they are independent of the page rotation.
    this._annotationCanvasMap = new Map();
    this._marks = null;
    this._layoutKey = '';
    // High-zoom detail: the whole-page canvas is capped at MAX_CANVAS_PIXELS, so a big page zoomed far in
    // would be blurry. The detail canvas covers just the visible region at full density (like Acrobat).
    this.detailHost = null;
    this._detail = null; // { canvas, key, x, y, w, h } in display-oriented CSS px of the page
    this._detailTask = null;
    this._detailToken = 0;
    this._detailTimer = 0;
    this._detailClip = null;
    this.applyLayout(viewer.scale);
  }

  get doc() {
    return this.viewer.doc;
  }

  get pageIndex() {
    const doc = this.viewer.doc;
    return doc ? doc.indexOfPage(this.pageId) : -1;
  }

  get source() {
    const doc = this.viewer.doc;
    return doc ? doc.sourceOf(this.page) : null;
  }

  // ------------------------------------------------------------------ geometry
  /** Recomputes the CSS box for `scale` (px per pt) and the current rotation / crop of the page. */
  applyLayout(scale = this.scale) {
    const page = this.page;
    this.scale = scale;
    const innerW = Math.max(1, Math.floor(page.width * scale));
    const innerH = Math.max(1, Math.floor(page.height * scale));
    // Whole pixels everywhere so that the raster stays sharp after the rotation matrix.
    const crop = page.crop;
    const w = crop ? Math.max(1, Math.round(crop.w * scale)) : innerW;
    const h = crop ? Math.max(1, Math.round(crop.h * scale)) : innerH;
    const ox = crop ? Math.round(crop.x * scale) : 0;
    const oy = crop ? Math.round(crop.y * scale) : 0;
    let matrix;
    let width = w;
    let height = h;
    switch (page.rotation) {
      case 90:
        matrix = [0, 1, -1, 0, h + oy, -ox];
        width = h;
        height = w;
        break;
      case 180:
        matrix = [-1, 0, 0, -1, w + ox, h + oy];
        break;
      case 270:
        matrix = [0, -1, 1, 0, -oy, w + ox];
        width = h;
        height = w;
        break;
      default:
        matrix = [1, 0, 0, 1, -ox, -oy];
    }
    const key = `${scale}|${innerW}|${innerH}|${matrix.join(',')}`;
    this.width = width;
    this.height = height;
    this.innerW = innerW;
    this.innerH = innerH;
    this._matrix = matrix;
    if (key === this._layoutKey) return false;
    this._layoutKey = key;
    this.#dropDetail();
    const style = this.el.style;
    style.width = `${width}px`;
    style.height = `${height}px`;
    style.setProperty('--scale-factor', String(scale));
    const source = this.source;
    const unit = source && source.pageSizes[page.sourceIndex] ? source.pageSizes[page.sourceIndex].userUnit : 1;
    if (unit !== 1) style.setProperty('--user-unit', String(unit)); // page space already includes /UserUnit
    this.#applyInnerLayout();
    if (this.mounted) this.viewer.ctx.bus.emit('pageview:layout', { pageView: this });
    return true;
  }

  #applyInnerLayout() {
    if (!this.inner) return;
    const style = this.inner.style;
    style.width = `${this.innerW}px`;
    style.height = `${this.innerH}px`;
    style.transform = toCssMatrix(this._matrix);
    this.#placeCanvas();
  }

  /**
   * The canvas is rendered in the orientation it is displayed in (built-in /Rotate + user rotation), so the
   * raster is never turned on screen (a CSS-rotated raster shows colour fringes around text). It sits inside
   * the page-space box with the INVERSE of that rotation; combined with the matrix of .bla-page-inner the two
   * cancel out exactly. After the user rotates the page again, the old canvas is therefore shown turned by the
   * difference until the new render is ready; after a zoom it is stretched to the new size.
   */
  #placeCanvas() {
    if (this.canvas) this.#placeDisplayBox(this.canvas, this.canvas._rotation || 0);
  }

  /** Sizes an element to the whole page in display orientation and turns it back into page space. */
  #placeDisplayBox(node, rotation) {
    const swap = rotation === 90 || rotation === 270;
    node.style.width = `${swap ? this.innerH : this.innerW}px`;
    node.style.height = `${swap ? this.innerW : this.innerH}px`;
    let matrix = null;
    if (rotation === 90) matrix = [0, -1, 1, 0, 0, this.innerH];
    else if (rotation === 180) matrix = [-1, 0, 0, -1, this.innerW, this.innerH];
    else if (rotation === 270) matrix = [0, 1, -1, 0, this.innerW, 0];
    node.style.transform = matrix ? toCssMatrix(matrix) : '';
  }

  /** Client (viewport) coordinates → page space (pt). Valid for every rotation, crop and mid-zoom state. */
  clientToPage(clientX, clientY) {
    const rect = this.el.getBoundingClientRect();
    const vis = pageVisualSize(this.page);
    const u = rect.width ? ((clientX - rect.left) * vis.w) / rect.width : 0;
    const v = rect.height ? ((clientY - rect.top) * vis.h) / rect.height : 0;
    return applyToPoint(visualToPageMatrix(this.page), u, v);
  }

  /** Page space (pt) → client (viewport) coordinates. */
  pageToClient(x, y) {
    const rect = this.el.getBoundingClientRect();
    const vis = pageVisualSize(this.page);
    const p = applyToPoint(pageToVisualMatrix(this.page), x, y);
    return { x: rect.left + (p.x * rect.width) / vis.w, y: rect.top + (p.y * rect.height) / vis.h };
  }

  /** Client rectangle of the displayed page. */
  pageRectClient() {
    const r = this.el.getBoundingClientRect();
    return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height, x: r.left, y: r.top };
  }

  /** Converts a client DOMRect into a page-space rect { x, y, w, h }. */
  clientRectToPage(rect) {
    const a = this.clientToPage(rect.left, rect.top);
    const b = this.clientToPage(rect.right, rect.bottom);
    return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y) };
  }

  // ------------------------------------------------------------------ mount / unmount
  /** Creates the layers. Called by the viewer when the page comes near the viewport. */
  mount() {
    if (this.mounted) return;
    this.mounted = true;
    this._mountToken += 1;
    const blank = !this.page.sourceId;
    this.canvasHost = el('div.bla-page-canvas');
    this.marksEl = el('div.bla-page-marks');
    this.objectsEl = el('div.bla-objects', { dataset: { pageId: this.pageId } });
    this.textLayerEl = blank ? null : el('div.textLayer');
    this.annotationLayerEl = blank ? null : el('div.annotationLayer');
    this.inner = el('div.bla-page-inner', this.canvasHost, this.marksEl, this.textLayerEl, this.annotationLayerEl, this.objectsEl);
    this.#applyInnerLayout();
    this.el.append(this.inner);
    this.el.classList.add('is-mounted');
    if (blank) {
      this.renderState = 'done';
      this.el.classList.add('is-rendered');
    } else {
      this.#renderTextLayer();
    }
    if (this._marks) this.#paintMarks();
    this.viewer.ctx.bus.emit('pageview:mounted', { pageView: this, doc: this.viewer.doc });
    if (blank) this.viewer.ctx.bus.emit('pageview:rendered', { pageView: this });
  }

  /** Destroys the layers and frees the canvas. The placeholder box stays in the DOM. */
  unmount() {
    if (!this.mounted) return;
    this.mounted = false;
    this._mountToken += 1;
    this.cancelRender();
    this.#dropDetail();
    if (this._textLayer) {
      try {
        this._textLayer.cancel();
      } catch {
        /* already finished */
      }
      this._textLayer = null;
    }
    if (this.textLayerEl) selectableLayers.delete(this.textLayerEl);
    this._annotationLayer = null;
    this._annotationCanvasMap = new Map();
    this.#freeCanvas(this.canvas);
    this.canvas = null;
    this.canvasKey = '';
    this.renderState = 'none';
    this.textState = 'none';
    this.annotationState = 'none';
    this.el.replaceChildren();
    this.el.classList.remove('is-mounted', 'is-rendered', 'is-error');
    this.detailHost = null;
    this.inner = this.canvasHost = this.marksEl = this.textLayerEl = this.annotationLayerEl = this.objectsEl = null;
    this.viewer.ctx.bus.emit('pageview:unmounted', { pageView: this });
    const source = this.source;
    if (source && !source.destroyed) {
      // Lets pdf.js drop the operator list / images of this page (no-op while something still renders it).
      try {
        source
          .getPage(this.page.sourceIndex)
          .then((pdfPage) => pdfPage.cleanup())
          .catch(() => {});
      } catch {
        /* document is being torn down */
      }
    }
  }

  #freeCanvas(canvas) {
    if (!canvas) return;
    canvas.width = 0;
    canvas.height = 0;
  }

  // ------------------------------------------------------------------ canvas
  /** Backing-store size, orientation and cache key the canvas should have for the current scale and rotation. */
  #targetCanvas() {
    const rotation = this.page.rotation || 0;
    const swap = rotation === 90 || rotation === 270;
    const cssW = swap ? this.innerH : this.innerW;
    const cssH = swap ? this.innerW : this.innerH;
    let density = window.devicePixelRatio || 1;
    const area = cssW * cssH;
    if (area * density * density > MAX_CANVAS_PIXELS) density = Math.sqrt(MAX_CANVAS_PIXELS / area);
    const width = Math.max(1, Math.round(cssW * density));
    const height = Math.max(1, Math.round(cssH * density));
    const capped = density < (window.devicePixelRatio || 1) * 0.98;
    return { width, height, rotation, cssW, cssH, capped, key: `${width}x${height}@${rotation}` };
  }

  /** Number of canvas pixels currently held by this page (memory accounting). */
  get canvasPixels() {
    return this.canvas ? this.canvas.width * this.canvas.height : 0;
  }

  /** True when the page is mounted and its canvas is missing or was rendered for another zoom level. */
  needsRender() {
    if (!this.mounted || !this.page.sourceId || this.renderState === 'error') return false;
    if (this.renderState === 'rendering') return false;
    return this.renderState !== 'done' || this.canvasKey !== this.#targetCanvas().key;
  }

  cancelRender() {
    this._renderToken += 1;
    if (this._renderTask) {
      try {
        this._renderTask.cancel();
      } catch {
        /* nothing to cancel */
      }
      this._renderTask = null;
    }
    if (this.renderState === 'rendering') this.renderState = this.canvas ? 'done' : 'none';
  }

  /**
   * Renders the canvas for the current scale. The previous canvas stays visible (stretched by CSS) until the
   * new one is complete. Resolves to 'done' | 'cancelled' | 'error' | 'skipped'.
   */
  async renderCanvas() {
    if (!this.mounted || !this.page.sourceId) return 'skipped';
    const source = this.source;
    if (!source || source.destroyed) return 'skipped';
    const size = this.#targetCanvas();
    const key = size.key;
    if (this.renderState === 'done' && this.canvasKey === key) return 'skipped';
    this.cancelRender();
    const token = this._renderToken;
    const mountToken = this._mountToken;
    const stale = () => token !== this._renderToken || mountToken !== this._mountToken || !this.mounted;
    this.renderState = 'rendering';
    const lib = this.viewer.ctx.pdfjs.lib;
    let canvas = null;
    try {
      const pdfPage = await source.getPage(this.page.sourceIndex);
      if (stale()) return 'cancelled';
      // Layers (text, annotations) use the page-space viewport; the raster is drawn already turned for display.
      const viewport = pdfPage.getViewport({ scale: this.scale });
      const drawViewport = size.rotation ? pdfPage.getViewport({ scale: this.scale, rotation: (pdfPage.rotate + size.rotation) % 360 }) : viewport;
      canvas = document.createElement('canvas');
      canvas.width = size.width;
      canvas.height = size.height;
      canvas._rotation = size.rotation;
      const task = pdfPage.render({
        canvas,
        viewport: drawViewport,
        transform: [size.width / drawViewport.width, 0, 0, size.height / drawViewport.height, 0, 0],
        // Form fields live in the annotation layer (HTML); their appearance canvases go to the map.
        annotationMode: lib.AnnotationMode.ENABLE_FORMS,
        annotationCanvasMap: this._annotationCanvasMap,
      });
      this._renderTask = task;
      await task.promise;
      if (this._renderTask === task) this._renderTask = null;
      if (stale()) {
        this.#freeCanvas(canvas);
        return 'cancelled';
      }
      const previous = this.canvas;
      this.canvas = canvas;
      this.canvasKey = key;
      this.#placeCanvas();
      if (previous && previous.parentNode === this.canvasHost) previous.replaceWith(canvas);
      else this.canvasHost.prepend(canvas);
      this.#freeCanvas(previous);
      this.renderState = 'done';
      this.el.classList.add('is-rendered');
      this.el.classList.remove('is-error');
      await this.#renderAnnotationLayer(pdfPage, viewport);
      if (!stale()) this.viewer.ctx.bus.emit('pageview:rendered', { pageView: this });
      return 'done';
    } catch (err) {
      this.#freeCanvas(canvas);
      if (err && (err.name === 'RenderingCancelledException' || err.name === 'AbortException')) {
        if (!stale()) this.renderState = this.canvas ? 'done' : 'none';
        return 'cancelled';
      }
      if (stale()) return 'cancelled';
      console.warn(`[viewer] page ${this.pageIndex + 1} failed to render:`, err);
      this.renderState = 'error';
      this.el.classList.add('is-error');
      if (!this.el.querySelector('.bla-page-error')) {
        this.el.append(el('div.bla-page-error', this.viewer.ctx.ui.icon('triangle-alert'), el('span', { text: 'This page could not be shown.' })));
      }
      return 'error';
    }
  }

  // ------------------------------------------------------------------ high-zoom detail
  /** True when a detail canvas is shown (tests / diagnostics). */
  get hasDetail() {
    return !!this._detail;
  }

  /** Backing-store density of the detail canvas (device px per CSS px), 0 without one. */
  get detailDensity() {
    return this._detail ? this._detail.canvas.width / this._detail.w : 0;
  }

  /**
   * Asks for the visible part of the page to be re-rendered sharply once scrolling / zooming has paused.
   * `clip` is the client rect of the scroll viewport. Does nothing while the whole-page canvas is sharp enough.
   */
  scheduleDetail(clip) {
    this._detailClip = clip;
    clearTimeout(this._detailTimer);
    this._detailTimer = 0;
    if (!this.mounted || !this.page.sourceId || this.renderState !== 'done') return;
    const size = this.#targetCanvas();
    if (!size.capped || this.canvasKey !== size.key) {
      this.#dropDetail();
      return;
    }
    this._detailTimer = setTimeout(() => {
      this._detailTimer = 0;
      this.#renderDetail().catch(() => {});
    }, DETAIL_DELAY_MS);
  }

  #cancelDetail() {
    clearTimeout(this._detailTimer);
    this._detailTimer = 0;
    this._detailToken += 1;
    if (this._detailTask) {
      try {
        this._detailTask.cancel();
      } catch {
        /* nothing to cancel */
      }
      this._detailTask = null;
    }
  }

  #dropDetail() {
    this.#cancelDetail();
    if (this._detail) {
      this.#freeCanvas(this._detail.canvas);
      this._detail = null;
    }
    if (this.detailHost) {
      this.detailHost.remove();
      this.detailHost = null;
    }
  }

  async #renderDetail() {
    if (!this.mounted || !this.canvas || !this._detailClip) return;
    const source = this.source;
    if (!source || source.destroyed) return;
    const size = this.#targetCanvas();
    if (!size.capped || this.canvasKey !== size.key) return;
    // Visible region of the page in display-oriented CSS px. The canvas box differs from the displayed page
    // only by a translation (crop), so its client rect maps linearly onto it.
    const rect = this.canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const clip = this._detailClip;
    const left = Math.max(rect.left, clip.left);
    const top = Math.max(rect.top, clip.top);
    const right = Math.min(rect.right, clip.right);
    const bottom = Math.min(rect.bottom, clip.bottom);
    if (right <= left || bottom <= top) {
      this.#dropDetail();
      return;
    }
    const kx = size.cssW / rect.width;
    const ky = size.cssH / rect.height;
    const vx0 = (left - rect.left) * kx;
    const vy0 = (top - rect.top) * ky;
    const vx1 = (right - rect.left) * kx;
    const vy1 = (bottom - rect.top) * ky;
    const current = this._detail;
    const layoutKey = `${this._layoutKey}|${size.key}`;
    // Still covered by the current detail canvas → nothing to do.
    if (current && current.key === layoutKey && vx0 >= current.x && vy0 >= current.y && vx1 <= current.x + current.w && vy1 <= current.y + current.h) return;

    const density = window.devicePixelRatio || 1;
    // A margin around the visible area so short scrolls stay sharp without a new render.
    let mx = (vx1 - vx0) * 0.25;
    let my = (vy1 - vy0) * 0.25;
    if ((vx1 - vx0 + 2 * mx) * (vy1 - vy0 + 2 * my) * density * density > MAX_DETAIL_PIXELS) mx = my = 0;
    const x = Math.max(0, Math.floor(vx0 - mx));
    const y = Math.max(0, Math.floor(vy0 - my));
    const w = Math.min(size.cssW, Math.ceil(vx1 + mx)) - x;
    const h = Math.min(size.cssH, Math.ceil(vy1 + my)) - y;
    if (w < 1 || h < 1) return;
    let dens = density;
    if (w * h * dens * dens > MAX_DETAIL_PIXELS) dens = Math.sqrt(MAX_DETAIL_PIXELS / (w * h));

    this.#cancelDetail();
    const token = this._detailToken;
    const mountToken = this._mountToken;
    const stale = () => token !== this._detailToken || mountToken !== this._mountToken || !this.mounted;
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(w * dens));
    canvas.height = Math.max(1, Math.round(h * dens));
    try {
      const pdfPage = await source.getPage(this.page.sourceIndex);
      if (stale()) return;
      const lib = this.viewer.ctx.pdfjs.lib;
      const drawViewport = pdfPage.getViewport({ scale: this.scale, rotation: (pdfPage.rotate + size.rotation) % 360 });
      const fx = canvas.width / w;
      const fy = canvas.height / h;
      const task = pdfPage.render({
        canvas,
        viewport: drawViewport,
        transform: [fx * (size.cssW / drawViewport.width), 0, 0, fy * (size.cssH / drawViewport.height), -x * fx, -y * fy],
        annotationMode: lib.AnnotationMode.ENABLE_FORMS,
        annotationCanvasMap: new Map(), // widget appearances already live in the annotation layer
      });
      this._detailTask = task;
      await task.promise;
      if (this._detailTask === task) this._detailTask = null;
      if (stale() || this.#targetCanvas().key !== size.key || this.canvasKey !== size.key) {
        this.#freeCanvas(canvas);
        return;
      }
      if (!this.detailHost) {
        this.detailHost = el('div.bla-page-detail');
        this.canvasHost.append(this.detailHost);
      }
      this.#placeDisplayBox(this.detailHost, size.rotation);
      Object.assign(canvas.style, { left: `${x}px`, top: `${y}px`, width: `${w}px`, height: `${h}px`, transform: 'none' });
      const previous = this._detail;
      this.detailHost.replaceChildren(canvas);
      if (previous) this.#freeCanvas(previous.canvas);
      this._detail = { canvas, key: layoutKey, x, y, w, h };
      this.viewer.ctx.bus.emit('pageview:detail', { pageView: this });
    } catch (err) {
      this.#freeCanvas(canvas);
      if (err && (err.name === 'RenderingCancelledException' || err.name === 'AbortException')) return;
      console.warn(`[viewer] page ${this.pageIndex + 1} detail failed to render:`, err);
    }
  }

  // ------------------------------------------------------------------ text layer
  async #renderTextLayer() {
    const mountToken = this._mountToken;
    const source = this.source;
    if (!source) return;
    this.textState = 'rendering';
    try {
      const [pdfPage, textContent] = await Promise.all([source.getPage(this.page.sourceIndex), source.textContent(this.page.sourceIndex)]);
      if (mountToken !== this._mountToken) return;
      const lib = this.viewer.ctx.pdfjs.lib;
      const layer = new lib.TextLayer({ textContentSource: textContent, container: this.textLayerEl, viewport: pdfPage.getViewport({ scale: this.scale }) });
      this._textLayer = layer;
      await layer.render();
      if (mountToken !== this._mountToken) return;
      const end = el('div.endOfContent');
      this.textLayerEl.append(end);
      selectableLayers.set(this.textLayerEl, end);
      wireSelectionOnce();
      this.textState = 'done';
      this.viewer.ctx.bus.emit('pageview:textlayer', { pageView: this });
    } catch (err) {
      if (mountToken !== this._mountToken || (err && err.name === 'AbortException')) return;
      this.textState = 'error';
      console.warn(`[viewer] page ${this.pageIndex + 1} text layer failed:`, err);
    }
  }

  /** Text spans of the rendered text layer, index-aligned with the items of source.textContent() that have `str`. */
  get textDivs() {
    return this._textLayer && this.textState === 'done' ? this._textLayer.textDivs : null;
  }

  // ------------------------------------------------------------------ annotation layer (forms & links)
  async #renderAnnotationLayer(pdfPage, viewport) {
    // Built once per mount; it does not depend on the canvas render that happened to trigger it (a zoom in the
    // meantime must not abandon it), only on the page still being mounted.
    const mountToken = this._mountToken;
    const stale = () => mountToken !== this._mountToken || !this.mounted;
    const vp = viewport.clone({ dontFlip: true });
    if (this._annotationLayer) {
      this._annotationLayer.update({ viewport: vp });
      return;
    }
    if (this.annotationState !== 'none') return;
    const source = this.source;
    if (!source) return;
    this.annotationState = 'loading';
    try {
      const annotations = await pdfPage.getAnnotations({ intent: 'display' });
      if (stale()) return;
      if (!annotations.length) {
        this.annotationState = 'empty';
        return;
      }
      const fieldObjects = await source.fieldObjects();
      if (stale()) return;
      const lib = this.viewer.ctx.pdfjs.lib;
      const linkService = this.viewer.linkServiceFor(source);
      const storage = source.pdf.annotationStorage;
      const layer = new lib.AnnotationLayer({
        div: this.annotationLayerEl,
        page: pdfPage,
        viewport: vp,
        linkService,
        annotationStorage: storage,
        annotationCanvasMap: this._annotationCanvasMap,
        accessibilityManager: null,
        annotationEditorUIManager: null,
        structTreeLayer: null,
        commentManager: null,
      });
      // Rendering may write default values into the storage; those writes are not user edits.
      source.formMuted += 1;
      try {
        await layer.render({
          annotations,
          viewport: vp,
          div: this.annotationLayerEl,
          page: pdfPage,
          linkService,
          annotationStorage: storage,
          renderForms: true,
          enableScripting: false,
          hasJSActions: false,
          fieldObjects,
          imageResourcesPath: `${PDFJS_BASE}web/images/`,
          annotationCanvasMap: this._annotationCanvasMap,
          downloadManager: null,
        });
      } finally {
        source.formMuted -= 1;
      }
      if (stale()) return;
      this._annotationLayer = layer;
      this.annotationState = 'done';
      this.viewer.ctx.bus.emit('pageview:annotations', { pageView: this });
    } catch (err) {
      if (stale()) return;
      this.annotationState = 'error';
      console.warn(`[viewer] page ${this.pageIndex + 1} annotation layer failed:`, err);
    }
  }

  // ------------------------------------------------------------------ search marks
  /** rects: [{ x, y, w, h, active? }] in page space; null/[] clears. Survives unmount/mount. */
  setMarks(rects) {
    this._marks = rects && rects.length ? rects : null;
    if (this.mounted) this.#paintMarks();
  }

  #paintMarks() {
    if (!this.marksEl) return;
    const page = this.page;
    const nodes = (this._marks || []).map((r) =>
      el('div.bla-mark', {
        class: r.active ? 'is-active' : '',
        style: {
          left: `${(r.x / page.width) * 100}%`,
          top: `${(r.y / page.height) * 100}%`,
          width: `${(r.w / page.width) * 100}%`,
          height: `${(r.h / page.height) * 100}%`,
        },
      })
    );
    this.marksEl.replaceChildren(...nodes);
  }
}
