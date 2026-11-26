// Fitur SUSUN HALAMAN, GABUNG, PISAH:
//   tampilan grid "Susun Halaman" (view.js) · operasi halaman bersama (ops.js) · gabung file (merge.js)
//   · pisahkan dokumen (split.js) · thumbnail (thumbs.js).
// The core page commands (page.rotateCw/Ccw, insertBlank, duplicate, delete) are re-registered here so they act on
// the grid's selection while "Susun Halaman" is shown and on the viewer's target pages otherwise.
// Contract: ARCHITECTURE.md "F6 — Susun halaman, gabung & pisah".

import { createThumbService } from './thumbs.js';
import { createOps } from './ops.js';
import { createOrganizeView } from './view.js';
import { createMerge } from './merge.js';
import { createSplit } from './split.js';

export function init(ctx) {
  const { commands, ui, bus } = ctx;
  const viewer = ctx.viewer;

  const thumbs = createThumbService(ctx);
  let view = null;
  const ops = createOps(ctx, {
    reveal(doc, ids) {
      if (view && view.active && view.doc === doc) view.reveal(ids);
      else if (viewer.doc === doc && ids.length) {
        // viewer contract (core): the reader lands on the first new/affected page
        const first = Math.min(...ids.map((id) => doc.indexOfPage(id)).filter((i) => i >= 0));
        if (Number.isFinite(first)) viewer.scrollToPage(first);
        viewer.pageSelection.set(ids);
      }
    },
  });
  view = createOrganizeView(ctx, { thumbs, ops });
  const merge = createMerge(ctx);
  const split = createSplit(ctx);

  // ------------------------------------------------------------------ targets
  const inGrid = () => ui.currentView === 'organize' && !!view.doc;
  const doc = () => (inGrid() ? view.doc : ui.currentView === 'viewer' ? viewer.doc : null);
  const pageCount = () => (doc() ? doc().pages.length : 0);
  const hasDoc = () => !!doc();

  /** Pages an action applies to: the grid selection (or its lead page) / the viewer's target pages. */
  function targets() {
    const d = doc();
    if (!d) return [];
    if (inGrid()) {
      const ids = view.selection().filter((id) => d.indexOfPage(id) >= 0);
      if (ids.length) return ids;
      const st = view.state();
      const page = d.pages[st.lead >= 0 ? st.lead : 0];
      return page ? [page.id] : [];
    }
    return viewer.targetPageIds();
  }
  const refIndex = () => {
    const d = doc();
    const ids = targets();
    return ids.length ? Math.max(...ids.map((id) => d.indexOfPage(id))) : 0;
  };
  /** Gap (0…count) from args.at, or right after the last target page. */
  const gapFrom = (args) => (args && Number.isInteger(args.at) ? args.at : refIndex() + 1);

  // ------------------------------------------------------------------ view switch
  commands.register({
    id: 'page.organize',
    title: 'Organize Pages',
    icon: 'layout-grid',
    shortcut: 'Ctrl+Shift+O',
    menu: { path: 'Page', order: 10 },
    enabled: () => !!ctx.docs.active && !!ctx.docs.active.isDocModel,
    checked: () => ui.currentView === 'organize',
    run: () => {
      if (ui.currentView === 'organize') return ui.showView('viewer');
      return ui.showView('organize');
    },
  });

  // ------------------------------------------------------------------ page commands (override of the core ones)
  commands.register({
    id: 'page.rotateCw',
    title: 'Rotate Clockwise',
    icon: 'rotate-cw',
    shortcut: 'Ctrl+Shift+]',
    menu: { path: 'Page', order: 100, separatorBefore: true },
    enabled: hasDoc,
    run: () => ops.rotate(doc(), targets(), 90),
  });
  commands.register({
    id: 'page.rotateCcw',
    title: 'Rotate Counterclockwise',
    icon: 'rotate-ccw',
    shortcut: 'Ctrl+Shift+[',
    menu: { path: 'Page', order: 110 },
    enabled: hasDoc,
    run: () => ops.rotate(doc(), targets(), -90),
  });
  commands.register({
    id: 'page.rotate',
    title: 'Rotate Pages…',
    icon: 'refresh-cw',
    menu: { path: 'Page', order: 120 },
    enabled: hasDoc,
    run: () => ops.rotateDialog(doc(), targets()),
  });

  commands.register({
    id: 'page.insert',
    title: 'Insert Pages…',
    icon: 'file-plus',
    // no menu entry of its own: the native menu has the submenu "Sisipkan" below; this chooser serves the tools panel
    enabled: hasDoc,
    run: (args) => ops.insertChooser(doc(), { at: args && Number.isInteger(args.at) ? args.at : null, targetIds: targets() }),
  });
  commands.register({
    id: 'page.insertBlank',
    title: 'Insert Blank Page',
    icon: 'file-plus',
    menu: { path: 'Page', submenu: 'Insert', order: 201, separatorBefore: true, label: 'Blank Page (same size)' },
    enabled: hasDoc,
    run: (args) => {
      const d = doc();
      const at = gapFrom(args);
      const ref = d.pages[Math.min(Math.max(at - 1, 0), d.pages.length - 1)];
      return ops.insertBlankQuick(d, at, ref ? ref.id : null);
    },
  });
  commands.register({
    id: 'page.insertBlankDialog',
    title: 'Insert Blank Pages…',
    icon: 'file',
    menu: { path: 'Page', submenu: 'Insert', order: 202, label: 'Blank Page with Another Size…' },
    enabled: hasDoc,
    run: (args) => ops.insertBlankDialog(doc(), { at: args && Number.isInteger(args.at) ? args.at : null, targetIds: targets() }),
  });
  commands.register({
    id: 'page.insertFile',
    title: 'Insert from PDF File…',
    icon: 'file-input',
    menu: { path: 'Page', submenu: 'Insert', order: 203, label: 'From PDF File…' },
    enabled: hasDoc,
    run: (args) => ops.insertFromFiles(doc(), { kind: 'pdf', inputs: args && args.inputs, at: args && Number.isInteger(args.at) ? args.at : null, targetIds: targets() }),
  });
  commands.register({
    id: 'page.insertImage',
    title: 'Insert from Image…',
    icon: 'image-plus',
    menu: { path: 'Page', submenu: 'Insert', order: 204, label: 'From Image…' },
    enabled: hasDoc,
    run: (args) => ops.insertFromFiles(doc(), { kind: 'image', inputs: args && args.inputs, at: args && Number.isInteger(args.at) ? args.at : null, targetIds: targets() }),
  });

  commands.register({
    id: 'page.duplicate',
    title: 'Duplicate Pages',
    icon: 'copy',
    menu: { path: 'Page', order: 210, separatorBefore: true },
    enabled: hasDoc,
    run: () => ops.duplicate(doc(), targets()),
  });
  commands.register({
    id: 'page.extract',
    title: 'Extract Pages…',
    icon: 'file-output',
    menu: { path: 'Page', order: 212 },
    enabled: hasDoc,
    run: () => ops.extract(doc(), targets()),
  });
  commands.register({
    id: 'page.replace',
    title: 'Replace Pages…',
    icon: 'replace',
    menu: { path: 'Page', order: 214 },
    enabled: hasDoc,
    run: () => ops.replace(doc(), targets()),
  });
  commands.register({
    id: 'page.reverse',
    title: 'Reverse Page Order',
    icon: 'arrow-up-down',
    menu: { path: 'Page', order: 216 },
    enabled: () => pageCount() > 1,
    run: () => {
      const ids = targets();
      return ops.reverse(doc(), ids.length > 1 ? ids : doc().pages.map((p) => p.id));
    },
  });
  commands.register({
    id: 'page.delete',
    title: 'Delete Pages',
    icon: 'trash-2',
    menu: { path: 'Page', order: 220 },
    enabled: () => pageCount() > 1,
    // viewer: always ask (core contract); grid: only for several pages (the selection is visible there)
    run: (args) => ops.remove(doc(), targets(), { confirm: (args && args.confirm) || (inGrid() ? 'many' : 'always') }),
  });

  commands.register({
    id: 'page.split',
    title: 'Split PDF…',
    icon: 'scissors',
    menu: { path: 'Page', order: 300, separatorBefore: true },
    enabled: () => pageCount() > 1,
    run: (args) => split.open(doc(), args && args.mode ? { mode: args.mode } : {}),
  });
  commands.register({
    id: 'file.merge',
    title: 'Combine Files…',
    icon: 'combine',
    menu: { path: 'File', order: 150 },
    enabled: () => true,
    run: (args) => merge.open({ inputs: args && args.inputs }),
  });

  // ------------------------------------------------------------------ toolbar + Semua Alat
  ui.toolbar.add({ command: 'page.organize', section: 'tools', order: 40, separatorBefore: true });

  const ENTRIES = [
    ['page.organize', 'See all pages as a grid: reorder, rotate, delete, insert', 'organize arrange reorder pages grid susun atur halaman urutan', true],
    ['file.merge', 'Combine several PDFs and images into one document', 'combine merge join gabung satukan', true],
    ['page.split', 'Split a document into several PDF files', 'split divide separate pisah bagi potong', true],
    ['page.extract', 'Save selected pages as a new PDF', 'extract pages ekstrak ambil halaman', false],
    ['page.insert', 'Insert blank pages, pages from another PDF, or images', 'insert add pages sisip tambah halaman', false],
    ['page.replace', 'Replace pages with pages from another file', 'replace swap ganti tukar', false],
    ['page.rotate', 'Rotate specific pages: all, odd/even, portrait/landscape', 'rotate orientation putar orientasi', false],
    ['page.delete', 'Delete the selected pages from the document', 'delete remove pages hapus buang halaman', false],
    ['page.reverse', 'Reverse the page order', 'reverse order balik urutan', false],
  ];
  ENTRIES.forEach(([command, description, keywords, home], index) => {
    ui.toolsPanel.add({ command, category: 'Organize', description, keywords, order: 10 + index, home });
  });

  // ------------------------------------------------------------------ housekeeping
  bus.on('ui:view', () => commands.refresh());
  bus.on('doc:activated', () => commands.refresh());
  bus.on('doc:changed', (e) => {
    if (e && e.kind === 'pages') commands.refresh();
  });

  ctx.organize = { view, ops, merge, split, thumbs, targets };
}
