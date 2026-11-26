// Fitur TANDA TANGAN & FORMULIR ("Fill & Sign"):
//   pustaka tanda tangan / paraf / cap (library.js) · dialog buat (create-dialog.js) · dialog kelola (manage-dialog.js)
//   · menaruh di halaman + paraf banyak halaman (place.js) · bilah Isi & Tanda Tangani (fill.js)
//   · panel Formulir, sorot kolom, reset, simpan rata, peringatan tanda tangan digital (forms.js).
// Contract: ARCHITECTURE.md "F5 — Signatures & forms".

import { createLibrary, KIND_LABEL, KIND_ICON } from './library.js';
import { openCreateDialog } from './create-dialog.js';
import { openManageDialog } from './manage-dialog.js';
import { createPlacer } from './place.js';
import { createFill } from './fill.js';
import { createForms } from './forms.js';

export function init(ctx) {
  const { commands, ui, bus } = ctx;
  const library = createLibrary(ctx);
  const placer = createPlacer(ctx, library);
  const viewing = () => placer.viewing();
  const hasDoc = () => !!ctx.docs.active && !!ctx.docs.active.isDocModel;

  let fill = null;
  let forms = null;

  // ------------------------------------------------------------------ create / place
  /** Opens the create dialog; when the user saved it, the entry is in the library. → result or null. */
  async function create(kind = 'signature', opts = {}) {
    await library.ready;
    return openCreateDialog(ctx, library, { kind, ...opts });
  }

  /** Place an entry (library item or one-off result). Initials offer to go on every page afterwards. */
  async function placeSource(source, { offerAllPages = true } = {}) {
    const stored = await placer.place(source);
    if (stored && offerAllPages && stored.kind === 'initials' && ctx.docs.active && ctx.docs.active.pages.length > 1) {
      ui.toast('Initials placed. Add them to other pages too?', {
        type: 'info',
        timeout: 8000,
        action: { label: 'Initial All Pages', run: () => placer.askAndApply(stored.id) },
      });
    }
    return stored;
  }

  /** Place the default entry of a kind; with an empty library the create dialog opens first. */
  async function placeKind(kind) {
    if (!viewing()) {
      ui.toast('Open a document first.', { type: 'info' });
      return null;
    }
    await library.ready;
    let source = library.defaultOf(kind) || library.list(kind)[0];
    if (!source) {
      const made = await create(kind, { submitLabel: 'Create & Place', lockKind: true });
      if (!made) return null;
      source = made.item || made;
    }
    return placeSource(source);
  }

  async function manage() {
    await library.ready;
    const result = await openManageDialog(ctx, library, {
      canUse: viewing(),
      create: (kind) => create(kind, { lockKind: true, requireSave: true }),
    });
    if (result && result.use) return placeSource(result.use);
    return null;
  }

  // ------------------------------------------------------------------ the "Sign" menu
  function signMenuItems() {
    const items = [];
    const sigs = library.list('signature');
    const inits = library.list('initials');
    const stamps = library.list('stamp');
    const entry = (item) => ({
      label: item.name,
      icon: KIND_ICON[item.kind],
      run: () => placeSource(item),
    });
    if (sigs.length) {
      items.push({ heading: 'Signatures' });
      sigs.forEach((s) => items.push(entry(s)));
    }
    items.push({ label: 'Create New Signature…', icon: 'plus', run: async () => {
      const made = await create('signature', { submitLabel: 'Create & Place' });
      if (made) await placeSource(made.item || made);
    } });
    items.push({ separator: true });
    if (inits.length) inits.forEach((s) => items.push(entry(s)));
    else items.push({ command: 'sign.placeInitials' });
    if (stamps.length) stamps.forEach((s) => items.push(entry(s)));
    else items.push({ command: 'sign.placeStamp' });
    items.push({ separator: true });
    items.push({ command: 'sign.initialsAllPages' });
    items.push({ command: 'sign.manage' });
    return items;
  }

  async function openSignMenu(anchor) {
    await library.ready;
    if (!anchor) return placeKind('signature');
    return ui.popupMenu(anchor, signMenuItems(), { align: 'start' });
  }

  function toolbarAnchor(commandId) {
    const button = ui.elements.toolbar.querySelector(`[data-command="${commandId}"]`);
    if (button && !button.classList.contains('tb-hidden') && button.offsetParent) return button;
    const overflow = ui.elements.toolbar.querySelector('.tb-overflow');
    return overflow && !overflow.hidden ? overflow : null;
  }

  fill = createFill(ctx, { openSignMenu });
  forms = createForms(ctx, { openFillMode: () => fill.setActive(true) });

  // ------------------------------------------------------------------ commands
  const MENU = 'Sign';
  commands.register({
    id: 'sign.sign',
    title: 'Sign',
    icon: 'signature',
    enabled: viewing,
    run: () => openSignMenu(toolbarAnchor('sign.sign')),
  });
  commands.register({
    id: 'sign.place',
    title: 'Place Signature',
    icon: 'signature',
    shortcut: 'Ctrl+Shift+G',
    menu: { path: MENU, order: 10, label: '&Place Signature' },
    enabled: viewing,
    run: () => placeKind('signature'),
  });
  commands.register({
    id: 'sign.placeInitials',
    title: 'Place Initials',
    icon: KIND_ICON.initials,
    menu: { path: MENU, order: 12, label: 'Place &Initials' },
    enabled: viewing,
    run: () => placeKind('initials'),
  });
  commands.register({
    id: 'sign.placeStamp',
    title: 'Place Stamp',
    icon: KIND_ICON.stamp,
    menu: { path: MENU, order: 14, label: 'Place S&tamp' },
    enabled: viewing,
    run: () => placeKind('stamp'),
  });
  commands.register({
    id: 'sign.initialsAllPages',
    title: 'Initial All Pages…',
    icon: 'copy',
    menu: { path: MENU, order: 16, label: 'Initial &All Pages…' },
    enabled: () => viewing() && ctx.docs.active.pages.length > 1,
    run: async () => {
      const selected = placer.selectedSignature();
      if (selected) return placer.askAndApply(selected.obj.id);
      // nothing selected: place the initials first, then ask
      const stored = await placeKind('initials').catch(() => null);
      return stored ? placer.askAndApply(stored.id) : null;
    },
  });
  commands.register({
    id: 'sign.create',
    title: 'Create Signature…',
    icon: 'pen-tool',
    menu: { path: MENU, order: 30, label: '&Create Signature…', separatorBefore: true },
    // made from the menu the result has nowhere else to go, so it always lands in the library
    run: () => create('signature', { requireSave: true }),
  });
  commands.register({
    id: 'sign.manage',
    title: 'Manage Signatures…',
    icon: 'book-open',
    menu: { path: MENU, order: 32, label: '&Manage Signatures…' },
    run: manage,
  });
  commands.register({
    id: 'sign.fillMode',
    title: 'Fill & Sign',
    icon: 'square-pen',
    menu: { path: MENU, order: 50, label: '&Fill && Sign', separatorBefore: true },
    enabled: viewing,
    checked: () => fill.active,
    run: () => fill.toggle(),
  });
  commands.register({
    id: 'sign.date',
    title: 'Add Date',
    icon: 'calendar',
    menu: { path: MENU, order: 52, label: 'Add &Date' },
    enabled: viewing,
    run: () => fill.selectTool('date'),
  });
  commands.register({
    id: 'sign.check',
    title: 'Check Mark',
    icon: 'check',
    menu: { path: MENU, order: 54 },
    enabled: viewing,
    run: () => fill.selectTool('check'),
  });
  commands.register({
    id: 'form.fill',
    title: 'Fill Form',
    icon: 'form-input',
    menu: { path: MENU, order: 70, label: 'Fill F&orm', separatorBefore: true },
    enabled: viewing,
    run: () => forms.fillForm(),
  });
  commands.register({
    id: 'form.highlight',
    title: 'Highlight Form Fields',
    icon: 'highlighter',
    menu: { path: MENU, order: 72, label: '&Highlight Form Fields' },
    enabled: () => viewing() && forms.hasForm(),
    checked: () => forms.highlight,
    run: () => forms.setHighlight(!forms.highlight),
  });
  commands.register({
    id: 'form.reset',
    title: 'Clear Form…',
    icon: 'rotate-ccw',
    menu: { path: MENU, order: 74, label: 'C&lear Form…' },
    enabled: () => viewing() && forms.hasForm(),
    run: () => forms.resetForm(),
  });
  commands.register({
    id: 'form.flattenSave',
    title: 'Save Flattened Copy…',
    icon: 'layers',
    menu: { path: MENU, order: 76, label: 'Save Fla&ttened Copy…' },
    enabled: () => hasDoc(),
    run: () => forms.flattenSave(),
  });

  // ------------------------------------------------------------------ toolbar + Semua Alat
  ui.toolbar.add({ command: 'sign.fillMode', section: 'tools', order: 30, separatorBefore: true });
  ui.toolbar.add({ command: 'sign.sign', section: 'tools', order: 31 });

  const ENTRIES = [
    ['sign.sign', 'Sign the document with a saved signature, initials, or stamp', 'signature sign tanda tangan ttd', true],
    ['sign.fillMode', 'Fill a document: type text, dates, check and cross marks, then sign', 'fill form check date isi formulir centang tanggal', true],
    ['form.fill', 'Fill interactive form fields (AcroForm)', 'form field formulir kolom', false],
    ['sign.initialsAllPages', 'Place initials in the same corner on every page', 'initials all pages paraf semua halaman', false],
    ['sign.manage', 'View, rename, or delete saved signatures, initials and stamps', 'library manage pustaka kelola', false],
    ['form.flattenSave', 'Save a copy with form entries merged into the page', 'flatten rata lebur', false],
  ];
  ENTRIES.forEach(([command, description, keywords, home], index) => {
    ui.toolsPanel.add({ command, category: 'Sign', description, keywords, order: 10 + index, home });
  });

  // ------------------------------------------------------------------ housekeeping
  bus.on('sign:library', () => commands.refresh());
  bus.on('doc:activated', () => commands.refresh());

  // Small API for other features and tests.
  ctx.sign = { library, placer, fill, forms, create, manage, placeKind, placeSource, openSignMenu, signMenuItems, KIND_LABEL };
}
