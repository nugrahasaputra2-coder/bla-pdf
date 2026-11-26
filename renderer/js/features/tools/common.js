// Shared helpers of the "document tools" feature (features/tools): units, page scopes, generated objects,
// the preview pane used by the watermark / page-number dialogs, small DOM builders.

import { pageVisualSize, pageToVisualMatrix, visualToPageMatrix, applyToPoint, normalizeAngle } from '../../core/geometry.js';
import { paintObjects } from '../../viewer/objrender.js';
import { isDocModel } from '../../core/docmodel.js';

export const PT_PER_MM = 72 / 25.4;

/** Display units (preference `tools.prefs.unit`). `pt` = points per unit. */
export const UNITS = {
  mm: { label: 'mm', name: 'Millimeters (mm)', pt: PT_PER_MM, digits: 1, step: 1 },
  cm: { label: 'cm', name: 'Centimeters (cm)', pt: PT_PER_MM * 10, digits: 2, step: 0.1 },
  in: { label: 'in', name: 'Inches (in)', pt: 72, digits: 2, step: 0.05 },
  pt: { label: 'pt', name: 'Points (pt)', pt: 1, digits: 0, step: 1 },
};

/** Paper sizes in pt (portrait). */
export const PAPER_SIZES = [
  ['A0', 2383.94, 3370.39],
  ['A1', 1683.78, 2383.94],
  ['A2', 1190.55, 1683.78],
  ['A3', 841.89, 1190.55],
  ['A4', 595.28, 841.89],
  ['A5', 419.53, 595.28],
  ['A6', 297.64, 419.53],
  ['B4', 708.66, 1000.63],
  ['B5', 498.9, 708.66],
  ['Letter', 612, 792],
  ['Legal', 612, 1008],
  ['Tabloid', 792, 1224],
  ['F4 (Folio)', 595.28, 935.43],
  ['Executive', 522, 756],
];

/** "A4 portrait" / "Letter landscape" / '' for a page size in pt (tolerance 2 pt). */
export function paperName(w, h) {
  const short = Math.min(w, h);
  const long = Math.max(w, h);
  for (const [name, pw, ph] of PAPER_SIZES) {
    if (Math.abs(short - pw) <= 2 && Math.abs(long - ph) <= 2) return `${name} ${w > h ? 'landscape' : 'portrait'}`;
  }
  return '';
}

export const IMAGE_FILTERS = [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp', 'bmp', 'gif'] }];

const MIME_BY_EXT = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', bmp: 'image/bmp', gif: 'image/gif', tif: 'image/tiff', tiff: 'image/tiff' };
export const mimeOfName = (name) => MIME_BY_EXT[String(name || '').toLowerCase().split('.').pop()] || '';

/** Sniffs PNG / JPEG from the first bytes (file extensions lie). */
export function sniffImageMime(bytes) {
  if (bytes && bytes.length > 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
  if (bytes && bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  return '';
}

export function toRoman(n) {
  if (!(n > 0) || n >= 4000) return String(n);
  const map = [[1000, 'M'], [900, 'CM'], [500, 'D'], [400, 'CD'], [100, 'C'], [90, 'XC'], [50, 'L'], [40, 'XL'], [10, 'X'], [9, 'IX'], [5, 'V'], [4, 'IV'], [1, 'I']];
  let out = '';
  let rest = Math.floor(n);
  for (const [value, sym] of map) {
    while (rest >= value) {
      out += sym;
      rest -= value;
    }
  }
  return out;
}

/** 1 → A, 26 → Z, 27 → AA … */
export function toLetters(n) {
  if (!(n > 0)) return String(n);
  let out = '';
  let rest = Math.floor(n);
  while (rest > 0) {
    rest -= 1;
    out = String.fromCharCode(65 + (rest % 26)) + out;
    rest = Math.floor(rest / 26);
  }
  return out;
}

export function createCommon(ctx) {
  const { util } = ctx;
  const { el } = util;

  const activeDoc = () => (isDocModel(ctx.docs.active) ? ctx.docs.active : null);
  const hasDoc = () => !!activeDoc();

  // ------------------------------------------------------------------ units
  const unitKey = () => (UNITS[ctx.settings.get('tools.prefs.unit')] ? ctx.settings.get('tools.prefs.unit') : 'mm');
  const units = {
    get key() {
      return unitKey();
    },
    get label() {
      return UNITS[unitKey()].label;
    },
    get step() {
      return UNITS[unitKey()].step;
    },
    toPt: (v) => (Number(v) || 0) * UNITS[unitKey()].pt,
    fromPt: (pt) => util.round((Number(pt) || 0) / UNITS[unitKey()].pt, UNITS[unitKey()].digits),
    /** "210 × 297 mm" */
    size: (w, h) => `${units.format(w)} × ${units.format(h)} ${units.label}`,
    format: (pt) => util.formatNumber(units.fromPt(pt), UNITS[unitKey()].digits),
  };

  // ------------------------------------------------------------------ page scope
  /** ui.form fields "Apply to" + range text. */
  function scopeFields(doc, opts = {}) {
    const current = ctx.viewer.doc === doc ? ctx.viewer.currentPageIndex : 0;
    const options = [
      { value: 'all', label: doc.pageCount > 1 ? `All pages (${doc.pageCount})` : 'All pages' },
      opts.current === false ? null : { value: 'current', label: `This page (${current + 1})` },
      { value: 'range', label: 'Page range…' },
      { value: 'odd', label: 'Odd pages' },
      { value: 'even', label: 'Even pages' },
    ].filter(Boolean);
    return [
      { name: 'scope', label: opts.label || 'Apply to', type: 'select', half: true, options, value: 'all' },
      {
        name: 'range',
        label: 'Range',
        type: 'text',
        half: true,
        placeholder: 'e.g. 1-3, 7',
        value: '',
        visibleIf: { scope: 'range' },
        validate: (v) => (util.parsePageRanges(v, doc.pageCount) ? null : `Enter page numbers 1–${doc.pageCount}, e.g. 1-3, 7.`),
      },
    ];
  }

  /** → 0-based page indexes of a scope ({ scope, range }); [] when nothing / invalid. */
  function resolveScope(doc, values) {
    const count = doc.pageCount;
    const all = Array.from({ length: count }, (_, i) => i);
    switch (values && values.scope) {
      case 'current': {
        const i = ctx.viewer.doc === doc ? ctx.viewer.currentPageIndex : 0;
        return [util.clamp(i, 0, count - 1)];
      }
      case 'range':
        return util.parsePageRanges(values.range, count) || [];
      case 'odd':
        return all.filter((i) => i % 2 === 0);
      case 'even':
        return all.filter((i) => i % 2 === 1);
      default:
        return all;
    }
  }

  // ------------------------------------------------------------------ generated objects
  /** Ids of the objects produced by one of the given generators (obj.meta.generator). */
  function generatedIds(doc, kinds) {
    const set = new Set(Array.isArray(kinds) ? kinds : [kinds]);
    const ids = [];
    for (const page of doc.pages) for (const obj of page.objects) if (obj.meta && set.has(obj.meta.generator)) ids.push(obj.id);
    return ids;
  }

  /** Pages that carry objects of the generator(s). */
  function generatedPageCount(doc, kinds) {
    const set = new Set(Array.isArray(kinds) ? kinds : [kinds]);
    let n = 0;
    for (const page of doc.pages) if (page.objects.some((o) => o.meta && set.has(o.meta.generator))) n += 1;
    return n;
  }

  /**
   * Replaces the generated set of `kind` by `perPage` (Map<pageId, objects[]>) as ONE undo step.
   * `bottom: true` puts the new objects below everything else on their page.
   */
  function applyGenerated(doc, label, kind, perPage, opts = {}) {
    return doc.transact(label, () => {
      const old = generatedIds(doc, kind);
      if (old.length) doc.removeObjects(old);
      let count = 0;
      for (const [pageId, objects] of perPage) {
        objects.forEach((obj, i) => {
          doc.addObject(pageId, obj, opts.bottom ? { index: i } : {});
          count += 1;
        });
      }
      return count;
    });
  }

  function removeGenerated(doc, label, kinds) {
    const ids = generatedIds(doc, kinds);
    if (!ids.length) return 0;
    doc.transact(label, () => doc.removeObjects(ids));
    return ids.length;
  }

  /**
   * Position + rotation (page space) of an object of size `box` whose centre should sit at `center` of the page
   * AS DISPLAYED (visual space: crop and user rotation applied), upright after `visualRotation` (clockwise).
   */
  function placeVisual(page, box, center, visualRotation = 0) {
    const c = applyToPoint(visualToPageMatrix(page, 1), center.x, center.y);
    const rotation = normalizeAngle(visualRotation - (page.rotation || 0));
    const patch = { x: c.x - box.w / 2, y: c.y - box.h / 2, w: box.w, h: box.h };
    if (rotation) patch.rotation = rotation;
    return patch;
  }

  // ------------------------------------------------------------------ images
  /** Any image the browser can decode → { bytes, mime } as PNG or JPEG (PNG/JPEG pass through untouched). */
  async function toPngOrJpeg(bytes, name) {
    const sniffed = sniffImageMime(bytes);
    if (sniffed) return { bytes, mime: sniffed };
    let bitmap;
    try {
      bitmap = await createImageBitmap(new Blob([bytes], { type: mimeOfName(name) || undefined }));
    } catch {
      throw new Error(`“${name || 'Image'}” could not be read. Use PNG, JPEG, WebP, BMP or GIF.`);
    }
    const canvas = document.createElement('canvas');
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    canvas.getContext('2d').drawImage(bitmap, 0, 0);
    bitmap.close();
    return { bytes: await util.canvasToBytes(canvas, 'image/png'), mime: 'image/png' };
  }

  // ------------------------------------------------------------------ preview pane
  /**
   * Live preview of generated objects on a page of `doc`.
   *   build(page, index) → Promise<objects[]>   objects in page space (as they would be added)
   *   exclude: generator kinds whose existing objects are hidden (they are about to be replaced)
   */
  function createPreview({ doc, build, exclude = [], initialIndex = 0, maxW = 360, maxH = 440 }) {
    const excluded = new Set(exclude);
    const canvas = el('canvas.tl-preview-canvas');
    const label = el('span.tl-preview-label');
    const note = el('div.tl-preview-note');
    const prev = el('button.btn.btn-icon.btn-sm', { type: 'button', 'aria-label': 'Previous page' }, ctx.ui.icon('chevron-left'));
    const next = el('button.btn.btn-icon.btn-sm', { type: 'button', 'aria-label': 'Next page' }, ctx.ui.icon('chevron-right'));
    ctx.ui.setTip(prev, 'Previous page');
    ctx.ui.setTip(next, 'Next page');
    const stage = el('div.tl-preview-stage', canvas);
    const node = el('div.tl-preview', el('div.tl-preview-head', el('span.tl-preview-title', { text: 'Preview' }), el('div.tl-preview-nav', prev, label, next)), stage, note);

    const bases = new Map(); // pageId → canvas (page without objects)
    const bitmaps = new Map(); // assetId → ImageBitmap
    let index = util.clamp(initialIndex, 0, doc.pageCount - 1);
    let token = 0;
    let destroyed = false;
    const dpr = Math.min(2, window.devicePixelRatio || 1);

    async function bitmapOf(id) {
      if (bitmaps.has(id)) return bitmaps.get(id);
      const asset = doc.assets.get(id);
      if (!asset) return null;
      const bitmap = await createImageBitmap(new Blob([asset.bytes], { type: asset.mime }));
      bitmaps.set(id, bitmap);
      return bitmap;
    }

    async function render() {
      if (destroyed || doc.disposed) return;
      const mine = ++token;
      const page = doc.pages[index];
      if (!page) return;
      label.textContent = `Page ${index + 1} of ${doc.pageCount}`;
      prev.disabled = index <= 0;
      next.disabled = index >= doc.pageCount - 1;
      const vis = pageVisualSize(page);
      const css = Math.min(maxW / vis.w, maxH / vis.h);
      const s = css * dpr;
      let base = bases.get(page.id);
      if (!base || base.__scale !== s) {
        try {
          base = await ctx.viewer.renderPageToCanvas(doc, page.id, { scale: s, withObjects: false });
        } catch (err) {
          console.warn('[tools] page preview render failed:', err);
          return;
        }
        base.__scale = s;
        bases.set(page.id, base);
      }
      let objects = [];
      let message = '';
      try {
        objects = (await build(page, index)) || [];
      } catch (err) {
        message = util.errorMessage(err);
      }
      if (mine !== token || destroyed) return;
      const kept = page.objects.filter((o) => !(o.meta && excluded.has(o.meta.generator)));
      const scratch = document.createElement('canvas');
      scratch.width = base.width;
      scratch.height = base.height;
      const g = scratch.getContext('2d');
      g.drawImage(base, 0, 0);
      const m = pageToVisualMatrix(page, s);
      g.setTransform(m[0], m[1], m[2], m[3], m[4], m[5]);
      try {
        await paintObjects(g, [...kept, ...objects], { textlayout: ctx.textlayout, loadBitmap: bitmapOf });
      } catch (err) {
        console.warn('[tools] object preview draw failed:', err);
      }
      if (mine !== token || destroyed) return;
      canvas.width = scratch.width;
      canvas.height = scratch.height;
      canvas.style.width = `${Math.round(vis.w * css)}px`;
      canvas.style.height = `${Math.round(vis.h * css)}px`;
      canvas.getContext('2d').drawImage(scratch, 0, 0);
      canvas.dataset.objects = String(objects.length);
      canvas.dataset.page = String(index + 1);
      canvas.dataset.rev = String(mine);
      note.textContent = message || (objects.length ? '' : 'Nothing is added on this page.');
    }
    const refresh = util.debounce(render, 70);
    prev.addEventListener('click', () => {
      index = Math.max(0, index - 1);
      render();
    });
    next.addEventListener('click', () => {
      index = Math.min(doc.pageCount - 1, index + 1);
      render();
    });
    const offFonts = ctx.bus.on('textlayout:fonts', refresh);

    return {
      el: node,
      canvas,
      refresh,
      render,
      get index() {
        return index;
      },
      setIndex(i) {
        index = util.clamp(i, 0, doc.pageCount - 1);
        render();
      },
      destroy() {
        destroyed = true;
        refresh.cancel();
        if (typeof offFonts === 'function') offFonts();
        for (const b of bitmaps.values()) b.close();
        bitmaps.clear();
        bases.clear();
      },
    };
  }

  /**
   * ui.form with a live preview pane on the right.
   *   build(values, page, index) → Promise<objects[]>
   *   existing: number of pages that already carry a set of this generator → a "Remove" button appears
   * Resolves { values } | { remove: true } | null.
   */
  async function formWithPreview(opts) {
    const { doc } = opts;
    let preview = null;
    let removed = false;
    let formApi = null;
    const promise = ctx.ui.form({
      title: opts.title,
      description: opts.description,
      fields: opts.fields,
      values: opts.values,
      submitLabel: opts.submitLabel || 'Apply',
      width: opts.width || 900,
      validate: opts.validate,
      footerNote: opts.existing ? undefined : opts.footerNote,
      onChange: (values, api, name) => {
        if (typeof opts.onChange === 'function') opts.onChange(values, api, name);
        if (preview) preview.refresh();
      },
      onOpen: (api) => {
        formApi = api;
        const dlg = api.dialog;
        dlg.el.classList.add('tl-dlg-preview');
        if (opts.className) dlg.el.classList.add(opts.className);
        preview = createPreview({
          doc,
          exclude: opts.exclude || [],
          initialIndex: ctx.viewer.doc === doc ? ctx.viewer.currentPageIndex : 0,
          build: (page, index) => opts.build(api.values(), page, index),
        });
        const left = el('div.tl-split-form');
        left.append(...dlg.body.childNodes);
        dlg.body.replaceChildren(el('div.tl-split', left, preview.el));
        if (opts.existing && opts.removeLabel) {
          const btn = el('button.btn.tl-remove-existing', { type: 'button', text: opts.removeLabel });
          btn.addEventListener('click', () => {
            removed = true;
            dlg.close(null);
          });
          dlg.footer.prepend(el('span.dlg-footer-note', btn));
        }
        if (typeof opts.onOpen === 'function') opts.onOpen(api, preview);
        preview.render();
      },
    });
    promise.api = () => formApi;
    const values = await promise;
    if (preview) preview.destroy();
    if (removed) return { remove: true };
    return values ? { values } : null;
  }

  // ------------------------------------------------------------------ misc UI
  /** Font families for a select: the three standard families first, then installed fonts. */
  async function fontOptions() {
    try {
      const list = await ctx.textlayout.families();
      return list.map((f) => ({ value: f.family, label: f.standard ? `${f.family} (PDF standard)` : f.family }));
    } catch {
      return ['Helvetica', 'Times', 'Courier'].map((f) => ({ value: f, label: f }));
    }
  }

  /** Remembered form values of a tool (settings key `tools.<name>`), merged over defaults. */
  function recall(name, defaults) {
    const saved = ctx.settings.get(`tools.${name}`, null);
    const out = { ...defaults };
    if (saved && typeof saved === 'object') {
      for (const key of Object.keys(defaults)) {
        if (saved[key] !== undefined && typeof saved[key] === typeof defaults[key]) out[key] = saved[key];
      }
    }
    return out;
  }
  function remember(name, values, keys) {
    const out = {};
    for (const key of keys) if (values[key] !== undefined && values[key] !== null) out[key] = values[key];
    ctx.settings.set(`tools.${name}`, out);
  }

  /** Runs `job(progress)` behind a cancellable progress dialog; a thrown `cancelled` error resolves to null. */
  async function withProgress(title, job, opts = {}) {
    const progress = ctx.ui.progress(title, { cancellable: opts.cancellable !== false, text: opts.text });
    try {
      return await job(progress);
    } catch (err) {
      if (err && err.blaCancelled) return null;
      throw err;
    } finally {
      progress.close();
    }
  }
  const cancelled = () => {
    const err = new Error('Cancelled.');
    err.blaCancelled = true;
    return err;
  };
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

  return {
    activeDoc, hasDoc, units, scopeFields, resolveScope, generatedIds, generatedPageCount, applyGenerated, removeGenerated,
    placeVisual, toPngOrJpeg, createPreview, formWithPreview, fontOptions, recall, remember, withProgress, cancelled, tick,
  };
}
