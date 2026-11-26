// Page numbers, header & footer, Bates numbering (doc.pageNumbers / doc.headerFooter / doc.bates /
// doc.removeHeaderFooter).
//
// Each tool produces locked text objects tagged `meta: { generator, groupId, slot }` with generator
// 'pagenumber' | 'headerfooter' | 'bates'. Running a tool again replaces its own previous set (one undo step);
// the three sets live side by side. Slots are the six anchor points of a page as displayed:
// t|b (top / bottom) × l|c|r (left / centre / right), kept inside the margins.

import { pageVisualSize } from '../../core/geometry.js';
import { toRoman, toLetters } from './common.js';

const KINDS = ['pagenumber', 'headerfooter', 'bates'];
const KIND_LABEL = { pagenumber: 'Page numbers', headerfooter: 'Header & footer', bates: 'Bates numbers' };

const SLOTS = [
  { value: 'bc', label: 'Bottom center' },
  { value: 'bl', label: 'Bottom left' },
  { value: 'br', label: 'Bottom right' },
  { value: 'tc', label: 'Top center' },
  { value: 'tl', label: 'Top left' },
  { value: 'tr', label: 'Top right' },
];

const FORMATS = [
  { value: 'n', label: '1, 2, 3', make: (n) => String(n) },
  { value: 'hal', label: 'Page 1', make: (n) => `Page ${n}` },
  { value: 'hal-dari', label: 'Page 1 of N', make: (n, total) => `Page ${n} of ${total}` },
  { value: 'n-slash', label: '1 / N', make: (n, total) => `${n} / ${total}` },
  { value: 'n-dari', label: '1 of N', make: (n, total) => `${n} of ${total}` },
  { value: 'dash', label: '- 1 -', make: (n) => `- ${n} -` },
  { value: 'roman', label: 'i, ii, iii (lowercase roman)', make: (n) => toRoman(n).toLowerCase() },
  { value: 'ROMAN', label: 'I, II, III (uppercase roman)', make: (n) => toRoman(n) },
  { value: 'alpha', label: 'a, b, c (lowercase letters)', make: (n) => toLetters(n).toLowerCase() },
  { value: 'ALPHA', label: 'A, B, C (uppercase letters)', make: (n) => toLetters(n) },
];

const STYLE_DEFAULTS = { fontFamily: 'Helvetica', fontSize: 10, color: '#333333', bold: false, marginV: 36, marginH: 42 };
const STYLE_KEYS = ['fontFamily', 'fontSize', 'color', 'bold', 'marginV', 'marginH'];

const DEFAULTS = {
  pagenumber: { ...STYLE_DEFAULTS, format: 'n', position: 'bc', startAt: 1, skipFirst: false, scope: 'all', range: '' },
  headerfooter: { ...STYLE_DEFAULTS, tl: '', tc: '', tr: '', bl: '', bc: '', br: '', startAt: 1, skipFirst: false, scope: 'all', range: '' },
  bates: { ...STYLE_DEFAULTS, prefix: '', digits: 6, suffix: '', startAt: 1, position: 'br', scope: 'all', range: '' },
};

const DATE_FMT = new Intl.DateTimeFormat('en-US', { day: 'numeric', month: 'long', year: 'numeric' });

export function createPageNumbers(ctx, common) {
  const { util } = ctx;

  /** Tokens of header/footer text. */
  function expand(text, info) {
    return String(text || '').replace(/\{(halaman|page|total|tanggal|date|nama_file|filename|judul|title)\}/gi, (_, key) => {
      switch (key.toLowerCase()) {
        case 'halaman':
        case 'page':
          return String(info.number);
        case 'total':
          return String(info.total);
        case 'tanggal':
        case 'date':
          return info.date;
        case 'nama_file':
        case 'filename':
          return info.fileName;
        default:
          return info.title;
      }
    });
  }

  /**
   * Texts per slot for every page of the scope: Map<pageIndex, { slot: text }>.
   * Numbering follows the position in the document, counted from the first page of the scope (= startAt).
   */
  function plan(doc, kind, settings) {
    const indices = common.resolveScope(doc, settings);
    const out = new Map();
    if (!indices.length) return out;
    const first = indices[0];
    const last = indices[indices.length - 1];
    const startAt = Number.isFinite(Number(settings.startAt)) ? Math.round(Number(settings.startAt)) : 1;
    const total = startAt + (last - first);
    const info = { date: DATE_FMT.format(new Date()), fileName: doc.name || '', title: doc.meta.title || util.stripExt(doc.name || '') };
    indices.forEach((index, order) => {
      const number = startAt + (index - first);
      const slots = {};
      if (kind === 'pagenumber') {
        if (settings.skipFirst && index === first) return;
        const format = FORMATS.find((f) => f.value === settings.format) || FORMATS[0];
        slots[settings.position || 'bc'] = format.make(number, total);
      } else if (kind === 'bates') {
        const digits = util.clamp(Math.round(Number(settings.digits) || 6), 1, 15);
        const value = startAt + order; // Bates numbers are consecutive over the pages that get one
        slots[settings.position || 'br'] = `${settings.prefix || ''}${String(Math.max(0, value)).padStart(digits, '0')}${settings.suffix || ''}`;
      } else {
        if (settings.skipFirst && index === first) return;
        for (const slot of ['tl', 'tc', 'tr', 'bl', 'bc', 'br']) {
          const text = expand(settings[slot], { ...info, number, total }).trim();
          if (text) slots[slot] = text;
        }
      }
      if (Object.keys(slots).length) out.set(index, slots);
    });
    return out;
  }

  function styleOf(settings) {
    return {
      fontFamily: settings.fontFamily || 'Helvetica',
      fontSize: util.clamp(Number(settings.fontSize) || 10, 4, 144),
      color: settings.color || '#000000',
      bold: !!settings.bold,
    };
  }

  /** Objects of one page from its slot texts. */
  function objectsFor(page, kind, slots, settings, groupId) {
    const vis = pageVisualSize(page);
    const style = styleOf(settings);
    const mv = Math.max(0, Number(settings.marginV) || 0);
    const mh = Math.max(0, Number(settings.marginH) || 0);
    const objects = [];
    for (const [slot, text] of Object.entries(slots)) {
      const align = slot[1] === 'l' ? 'left' : slot[1] === 'r' ? 'right' : 'center';
      const obj = { type: 'text', text, ...style, align, lineHeight: 1.2, autoWidth: true, x: 0, y: 0, w: 0, locked: true, meta: { generator: kind, groupId, slot } };
      const m = ctx.textlayout.measure(obj);
      const cx = align === 'left' ? mh + m.w / 2 : align === 'right' ? vis.w - mh - m.w / 2 : vis.w / 2;
      const cy = slot[0] === 't' ? mv + m.h / 2 : vis.h - mv - m.h / 2;
      objects.push({ ...obj, ...common.placeVisual(page, { w: m.w, h: m.h }, { x: cx, y: cy }, 0) });
    }
    return objects;
  }

  async function ensureFonts(settings, texts) {
    const style = styleOf(settings);
    await ctx.textlayout.ensureFonts({ type: 'text', text: texts.join('\n') || '0123456789', ...style, autoWidth: true });
  }

  /** Adds (replaces) the set of `kind`. → number of pages that received something. */
  async function apply(doc, kind, settings) {
    if (!KINDS.includes(kind)) throw new Error('Unknown numbering type.');
    const s = { ...DEFAULTS[kind], ...settings };
    const planned = plan(doc, kind, s);
    if (!planned.size) throw new Error(kind === 'headerfooter' ? 'The header and footer are empty, or the range selects no pages.' : 'The page range selects no pages.');
    await ensureFonts(s, [...planned.values()].flatMap((slots) => Object.values(slots)));
    const groupId = util.uid(kind);
    const perPage = new Map();
    for (const [index, slots] of planned) perPage.set(doc.pages[index].id, objectsFor(doc.pages[index], kind, slots, s, groupId));
    common.applyGenerated(doc, `Add ${KIND_LABEL[kind].toLowerCase()}`, kind, perPage);
    return perPage.size;
  }

  function remove(doc, kinds = KINDS) {
    const list = (Array.isArray(kinds) ? kinds : [kinds]).filter((k) => KINDS.includes(k));
    const label = list.length === 1 ? `Remove ${KIND_LABEL[list[0]].toLowerCase()}` : 'Remove page numbers, header & footer';
    return common.removeGenerated(doc, label, list);
  }

  const count = (doc, kinds = KINDS) => common.generatedPageCount(doc, kinds);

  // ------------------------------------------------------------------ dialogs
  function styleFields(fonts) {
    const u = common.units;
    return [
      { type: 'heading', label: 'Appearance' },
      { name: 'fontFamily', label: 'Font', type: 'select', options: fonts, half: true },
      { name: 'fontSize', label: 'Size', type: 'number', unit: 'pt', min: 4, max: 144, half: true, required: true },
      { name: 'color', label: 'Color', type: 'color', half: true, swatches: ['#000000', '#6b7280', '#c4532d'] },
      { name: 'bold', label: 'Bold', type: 'checkbox', half: true },
      { name: 'marginV', label: 'Distance from top/bottom edge', type: 'number', unit: u.label, min: 0, step: u.step, half: true, required: true },
      { name: 'marginH', label: 'Distance from left/right edge', type: 'number', unit: u.label, min: 0, step: u.step, half: true, required: true },
    ];
  }

  async function open(kind, doc = common.activeDoc()) {
    if (!doc) return;
    const fonts = await common.fontOptions();
    const u = common.units;
    const saved = common.recall(kind, DEFAULTS[kind]);
    const session = (doc.viewState.toolsNumbering || {})[kind] || {};
    const merged = { ...saved, scope: 'all', range: '', ...session };
    const values = { ...merged, marginV: u.fromPt(merged.marginV), marginH: u.fromPt(merged.marginH) };
    const settingsOf = (v) => ({ ...v, marginV: u.toPt(v.marginV), marginH: u.toPt(v.marginH) });
    const start = { name: 'startAt', label: 'Start at number', type: 'number', integer: true, min: 0, max: 99999999, half: true, required: true };
    const skip = { name: 'skipFirst', label: 'Skip first page', type: 'checkbox', half: true };

    let fields;
    let title;
    let className = '';
    if (kind === 'pagenumber') {
      title = 'Page Numbers';
      fields = [
        { name: 'format', label: 'Format', type: 'select', options: FORMATS.map((f) => ({ value: f.value, label: f.label })), half: true },
        { name: 'position', label: 'Position', type: 'select', options: SLOTS, half: true },
        start,
        skip,
        ...styleFields(fonts),
        { type: 'heading', label: 'Pages' },
        ...common.scopeFields(doc),
      ];
    } else if (kind === 'bates') {
      title = 'Bates Numbering';
      fields = [
        { name: 'prefix', label: 'Prefix', type: 'text', half: true, placeholder: 'e.g. BLA-', maxLength: 40 },
        { name: 'suffix', label: 'Suffix', type: 'text', half: true, maxLength: 40 },
        { name: 'digits', label: 'Number of digits', type: 'number', integer: true, min: 1, max: 15, half: true, required: true },
        start,
        { name: 'position', label: 'Position', type: 'select', options: SLOTS, half: true },
        { name: 'sample', type: 'info', text: '' },
        ...styleFields(fonts),
        { type: 'heading', label: 'Pages' },
        ...common.scopeFields(doc),
      ];
    } else {
      title = 'Header & Footer';
      className = 'tl-dlg-hf';
      const slot = (name, label) => ({ name, label, type: 'text', maxLength: 200 });
      fields = [
        { type: 'heading', label: 'Header (top)' },
        slot('tl', 'Left'),
        slot('tc', 'Center'),
        slot('tr', 'Right'),
        { type: 'heading', label: 'Footer (bottom)' },
        slot('bl', 'Left'),
        slot('bc', 'Center'),
        slot('br', 'Right'),
        { type: 'info', text: 'Available tokens: {page} {total} {date} {filename} {title}' },
        start,
        skip,
        ...styleFields(fonts),
        { type: 'heading', label: 'Pages' },
        ...common.scopeFields(doc),
      ];
    }

    const batesSample = (v) => `${v.prefix || ''}${String(Math.max(0, Math.round(Number(v.startAt) || 0))).padStart(util.clamp(Math.round(Number(v.digits) || 6), 1, 15), '0')}${v.suffix || ''}`;
    const paintSample = (api, v) => {
      if (kind !== 'bates') return;
      const node = api.dialog.el.querySelector('.form-info span');
      if (node) node.textContent = `First number: ${batesSample(v)}`;
    };

    const fontsReady = { key: '', promise: null };
    const groupId = util.uid(kind);
    const result = await common.formWithPreview({
      doc,
      title,
      className,
      submitLabel: 'Apply',
      exclude: [kind],
      existing: count(doc, kind),
      removeLabel: kind === 'pagenumber' ? 'Remove Page Numbers' : kind === 'bates' ? 'Remove Bates Numbers' : 'Remove Header & Footer',
      footerNote: 'Can be changed or removed again while this document stays open.',
      values,
      fields,
      validate: (v) => {
        if (kind === 'headerfooter' && !['tl', 'tc', 'tr', 'bl', 'bc', 'br'].some((k) => String(v[k] || '').trim())) return 'Fill in at least one header or footer field.';
        return null;
      },
      onOpen: (api) => paintSample(api, api.values()),
      onChange: (v, api) => paintSample(api, v),
      build: async (v, page, index) => {
        const s = settingsOf(v);
        const slots = plan(doc, kind, s).get(index);
        if (!slots) return [];
        const key = JSON.stringify([s.fontFamily, s.bold, Object.values(slots)]);
        if (fontsReady.key !== key) {
          fontsReady.key = key;
          fontsReady.promise = ensureFonts(s, Object.values(slots));
        }
        await fontsReady.promise;
        return objectsFor(page, kind, slots, s, groupId);
      },
    });
    if (!result) return;
    const undoAction = { label: 'Undo', run: () => doc.undo() };
    if (result.remove) {
      if (remove(doc, kind)) ctx.ui.toast(`${KIND_LABEL[kind]} removed.`, { type: 'success', action: undoAction });
      return;
    }
    const s = settingsOf(result.values);
    common.remember(kind, s, Object.keys(DEFAULTS[kind]).filter((k) => k !== 'scope' && k !== 'range'));
    doc.viewState.toolsNumbering = { ...(doc.viewState.toolsNumbering || {}), [kind]: s };
    try {
      const pages = await apply(doc, kind, s);
      ctx.ui.toast(`${KIND_LABEL[kind]} added to ${pages} page(s).`, { type: 'success', action: undoAction });
    } catch (err) {
      await ctx.ui.alert(`${KIND_LABEL[kind]} could not be added.`, { title, detail: util.errorMessage(err), type: 'error' });
    }
  }

  function register() {
    const { commands } = ctx;
    commands.register({
      id: 'doc.pageNumbers',
      title: 'Page Numbers',
      icon: 'page-number',
      menu: { path: 'Tools', order: 520, label: 'Page &Numbers…' },
      enabled: common.hasDoc,
      run: () => open('pagenumber'),
    });
    commands.register({
      id: 'doc.headerFooter',
      title: 'Header & Footer',
      icon: 'panel-top',
      menu: { path: 'Tools', order: 522, label: '&Header && Footer…' },
      enabled: common.hasDoc,
      run: () => open('headerfooter'),
    });
    commands.register({
      id: 'doc.bates',
      title: 'Bates Numbering',
      icon: 'list-ordered',
      menu: { path: 'Tools', order: 524, label: '&Bates Numbering…' },
      enabled: common.hasDoc,
      run: () => open('bates'),
    });
    commands.register({
      id: 'doc.removeHeaderFooter',
      title: 'Remove Page Numbers, Header & Footer',
      icon: 'eraser',
      menu: { path: 'Tools', order: 526, label: 'Remove Page Numbers, Header && Footer' },
      enabled: () => !!common.activeDoc() && count(common.activeDoc()) > 0,
      run: () => {
        const doc = common.activeDoc();
        if (remove(doc)) ctx.ui.toast('Page numbers, header and footer removed.', { type: 'success', action: { label: 'Undo', run: () => doc.undo() } });
      },
    });
    ctx.ui.toolsPanel.add({ command: 'doc.pageNumbers', category: 'Organize', description: 'Numbers at the top or bottom edge of pages', order: 310, keywords: 'page numbering numbers penomoran angka halaman', home: false });
    ctx.ui.toolsPanel.add({ command: 'doc.headerFooter', category: 'Organize', description: 'Repeating text: date, title, file name', order: 315, keywords: 'header footer heading kop kepala kaki tajuk', home: false });
    ctx.ui.toolsPanel.add({ command: 'doc.bates', category: 'Organize', description: 'Sequential legal document numbers (prefix + digits)', order: 320, keywords: 'bates legal sequence numbering nomor urut', home: false });
  }

  return { register, open, apply, remove, count, plan, KINDS, FORMATS };
}
