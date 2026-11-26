// Toolbar and status-bar widgets of the viewer: page box ("3 / 80", editable), zoom box (editable percent +
// menu with Sesuai Lebar / Sesuai Halaman / Ukuran Asli and common percentages), and the status-bar read-outs.

import { el, clamp } from '../core/util.js';
import { pageVisualSize } from '../core/geometry.js';

const ZOOM_PRESETS = [0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4];
const MM_PER_PT = 25.4 / 72;

export function createViewerChrome(ctx, viewer) {
  const { ui } = ctx;
  const percent = (z) => `${Math.round(z * 100)}%`;

  // ------------------------------------------------------------------ page box
  const pageInput = el('input.input.input-sm.bla-page-input', {
    type: 'text',
    inputMode: 'numeric',
    autocomplete: 'off',
    spellcheck: false,
    'aria-label': 'Page number',
  });
  const pageTotal = el('span.bla-page-total', { text: '/ 0' });
  const pageBox = el('div.bla-page-box', pageInput, pageTotal);
  ui.setTip(pageInput, 'Type a page number and press Enter', 'Ctrl+G');

  function paintPage() {
    const count = viewer.pageCount;
    pageInput.disabled = !viewer.doc;
    pageTotal.textContent = `/ ${count}`;
    if (document.activeElement !== pageInput) pageInput.value = viewer.doc && count ? String(viewer.currentPageIndex + 1) : '';
    pageInput.style.width = `${Math.max(2, String(count).length) * 8 + 20}px`;
  }

  function commitPage() {
    const count = viewer.pageCount;
    const n = Number.parseInt(pageInput.value.trim(), 10);
    if (viewer.doc && Number.isFinite(n) && count) {
      viewer.scrollToPage(clamp(n, 1, count) - 1);
      if (n < 1 || n > count) ui.toast(`This document has ${count} page(s).`, { type: 'info', timeout: 2200 });
    }
    pageInput.value = viewer.doc && count ? String(viewer.currentPageIndex + 1) : '';
  }

  pageInput.addEventListener('focus', () => pageInput.select());
  pageInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      commitPage();
      pageInput.select();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      pageInput.blur();
      viewer.scrollElement.focus({ preventScroll: true });
    }
  });
  pageInput.addEventListener('blur', paintPage);

  // ------------------------------------------------------------------ zoom box
  const zoomInput = el('input.input.input-sm.bla-zoom-input', { type: 'text', autocomplete: 'off', spellcheck: false, 'aria-label': 'Zoom level' });
  const zoomMenuBtn = el('button.btn.btn-icon.bla-zoom-menu', { type: 'button', 'aria-label': 'Zoom options' }, ui.icon('chevron-down'));
  const zoomBox = el('div.bla-zoom-box', zoomInput, zoomMenuBtn);
  ui.setTip(zoomInput, 'Type a zoom percentage and press Enter');
  ui.setTip(zoomMenuBtn, 'Zoom options');

  function paintZoom() {
    zoomInput.disabled = !viewer.doc;
    zoomMenuBtn.disabled = !viewer.doc;
    if (document.activeElement !== zoomInput) zoomInput.value = viewer.doc ? percent(viewer.zoom) : '';
  }

  function commitZoom() {
    const value = Number.parseFloat(zoomInput.value.replace(',', '.').replace(/[^\d.]/g, ''));
    if (viewer.doc && Number.isFinite(value) && value > 0) viewer.setZoom(clamp(value / 100, viewer.MIN_ZOOM, viewer.MAX_ZOOM));
    zoomInput.value = viewer.doc ? percent(viewer.zoom) : '';
  }

  zoomInput.addEventListener('focus', () => zoomInput.select());
  zoomInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      commitZoom();
      zoomInput.select();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      zoomInput.blur();
      viewer.scrollElement.focus({ preventScroll: true });
    }
  });
  zoomInput.addEventListener('blur', paintZoom);
  zoomMenuBtn.addEventListener('click', () => {
    const mode = viewer.zoomMode;
    ui.popupMenu(
      zoomBox,
      [
        { label: 'Fit Width', icon: 'fit-width', shortcut: ctx.commands.shortcutLabel('view.fitWidth'), checked: mode === 'fit-width', run: () => viewer.setZoom('fit-width') },
        { label: 'Fit Page', icon: 'fit-page', shortcut: ctx.commands.shortcutLabel('view.fitPage'), checked: mode === 'fit-page', run: () => viewer.setZoom('fit-page') },
        { label: 'Actual Size', shortcut: ctx.commands.shortcutLabel('view.actual'), checked: mode === 'actual', run: () => viewer.setZoom('actual') },
        { separator: true },
        ...ZOOM_PRESETS.map((z) => ({ label: percent(z), checked: mode === 'custom' && Math.abs(viewer.zoom - z) < 0.005, run: () => viewer.setZoom(z) })),
      ],
      { align: 'start' }
    );
  });

  // ------------------------------------------------------------------ status bar
  const statusPage = el('span.bla-status-page');
  const statusSize = el('span.bla-status-size');
  const statusZoom = el('span.bla-status-zoom');

  function paintStatus() {
    const doc = viewer.doc;
    const count = viewer.pageCount;
    if (!doc || !count) {
      statusPage.textContent = '';
      statusSize.textContent = '';
      statusZoom.textContent = '';
      return;
    }
    const index = clamp(viewer.currentPageIndex, 0, count - 1);
    const page = doc.pages[index];
    const size = page ? pageVisualSize(page) : null;
    statusPage.textContent = `Page ${index + 1} of ${count}`;
    statusSize.textContent = size ? `${Math.round(size.w * MM_PER_PT)} × ${Math.round(size.h * MM_PER_PT)} mm` : '';
    statusZoom.textContent = percent(viewer.zoom);
  }

  function paint() {
    paintPage();
    paintZoom();
    paintStatus();
  }

  // ------------------------------------------------------------------ registration
  ui.toolbar.add({ command: 'file.open', section: 'file', order: 10 });
  ui.toolbar.add({ command: 'file.save', section: 'file', order: 20 });
  ui.toolbar.add({ command: 'file.print', section: 'file', order: 30 });
  ui.toolbar.add({ command: 'edit.undo', section: 'file', order: 50, separatorBefore: true });
  ui.toolbar.add({ command: 'edit.redo', section: 'file', order: 60 });

  ui.toolbar.add({ command: 'nav.prev', section: 'nav', order: 10 });
  ui.toolbar.add({ id: 'viewer.pageBox', element: pageBox, section: 'nav', order: 20 });
  ui.toolbar.add({ command: 'nav.next', section: 'nav', order: 30 });

  ui.toolbar.add({ command: 'view.zoomOut', section: 'zoom', order: 10 });
  ui.toolbar.add({ id: 'viewer.zoomBox', element: zoomBox, section: 'zoom', order: 20 });
  ui.toolbar.add({ command: 'view.zoomIn', section: 'zoom', order: 30 });

  ui.toolbar.add({ command: 'tool.select', section: 'tools', order: 1 });
  ui.toolbar.add({ command: 'tool.hand', section: 'tools', order: 2 });
  ui.toolbar.add({ command: 'page.rotateCcw', section: 'tools', order: 4, separatorBefore: true });
  ui.toolbar.add({ command: 'page.rotateCw', section: 'tools', order: 5 });

  ui.toolbar.add({ command: 'edit.find', section: 'right', order: 100 });

  ui.statusbar.add({ id: 'viewer.page', section: 'right', order: 10, element: statusPage });
  ui.statusbar.add({ id: 'viewer.size', section: 'right', order: 20, element: statusSize });
  ui.statusbar.add({ id: 'viewer.zoom', section: 'right', order: 30, element: statusZoom });

  ctx.bus.on('view:changed', paint);
  ctx.bus.on('doc:changed', (e) => {
    if (e && e.doc === viewer.doc && e.kind === 'pages') paint();
  });
  paint();

  return {
    /** Puts the caret into the page box (Ctrl+G). Returns false when the toolbar is not visible. */
    focusPageBox() {
      if (!pageInput.isConnected || pageInput.offsetParent === null || pageInput.disabled) return false;
      pageInput.focus();
      pageInput.select();
      return true;
    },
    pageInput,
    zoomInput,
  };
}
