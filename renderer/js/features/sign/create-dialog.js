// "Create Signature" dialog — three ways to make a signature image:
//   Gambar  draw with mouse / pen / touch (pressure- or speed-sensitive line, smoothed)
//   Ketik   type a name, pick a handwriting style from the fonts that are really installed
//   Unggah  pick / drop / paste a photo or scan; light background → transparent
// The result is always a tightly cropped PNG with alpha.
//
//   openCreateDialog(ctx, library, { kind?, submitLabel?, lockKind? })
//     → Promise<{ kind, name, png, width, height, saved, item } | null>
//       item = library entry when "Save to library" was ticked (saved: true), otherwise null.

import { el } from '../../core/util.js';
import { KINDS, KIND_LABEL, KIND_LABEL_LOWER } from './library.js';
import {
  INKS, widthFactor, paintStrokes, strokesToCanvas, trimCanvas, encodePng, fontStyles, cssFontFamily, renderTyped,
  loadUpload, removeBackground, imageDataToCanvas, hexToRgb,
} from './imaging.js';

const IMAGE_FILTERS = [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp', 'bmp', 'gif'] }];
const MIME_BY_EXT = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', bmp: 'image/bmp', gif: 'image/gif' };
const TABS = [
  { id: 'draw', label: 'Draw', icon: 'pen-line' },
  { id: 'type', label: 'Type', icon: 'type' },
  { id: 'upload', label: 'Upload', icon: 'upload' },
];
export const LEGAL_NOTE =
  'This is an electronic signature: an image placed on the page — not a certificate-based digital signature (it carries no certificate or cryptographic seal).';

const PAD_HEIGHT = 230;
const PAD_HINT = { signature: 'Draw your signature here', initials: 'Draw your initials here', stamp: 'Draw the stamp here — or upload its image in the Upload tab' };
const TYPE_PLACEHOLDER = { signature: 'Type your name', initials: 'Type your initials', stamp: 'Type the company name' };

export function openCreateDialog(ctx, library, opts = {}) {
  const { ui, util, settings } = ctx;
  const remembered = settings.get('sign.create', {}) || {};
  const state = {
    kind: KINDS.includes(opts.kind) ? opts.kind : 'signature',
    tab: TABS.some((t) => t.id === remembered.tab) ? remembered.tab : 'draw',
    ink: INKS.some((i) => i.id === remembered.ink) ? remembered.ink : 'black',
    size: Number(remembered.size) >= 1 && Number(remembered.size) <= 10 ? Number(remembered.size) : 3.5,
    strokes: [],
    typedFamily: typeof remembered.family === 'string' ? remembered.family : null,
    styles: [],
    upload: null, // { info, fileName, remove, threshold, inkMode }
    save: remembered.save !== false,
    nameTouched: false,
    busy: false,
  };
  if (state.kind === 'stamp' && !opts.keepTab) state.tab = 'upload';
  const inkColor = () => INKS.find((i) => i.id === state.ink).color;

  // ------------------------------------------------------------------ shared pieces
  function inkSwatches(onChange) {
    const group = el('div.sign-inks', { role: 'radiogroup', 'aria-label': 'Ink color' });
    const buttons = INKS.map((ink) => {
      const btn = el('button.swatch', { type: 'button', role: 'radio', dataset: { ink: ink.id }, style: { '--swatch': ink.color }, 'aria-label': ink.label });
      ui.setTip(btn, ink.label);
      btn.addEventListener('click', () => {
        state.ink = ink.id;
        syncInks();
        onChange();
      });
      group.append(btn);
      return btn;
    });
    group.sync = () => buttons.forEach((b) => {
      const on = b.dataset.ink === state.ink;
      b.classList.toggle('is-active', on);
      b.setAttribute('aria-checked', String(on));
    });
    return group;
  }
  const inkGroups = [];
  const syncInks = () => inkGroups.forEach((g) => g.sync());

  const errorBox = el('div.field-error.sign-create-error', { hidden: true, role: 'alert' });
  function showError(message) {
    errorBox.hidden = !message;
    errorBox.textContent = message || '';
  }

  // ------------------------------------------------------------------ tab: Gambar
  const pad = el('canvas.sign-pad', { 'aria-label': 'Signature drawing area', tabindex: '0' });
  const padHint = el('div.sign-pad-hint');
  const undoBtn = el('button.btn.btn-sm.sign-undo', { type: 'button' }, ui.icon('undo-2'), el('span', { text: 'Undo' }));
  const clearBtn = el('button.btn.btn-sm.sign-clear', { type: 'button' }, ui.icon('eraser'), el('span', { text: 'Clear' }));
  ui.setTip(undoBtn, 'Undo the last stroke', 'Ctrl+Z');
  ui.setTip(clearBtn, 'Clear all strokes');
  const sizeRange = el('input.range.sign-size', { type: 'range', attrs: { min: 1.5, max: 8, step: 0.5 }, 'aria-label': 'Line width' });
  sizeRange.value = String(state.size);
  const paintRange = (input) => {
    const min = Number(input.min);
    const max = Number(input.max);
    input.style.setProperty('--range-fill', `${((Number(input.value) - min) / (max - min)) * 100}%`);
  };
  const drawInks = inkSwatches(() => redrawPad());
  inkGroups.push(drawInks);
  const drawPane = el(
    'div.sign-pane',
    { dataset: { pane: 'draw' } },
    el('div.sign-pad-wrap', pad, el('div.sign-pad-baseline'), padHint),
    el(
      'div.sign-pane-tools',
      el('span.sign-tools-label', { text: 'Ink' }),
      drawInks,
      el('span.sign-tools-label', { text: 'Width' }),
      sizeRange,
      el('span.grow'),
      undoBtn,
      clearBtn
    )
  );
  let padSize = { w: 0, h: PAD_HEIGHT };
  let drawing = null; // { pointerId, stroke }

  function setupPad() {
    // layout size (not getBoundingClientRect: the dialog's opening animation scales it for a moment)
    const w = pad.clientWidth;
    const h = pad.clientHeight;
    if (!w || !h) return;
    const dpr = Math.max(1, window.devicePixelRatio || 1);
    if (padSize.w === w && padSize.h === h && pad.width === Math.round(w * dpr)) return;
    padSize = { w, h };
    pad.width = Math.round(w * dpr);
    pad.height = Math.round(h * dpr);
    redrawPad();
  }
  new ResizeObserver(() => setupPad()).observe(pad);

  function redrawPad() {
    const empty = !state.strokes.length;
    padHint.hidden = !empty;
    undoBtn.disabled = empty;
    clearBtn.disabled = empty;
    if (!padSize.w) return;
    const g = pad.getContext('2d');
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, pad.width, pad.height);
    const k = pad.width / padSize.w;
    g.setTransform(k, 0, 0, k, 0, 0);
    paintStrokes(g, state.strokes, { color: inkColor(), size: state.size });
  }
  const queueRedraw = util.rafThrottle(redrawPad);

  function addPoint(e) {
    if (!drawing) return;
    const rect = pad.getBoundingClientRect();
    const pts = drawing.stroke.points;
    const prev = pts[pts.length - 1] || null;
    const kx = rect.width ? padSize.w / rect.width : 1;
    const ky = rect.height ? padSize.h / rect.height : 1;
    const point = { x: util.clamp((e.clientX - rect.left) * kx, 0, padSize.w), y: util.clamp((e.clientY - rect.top) * ky, 0, padSize.h), t: e.timeStamp };
    if (prev && Math.hypot(point.x - prev.x, point.y - prev.y) < 0.9) return;
    point.w = widthFactor(prev, point, e.pointerType, e.pressure);
    pts.push(point);
  }

  pad.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (drawing) return;
    e.preventDefault();
    pad.focus({ preventScroll: true });
    try {
      pad.setPointerCapture(e.pointerId);
    } catch {
      /* capture is a nicety */
    }
    drawing = { pointerId: e.pointerId, stroke: { points: [] } };
    state.strokes.push(drawing.stroke);
    addPoint(e);
    showError(null);
    queueRedraw();
  });
  pad.addEventListener('pointermove', (e) => {
    if (!drawing || e.pointerId !== drawing.pointerId) return;
    const events = typeof e.getCoalescedEvents === 'function' ? e.getCoalescedEvents() : [];
    for (const ev of events.length ? events : [e]) addPoint(ev);
    queueRedraw();
  });
  const endStroke = (e) => {
    if (!drawing || e.pointerId !== drawing.pointerId) return;
    if (e.type === 'pointerup') addPoint(e);
    drawing = null;
    queueRedraw();
  };
  pad.addEventListener('pointerup', endStroke);
  pad.addEventListener('pointercancel', endStroke);
  pad.addEventListener('lostpointercapture', (e) => {
    if (drawing && e.pointerId === drawing.pointerId) drawing = null;
  });

  function undoStroke() {
    if (drawing || !state.strokes.length) return;
    state.strokes.pop();
    redrawPad();
  }
  undoBtn.addEventListener('click', undoStroke);
  clearBtn.addEventListener('click', () => {
    drawing = null;
    state.strokes.length = 0;
    redrawPad();
  });
  sizeRange.addEventListener('input', () => {
    state.size = Number(sizeRange.value);
    paintRange(sizeRange);
    redrawPad();
  });
  paintRange(sizeRange);

  // ------------------------------------------------------------------ tab: Ketik
  const typeInput = el('input.input.sign-type-input', { type: 'text', maxLength: 60, spellcheck: false, autocomplete: 'off', 'aria-label': 'Signature text' });
  const stylesBox = el('div.sign-styles', { role: 'radiogroup', 'aria-label': 'Writing style' });
  const typeInks = inkSwatches(() => paintStyles());
  inkGroups.push(typeInks);
  const stylesNote = el('div.field-hint.sign-styles-note', { hidden: true });
  const typePane = el(
    'div.sign-pane',
    { dataset: { pane: 'type' } },
    el('div.sign-type-row', typeInput, el('span.sign-tools-label', { text: 'Ink' }), typeInks),
    stylesBox,
    stylesNote
  );

  function paintStyles() {
    const text = typeInput.value.trim();
    for (const btn of stylesBox.children) {
      const on = btn.dataset.family === state.typedFamily;
      btn.classList.toggle('is-active', on);
      btn.setAttribute('aria-checked', String(on));
      btn.tabIndex = on ? 0 : -1;
      const sample = btn.querySelector('.sign-style-sample');
      sample.textContent = text || (state.kind === 'initials' ? 'AB' : 'Your Name');
      sample.classList.toggle('is-placeholder', !text);
      sample.style.color = inkColor();
    }
  }

  function buildStyles() {
    stylesBox.replaceChildren();
    if (!state.styles.some((s) => s.family === state.typedFamily)) state.typedFamily = state.styles.length ? state.styles[0].family : null;
    for (const style of state.styles) {
      const sample = el('span.sign-style-sample');
      sample.style.fontFamily = cssFontFamily(style);
      if (style.italic) sample.style.fontStyle = 'italic';
      const btn = el('button.sign-style', { type: 'button', role: 'radio', dataset: { family: style.family } }, sample, el('span.sign-style-name', { text: style.label }));
      btn.addEventListener('click', () => {
        state.typedFamily = style.family;
        paintStyles();
        showError(null);
      });
      stylesBox.append(btn);
    }
    const fallback = state.styles.length > 0 && state.styles.every((s) => s.fallback);
    stylesNote.hidden = !fallback;
    stylesNote.textContent = fallback ? 'No handwriting fonts are installed on this computer, so a plain italic is used. For a more natural result, use the Draw tab.' : '';
    paintStyles();
  }
  stylesBox.addEventListener('keydown', (e) => {
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key) || !state.styles.length) return;
    const idx = Math.max(0, state.styles.findIndex((s) => s.family === state.typedFamily));
    const step = e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 1;
    const next = (idx + step + state.styles.length) % state.styles.length;
    state.typedFamily = state.styles[next].family;
    paintStyles();
    stylesBox.children[next].focus();
    e.preventDefault();
  });
  typeInput.addEventListener('input', () => {
    paintStyles();
    showError(null);
    if (!state.nameTouched) nameInput.value = typeInput.value.trim();
  });

  // ------------------------------------------------------------------ tab: Unggah
  const pickBtn = el('button.btn.sign-pick-image', { type: 'button' }, ui.icon('image-plus'), el('span', { text: 'Choose Image…' }));
  const drop = el(
    'div.sign-drop',
    el('div.sign-drop-icon', ui.icon('upload')),
    el('strong', { text: 'Choose or drop an image here' }),
    el('span', { text: 'A photo or scan of a signature / stamp on light paper (PNG, JPG, WebP, BMP). You can also paste with Ctrl+V.' }),
    pickBtn
  );
  const previewCanvas = el('canvas.sign-upload-preview', { 'aria-label': 'Result preview' });
  const previewEmpty = el('div.sign-upload-empty', { hidden: true, text: 'No strokes remain. Move the threshold to the right.' });
  const removeCheck = el('input', { type: 'checkbox' });
  const thresholdRange = el('input.range.sign-threshold', { type: 'range', attrs: { min: 20, max: 254, step: 1 }, 'aria-label': 'Background threshold' });
  const thresholdValue = el('span.range-value');
  const inkModes = [
    { id: 'original', label: 'Original' },
    { id: 'black', label: 'Black' },
    { id: 'navy', label: 'Dark blue' },
    { id: 'blue', label: 'Blue' },
  ];
  const inkModeGroup = el('div.segmented.sign-ink-mode', { role: 'radiogroup', 'aria-label': 'Output ink color' });
  const inkModeButtons = inkModes.map((mode) => {
    const btn = el('button', { type: 'button', role: 'radio', dataset: { inkMode: mode.id } }, el('span', { text: mode.label }));
    btn.addEventListener('click', () => {
      if (!state.upload) return;
      state.upload.inkMode = mode.id;
      syncUploadControls();
      queueProcess();
    });
    inkModeGroup.append(btn);
    return btn;
  });
  const replaceBtn = el('button.btn.btn-sm.sign-replace-image', { type: 'button' }, ui.icon('refresh-cw'), el('span', { text: 'Change Image…' }));
  const uploadInfo = el('div.field-hint.sign-upload-info');
  const uploadWork = el(
    'div.sign-upload-work',
    { hidden: true },
    el('div.sign-checker', previewCanvas, previewEmpty),
    el(
      'div.sign-upload-controls',
      el('label.checkbox.sign-remove-bg', removeCheck, el('span', { text: 'Remove light background (make transparent)' })),
      el('div.field.sign-threshold-field', el('label.field-label', { text: 'Background threshold' }), el('div.range-row', thresholdRange, thresholdValue), el('div.field-hint', { text: 'Move left if background remains, right if strokes disappear.' })),
      el('div.field', el('label.field-label', { text: 'Ink color' }), inkModeGroup),
      el('div.sign-upload-foot', uploadInfo, replaceBtn)
    )
  );
  const uploadPane = el('div.sign-pane', { dataset: { pane: 'upload' } }, drop, uploadWork);
  let uploadResult = null; // trimmed canvas of the current settings

  function syncUploadControls() {
    const up = state.upload;
    if (!up) return;
    removeCheck.checked = up.remove;
    thresholdRange.value = String(up.threshold);
    thresholdRange.disabled = !up.remove;
    thresholdValue.textContent = String(up.threshold);
    paintRange(thresholdRange);
    inkModeButtons.forEach((b) => {
      const on = b.dataset.inkMode === up.inkMode;
      b.setAttribute('aria-checked', String(on));
      b.tabIndex = on ? 0 : -1;
    });
  }

  function processUpload() {
    const up = state.upload;
    if (!up) return;
    const ink = up.inkMode === 'original' ? null : hexToRgb(INKS.find((i) => i.id === up.inkMode).color);
    const processed = removeBackground(up.info.data, { remove: up.remove, threshold: up.threshold, ink });
    uploadResult = trimCanvas(imageDataToCanvas(processed), { pad: 2 });
    previewEmpty.hidden = !!uploadResult;
    previewCanvas.hidden = !uploadResult;
    if (uploadResult) {
      previewCanvas.width = uploadResult.width;
      previewCanvas.height = uploadResult.height;
      previewCanvas.getContext('2d').drawImage(uploadResult, 0, 0);
    }
    const o = up.info.original;
    const lowRes = uploadResult && Math.max(uploadResult.width, uploadResult.height) < 260;
    uploadInfo.textContent = `${up.fileName} · ${o.width} × ${o.height} px${uploadResult ? ` → result ${uploadResult.width} × ${uploadResult.height} px (auto-cropped to content)` : ''}${lowRes ? ' · low resolution, prints may look less sharp' : ''}`;
  }
  const queueProcess = util.rafThrottle(processUpload);

  async function useImage(bytes, fileName, mime) {
    showError(null);
    try {
      const info = await loadUpload(bytes, mime);
      state.upload = { info, fileName: fileName || 'Draw', remove: !info.hasAlpha, threshold: info.threshold, inkMode: 'original' };
      drop.hidden = true;
      uploadWork.hidden = false;
      syncUploadControls();
      processUpload();
      if (!state.nameTouched && !nameInput.value) nameInput.value = util.stripExt(fileName || '').slice(0, 60);
    } catch (err) {
      showError(util.errorMessage(err));
    }
  }

  async function pickImage() {
    try {
      const files = await ctx.bla.dialog.openFiles({ title: 'Choose Signature Image', filters: IMAGE_FILTERS, multi: false });
      if (!files.length) return;
      const bytes = await ctx.bla.fs.read(files[0].path);
      await useImage(bytes, files[0].name, MIME_BY_EXT[util.extName(files[0].name)] || 'image/png');
    } catch (err) {
      showError(`The image could not be opened. ${util.errorMessage(err)}`);
    }
  }
  pickBtn.addEventListener('click', pickImage);
  replaceBtn.addEventListener('click', pickImage);
  removeCheck.addEventListener('change', () => {
    state.upload.remove = removeCheck.checked;
    syncUploadControls();
    queueProcess();
  });
  thresholdRange.addEventListener('input', () => {
    state.upload.threshold = Number(thresholdRange.value);
    thresholdValue.textContent = thresholdRange.value;
    paintRange(thresholdRange);
    queueProcess();
  });
  for (const zone of [drop, uploadWork]) {
    zone.addEventListener('dragover', (e) => {
      if (!e.dataTransfer || ![...e.dataTransfer.types].includes('Files')) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
      zone.classList.add('is-dragover');
    });
    zone.addEventListener('dragleave', () => zone.classList.remove('is-dragover'));
    zone.addEventListener('drop', async (e) => {
      zone.classList.remove('is-dragover');
      const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (!file) return;
      e.preventDefault();
      if (!/^image\//.test(file.type)) {
        showError('The dropped file is not an image.');
        return;
      }
      await useImage(new Uint8Array(await file.arrayBuffer()), file.name, file.type);
    });
  }

  // ------------------------------------------------------------------ frame: kind, tabs, name, save
  const kindGroup = el('div.segmented.sign-kind', { role: 'radiogroup', 'aria-label': 'Type' });
  const kindButtons = KINDS.map((kind) => {
    const btn = el('button', { type: 'button', role: 'radio', dataset: { kind } }, el('span', { text: KIND_LABEL[kind] }));
    btn.addEventListener('click', () => setKind(kind));
    kindGroup.append(btn);
    return btn;
  });
  const tabBar = el('div.tabs.sign-tabs', { role: 'tablist' });
  const tabButtons = TABS.map((tab) => {
    const btn = el('button.tab', { type: 'button', role: 'tab', dataset: { tab: tab.id } }, ui.icon(tab.icon), el('span', { text: tab.label }));
    btn.addEventListener('click', () => setTab(tab.id));
    tabBar.append(btn);
    return btn;
  });
  const panes = { draw: drawPane, type: typePane, upload: uploadPane };
  const nameInput = el('input.input.sign-name-input', { type: 'text', maxLength: 60, spellcheck: false, autocomplete: 'off', placeholder: 'e.g. Official signature' });
  nameInput.addEventListener('input', () => {
    state.nameTouched = true;
  });
  const saveCheck = el('input', { type: 'checkbox' });
  // Without a document to sign there is nothing to do with an unsaved signature: it always goes to the library.
  saveCheck.checked = opts.requireSave ? true : state.save;
  const saveLabel = el('label.checkbox.sign-save-check', saveCheck, el('span', { text: 'Save to library' }));
  saveLabel.hidden = !!opts.requireSave;
  const saveNote = el('span.sign-save-note.subtle');
  const syncSave = () => {
    state.save = saveCheck.checked;
    nameInput.disabled = !state.save;
    saveNote.textContent = state.save ? '' : 'Used once only, not saved.';
  };
  saveCheck.addEventListener('change', syncSave);

  function setKind(kind) {
    state.kind = kind;
    kindButtons.forEach((b) => {
      const on = b.dataset.kind === kind;
      b.setAttribute('aria-checked', String(on));
      b.tabIndex = on ? 0 : -1;
    });
    padHint.textContent = PAD_HINT[kind];
    typeInput.placeholder = TYPE_PLACEHOLDER[kind];
    if (dialogApi) dialogApi.setTitle(`Create ${KIND_LABEL[kind]}`);
    paintStyles();
  }

  function setTab(id) {
    state.tab = id;
    tabButtons.forEach((b) => {
      const on = b.dataset.tab === id;
      b.setAttribute('aria-selected', String(on));
      b.tabIndex = on ? 0 : -1;
    });
    for (const [key, pane] of Object.entries(panes)) pane.hidden = key !== id;
    showError(null);
    requestAnimationFrame(() => {
      if (state.tab !== id) return;
      if (id === 'draw') {
        setupPad();
        pad.focus({ preventScroll: true });
      } else if (id === 'type') typeInput.focus({ preventScroll: true });
      else (state.upload ? replaceBtn : pickBtn).focus({ preventScroll: true });
    });
  }

  const body = el(
    'div.sign-create',
    el('div.sign-create-head', opts.lockKind ? null : el('div.sign-kind-row', el('span.sign-tools-label', { text: 'Type' }), kindGroup), tabBar),
    drawPane,
    typePane,
    uploadPane,
    errorBox,
    el(
      'div.sign-create-save',
      saveLabel,
      el('div.sign-name-field', el('label.sign-tools-label', { text: 'Name' }), nameInput),
      saveNote
    ),
    el('div.form-info.sign-legal', ui.icon('info'), el('span', { text: LEGAL_NOTE }))
  );

  // ------------------------------------------------------------------ result
  async function buildResult() {
    let canvas = null;
    if (state.tab === 'draw') {
      if (!state.strokes.length) throw new Error(`Nothing drawn yet. Draw your ${KIND_LABEL_LOWER[state.kind]} in the white area, or use the Type / Upload tab.`);
      canvas = trimCanvas(strokesToCanvas(state.strokes, { padWidth: padSize.w, padHeight: padSize.h, scale: 3, color: inkColor(), size: state.size }), { pad: 3 });
    } else if (state.tab === 'type') {
      const style = state.styles.find((s) => s.family === state.typedFamily);
      if (!typeInput.value.trim()) throw new Error('Type a name or initials first.');
      if (!style) throw new Error('Writing styles are not ready yet. Try again shortly, or use the Draw tab.');
      canvas = await renderTyped(typeInput.value, style, inkColor());
    } else {
      if (!state.upload) throw new Error('Choose a signature image first.');
      processUpload();
      canvas = uploadResult;
      if (!canvas) throw new Error('No strokes remain after removing the background. Move the threshold right or turn off “Remove light background”.');
    }
    if (!canvas || canvas.width < 4 || canvas.height < 4) throw new Error('The result is empty. Try again.');
    return encodePng(canvas);
  }

  let dialogApi = null;
  let outcome = null;

  async function submit(api) {
    if (state.busy) return false;
    state.busy = true;
    api.setButtonEnabled('ok', false);
    showError(null);
    try {
      const image = await buildResult();
      const name = nameInput.value.trim();
      let item = null;
      if (state.save) item = await library.add({ kind: state.kind, name, png: image.png, width: image.width, height: image.height });
      outcome = { kind: state.kind, name: item ? item.name : name || KIND_LABEL[state.kind], png: image.png, width: image.width, height: image.height, saved: !!item, item };
      settings.set('sign.create', { tab: state.tab, ink: state.ink, size: state.size, family: state.typedFamily, save: opts.requireSave ? remembered.save !== false : state.save });
      return true;
    } catch (err) {
      showError(util.errorMessage(err));
      return false;
    } finally {
      state.busy = false;
      if (!api.closed) api.setButtonEnabled('ok', true);
    }
  }

  const promise = ui.dialog({
    title: 'Create Signature',
    width: 720,
    className: 'dlg-sign-create',
    body,
    buttons: [
      { id: 'cancel', label: 'Cancel' },
      { id: 'ok', label: opts.submitLabel || 'Save', primary: true, onClick: (api) => submit(api) },
    ],
    onOpen(api) {
      dialogApi = api;
      setKind(state.kind);
      setTab(state.tab);
      syncInks();
      syncSave();
      fontStyles(ctx)
        .then((styles) => {
          state.styles = styles;
          buildStyles();
        })
        .catch((err) => console.warn('[sign] writing styles unavailable:', err));
      api.el.addEventListener('keydown', (e) => {
        if (state.tab === 'draw' && (e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'z' && e.target !== nameInput) {
          e.preventDefault();
          undoStroke();
        }
      });
      api.el.addEventListener('paste', (e) => {
        if (state.tab !== 'upload' || !e.clipboardData) return;
        const file = [...e.clipboardData.files].find((f) => /^image\//.test(f.type));
        if (!file) return;
        e.preventDefault();
        file.arrayBuffer().then((buf) => useImage(new Uint8Array(buf), file.name || 'Pasted image', file.type));
      });
    },
  });
  const result = promise.then((id) => (id === 'ok' ? outcome : null));
  result.close = promise.close;
  return result;
}
