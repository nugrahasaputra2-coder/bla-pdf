// Watermark (doc.watermark / doc.removeWatermark).
//
// A watermark is a set of ordinary objects (text or image, with opacity and rotation), one or more per page,
// tagged `meta: { generator: 'watermark', groupId }` and locked. They therefore follow undo/redo and are baked
// into the file by the exporter like any other object. Running the tool again replaces the previous set.
// Positions are computed in VISUAL space (page as displayed: crop + user rotation), so the watermark looks the
// same on pages of mixed size / orientation / rotation.

import { pageVisualSize } from '../../core/geometry.js';
import { IMAGE_FILTERS } from './common.js';

const KIND = 'watermark';

const DEFAULTS = {
  type: 'text',
  text: 'CONFIDENTIAL',
  fontFamily: 'Helvetica',
  color: '#c4532d',
  bold: true,
  italic: false,
  sizeMode: 'auto',
  fontSize: 48,
  scale: 70,
  opacity: 25,
  angle: '45',
  angleCustom: 30,
  position: 'center',
  margin: 36, // pt
  gap: 60,
  scope: 'all',
  range: '',
};
const REMEMBER = ['type', 'text', 'fontFamily', 'color', 'bold', 'italic', 'sizeMode', 'fontSize', 'scale', 'opacity', 'angle', 'angleCustom', 'position', 'margin', 'gap'];

const POSITIONS = [
  { value: 'center', label: 'Page center' },
  { value: 'tl', label: 'Top left' },
  { value: 'tc', label: 'Top center' },
  { value: 'tr', label: 'Top right' },
  { value: 'cl', label: 'Middle left' },
  { value: 'cr', label: 'Middle right' },
  { value: 'bl', label: 'Bottom left' },
  { value: 'bc', label: 'Bottom center' },
  { value: 'br', label: 'Bottom right' },
  { value: 'tile', label: 'Tiled' },
];
const MAX_TILES = 120;

export function createWatermark(ctx, common) {
  const { util } = ctx;

  /** Angle of the form (counter-clockwise, like Acrobat: 45° rises to the right) → clockwise degrees. */
  function visualRotation(settings) {
    const ccw = settings.angle === 'custom' ? Number(settings.angleCustom) || 0 : Number(settings.angle) || 0;
    return -ccw;
  }

  /** Loads (once per document) the picked image as an asset. → asset | null */
  async function imageAsset(doc, file) {
    if (!file || !file.path) return null;
    const cache = (doc.viewState.toolsWatermarkAssets = doc.viewState.toolsWatermarkAssets || {});
    const known = cache[file.path] && doc.assets.get(cache[file.path]);
    if (known) return known;
    const raw = await ctx.bla.fs.read(file.path);
    const normal = await common.toPngOrJpeg(raw, file.name);
    const asset = await doc.addAsset(normal.bytes, normal.mime);
    cache[file.path] = asset.id;
    return asset;
  }

  /**
   * Objects of the watermark for one page. `prepared` = result of prepare(): things that do not depend on the page.
   */
  function objectsFor(page, settings, prepared) {
    const vis = pageVisualSize(page);
    const theta = visualRotation(settings);
    const rad = (theta * Math.PI) / 180;
    const cos = Math.abs(Math.cos(rad));
    const sin = Math.abs(Math.sin(rad));
    const tile = settings.position === 'tile';
    const share = util.clamp((Number(settings.scale) || 70) / 100, 0.05, 1) * (tile ? 0.32 : 1);
    const boxW = vis.w * share;
    const boxH = vis.h * share;
    const opacity = util.clamp((Number(settings.opacity) || 0) / 100, 0.02, 1);
    const meta = { generator: KIND, groupId: prepared.groupId };

    let base;
    let w;
    let h;
    if (settings.type === 'image') {
      if (!prepared.asset) return [];
      const ratio = prepared.asset.width / prepared.asset.height;
      // largest w×h (ratio kept) whose rotated bounds fit the box
      const k = Math.min(boxW / (ratio * cos + sin), boxH / (ratio * sin + cos));
      h = Math.max(4, k);
      w = h * ratio;
      base = { type: 'image', kind: 'image', assetId: prepared.asset.id, opacity, locked: true, meta };
    } else {
      const text = String(settings.text || '').trim();
      if (!text) return [];
      base = {
        type: 'text', text, fontFamily: settings.fontFamily || 'Helvetica', fontSize: 100, color: settings.color || '#000000',
        bold: !!settings.bold, italic: !!settings.italic, align: 'center', lineHeight: 1.15, autoWidth: true, x: 0, y: 0, w: 0,
        opacity, locked: true, meta,
      };
      let size = Number(settings.fontSize) > 0 ? Number(settings.fontSize) : 48;
      if (settings.sizeMode !== 'fixed') {
        const m = ctx.textlayout.measure(base); // at 100 pt
        const k = Math.min(boxW / (m.w * cos + m.h * sin), boxH / (m.w * sin + m.h * cos));
        size = util.clamp(100 * k, 4, 1200);
      }
      base.fontSize = util.round(size, 2);
      const m = ctx.textlayout.measure(base);
      w = m.w;
      h = m.h;
    }

    const bw = w * cos + h * sin; // bounds after rotation
    const bh = w * sin + h * cos;
    const centers = [];
    if (tile) {
      const gap = util.clamp((Number(settings.gap) || 0) / 100, 0, 4);
      let stepX = Math.max(8, bw * (1 + gap));
      let stepY = Math.max(8, bh * (1 + gap));
      const count = () => (Math.ceil(vis.w / stepX) + 1) * (Math.ceil(vis.h / stepY) + 1);
      while (count() > MAX_TILES) {
        stepX *= 1.15;
        stepY *= 1.15;
      }
      const cols = Math.ceil(vis.w / stepX) + 1;
      const rows = Math.ceil(vis.h / stepY) + 1;
      // centred pattern; odd rows are shifted half a step
      const x0 = (vis.w - (cols - 1) * stepX) / 2;
      const y0 = (vis.h - (rows - 1) * stepY) / 2;
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          const x = x0 + c * stepX + (r % 2 ? stepX / 2 : 0);
          const y = y0 + r * stepY;
          if (x + bw / 2 <= 0 || x - bw / 2 >= vis.w || y + bh / 2 <= 0 || y - bh / 2 >= vis.h) continue;
          centers.push({ x, y });
        }
      }
    } else {
      const margin = Math.max(0, Number(settings.margin) || 0);
      const pos = settings.position || 'center';
      const col = pos === 'center' ? 'c' : pos[1];
      const row = pos === 'center' ? 'c' : pos[0];
      const x = col === 'l' ? margin + bw / 2 : col === 'r' ? vis.w - margin - bw / 2 : vis.w / 2;
      const y = row === 't' ? margin + bh / 2 : row === 'b' ? vis.h - margin - bh / 2 : vis.h / 2;
      centers.push({ x, y });
    }
    return centers.map((center) => ({ ...base, ...common.placeVisual(page, { w, h }, center, theta) }));
  }

  /** Page-independent preparation: fonts, image asset, group id. */
  async function prepare(doc, settings) {
    const prepared = { groupId: util.uid('wm'), asset: null };
    if (settings.type === 'image') {
      prepared.asset = await imageAsset(doc, settings.image);
    } else {
      await ctx.textlayout.ensureFonts({
        type: 'text', text: String(settings.text || ''), fontFamily: settings.fontFamily || 'Helvetica', fontSize: 100,
        bold: !!settings.bold, italic: !!settings.italic, autoWidth: true,
      });
    }
    return prepared;
  }

  /**
   * Adds (replaces) the watermark. `settings` = form values (see DEFAULTS; `image: { path, name }` for type 'image').
   * → number of pages that received the watermark.
   */
  async function apply(doc, settings) {
    const s = { ...DEFAULTS, ...settings };
    const indices = common.resolveScope(doc, s);
    if (!indices.length) throw new Error('The page range selects no pages.');
    const prepared = await prepare(doc, s);
    if (s.type === 'image' && !prepared.asset) throw new Error('Choose an image file for the watermark.');
    const perPage = new Map();
    for (const i of indices) {
      const objects = objectsFor(doc.pages[i], s, prepared);
      if (objects.length) perPage.set(doc.pages[i].id, objects);
    }
    if (!perPage.size) throw new Error('Empty watermark: enter text or choose an image first.');
    common.applyGenerated(doc, 'Add watermark', KIND, perPage, { bottom: true });
    return perPage.size;
  }

  function remove(doc) {
    return common.removeGenerated(doc, 'Remove watermark', KIND);
  }

  const count = (doc) => common.generatedPageCount(doc, KIND);

  // ------------------------------------------------------------------ dialog
  async function open(doc = common.activeDoc()) {
    if (!doc) return;
    const fonts = await common.fontOptions();
    const u = common.units;
    const saved = common.recall(KIND, DEFAULTS);
    const session = doc.viewState.toolsWatermark || {};
    const values = { ...saved, scope: 'all', range: '', ...session, margin: u.fromPt(session.marginPt ?? saved.margin) };
    const notTile = (v) => v.position !== 'tile';
    const prepCache = { key: '', value: null };
    const settingsOf = (v) => ({ ...v, margin: u.toPt(v.margin) });

    const result = await common.formWithPreview({
      doc,
      title: 'Watermark',
      className: 'tl-dlg-watermark',
      submitLabel: 'Apply',
      exclude: [KIND],
      existing: count(doc),
      removeLabel: 'Remove Watermark',
      footerNote: 'The watermark can be changed or removed again while this document stays open.',
      values,
      fields: [
        { name: 'type', label: 'Type', type: 'segmented', options: [{ value: 'text', label: 'Text', icon: 'type' }, { value: 'image', label: 'Image', icon: 'image' }] },
        { name: 'text', label: 'Text', type: 'textarea', rows: 2, visibleIf: { type: 'text' }, autofocus: true, validate: (v) => (String(v || '').trim() ? null : 'Enter the watermark text.') },
        { name: 'fontFamily', label: 'Font', type: 'select', options: fonts, half: true, visibleIf: { type: 'text' } },
        { name: 'color', label: 'Color', type: 'color', half: true, visibleIf: { type: 'text' }, swatches: ['#c4532d', '#6b7280', '#000000'] },
        { name: 'bold', label: 'Bold', type: 'checkbox', half: true, visibleIf: { type: 'text' } },
        { name: 'italic', label: 'Italic', type: 'checkbox', half: true, visibleIf: { type: 'text' } },
        { name: 'sizeMode', label: 'Text size', type: 'segmented', half: true, visibleIf: { type: 'text' }, options: [{ value: 'auto', label: 'Automatic' }, { value: 'fixed', label: 'Fixed' }] },
        { name: 'fontSize', label: 'Font size', type: 'number', unit: 'pt', min: 4, max: 800, half: true, visibleIf: (v) => v.type === 'text' && v.sizeMode === 'fixed' },
        {
          name: 'image', label: 'Image file', type: 'file', filters: IMAGE_FILTERS, buttonLabel: 'Choose Image…', dialogTitle: 'Choose Watermark Image',
          visibleIf: { type: 'image' }, required: true, requiredMessage: 'Choose an image file first.',
        },
        { name: 'scale', label: 'Scale relative to page', type: 'range', min: 10, max: 100, step: 5, unit: '%', visibleIf: (v) => v.type === 'image' || v.sizeMode !== 'fixed' },
        { name: 'opacity', label: 'Opacity', type: 'range', min: 5, max: 100, step: 5, unit: '%' },
        { name: 'angle', label: 'Rotation', type: 'segmented', half: true, options: [{ value: '45', label: '45°' }, { value: '0', label: '0°' }, { value: '-45', label: '−45°' }, { value: 'custom', label: 'Custom' }] },
        { name: 'angleCustom', label: 'Angle', type: 'number', unit: '°', min: -180, max: 180, half: true, visibleIf: { angle: 'custom' }, hint: 'Positive = counterclockwise.' },
        { name: 'position', label: 'Position', type: 'select', options: POSITIONS, half: true },
        { name: 'margin', label: 'Distance from edge', type: 'number', unit: u.label, min: 0, step: u.step, half: true, visibleIf: (v) => v.position !== 'center' && notTile(v) },
        { name: 'gap', label: 'Tile spacing', type: 'range', min: 0, max: 200, step: 10, unit: '%', half: true, visibleIf: { position: 'tile' } },
        ...common.scopeFields(doc),
      ],
      build: async (v, page, index) => {
        const s = settingsOf(v);
        if (!common.resolveScope(doc, s).includes(index)) return [];
        const key = JSON.stringify([s.type, s.text, s.fontFamily, s.bold, s.italic, s.image && s.image.path]);
        if (prepCache.key !== key) {
          prepCache.key = key;
          prepCache.value = prepare(doc, s);
        }
        return objectsFor(page, s, await prepCache.value);
      },
    });
    if (!result) return;
    if (result.remove) {
      const n = remove(doc);
      if (n) ctx.ui.toast('Watermark removed.', { type: 'success', action: { label: 'Undo', run: () => doc.undo() } });
      return;
    }
    const s = settingsOf(result.values);
    common.remember(KIND, s, REMEMBER);
    doc.viewState.toolsWatermark = { ...result.values, marginPt: s.margin };
    delete doc.viewState.toolsWatermark.margin;
    try {
      const pages = await apply(doc, s);
      ctx.ui.toast(`Watermark added to ${pages} page(s).`, { type: 'success', action: { label: 'Undo', run: () => doc.undo() } });
    } catch (err) {
      await ctx.ui.alert('The watermark could not be added.', { title: 'Watermark', detail: util.errorMessage(err), type: 'error' });
    }
  }

  function register() {
    ctx.commands.register({
      id: 'doc.watermark',
      title: 'Watermark',
      icon: 'watermark',
      menu: { path: 'Tools', order: 510, label: '&Watermark…', separatorBefore: true },
      enabled: common.hasDoc,
      run: () => open(),
    });
    ctx.commands.register({
      id: 'doc.removeWatermark',
      title: 'Remove Watermark',
      icon: 'eraser',
      menu: { path: 'Tools', order: 512 },
      enabled: () => !!common.activeDoc() && count(common.activeDoc()) > 0,
      run: () => {
        const doc = common.activeDoc();
        if (remove(doc)) ctx.ui.toast('Watermark removed.', { type: 'success', action: { label: 'Undo', run: () => doc.undo() } });
      },
    });
    ctx.ui.toolsPanel.add({ command: 'doc.watermark', category: 'Organize', description: 'Transparent text or image on every page', order: 330, keywords: 'watermark stamp confidential draft tanda air cap rahasia draf', home: false });
  }

  return { register, open, apply, remove, count, objectsFor, KIND };
}
