// Fitur ANOTASI & EDIT ("Edit PDF" + "Komentar"), built on the object layer (ctx.overlay):
//   teks · edit teks (ganti) · sorot / garis bawah / coret · sorot area · pena · penghapus · bentuk · catatan ·
//   gambar · stempel · penutup — plus the property bar of selected objects and the side panel "Anotasi".
//
// Files: common.js (schema, palettes, live edit, pipette) · widgets.js (property-bar controls) · tools.js
// (interactive tools) · propbar.js · stamps.js · panel.js. Contract: ARCHITECTURE.md §8 "Fitur: Anotasi & Edit".

import { createLiveEdit, createSampler, activeDoc, isViewing, focusViewer, newMeta, SHAPE_TOOLS, MARKUP_TOOLS } from './common.js';
import { createTools } from './tools.js';
import { createPropbar } from './propbar.js';
import { createStamps } from './stamps.js';
import { createPanel } from './panel.js';
import { closePopover } from './widgets.js';

const IMAGE_EXTENSIONS = ['png', 'jpg', 'jpeg', 'webp', 'bmp', 'gif'];

export function init(ctx) {
  const { commands, ui } = ctx;
  const viewing = () => isViewing(ctx);
  const live = createLiveEdit(ctx);
  const sampler = createSampler(ctx);
  let placement = null; // { title, icon, hint } while one of OUR objects is being placed with overlay.startPlacement

  const tools = createTools(ctx, { sampler });
  const stamps = createStamps(ctx);
  const propbar = createPropbar(ctx, { tools, live, placement: () => placement });
  const panel = createPanel(ctx);

  // ------------------------------------------------------------------ tool commands
  function toggleTool(id) {
    if (ctx.tools.active === id) ctx.tools.reset();
    else ctx.tools.activate(id);
    focusViewer(ctx);
  }

  /** Shown once: the cover is not a redaction. Resolves false when the user backs out. */
  async function whiteoutNotice() {
    if (ctx.settings.get('annotate.whiteoutNoticeShown', false)) return true;
    const ok = await ui.confirm('Whiteout only covers what you see — it is NOT redaction.', {
      title: 'About Whiteout',
      detail:
        'The original text and images under the whiteout stay in the file. Anyone can still copy, search or recover them. Do not use this tool to hide confidential data.',
      okLabel: 'I Understand',
      cancelLabel: 'Cancel',
    });
    if (ok) ctx.settings.set('annotate.whiteoutNoticeShown', true);
    return ok;
  }

  const TOOL_COMMANDS = [
    { id: 'annot.text', title: 'Add Text', icon: 'type', shortcut: 'T', order: 100, separatorBefore: true },
    { id: 'annot.editText', title: 'Edit Text', icon: 'text-cursor-input', order: 102 },
    { id: 'annot.whiteout', title: 'Whiteout', icon: 'rectangle-horizontal', order: 104, before: whiteoutNotice },
    { id: 'annot.redact', title: 'Redact Area', icon: 'eye-off', order: 105 },
    { id: 'annot.redactText', title: 'Redact Text', icon: 'text-select', order: 106, markup: true },
    { id: 'annot.highlight', title: 'Highlight Text', icon: 'highlighter', shortcut: 'U', order: 110, separatorBefore: true, markup: true },
    { id: 'annot.underline', title: 'Underline', icon: 'underline', order: 112, markup: true },
    { id: 'annot.strike', title: 'Strikethrough', icon: 'strikethrough', order: 114, markup: true },
    { id: 'annot.highlightArea', title: 'Highlight Area', icon: 'square-dashed-mouse-pointer', order: 116 },
    { id: 'annot.note', title: 'Sticky Note', icon: 'sticky-note', shortcut: 'N', order: 118 },
    { id: 'annot.ink', title: 'Draw', icon: 'pen-line', shortcut: 'P', order: 120, separatorBefore: true },
    { id: 'annot.eraser', title: 'Eraser', icon: 'eraser', shortcut: 'E', order: 122 },
    { id: 'annot.rect', title: 'Rectangle', icon: 'square', order: 124 },
    { id: 'annot.ellipse', title: 'Ellipse', icon: 'circle', order: 126 },
    { id: 'annot.line', title: 'Line', icon: 'minus', order: 128 },
    { id: 'annot.arrow', title: 'Arrow', icon: 'move-up-right', order: 130 },
  ];

  for (const def of TOOL_COMMANDS) {
    commands.register({
      id: def.id,
      title: def.title,
      icon: def.icon,
      shortcut: def.shortcut,
      menu: { path: 'Tools', order: def.order, separatorBefore: def.separatorBefore },
      enabled: viewing,
      checked: () => ctx.tools.active === def.id,
      run: async () => {
        // text already selected → mark it right away and stay in the current tool
        if (def.markup && ctx.tools.active !== def.id && tools.applyMarkup(def.id)) return;
        if (def.before && ctx.tools.active !== def.id && !(await def.before())) return;
        if (SHAPE_TOOLS.includes(def.id)) ctx.settings.set('annotate.lastShape', def.id);
        toggleTool(def.id);
      },
    });
  }

  // ------------------------------------------------------------------ toolbar dropdowns
  function dropdownAnchor(commandId) {
    const button = ui.elements.toolbar.querySelector(`[data-command="${commandId}"]`);
    if (button && !button.classList.contains('tb-hidden') && button.offsetParent) return button;
    const overflow = ui.elements.toolbar.querySelector('.tb-overflow');
    return overflow && !overflow.hidden ? overflow : null;
  }

  function registerDropdown({ id, title, icon, items, fallback }) {
    commands.register({
      id,
      title,
      icon,
      enabled: viewing,
      checked: () => items.includes(ctx.tools.active),
      run: () => {
        const anchor = dropdownAnchor(id);
        if (!anchor) return commands.run(fallback());
        return ui.popupMenu(anchor, items.map((command) => ({ command })), { align: 'start' });
      },
    });
  }

  registerDropdown({
    id: 'annot.redactMenu',
    title: 'Redact',
    icon: 'eye-off',
    items: ['annot.redactText', 'annot.redact', 'doc.redactSearch', 'doc.applyRedactions'],
    fallback: () => 'annot.redactText',
  });
  registerDropdown({ id: 'annot.markupMenu', title: 'Underline, Strikethrough, Highlight Area', icon: 'underline', items: ['annot.underline', 'annot.strike', 'annot.highlightArea'], fallback: () => 'annot.underline' });
  registerDropdown({
    id: 'annot.shapes',
    title: 'Shapes',
    icon: 'shapes',
    items: SHAPE_TOOLS,
    fallback: () => {
      const last = ctx.settings.get('annotate.lastShape', 'annot.rect');
      return SHAPE_TOOLS.includes(last) ? last : 'annot.rect';
    },
  });

  // ------------------------------------------------------------------ Sisipkan Gambar
  function sniffImage(bytes) {
    if (bytes.length > 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
    if (bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
    return null;
  }

  /** Any image the browser can decode → PNG bytes (through a canvas). */
  async function toPng(bytes) {
    const bitmap = await createImageBitmap(new Blob([bytes]));
    try {
      const canvas = document.createElement('canvas');
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      canvas.getContext('2d').drawImage(bitmap, 0, 0);
      const out = await ctx.util.canvasToBytes(canvas, 'image/png');
      canvas.width = 0;
      canvas.height = 0;
      return out;
    } finally {
      bitmap.close();
    }
  }

  function currentPage(doc) {
    return doc.pages[Math.min(doc.pages.length - 1, Math.max(0, ctx.viewer.currentPageIndex))] || doc.pages[0];
  }

  /** Size (pt) of an image on the page being viewed: natural size at 96 dpi, at most `share` of the page. */
  function fitToPage(doc, widthPt, heightPt, share) {
    const page = currentPage(doc);
    const turned = page.rotation === 90 || page.rotation === 270;
    const pw = turned ? page.height : page.width;
    const ph = turned ? page.width : page.height;
    const s = Math.min(1, (pw * share) / widthPt, (ph * share) / heightPt);
    return { w: Math.round(widthPt * s * 100) / 100, h: Math.round(heightPt * s * 100) / 100 };
  }

  async function place(obj, info) {
    placement = info;
    ctx.bus.emit('annot:placement', { active: true });
    try {
      const stored = await ctx.overlay.startPlacement({ obj });
      return stored;
    } finally {
      placement = null;
      ctx.bus.emit('annot:placement', { active: false });
    }
  }

  async function insertImage() {
    const doc = activeDoc(ctx);
    if (!doc) return null;
    const files = await ctx.bla.dialog.openFiles({ title: 'Insert Image', multi: false, filters: [{ name: 'Image', extensions: IMAGE_EXTENSIONS }] });
    if (!files || !files.length) return null;
    const file = files[0];
    let asset;
    try {
      let bytes = await ctx.bla.fs.read(file.path);
      let mime = sniffImage(bytes);
      if (!mime) {
        bytes = await toPng(bytes);
        mime = 'image/png';
      }
      if (doc.disposed) return null;
      asset = await doc.addAsset(bytes, mime);
    } catch (err) {
      await ui.alert(`“${file.name}” cannot be used as an image.`, { title: 'Insert Image', detail: 'The file may be corrupt or in an unsupported format. Supported formats: PNG, JPEG, WebP, BMP and GIF.', type: 'error' });
      console.warn('[annotate] gambar tidak dapat dimuat:', err);
      return null;
    }
    if (activeDoc(ctx) !== doc) return null;
    const size = fitToPage(doc, asset.width * 0.75, asset.height * 0.75, 0.6);
    return place({ type: 'image', kind: 'image', assetId: asset.id, x: 0, y: 0, ...size, meta: newMeta(ctx, { label: file.name }) }, { title: 'Image', icon: 'image', hint: `Click on the page to place “${file.name}”.` });
  }

  commands.register({
    id: 'annot.image',
    title: 'Insert Image…',
    icon: 'image-plus',
    menu: { path: 'Tools', order: 140, separatorBefore: true },
    enabled: viewing,
    run: insertImage,
  });

  // ------------------------------------------------------------------ Stempel
  async function insertStamp() {
    const doc = activeDoc(ctx);
    if (!doc) return null;
    const spec = await stamps.pick();
    if (!spec || activeDoc(ctx) !== doc) return null;
    const made = await stamps.assetFor(doc, spec);
    const size = fitToPage(doc, made.width, made.height, 0.45);
    return place({ type: 'image', kind: 'stamp', assetId: made.assetId, x: 0, y: 0, ...size, meta: newMeta(ctx, { label: made.label }) }, { title: 'Stamp', icon: 'stamp', hint: `Click on the page to place the “${made.label}” stamp.` });
  }

  commands.register({
    id: 'annot.stamp',
    title: 'Stamp…',
    icon: 'stamp',
    menu: { path: 'Tools', order: 142 },
    enabled: viewing,
    run: insertStamp,
  });

  // ------------------------------------------------------------------ panel command
  commands.register({
    id: 'annot.panel',
    title: 'Comments Pane',
    icon: 'message-square',
    menu: { path: 'View', order: 120 },
    enabled: () => !!ctx.docs.active && ui.elements.app.dataset.chrome === 'full',
    checked: () => !ui.sidebar.collapsed && ui.sidebar.active === 'annotations',
    run: () => {
      if (!ui.sidebar.collapsed && ui.sidebar.active === 'annotations') ui.sidebar.toggle(false);
      else panel.show();
    },
  });

  // ------------------------------------------------------------------ toolbar (main tools; the rest lives in the menu / Semua Alat)
  ui.toolbar.add({ command: 'annot.text', section: 'tools', order: 10, separatorBefore: true });
  ui.toolbar.add({ command: 'annot.editText', section: 'tools', order: 11 });
  ui.toolbar.add({ command: 'annot.whiteout', section: 'tools', order: 12 });
  ui.toolbar.add({ command: 'annot.redactMenu', section: 'tools', order: 12.5 });
  ui.toolbar.add({ command: 'annot.highlight', section: 'tools', order: 13, separatorBefore: true });
  ui.toolbar.add({ command: 'annot.markupMenu', section: 'tools', order: 14 });
  ui.toolbar.add({ command: 'annot.note', section: 'tools', order: 15 });
  ui.toolbar.add({ command: 'annot.ink', section: 'tools', order: 16, separatorBefore: true });
  ui.toolbar.add({ command: 'annot.eraser', section: 'tools', order: 17 });
  ui.toolbar.add({ command: 'annot.shapes', section: 'tools', order: 18 });
  ui.toolbar.add({ command: 'annot.image', section: 'tools', order: 19, separatorBefore: true });
  ui.toolbar.add({ command: 'annot.stamp', section: 'tools', order: 20 });

  // Two tools need more than their name in the toolbar tooltip: what they really do to the file. The toolbar
  // writes `data-tip` = command title on every refresh, so the longer text is put back whenever that happens.
  const LONG_TIPS = {
    'annot.editText': 'Edit Text — replaces by overlaying: the original text is covered and new text is written on top',
    'annot.whiteout': 'Whiteout — only covers what you see, not redaction (the original content stays in the file)',
    'annot.redactMenu': 'Redact — mark text or areas, then apply to permanently remove them',
  };
  const applyLongTips = () => {
    for (const [id, tip] of Object.entries(LONG_TIPS)) {
      const button = ui.elements.toolbar.querySelector(`[data-command="${id}"]`);
      if (button && button.getAttribute('data-tip') !== tip) ui.setTip(button, tip, commands.shortcutLabel(id));
    }
  };
  new MutationObserver(applyLongTips).observe(ui.elements.toolbar, { subtree: true, childList: true, attributes: true, attributeFilter: ['data-tip'] });
  applyLongTips();

  // ------------------------------------------------------------------ Semua Alat
  const TOOL_ENTRIES = [
    ['annot.text', 'Type new text anywhere on the page', 'type write fill form tulis ketik isi formulir', true],
    ['annot.editText', 'Replace a line of text: the original is covered and overwritten with new text', 'change correct fix replace ubah ralat koreksi ganti tulisan', false],
    ['annot.highlight', 'Highlight text with a marker color', 'highlight marker mark stabilo tandai', true],
    ['annot.underline', 'Underline text', 'underline', false],
    ['annot.strike', 'Strike through text', 'strikethrough strike delete hapus coret', false],
    ['annot.highlightArea', 'Highlight any area — good for scanned PDFs', 'scan area box highlight stabilo kotak', false],
    ['annot.note', 'Attach a note or comment to the page', 'comment sticky note komentar catatan', false],
    ['annot.ink', 'Draw freehand with a pen', 'draw pen freehand ink coret gambar tulis tangan', false],
    ['annot.eraser', 'Erase drawings, highlights and shapes by brushing over them', 'eraser erase hapus', false],
    ['annot.rect', 'Draw a box or rectangle', 'shape box square rectangle bentuk kotak', false],
    ['annot.ellipse', 'Draw an ellipse or circle', 'shape circle oval bentuk lingkaran', false],
    ['annot.line', 'Draw a straight line', 'bentuk', false],
    ['annot.arrow', 'Draw a pointer arrow', 'bentuk', false],
    ['annot.image', 'Insert a photo, logo or other image', 'photo picture logo png jpg foto gambar', false],
    ['annot.stamp', 'APPROVED, PAID, DRAFT… stamps or your own', 'stamp approved cap stempel', false],
    ['annot.redactText', 'Mark text to remove permanently (apply redactions afterwards)', 'redact redaction remove hide confidential sensor sensor hitamkan rahasia sembunyikan', false],
    ['annot.redact', 'Mark an area (text, images, drawings) to remove permanently', 'redact redaction area box remove hide confidential sensor hitamkan rahasia', false],
    ['annot.whiteout', 'Cover page content with the background color (not redaction)', 'whiteout cover hide tipe-x hapus tutup penutup', false],
  ];
  TOOL_ENTRIES.forEach(([command, description, keywords, home], index) => {
    ui.toolsPanel.add({ command, category: 'Edit', description, keywords, order: 10 + index, home });
  });

  // ------------------------------------------------------------------ housekeeping
  ctx.bus.on('tool:changed', () => {
    closePopover();
    live.end();
  });
  ctx.bus.on('doc:activated', () => {
    closePopover();
    live.end();
  });
  ctx.bus.on('ui:view', () => {
    closePopover();
    // our tools draw on the viewer only
    if (ui.currentView !== 'viewer' && (tools.has(ctx.tools.active) || placement)) ctx.tools.reset();
  });

  propbar.update();

  // Small API for other features and tests.
  ctx.annotate = {
    tools,
    stamps,
    panel,
    insertImage,
    insertStamp,
    applyMarkup: (kind) => tools.applyMarkup(`annot.${kind}`),
    MARKUP_TOOLS,
    SHAPE_TOOLS,
  };
}
