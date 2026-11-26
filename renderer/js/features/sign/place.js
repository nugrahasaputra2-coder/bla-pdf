// Putting signature images on pages:
//   placer.place(source)            click-to-place of a library entry (or a one-off result of the create dialog)
//   placer.applyToPages(objId, …)   repeat a placed image (typically the initials) on other pages, at the same
//                                   spot relative to the nearest corner AS DISPLAYED (page sizes, crop and
//                                   rotation may differ) — one undo step
//
// A placed signature is an ordinary `image` object (kind 'signature' | 'initials' | 'stamp'), so moving, resizing
// (ratio locked), deleting, copying and exporting are the object layer's job.

import { objectBox } from '../../core/objects.js';
import {
  pageVisualSize, pageToVisualMatrix, visualToPageMatrix, applyToPoint, rotatedRectCorners, boundsOfPoints, normalizeAngle,
} from '../../core/geometry.js';
import { KIND_LABEL, KIND_LABEL_LOWER } from './library.js';

/** Initial width on the page (pt) and the height it must not exceed at that default. */
const DEFAULT_WIDTH = { signature: 150, initials: 60, stamp: 120 };
const MAX_HEIGHT = { signature: 84, initials: 56, stamp: 130 };
export const SIGN_KINDS = ['signature', 'initials', 'stamp'];

export function createPlacer(ctx, library) {
  const { ui, util, settings } = ctx;
  const assetCache = new WeakMap(); // DocModel → Map<key, assetId>
  const placed = new WeakMap(); // DocModel → Map<objectId, sizeKey>   (to remember the size the user gave it)
  let transientSeq = 0;

  const activeDoc = () => (ctx.docs.active && ctx.docs.active.isDocModel ? ctx.docs.active : null);
  const viewing = () => !!activeDoc() && ui.currentView === 'viewer' && ctx.viewer.doc === activeDoc();

  async function assetFor(doc, key, png) {
    let map = assetCache.get(doc);
    if (!map) assetCache.set(doc, (map = new Map()));
    const known = map.get(key);
    if (known && doc.assets.has(known)) return doc.assets.get(known);
    const asset = await doc.addAsset(png, 'image/png');
    map.set(key, asset.id);
    return asset;
  }

  // ---- size memory: the next time the same signature is placed it gets the width the user last gave it
  function harvestSizes(doc) {
    const map = placed.get(doc);
    if (!map || !map.size) return;
    const widths = { ...(settings.get('sign.widths', {}) || {}) };
    let changed = false;
    for (const [objId, sizeKey] of map) {
      const found = doc.findObject(objId);
      if (!found) {
        map.delete(objId);
        continue;
      }
      const w = Math.round(found.obj.w * 10) / 10;
      if (w > 4 && widths[sizeKey] !== w) {
        widths[sizeKey] = w;
        changed = true;
      }
    }
    if (changed) {
      // keep the map small: only entries that still exist in the library (+ the per-kind fallbacks)
      const keep = new Set([...library.list().map((i) => i.id), ...SIGN_KINDS.map((k) => `kind:${k}`)]);
      for (const key of Object.keys(widths)) if (!keep.has(key)) delete widths[key];
      settings.set('sign.widths', widths);
    }
  }

  // Remember a new size soon after the user resized a placed signature (not only at the next placement in the
  // same document: the document may be closed by then).
  const harvestSoon = util.debounce((doc) => {
    if (doc && !doc.disposed) harvestSizes(doc);
  }, 400);
  ctx.bus.on('doc:changed', (e) => {
    if (e && e.kind === 'objects' && e.doc && placed.has(e.doc)) harvestSoon(e.doc);
  });

  function initialSize(kind, pxW, pxH, sizeKey, page) {
    const ratio = pxH / pxW;
    const remembered = Number((settings.get('sign.widths', {}) || {})[sizeKey]);
    let w = remembered > 4 ? remembered : DEFAULT_WIDTH[kind];
    let h = w * ratio;
    if (!(remembered > 4) && h > MAX_HEIGHT[kind]) {
      h = MAX_HEIGHT[kind];
      w = h / ratio;
    }
    if (page) {
      // never larger than 80 % of the page it is going to
      const vis = pageVisualSize(page);
      const fit = Math.min(1, (vis.w * 0.8) / w, (vis.h * 0.8) / h);
      w *= fit;
      h *= fit;
    }
    return { w: Math.round(w * 100) / 100, h: Math.round(h * 100) / 100 };
  }

  /**
   * Click-to-place. `source` = library entry, or { kind, png, width, height } (not saved).
   * Resolves with the stored object, or null when cancelled (Esc / another tool) or impossible.
   */
  async function place(source) {
    const doc = activeDoc();
    if (!doc || !viewing()) {
      ui.toast('Open a document first to place a signature.', { type: 'info' });
      return null;
    }
    const kind = SIGN_KINDS.includes(source.kind) ? source.kind : 'signature';
    const isLibrary = typeof source.pngBase64 === 'string';
    const key = isLibrary ? source.id : `once-${++transientSeq}`;
    const sizeKey = isLibrary ? source.id : `kind:${kind}`;
    let asset;
    try {
      asset = await assetFor(doc, key, isLibrary ? library.bytes(source) : source.png);
    } catch (err) {
      ui.toast(`${KIND_LABEL[kind]} cannot be used. ${util.errorMessage(err)}`, { type: 'error' });
      return null;
    }
    if (doc !== activeDoc() || !viewing()) return null;
    harvestSizes(doc);
    const current = doc.pages[ctx.viewer.currentPageIndex] || doc.pages[0];
    const size = initialSize(kind, asset.width || source.width, asset.height || source.height, sizeKey, current);
    const label = KIND_LABEL_LOWER[kind];
    ui.statusbar.setText(`Click on the page to place the ${label} · Esc to cancel`);
    let stored = null;
    try {
      stored = await ctx.overlay.startPlacement({ obj: { type: 'image', kind, assetId: asset.id, x: 0, y: 0, w: size.w, h: size.h } });
    } finally {
      const node = ui.statusbar.element.querySelector('.statusbar-text');
      if (node && node.textContent.startsWith('Click on the page to place')) ui.statusbar.setText('');
    }
    if (!stored) return null;
    let map = placed.get(doc);
    if (!map) placed.set(doc, (map = new Map()));
    map.set(stored.id, sizeKey);
    ctx.viewer.scrollElement.focus({ preventScroll: true });
    return stored;
  }

  // ------------------------------------------------------------------ repeat on other pages
  /** Bounding box of an object as displayed (visual space of its page) + its on-screen rotation. */
  function visualPlacement(obj, page) {
    const m = pageToVisualMatrix(page);
    const corners = rotatedRectCorners(objectBox(obj), Number(obj.rotation) || 0).map((p) => applyToPoint(m, p.x, p.y));
    return { box: boundsOfPoints(corners), rotation: (Number(obj.rotation) || 0) + (page.rotation || 0) };
  }

  /** The same object for another page: same distance from the same (nearest) corner of the displayed page. */
  function objectForPage(obj, fromPage, toPage) {
    const from = visualPlacement(obj, fromPage);
    const src = pageVisualSize(fromPage);
    const dst = pageVisualSize(toPage);
    const base = objectBox(obj);
    // shrink only when the target page cannot hold it
    const fit = Math.min(1, (dst.w * 0.9) / from.box.w, (dst.h * 0.9) / from.box.h);
    const bw = from.box.w * fit;
    const bh = from.box.h * fit;
    const anchorLeft = from.box.x + from.box.w / 2 <= src.w / 2;
    const anchorTop = from.box.y + from.box.h / 2 <= src.h / 2;
    const marginX = anchorLeft ? from.box.x : src.w - (from.box.x + from.box.w);
    const marginY = anchorTop ? from.box.y : src.h - (from.box.y + from.box.h);
    const vx = util.clamp(anchorLeft ? marginX : dst.w - marginX - bw, 0, Math.max(0, dst.w - bw));
    const vy = util.clamp(anchorTop ? marginY : dst.h - marginY - bh, 0, Math.max(0, dst.h - bh));
    const centre = applyToPoint(visualToPageMatrix(toPage), vx + bw / 2, vy + bh / 2);
    const w = base.w * fit;
    const h = base.h * fit;
    const rotation = normalizeAngle(from.rotation - (toPage.rotation || 0));
    const copy = { type: 'image', kind: obj.kind, assetId: obj.assetId, x: centre.x - w / 2, y: centre.y - h / 2, w, h };
    if (rotation) copy.rotation = rotation;
    if (obj.opacity !== undefined) copy.opacity = obj.opacity;
    return copy;
  }

  /**
   * Repeats the image object `objId` on the pages with the given indexes (its own page is skipped; so are pages
   * that already carry the same image at that spot). One undo step. → number of pages that received a copy.
   */
  function applyToPages(objId, pageIndexes) {
    const doc = activeDoc();
    const found = doc ? doc.findObject(objId) : null;
    if (!found || found.obj.type !== 'image') return 0;
    const { obj, page } = found;
    const label = obj.kind === 'initials' ? 'Initials on multiple pages' : obj.kind === 'stamp' ? 'Stamp on multiple pages' : 'Signature on multiple pages';
    let count = 0;
    doc.transact(label, () => {
      for (const index of pageIndexes) {
        const target = doc.pages[index];
        if (!target || target.id === page.id) continue;
        const copy = objectForPage(obj, page, target);
        const exists = target.objects.some((o) => o.type === 'image' && o.assetId === copy.assetId && Math.abs(o.x - copy.x) < 1 && Math.abs(o.y - copy.y) < 1);
        if (exists) continue;
        doc.addObject(target.id, copy);
        count += 1;
      }
    });
    return count;
  }

  /** The single selected signature-like image, or null. */
  function selectedSignature() {
    const doc = activeDoc();
    const ids = ctx.selection.get();
    if (!doc || ids.length !== 1) return null;
    const found = doc.findObject(ids[0]);
    return found && found.obj.type === 'image' && SIGN_KINDS.includes(found.obj.kind) ? found : null;
  }

  /** Asks which pages, then repeats the object there. → number of pages, or null when cancelled. */
  async function askAndApply(objId) {
    const doc = activeDoc();
    const found = doc ? doc.findObject(objId) : null;
    if (!found) return null;
    const total = doc.pages.length;
    const here = doc.indexOfPage(found.page.id);
    const noun = KIND_LABEL_LOWER[found.obj.kind] || 'signature';
    if (total < 2) {
      ui.toast('This document has only one page.', { type: 'info' });
      return 0;
    }
    const scopes = [
      { value: 'all', label: `All pages (${total} pages)` },
      { value: 'rest', label: here < total - 1 ? `Page ${here + 2} to the last` : 'Next page to the last' },
      { value: 'range', label: 'Specific pages' },
    ];
    const values = await ui.form({
      title: found.obj.kind === 'initials' ? 'Initials on Multiple Pages' : 'Apply to Multiple Pages',
      description: `Copy the ${noun} on page ${here + 1} to other pages. Its position follows the same corner on every page, even when page size or orientation differs.`,
      width: 460,
      submitLabel: 'Apply',
      fields: [
        { name: 'scope', label: 'Apply to', type: 'radio', options: here < total - 1 ? scopes : scopes.filter((s) => s.value !== 'rest'), value: settings.get('sign.applyScope') === 'rest' && here < total - 1 ? 'rest' : 'all' },
        {
          name: 'range',
          label: 'Pages',
          type: 'text',
          placeholder: `e.g. 1-3, 5, 8-${total}`,
          hint: `This document has ${total} pages. Page ${here + 1} already has the ${noun} and is skipped.`,
          visibleIf: { scope: 'range' },
          validate: (v) => (util.parsePageRanges(v, total) ? null : `Enter page numbers or ranges between 1 and ${total}, e.g. 1-3, 5.`),
        },
      ],
    });
    if (!values) return null;
    let indexes;
    if (values.scope === 'range') indexes = util.parsePageRanges(values.range, total) || [];
    else if (values.scope === 'rest') indexes = Array.from({ length: total - here - 1 }, (_, i) => here + 1 + i);
    else indexes = Array.from({ length: total }, (_, i) => i);
    if (values.scope !== 'range') settings.set('sign.applyScope', values.scope);
    if (!doc.findObject(objId)) return 0;
    const count = applyToPages(objId, indexes);
    if (count) {
      ui.toast(`${noun.charAt(0).toUpperCase()}${noun.slice(1)} added to ${count} other page(s).`, {
        type: 'success',
        timeout: 6000,
        action: { label: 'Undo', run: () => doc.canUndo && doc.undo() },
      });
    } else {
      ui.toast('No other pages need it.', { type: 'info' });
    }
    return count;
  }

  return { place, applyToPages, askAndApply, selectedSignature, objectForPage, viewing, DEFAULT_WIDTH };
}
