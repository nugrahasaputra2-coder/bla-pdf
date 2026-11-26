// Stamps: ready-made Indonesian stamps + custom ones (kept in bla.store 'annot-stamps'), drawn on a canvas as
// a high-resolution PNG with alpha and placed on the page as an image object (kind: 'stamp').
//
//   store 'annot-stamps' = { version: 1, custom: [{ id, text, color, shape: 'rect' | 'pill' | 'ellipse' }] }
//   settings 'annotate.stamp' = { date: bool, name: bool, author: string }

import { el } from '../../core/util.js';

export const STAMP_PRESETS = [
  { id: 'disetujui', text: 'APPROVED', color: '#15803d', shape: 'rect' },
  { id: 'ditolak', text: 'REJECTED', color: '#b91c1c', shape: 'rect' },
  { id: 'draf', text: 'DRAFT', color: '#475569', shape: 'rect' },
  { id: 'rahasia', text: 'CONFIDENTIAL', color: '#9f1239', shape: 'rect' },
  { id: 'lunas', text: 'PAID', color: '#1d4ed8', shape: 'pill' },
  { id: 'salinan', text: 'COPY', color: '#4338ca', shape: 'rect' },
  { id: 'revisi', text: 'REVISED', color: '#c2410c', shape: 'rect' },
  { id: 'final', text: 'FINAL', color: '#0f766e', shape: 'pill' },
  { id: 'ditinjau', text: 'FOR REVIEW', color: '#a16207', shape: 'rect' },
  { id: 'batal', text: 'VOID', color: '#dc2626', shape: 'ellipse' },
];

export const STAMP_COLORS = ['#b91c1c', '#c2410c', '#a16207', '#15803d', '#0f766e', '#1d4ed8', '#4338ca', '#7e22ce', '#9f1239', '#475569', '#111111'];
const SHAPES = [
  { value: 'rect', label: 'Rectangle' },
  { value: 'pill', label: 'Pill' },
  { value: 'ellipse', label: 'Ellipse' },
];

const STORE_KEY = 'annot-stamps';
const PX_PER_PT = 6; // resolution of the generated PNG (≈ 430 dpi)
const FONT_PT = 20; // height of the main text on the page
const DATE_FMT = new Intl.DateTimeFormat('en-US', { day: 'numeric', month: 'long', year: 'numeric' });

/**
 * Draws a stamp. spec = { text, color, shape, sub? (second line) } → { canvas, width, height } where width /
 * height are the size on the page in pt. `scale` = canvas px per pt.
 */
export function renderStamp(spec, scale = PX_PER_PT) {
  const text = String(spec.text || '').trim().toUpperCase() || 'STAMP';
  const sub = String(spec.sub || '').trim();
  const color = spec.color || '#b91c1c';
  const F = FONT_PT * scale;
  const subF = F * 0.36;
  const family = '"Segoe UI", "Arial", sans-serif';
  const canvas = document.createElement('canvas');
  const g = canvas.getContext('2d');
  const mainFont = `800 ${F}px ${family}`;
  const subFont = `600 ${subF}px ${family}`;
  const spacing = F * 0.07;
  g.font = mainFont;
  if ('letterSpacing' in g) g.letterSpacing = `${spacing}px`;
  const textW = g.measureText(text).width - ('letterSpacing' in g ? spacing : 0);
  g.font = subFont;
  if ('letterSpacing' in g) g.letterSpacing = `${subF * 0.04}px`;
  const subW = sub ? g.measureText(sub).width : 0;

  const outer = F * 0.1; // outer border
  const inner = F * 0.035; // inner hairline
  const gap = F * 0.09;
  const ellipse = spec.shape === 'ellipse';
  const padX = F * (ellipse ? 1.05 : 0.62);
  const padY = F * (ellipse ? 0.62 : 0.34);
  const contentW = Math.max(textW, subW);
  const contentH = F * 0.78 + (sub ? subF * 1.55 : 0);
  const margin = Math.ceil(outer / 2 + 2);
  const W = Math.ceil(contentW + 2 * padX + 2 * margin);
  const H = Math.ceil(contentH + 2 * padY + 2 * margin);
  canvas.width = W;
  canvas.height = H;

  g.clearRect(0, 0, W, H);
  g.strokeStyle = color;
  g.fillStyle = color;
  g.lineJoin = 'round';

  const frame = (inset, lineWidth) => {
    const x = margin + inset;
    const y = margin + inset;
    const w = W - 2 * (margin + inset);
    const h = H - 2 * (margin + inset);
    g.lineWidth = lineWidth;
    g.beginPath();
    if (ellipse) g.ellipse(x + w / 2, y + h / 2, w / 2, h / 2, 0, 0, Math.PI * 2);
    else {
      const radius = spec.shape === 'pill' ? h / 2 : Math.max(0, F * 0.26 - inset);
      g.roundRect(x, y, w, h, radius);
    }
    g.stroke();
  };
  frame(0, outer);
  frame(outer / 2 + gap, inner);

  g.textAlign = 'center';
  g.textBaseline = 'alphabetic';
  g.font = mainFont;
  if ('letterSpacing' in g) g.letterSpacing = `${spacing}px`;
  const top = margin + padY;
  // letter-spacing is added after every glyph, also the last one: shift by half of it to stay centred
  g.fillText(text, W / 2 + ('letterSpacing' in g ? spacing / 2 : 0), top + F * 0.75);
  if (sub) {
    g.font = subFont;
    if ('letterSpacing' in g) g.letterSpacing = `${subF * 0.04}px`;
    const lineY = top + F * 0.78 + subF * 0.42;
    g.lineWidth = inner;
    g.beginPath();
    g.moveTo(W / 2 - contentW / 2, lineY);
    g.lineTo(W / 2 + contentW / 2, lineY);
    g.stroke();
    g.fillText(sub, W / 2, lineY + subF * 1.08);
  }
  return { canvas, width: W / scale, height: H / scale };
}

export function createStamps(ctx) {
  const options = () => ({ date: false, name: false, author: '', ...(ctx.settings.get('annotate.stamp', {}) || {}) });
  const setOptions = (patch) => ctx.settings.set('annotate.stamp', { ...options(), ...patch });

  async function loadCustom() {
    try {
      const data = await ctx.bla.store.get(STORE_KEY, { version: 1, custom: [] });
      const list = data && Array.isArray(data.custom) ? data.custom : [];
      return list.filter((s) => s && typeof s.text === 'string' && s.text.trim()).map((s) => ({ id: String(s.id || ctx.util.uid('stamp')), text: s.text.trim().slice(0, 40), color: /^#[0-9a-f]{6}$/i.test(s.color) ? s.color : '#b91c1c', shape: ['rect', 'pill', 'ellipse'].includes(s.shape) ? s.shape : 'rect' }));
    } catch (err) {
      console.warn('[annotate] custom stamp could not be loaded:', err);
      return [];
    }
  }

  const saveCustom = (list) => ctx.bla.store.set(STORE_KEY, { version: 1, custom: list });

  function subLine(opts = options()) {
    const parts = [];
    if (opts.date) parts.push(DATE_FMT.format(new Date()));
    if (opts.name && String(opts.author || '').trim()) parts.push(String(opts.author).trim());
    return parts.join(' · ');
  }

  /** Image asset of a stamp in `doc` (one asset per distinct look) + its size on the page. */
  async function assetFor(doc, spec) {
    const full = { ...spec, sub: spec.sub === undefined ? subLine() : spec.sub };
    const key = JSON.stringify([full.text, full.color, full.shape, full.sub]);
    const cache = (doc.viewState.annotStamps = doc.viewState.annotStamps || new Map());
    const { canvas, width, height } = renderStamp(full);
    let assetId = cache.get(key);
    if (!assetId || !doc.assets.has(assetId)) {
      const bytes = await ctx.util.canvasToBytes(canvas, 'image/png');
      const asset = await doc.addAsset(bytes, 'image/png');
      assetId = asset.id;
      cache.set(key, assetId);
    }
    canvas.width = 0;
    canvas.height = 0;
    return { assetId, width, height, label: full.text };
  }

  async function customForm(initial) {
    const values = await ctx.ui.form({
      title: initial ? 'Edit Custom Stamp' : 'Custom Stamp',
      submitLabel: 'Save',
      width: 420,
      fields: [
        { name: 'text', label: 'Stamp text', type: 'text', required: true, requiredMessage: 'Enter the stamp text.', maxLength: 32, placeholder: 'e.g. CHECKED', autofocus: true, value: initial ? initial.text : '' },
        { name: 'color', label: 'Color', type: 'color', swatches: STAMP_COLORS, value: initial ? initial.color : STAMP_COLORS[0] },
        { name: 'shape', label: 'Frame shape', type: 'segmented', options: SHAPES, value: initial ? initial.shape : 'rect' },
      ],
    });
    if (!values) return null;
    return { id: initial ? initial.id : ctx.util.uid('stamp'), text: String(values.text).trim().toUpperCase().slice(0, 32), color: values.color, shape: values.shape };
  }

  /** Opens the gallery. Resolves with the chosen stamp spec ({ text, color, shape }) or null. */
  async function pick() {
    let custom = await loadCustom();
    let chosen = null;
    const opts = options();

    const grid = el('div.annot-stamp-grid', { role: 'list' });
    const customGrid = el('div.annot-stamp-grid', { role: 'list' });
    const dateBox = el('input', { type: 'checkbox', checked: !!opts.date });
    const nameBox = el('input', { type: 'checkbox', checked: !!opts.name });
    const nameInput = el('input.input.input-sm.annot-stamp-author', { type: 'text', maxLength: 40, placeholder: 'Your name', value: opts.author || '', spellcheck: false, 'aria-label': 'Name on the stamp' });
    nameInput.disabled = !opts.name;

    const tile = (spec, { removable } = {}) => {
      const { canvas, width, height } = renderStamp({ ...spec, sub: subLine({ date: dateBox.checked, name: nameBox.checked, author: nameInput.value }) }, 2);
      canvas.classList.add('annot-stamp-img');
      canvas.style.aspectRatio = `${width} / ${height}`;
      const button = el('button.annot-stamp', { type: 'button', role: 'listitem', dataset: { stamp: spec.id }, 'aria-label': `Stamp ${spec.text}` }, canvas);
      ctx.ui.setTip(button, `Place the “${spec.text}” stamp`);
      button.addEventListener('click', () => {
        chosen = { text: spec.text, color: spec.color, shape: spec.shape };
        promise.close('pick');
      });
      if (!removable) return button;
      const edit = el('button.btn.btn-icon.btn-sm.annot-stamp-tool', { type: 'button', dataset: { action: 'edit' }, 'aria-label': `Edit stamp ${spec.text}` }, ctx.ui.icon('pencil', { size: 14 }));
      const remove = el('button.btn.btn-icon.btn-sm.annot-stamp-tool', { type: 'button', dataset: { action: 'remove' }, 'aria-label': `Delete stamp ${spec.text}` }, ctx.ui.icon('trash-2', { size: 14 }));
      ctx.ui.setTip(edit, 'Edit');
      ctx.ui.setTip(remove, 'Delete this stamp');
      edit.addEventListener('click', async () => {
        const next = await customForm(spec);
        if (!next) return;
        custom = custom.map((s) => (s.id === spec.id ? next : s));
        await saveCustom(custom);
        paint();
      });
      remove.addEventListener('click', async () => {
        custom = custom.filter((s) => s.id !== spec.id);
        await saveCustom(custom);
        paint();
      });
      return el('div.annot-stamp-wrap', { role: 'listitem' }, button, el('div.annot-stamp-tools', edit, remove));
    };

    const addTile = el('button.annot-stamp.annot-stamp-add', { type: 'button', dataset: { action: 'add' } }, ctx.ui.icon('plus', { size: 20 }), el('span', { text: 'Create custom stamp…' }));
    addTile.addEventListener('click', async () => {
      const next = await customForm(null);
      if (!next) return;
      custom = [...custom, next];
      await saveCustom(custom);
      paint();
    });

    function paint() {
      grid.replaceChildren(...STAMP_PRESETS.map((s) => tile(s)));
      customGrid.replaceChildren(...custom.map((s) => tile(s, { removable: true })), addTile);
    }

    const saveOpts = () => {
      nameInput.disabled = !nameBox.checked;
      setOptions({ date: dateBox.checked, name: nameBox.checked, author: nameInput.value.trim() });
      if (nameInput.value.trim()) ctx.settings.set('annotate.author', nameInput.value.trim());
      paint();
    };
    dateBox.addEventListener('change', saveOpts);
    nameBox.addEventListener('change', () => {
      saveOpts();
      if (nameBox.checked && !nameInput.value.trim()) nameInput.focus();
    });
    nameInput.addEventListener('input', ctx.util.debounce(saveOpts, 250));

    const body = el(
      'div.annot-stamp-dialog',
      el(
        'div.annot-stamp-opts',
        el('label.checkbox', dateBox, el('span', { text: 'Include today\'s date' })),
        el('label.checkbox', nameBox, el('span', { text: 'Include name' })),
        nameInput
      ),
      el('div.form-heading', { text: 'Standard' }),
      grid,
      el('div.form-heading', { text: 'Custom stamps' }),
      customGrid
    );
    paint();
    const promise = ctx.ui.dialog({
      title: 'Stamps',
      width: 720,
      className: 'annot-stamp-dlg',
      body,
      footerNote: 'Choose a stamp, then click on the page to place it.',
      buttons: [{ id: 'cancel', label: 'Close' }],
    });
    const result = await promise;
    return result === 'pick' ? chosen : null;
  }

  return { pick, assetFor, renderStamp, loadCustom, saveCustom, subLine, options, setOptions };
}
