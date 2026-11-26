// Core commands: file, edit (undo/redo/find), zoom, navigation, page operations, tools, tabs.
// Every command is safe to trigger without a document (enabled() guards), from the Home view, and from menus.

import { isDocModel } from '../core/docmodel.js';
import { createPageOps } from './pageops.js';

const PDF_FILTERS = [{ name: 'PDF Document', extensions: ['pdf'] }];

export function registerViewerCommands(ctx, viewer) {
  const { commands, ui, bla } = ctx;
  const ops = createPageOps(ctx, viewer);
  viewer.pageOps = ops;

  const activeDoc = () => (isDocModel(ctx.docs.active) ? ctx.docs.active : null);
  const hasDoc = () => !!activeDoc();
  /** The viewer is on screen and shows a document. */
  const viewing = () => !!viewer.doc && ui.currentView === 'viewer';
  const pageCount = () => viewer.pageCount;
  const focusViewer = () => viewer.scrollElement.focus({ preventScroll: true });

  /** Short status-bar note that clears itself; it never overwrites a newer message from someone else. */
  let flashTimer = null;
  let flashText = '';
  const statusText = () => ui.statusbar.element.querySelector('.statusbar-text');
  function clearFlash() {
    clearTimeout(flashTimer);
    const node = statusText();
    if (flashText && node && node.textContent === flashText) ui.statusbar.setText('');
    flashText = '';
  }
  function flash(text) {
    clearFlash();
    flashText = text;
    ui.statusbar.setText(text);
    flashTimer = setTimeout(clearFlash, 4000);
  }
  ctx.bus.on('doc:activated', clearFlash);

  // ------------------------------------------------------------------ Berkas
  commands.register({
    id: 'file.open',
    title: 'Open…',
    icon: 'folder-open',
    shortcut: 'Ctrl+O',
    menu: { path: 'File', order: 10, label: '&Open…' },
    run: async () => {
      const files = await bla.dialog.openFiles({ title: 'Open PDF', multi: true, filters: PDF_FILTERS });
      if (files.length) await ctx.docs.openPaths(files.map((f) => f.path));
    },
  });

  commands.register({
    id: 'file.new',
    title: 'New Blank PDF',
    icon: 'file-plus',
    shortcut: 'Ctrl+N',
    menu: { path: 'File', order: 5, label: '&New Blank PDF' },
    run: () => ctx.docs.create(),
  });

  commands.register({
    id: 'file.save',
    title: 'Save',
    icon: 'save',
    shortcut: 'Ctrl+S',
    menu: { path: 'File', order: 20, label: '&Save', separatorBefore: true },
    enabled: () => {
      const doc = activeDoc();
      return !!doc && (doc.dirty || !doc.filePath);
    },
    run: () => ctx.docs.save(activeDoc()),
  });

  commands.register({
    id: 'file.saveAs',
    title: 'Save As…',
    icon: 'save-all',
    shortcut: 'Ctrl+Shift+S',
    menu: { path: 'File', order: 30, label: 'Save &As…' },
    enabled: hasDoc,
    run: () => ctx.docs.saveAs(activeDoc()),
  });

  commands.register({
    id: 'file.saveCopyFlattened',
    title: 'Save Flattened Copy…',
    icon: 'file-check',
    menu: { path: 'File', order: 35, label: 'Save &Flattened Copy (forms become page content)…' },
    enabled: hasDoc,
    run: () => ctx.docs.saveCopy(activeDoc(), { flattenForms: true, title: 'Save Flattened Copy', suffix: ' (flattened)' }),
  });

  commands.register({
    id: 'file.print',
    title: 'Print…',
    icon: 'printer',
    shortcut: 'Ctrl+P',
    menu: { path: 'File', order: 40, label: '&Print…', separatorBefore: true },
    enabled: hasDoc,
    run: () => ctx.docs.print(activeDoc()),
  });

  commands.register({
    id: 'file.showInFolder',
    title: 'Show in Folder',
    icon: 'folder',
    menu: { path: 'File', order: 50, separatorBefore: true },
    enabled: () => !!(activeDoc() && activeDoc().filePath),
    run: () => bla.shell.showItemInFolder(activeDoc().filePath),
  });

  commands.register({
    id: 'file.close',
    title: 'Close Document',
    icon: 'x',
    shortcut: 'Ctrl+W',
    menu: { path: 'File', order: 60, label: '&Close Document' },
    enabled: hasDoc,
    run: () => ctx.docs.close(activeDoc()),
  });

  // ------------------------------------------------------------------ Edit
  commands.register({
    id: 'edit.undo',
    title: 'Undo',
    icon: 'undo-2',
    shortcut: 'Ctrl+Z',
    menu: { path: 'Edit', order: 10, label: '&Undo' },
    enabled: () => !!(activeDoc() && activeDoc().canUndo),
    run: () => {
      const doc = activeDoc();
      const label = doc.undoLabel;
      if (doc.undo()) flash(`Undone: ${label}`);
    },
  });

  commands.register({
    id: 'edit.redo',
    title: 'Redo',
    icon: 'redo-2',
    shortcut: ['Ctrl+Y', 'Ctrl+Shift+Z'],
    menu: { path: 'Edit', order: 20, label: '&Redo' },
    enabled: () => !!(activeDoc() && activeDoc().canRedo),
    run: () => {
      const doc = activeDoc();
      const label = doc.redoLabel;
      if (doc.redo()) flash(`Redone: ${label}`);
    },
  });

  commands.register({
    id: 'edit.find',
    title: 'Find…',
    icon: 'search',
    shortcut: 'Ctrl+F',
    menu: { path: 'Edit', order: 300, label: '&Find…', separatorBefore: true },
    enabled: viewing,
    run: () => viewer.search.open(),
  });

  commands.register({
    id: 'edit.findNext',
    title: 'Find Next',
    icon: 'chevron-down',
    shortcut: 'F3',
    menu: { path: 'Edit', order: 310 },
    enabled: () => viewing() && viewer.search.count > 0,
    run: () => viewer.search.next(),
  });

  commands.register({
    id: 'edit.findPrev',
    title: 'Find Previous',
    icon: 'chevron-up',
    shortcut: 'Shift+F3',
    menu: { path: 'Edit', order: 320 },
    enabled: () => viewing() && viewer.search.count > 0,
    run: () => viewer.search.prev(),
  });

  // ------------------------------------------------------------------ Tampilan: zoom
  commands.register({
    id: 'view.zoomIn',
    title: 'Zoom In',
    icon: 'zoom-in',
    shortcut: 'Ctrl+Plus',
    repeat: true,
    menu: { path: 'View', order: 10 },
    enabled: () => viewing() && viewer.zoom < viewer.MAX_ZOOM - 1e-3,
    run: () => viewer.zoomIn(),
  });

  commands.register({
    id: 'view.zoomOut',
    title: 'Zoom Out',
    icon: 'zoom-out',
    shortcut: 'Ctrl+Minus',
    repeat: true,
    menu: { path: 'View', order: 20 },
    enabled: () => viewing() && viewer.zoom > viewer.MIN_ZOOM + 1e-3,
    run: () => viewer.zoomOut(),
  });

  commands.register({
    id: 'view.fitPage',
    title: 'Fit Page',
    icon: 'fit-page',
    shortcut: 'Ctrl+0',
    menu: { path: 'View', order: 30, separatorBefore: true },
    enabled: viewing,
    checked: () => viewing() && viewer.zoomMode === 'fit-page',
    run: () => viewer.setZoom('fit-page'),
  });

  commands.register({
    id: 'view.actual',
    title: 'Actual Size (100%)',
    icon: 'scan',
    shortcut: 'Ctrl+1',
    menu: { path: 'View', order: 40 },
    enabled: viewing,
    checked: () => viewing() && viewer.zoomMode === 'actual',
    run: () => viewer.setZoom('actual'),
  });

  commands.register({
    id: 'view.fitWidth',
    title: 'Fit Width',
    icon: 'fit-width',
    shortcut: 'Ctrl+2',
    menu: { path: 'View', order: 50 },
    enabled: viewing,
    checked: () => viewing() && viewer.zoomMode === 'fit-width',
    run: () => viewer.setZoom('fit-width'),
  });

  commands.register({
    id: 'view.twoPages',
    title: 'Two-Page View',
    icon: 'columns-2',
    menu: { path: 'View', order: 60, separatorBefore: true },
    enabled: viewing,
    checked: () => viewer.layout === 'double',
    run: () => viewer.setLayout(viewer.layout === 'double' ? 'single' : 'double'),
  });

  // ------------------------------------------------------------------ Tampilan: navigation
  /** PageUp / PageDown: one screen at a time, the way every reader scrolls a continuous document. */
  function scrollScreen(direction) {
    const scroller = viewer.scrollElement;
    scroller.scrollTop += direction * Math.max(80, scroller.clientHeight - 60);
  }

  commands.register({
    id: 'nav.first',
    title: 'First Page',
    icon: 'page-first',
    shortcut: 'Home',
    menu: { path: 'View', order: 300, separatorBefore: true },
    enabled: () => viewing() && (viewer.currentPageIndex > 0 || viewer.scrollElement.scrollTop > 0),
    run: () => viewer.scrollToPage(0),
  });

  commands.register({
    id: 'nav.prev',
    title: 'Previous Page',
    icon: 'page-prev',
    shortcut: 'Left',
    repeat: true,
    menu: { path: 'View', order: 310 },
    enabled: () => viewing() && viewer.currentPageIndex > 0,
    run: () => viewer.scrollToPage(viewer.currentPageIndex - 1),
  });

  commands.register({
    id: 'nav.next',
    title: 'Next Page',
    icon: 'page-next',
    shortcut: 'Right',
    repeat: true,
    menu: { path: 'View', order: 320 },
    enabled: () => viewing() && viewer.currentPageIndex < pageCount() - 1,
    run: () => viewer.scrollToPage(viewer.currentPageIndex + 1),
  });

  commands.register({
    id: 'nav.last',
    title: 'Last Page',
    icon: 'page-last',
    shortcut: 'End',
    menu: { path: 'View', order: 330 },
    enabled: () => viewing() && viewer.currentPageIndex < pageCount() - 1,
    run: () => viewer.scrollToPage(pageCount() - 1),
  });

  commands.register({
    id: 'nav.screenUp',
    title: 'Scroll Up One Screen',
    shortcut: 'PageUp',
    repeat: true,
    enabled: viewing,
    run: () => scrollScreen(-1),
  });

  commands.register({
    id: 'nav.screenDown',
    title: 'Scroll Down One Screen',
    shortcut: 'PageDown',
    repeat: true,
    enabled: viewing,
    run: () => scrollScreen(1),
  });

  commands.register({
    id: 'nav.goto',
    title: 'Go to Page…',
    icon: 'hash',
    shortcut: 'Ctrl+G',
    menu: { path: 'View', order: 340 },
    enabled: viewing,
    run: async () => {
      if (viewer.chrome.focusPageBox()) return;
      const count = pageCount();
      const value = await ui.prompt(`Page number (1–${count})`, {
        title: 'Go to Page',
        value: String(viewer.currentPageIndex + 1),
        okLabel: 'Open',
        validate: (v) => {
          const n = Number.parseInt(v, 10);
          return Number.isFinite(n) && n >= 1 && n <= count ? null : `Enter a number from 1 to ${count}.`;
        },
      });
      if (value !== null) viewer.scrollToPage(Number.parseInt(value, 10) - 1);
    },
  });

  // ------------------------------------------------------------------ Tampilan: tabs
  function cycleTab(direction) {
    const list = ctx.docs.list;
    if (!list.length) return;
    const index = list.indexOf(ctx.docs.active);
    const next = list[(index + direction + list.length) % list.length];
    ctx.docs.activate(next);
    ui.showDocumentView();
  }

  commands.register({
    id: 'view.nextTab',
    title: 'Next Tab',
    shortcut: 'Ctrl+Tab',
    menu: { path: 'View', order: 700, separatorBefore: true },
    enabled: () => ctx.docs.list.length > 1,
    run: () => cycleTab(1),
  });

  commands.register({
    id: 'view.prevTab',
    title: 'Previous Tab',
    shortcut: 'Ctrl+Shift+Tab',
    menu: { path: 'View', order: 710 },
    enabled: () => ctx.docs.list.length > 1,
    run: () => cycleTab(-1),
  });

  // ------------------------------------------------------------------ Halaman
  const targets = () => viewer.targetPageIds();

  commands.register({
    id: 'page.rotateCw',
    title: 'Rotate Clockwise',
    icon: 'rotate-cw',
    shortcut: 'Ctrl+Shift+]',
    menu: { path: 'Page', order: 100 },
    enabled: viewing,
    run: () => ops.rotate(viewer.doc, targets(), 90),
  });

  commands.register({
    id: 'page.rotateCcw',
    title: 'Rotate Counterclockwise',
    icon: 'rotate-ccw',
    shortcut: 'Ctrl+Shift+[',
    menu: { path: 'Page', order: 110 },
    enabled: viewing,
    run: () => ops.rotate(viewer.doc, targets(), -90),
  });

  commands.register({
    id: 'page.insertBlank',
    title: 'Insert Blank Page',
    icon: 'file-plus',
    menu: { path: 'Page', order: 200, separatorBefore: true },
    enabled: viewing,
    run: () => {
      const ids = targets();
      ops.insertBlank(viewer.doc, ids[ids.length - 1], 'after');
    },
  });

  commands.register({
    id: 'page.duplicate',
    title: 'Duplicate Pages',
    icon: 'copy',
    menu: { path: 'Page', order: 210 },
    enabled: viewing,
    run: () => ops.duplicate(viewer.doc, targets()),
  });

  commands.register({
    id: 'page.delete',
    title: 'Delete Pages',
    icon: 'trash-2',
    menu: { path: 'Page', order: 220 },
    enabled: () => viewing() && pageCount() > 1,
    run: () => ops.remove(viewer.doc, targets()),
  });

  // ------------------------------------------------------------------ Alat
  commands.register({
    id: 'tool.select',
    title: 'Select',
    icon: 'mouse-pointer-2',
    shortcut: 'V',
    menu: { path: 'Tools', order: 10, label: '&Select' },
    enabled: viewing,
    checked: () => ctx.tools.active === 'select',
    run: () => {
      ctx.tools.activate('select');
      focusViewer();
    },
  });

  commands.register({
    id: 'tool.hand',
    title: 'Hand Tool',
    icon: 'hand',
    shortcut: 'H',
    menu: { path: 'Tools', order: 20, label: '&Hand Tool' },
    enabled: viewing,
    checked: () => ctx.tools.active === 'hand',
    run: () => {
      ctx.tools.activate('hand');
      focusViewer();
    },
  });
}
