// Cuplikan (tool.snapshot): drag an area of a page → PNG on the clipboard at twice the on-screen resolution;
// the toast offers "Simpan PNG…" (also command tool.snapshotSave for the last snapshot).

import { pageVisualSize, pageToVisualMatrix, visualToPageMatrix, applyToPoint } from '../../core/geometry.js';

const MAX_PAGE_PIXELS = 48e6;

export function createSnapshot(ctx, common) {
  const { util, ui } = ctx;
  const { el } = util;

  /** Facts about the last snapshot (JSON-safe; the PNG bytes live in `lastBytes`). */
  const api = { last: null };
  let lastBytes = null;
  let snap = null; // { doc, page, pageView, x0, y0, x1, y1, box }

  const viewerDoc = () => (ui.currentView === 'viewer' && ctx.viewer.doc && !ctx.viewer.doc.disposed ? ctx.viewer.doc : null);

  const visualPoint = (page, x, y) => {
    const p = applyToPoint(pageToVisualMatrix(page, 1), x, y);
    const v = pageVisualSize(page);
    return { x: util.clamp(p.x, 0, v.w), y: util.clamp(p.y, 0, v.h) };
  };
  function snapRect() {
    const a = visualPoint(snap.page, snap.x0, snap.y0);
    const b = visualPoint(snap.page, snap.x1, snap.y1);
    return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y) };
  }
  function drawBox() {
    if (!snap) return;
    const r = snapRect();
    const inv = visualToPageMatrix(snap.page, 1);
    const p1 = applyToPoint(inv, r.x, r.y);
    const p2 = applyToPoint(inv, r.x + r.w, r.y + r.h);
    const c1 = snap.pageView.pageToClient(p1.x, p1.y);
    const c2 = snap.pageView.pageToClient(p2.x, p2.y);
    Object.assign(snap.box.style, { left: `${Math.min(c1.x, c2.x)}px`, top: `${Math.min(c1.y, c2.y)}px`, width: `${Math.abs(c2.x - c1.x)}px`, height: `${Math.abs(c2.y - c1.y)}px` });
    snap.box.dataset.size = common.units.size(r.w, r.h);
  }
  function endSnap() {
    if (snap && snap.box) snap.box.remove();
    snap = null;
  }

  /**
   * Renders `rect` (visual space of `page`, pt) to PNG and copies it to the clipboard.
   * opts: { scale? (px per pt; default 2 × the viewer's scale), copy?: true } → api.last
   */
  async function copyRegion(doc, page, rect, opts = {}) {
    const wanted = Number(opts.scale) > 0 ? Number(opts.scale) : util.clamp(2 * (ctx.viewer.scale || 1), 2, 12);
    const full = await ctx.viewer.renderPageToCanvas(doc, page.id, { scale: wanted, maxPixels: MAX_PAGE_PIXELS, withObjects: true });
    const vis = pageVisualSize(page);
    const s = full.width / vis.w; // the scale really used (pixel limit)
    const out = document.createElement('canvas');
    out.width = Math.max(1, Math.round(rect.w * s));
    out.height = Math.max(1, Math.round(rect.h * s));
    out.getContext('2d').drawImage(full, Math.round(rect.x * s), Math.round(rect.y * s), out.width, out.height, 0, 0, out.width, out.height);
    full.width = 0;
    full.height = 0;
    const blob = await new Promise((resolve) => out.toBlob(resolve, 'image/png'));
    if (!blob) throw new Error('The snapshot image could not be created.');
    lastBytes = new Uint8Array(await blob.arrayBuffer());
    api.last = {
      width: out.width, height: out.height, page: doc.indexOfPage(page.id) + 1, bytes: lastBytes.length, scale: s,
      ratio: s / (ctx.viewer.scale || 1), copied: false, name: `${util.safeFileName(util.stripExt(doc.name), 'Document')}_page-${doc.indexOfPage(page.id) + 1}_snapshot.png`,
    };
    ctx.commands.refresh();
    if (opts.copy !== false) {
      try {
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
        api.last.copied = true;
      } catch (err) {
        console.warn('[tools] copy to clipboard failed:', err);
      }
    }
    return api.last;
  }

  /** Saves the last snapshot as a PNG file (save dialog). → path | null */
  async function saveLast() {
    if (!lastBytes || !api.last) {
      ui.toast('No snapshot yet. Choose the Snapshot tool and drag an area on the page.', { type: 'info' });
      return null;
    }
    const path = await ctx.bla.dialog.saveFile({ title: 'Save Snapshot', defaultPath: api.last.name, filters: [{ name: 'PNG image', extensions: ['png'] }] });
    if (!path) return null;
    try {
      await ctx.bla.fs.write(path, lastBytes);
    } catch (err) {
      await ui.alert('The snapshot could not be saved.', { title: 'Save Snapshot', detail: util.errorMessage(err), type: 'error' });
      return null;
    }
    ui.toast(`Snapshot saved: ${ctx.bla.fs.basename(path)}`, { type: 'success', timeout: 6000, action: { label: 'Show in Folder', run: () => ctx.bla.shell.showItemInFolder(path) } });
    return path;
  }

  async function capture(doc, page, rect) {
    try {
      const last = await copyRegion(doc, page, rect);
      const dims = `${last.width} × ${last.height} px`;
      ui.toast(last.copied ? `Snapshot copied to the clipboard (${dims}).` : `Snapshot ready (${dims}), but the clipboard could not be accessed.`, {
        type: last.copied ? 'success' : 'info',
        timeout: 8000,
        action: { label: 'Save PNG…', run: () => saveLast() },
      });
    } catch (err) {
      ui.toast(util.errorMessage(err), { type: 'error' });
    }
  }

  ctx.tools.register({
    id: 'snapshot',
    title: 'Snapshot',
    icon: 'scan',
    cursor: 'crosshair',
    onActivate: () => ui.statusbar.setText('Drag on the page to copy an area as an image. Esc to cancel.'),
    onDeactivate: () => {
      endSnap();
      ui.statusbar.setText('');
    },
    onPointerDown: (e, hit) => {
      if (!hit.pageView || !hit.page) return;
      e.preventDefault();
      endSnap();
      const box = el('div.tl-snap-box');
      document.body.append(box);
      snap = { doc: ctx.viewer.doc, page: hit.page, pageView: hit.pageView, x0: hit.x, y0: hit.y, x1: hit.x, y1: hit.y, box };
      drawBox();
    },
    onPointerMove: (e, hit) => {
      if (!snap || !hit.dragging || hit.x == null) return;
      snap.x1 = hit.x;
      snap.y1 = hit.y;
      drawBox();
    },
    onPointerUp: (e, hit) => {
      if (!snap) return;
      if (hit && hit.x != null) {
        snap.x1 = hit.x;
        snap.y1 = hit.y;
      }
      const { doc, page } = snap;
      const rect = snapRect();
      endSnap();
      if (rect.w < 4 || rect.h < 4) {
        ui.toast('Drag to select an area — a click is not enough.', { timeout: 3000 });
        return;
      }
      capture(doc, page, rect);
      ctx.tools.finish();
    },
    onKeyDown: (e) => {
      if (e.key === 'Escape' && snap) {
        endSnap();
        return true;
      }
      return false;
    },
  });

  function register() {
    ctx.commands.register({
      id: 'tool.snapshot',
      title: 'Snapshot',
      icon: 'scan',
      shortcut: 'G',
      menu: { path: 'Tools', order: 30, label: '&Snapshot (copy area as image)' },
      enabled: () => !!viewerDoc(),
      checked: () => ctx.tools.active === 'snapshot',
      run: () => (ctx.tools.active === 'snapshot' ? ctx.tools.reset() : ctx.tools.activate('snapshot')),
    });
    ctx.commands.register({
      id: 'tool.snapshotSave',
      title: 'Save Last Snapshot as PNG',
      icon: 'download',
      menu: { path: 'Tools', order: 32, label: 'Save Last Snapshot as &PNG…' },
      enabled: () => !!lastBytes,
      run: () => saveLast(),
    });
    ui.toolbar.add({ command: 'tool.snapshot', section: 'tools', order: 50 });
    ui.toolsPanel.add({ command: 'tool.snapshot', category: 'More', description: 'Copy a page area to the clipboard as an image', keywords: 'snapshot screenshot capture copy image cuplikan jepret salin gambar tangkap layar', home: false, order: 30 });
  }

  api.register = register;
  api.copyRegion = copyRegion;
  api.saveLast = saveLast;
  api.bytes = () => lastBytes;
  return api;
}
