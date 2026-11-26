// Conversions: PDF → images (convert.toImages), images → PDF (convert.fromImages), PDF → text (convert.toText),
// embedded images → files (convert.extractImages).

import { pageVisualSize, pageToVisualMatrix, transformRect } from '../../core/geometry.js';
import { IMAGE_FILTERS, mimeOfName, sniffImageMime } from './common.js';

const MAX_PAGE_PIXELS = 50e6; // one page image at most (memory)
const DPI_CHOICES = [72, 96, 150, 300];

export function createConvert(ctx, common) {
  const { util, bla } = ctx;
  const { el } = util;
  let lastFolder = ''; // picked in this session (a picked folder stays writable until the app closes)

  // ------------------------------------------------------------------ shared: folder field inside a ui.form
  /** Adds a "Output folder" row to an open ui.form; returns { get() }. */
  function addFolderField(api, state) {
    const box = el('div.file-name.truncate');
    const button = el('button.btn', { type: 'button', text: 'Choose Folder…', dataset: { action: 'pick-folder' } });
    const paint = () => {
      box.textContent = state.folder || 'No folder chosen';
      box.classList.toggle('has-file', !!state.folder);
      if (state.folder) box.dataset.tip = state.folder;
    };
    button.addEventListener('click', async () => {
      try {
        const picked = await bla.dialog.pickFolder({ title: 'Choose Output Folder' });
        if (!picked) return;
        state.folder = picked;
        lastFolder = picked;
        paint();
        const error = api.dialog.el.querySelector('.dlg-body > div > .field-error, .tl-split-form > .field-error');
        if (error) error.hidden = true;
      } catch (err) {
        ctx.ui.toast(util.errorMessage(err), { type: 'error' });
      }
    });
    paint();
    const node = el('div.field.tl-folder-field', el('label.field-label', { text: 'Output folder' }, el('span.req', { text: '*', 'aria-hidden': 'true' })), el('div.file-field', box, button));
    api.dialog.el.querySelector('.form-grid').append(node);
  }

  function fileNameFor(pattern, base, number, total) {
    const digits = Math.max(2, String(total).length);
    const name = String(pattern || '{name}_page-{n}')
      .replace(/\{(?:nama|name)\}/gi, base)
      .replace(/\{n\}/gi, String(number).padStart(digits, '0'))
      .replace(/\{total\}/gi, String(total));
    return util.safeFileName(name, `${base}_${number}`);
  }

  /** Asks before overwriting; → true to go on. */
  async function confirmOverwrite(paths) {
    let existing = 0;
    for (const path of paths) {
      try {
        const stat = await bla.fs.stat(path);
        if (stat && stat.exists) existing += 1;
      } catch {
        /* cannot tell → the write itself will report problems */
      }
    }
    if (!existing) return true;
    return ctx.ui.confirm(existing === 1 ? '1 file with the same name already exists in the output folder.' : `${existing} files with the same names already exist in the output folder.`, {
      title: 'Overwrite Files',
      detail: 'Existing files will be overwritten.',
      okLabel: 'Overwrite',
      danger: true,
    });
  }

  const doneToast = (text, folder) =>
    ctx.ui.toast(text, { type: 'success', timeout: 8000, action: { label: 'Open Folder', run: () => bla.shell.openPath(folder).catch((err) => ctx.ui.toast(util.errorMessage(err), { type: 'error' })) } });

  // ================================================================== PDF → images
  /**
   * Renders pages to image files, one page at a time.
   *   opts { indices, folder, format: 'png' | 'jpeg', quality (1…100), dpi, pattern, withObjects }
   * → { files: [path], limited: number of pages rendered below the requested dpi (pixel limit) } | null when cancelled
   */
  async function exportImages(doc, opts, hooks = {}) {
    const indices = opts.indices && opts.indices.length ? opts.indices : doc.pages.map((_, i) => i);
    const format = opts.format === 'jpeg' ? 'jpeg' : 'png';
    const ext = format === 'jpeg' ? 'jpg' : 'png';
    const dpi = util.clamp(Number(opts.dpi) || 150, 18, 1200);
    const base = util.safeFileName(util.stripExt(doc.name), 'Document');
    const files = [];
    let limited = 0;
    for (let n = 0; n < indices.length; n++) {
      if (hooks.isCancelled && hooks.isCancelled()) return null;
      const index = indices[n];
      const page = doc.pages[index];
      if (hooks.onProgress) hooks.onProgress(n / indices.length, `Page ${index + 1} (${n + 1} of ${indices.length})…`);
      const canvas = await ctx.viewer.renderPageToCanvas(doc, page.id, { dpi, maxPixels: MAX_PAGE_PIXELS, withObjects: opts.withObjects !== false });
      const vis = pageVisualSize(page);
      if (canvas.width < Math.round((vis.w * dpi) / 72) - 1) limited += 1;
      const bytes = await util.canvasToBytes(canvas, format === 'jpeg' ? 'image/jpeg' : 'image/png', format === 'jpeg' ? util.clamp((Number(opts.quality) || 85) / 100, 0.1, 1) : undefined);
      canvas.width = 0;
      canvas.height = 0;
      const path = bla.fs.join(opts.folder, `${fileNameFor(opts.pattern, base, index + 1, doc.pageCount)}.${ext}`);
      await bla.fs.write(path, bytes);
      files.push(path);
      await common.tick();
    }
    if (hooks.onProgress) hooks.onProgress(1, 'Done');
    return { files, limited };
  }

  async function openToImages(doc = common.activeDoc()) {
    if (!doc) return;
    const saved = common.recall('toImages', { format: 'png', quality: 85, dpi: '150', dpiCustom: 200, pattern: '{name}_page-{n}', withObjects: true });
    const state = { folder: lastFolder };
    const base = util.safeFileName(util.stripExt(doc.name), 'Document');
    const values = await ctx.ui.form({
      title: 'Export Pages as Images',
      width: 520,
      submitLabel: 'Export',
      values: saved,
      fields: [
        { name: 'format', label: 'Format', type: 'segmented', half: true, options: [{ value: 'png', label: 'PNG' }, { value: 'jpeg', label: 'JPEG' }] },
        { name: 'quality', label: 'JPEG quality', type: 'range', min: 10, max: 100, step: 5, unit: '%', half: true, visibleIf: { format: 'jpeg' } },
        { name: 'dpi', label: 'Resolution', type: 'select', half: true, options: [...DPI_CHOICES.map((d) => ({ value: String(d), label: `${d} dpi${d === 150 ? ' (recommended)' : d === 300 ? ' (print)' : d === 72 ? ' (screen)' : ''}` })), { value: 'custom', label: 'Custom…' }] },
        { name: 'dpiCustom', label: 'Custom resolution', type: 'number', unit: 'dpi', min: 18, max: 1200, integer: true, half: true, required: true, visibleIf: { dpi: 'custom' } },
        ...common.scopeFields(doc, { label: 'Pages' }),
        { name: 'pattern', label: 'File name pattern', type: 'text', required: true, hint: `{name} = document name, {n} = page number. Example: ${fileNameFor('{name}_page-{n}', base, 1, doc.pageCount)}.png`, validate: (v) => (/\{n\}/i.test(v) || doc.pageCount === 1 ? null : 'Include {n} so every page gets a different name.') },
        { name: 'withObjects', label: 'Include comments and added objects', type: 'checkbox' },
      ],
      validate: () => (state.folder ? null : 'Choose an output folder first.'),
      onOpen: (api) => addFolderField(api, state),
    });
    if (!values) return;
    common.remember('toImages', values, ['format', 'quality', 'dpi', 'dpiCustom', 'pattern', 'withObjects']);
    const indices = common.resolveScope(doc, values);
    const dpi = values.dpi === 'custom' ? values.dpiCustom : Number(values.dpi);
    const ext = values.format === 'jpeg' ? 'jpg' : 'png';
    const targets = indices.map((i) => bla.fs.join(state.folder, `${fileNameFor(values.pattern, base, i + 1, doc.pageCount)}.${ext}`));
    if (!(await confirmOverwrite(targets))) return;
    try {
      const result = await common.withProgress('Exporting images', (progress) =>
        exportImages(doc, { ...values, dpi, indices, folder: state.folder }, { onProgress: (f, t) => progress.update(f, t), isCancelled: () => progress.cancelled })
      );
      if (!result) {
        ctx.ui.toast('Export cancelled.', { type: 'info' });
        return;
      }
      const note = result.limited ? ` ${result.limited} very large page(s) were saved at a lower resolution.` : '';
      doneToast(`${result.files.length} image(s) saved.${note}`, state.folder);
    } catch (err) {
      await ctx.ui.alert('The pages could not be exported as images.', { title: 'Export Images', detail: util.errorMessage(err), type: 'error' });
    }
  }

  // ================================================================== PDF → text
  /** Text of one page in reading order (lines by position, top to bottom, left to right). */
  async function pageText(doc, page) {
    const m = pageToVisualMatrix(page, 1);
    const items = [];
    if (page.sourceId) {
      for (const it of await ctx.viewer.textItemsAt(page.id, doc)) {
        if (!it.str) continue;
        const box = transformRect(m, it);
        items.push({ str: it.str, x: box.x, y: box.y, w: box.w, h: box.h, size: it.fontSize || box.h });
      }
    }
    for (const obj of page.objects) {
      if (obj.type !== 'text' || !String(obj.text || '').trim()) continue;
      const lines = String(obj.text).split('\n');
      const box = transformRect(m, { x: obj.x, y: obj.y, w: obj.w || 1, h: obj.h || 1 });
      const lineH = box.h / lines.length;
      lines.forEach((str, i) => {
        if (str.trim()) items.push({ str, x: box.x, y: box.y + i * lineH, w: box.w, h: lineH, size: Number(obj.fontSize) || lineH });
      });
    }
    if (!items.length) return '';
    for (const it of items) it.cy = it.y + it.h / 2;
    items.sort((a, b) => a.cy - b.cy || a.x - b.x);
    const lines = [];
    for (const it of items) {
      const line = lines[lines.length - 1];
      if (line && Math.abs(line.cy - it.cy) <= Math.max(1.5, Math.min(line.h, it.h) * 0.5)) {
        line.items.push(it);
        line.top = Math.min(line.top, it.y);
        line.bottom = Math.max(line.bottom, it.y + it.h);
      } else {
        lines.push({ cy: it.cy, h: it.h, top: it.y, bottom: it.y + it.h, items: [it] });
      }
    }
    const out = [];
    let previous = null;
    for (const line of lines) {
      line.items.sort((a, b) => a.x - b.x);
      let text = '';
      let end = null;
      for (const it of line.items) {
        if (end !== null) {
          const gap = it.x - end;
          const size = it.size || line.h;
          if (gap > size * 4) text += '\t';
          else if (gap > size * 0.2 && !/\s$/.test(text) && !/^\s/.test(it.str)) text += ' ';
        }
        text += it.str;
        end = it.x + it.w;
      }
      text = text.replace(/[ \t]+$/g, '');
      if (!text.trim()) continue;
      if (previous && line.top - previous.bottom > line.h * 0.9) out.push('');
      out.push(text);
      previous = line;
    }
    return out.join('\r\n');
  }

  /** Text of pages (0-based `indices`) as one UTF-8 string with Windows line ends. */
  async function extractText(doc, indices, opts = {}, hooks = {}) {
    const list = indices && indices.length ? indices : doc.pages.map((_, i) => i);
    const parts = [];
    for (let n = 0; n < list.length; n++) {
      if (hooks.isCancelled && hooks.isCancelled()) return null;
      if (hooks.onProgress) hooks.onProgress(n / list.length, `Page ${list[n] + 1} (${n + 1} of ${list.length})…`);
      const text = await pageText(doc, doc.pages[list[n]]);
      if (opts.separator !== false) parts.push(`${n ? '\r\n' : ''}----- Page ${list[n] + 1} -----\r\n`);
      else if (n) parts.push('\r\n');
      parts.push(text ? `${text}\r\n` : '');
      if (n % 5 === 4) await common.tick();
    }
    return parts.join('');
  }

  async function openToText(doc = common.activeDoc()) {
    if (!doc) return;
    const saved = common.recall('toText', { separator: true });
    const values = await ctx.ui.form({
      title: 'Export Text',
      width: 460,
      submitLabel: 'Save as .txt…',
      description: 'Saves the document text as a plain text file (UTF-8), line by line in page order.',
      values: saved,
      fields: [...common.scopeFields(doc, { label: 'Pages' }), { name: 'separator', label: 'Add separators between pages', type: 'checkbox' }],
      footerNote: 'Scanned pages contain no text.',
    });
    if (!values) return;
    common.remember('toText', values, ['separator']);
    const indices = common.resolveScope(doc, values);
    const base = util.safeFileName(util.stripExt(doc.name), 'Document');
    const folder = doc.filePath ? bla.fs.dirname(doc.filePath) : '';
    const path = await bla.dialog.saveFile({ title: 'Save Text', defaultPath: folder ? bla.fs.join(folder, `${base}.txt`) : `${base}.txt`, filters: [{ name: 'Text file', extensions: ['txt'] }] });
    if (!path) return;
    try {
      const text = await common.withProgress('Exporting text', (progress) => extractText(doc, indices, values, { onProgress: (f, t) => progress.update(f, t), isCancelled: () => progress.cancelled }));
      if (text === null) {
        ctx.ui.toast('Export cancelled.', { type: 'info' });
        return;
      }
      await bla.fs.write(path, new TextEncoder().encode(text));
      const empty = !text.replace(/----- Page \d+ -----/g, '').trim();
      ctx.ui.toast(empty ? `Saved: ${bla.fs.basename(path)} — but the selected pages contain no text.` : `Text saved: ${bla.fs.basename(path)}`, {
        type: empty ? 'info' : 'success',
        timeout: 7000,
        action: { label: 'Show in Folder', run: () => bla.shell.showItemInFolder(path) },
      });
    } catch (err) {
      await ctx.ui.alert('The text could not be exported.', { title: 'Export Text', detail: util.errorMessage(err), type: 'error' });
    }
  }

  // ================================================================== embedded images → files
  function imageToCanvas(image) {
    if (!image || !(image.width > 0) || !(image.height > 0)) return null;
    const canvas = document.createElement('canvas');
    canvas.width = image.width;
    canvas.height = image.height;
    const g = canvas.getContext('2d', { willReadFrequently: true });
    if (image.bitmap) {
      g.drawImage(image.bitmap, 0, 0);
      return canvas;
    }
    if (!image.data) return null;
    const pixels = image.width * image.height;
    const out = new Uint8ClampedArray(pixels * 4);
    const data = image.data;
    if (image.kind === 3 || data.length === pixels * 4) out.set(data.subarray(0, pixels * 4));
    else if (image.kind === 2 || data.length === pixels * 3) {
      for (let p = 0, s = 0, d = 0; p < pixels; p++, s += 3, d += 4) {
        out[d] = data[s];
        out[d + 1] = data[s + 1];
        out[d + 2] = data[s + 2];
        out[d + 3] = 255;
      }
    } else if (image.kind === 1) {
      const rowBytes = (image.width + 7) >> 3;
      for (let y = 0; y < image.height; y++) {
        for (let x = 0; x < image.width; x++) {
          const v = data[y * rowBytes + (x >> 3)] & (0x80 >> (x & 7)) ? 255 : 0;
          const d = (y * image.width + x) * 4;
          out[d] = v;
          out[d + 1] = v;
          out[d + 2] = v;
          out[d + 3] = 255;
        }
      }
    } else return null;
    g.putImageData(new ImageData(out, image.width, image.height), 0, 0);
    return canvas;
  }

  /** Cheap fingerprint so that an image used on several pages is saved once. */
  function fingerprint(canvas) {
    const probe = document.createElement('canvas');
    probe.width = 16;
    probe.height = 16;
    const g = probe.getContext('2d', { willReadFrequently: true });
    g.drawImage(canvas, 0, 0, 16, 16);
    const data = g.getImageData(0, 0, 16, 16).data;
    let hash = 2166136261;
    for (let i = 0; i < data.length; i++) hash = Math.imul(hash ^ data[i], 16777619);
    return `${canvas.width}x${canvas.height}:${hash >>> 0}`;
  }

  /**
   * Saves the images embedded in the pages (as pdf.js decodes them: native resolution, transparency applied) as PNG.
   * → { files, pagesWithImages } | null when cancelled
   */
  async function extractImages(doc, opts, hooks = {}) {
    const indices = opts.indices && opts.indices.length ? opts.indices : doc.pages.map((_, i) => i);
    const OPS = ctx.pdfjs.lib.OPS;
    const base = util.safeFileName(util.stripExt(doc.name), 'Document');
    const minSide = Math.max(1, Number(opts.minSize) || 1);
    const opened = new Map(); // sourceId → { task, pdf }
    const seen = new Set();
    const files = [];
    let pagesWithImages = 0;
    const waitObj = (store, id) =>
      new Promise((resolve) => {
        const timer = setTimeout(() => resolve(null), 15000);
        try {
          store.get(id, (value) => {
            clearTimeout(timer);
            resolve(value);
          });
        } catch {
          clearTimeout(timer);
          resolve(null);
        }
      });
    try {
      for (let n = 0; n < indices.length; n++) {
        if (hooks.isCancelled && hooks.isCancelled()) return null;
        const page = doc.pages[indices[n]];
        if (hooks.onProgress) hooks.onProgress(n / indices.length, `Page ${indices[n] + 1} (${n + 1} of ${indices.length})…`);
        const source = doc.sourceOf(page);
        if (!source) continue;
        let entry = opened.get(source.id);
        if (!entry) {
          // a private pdf.js document: decoding images must not disturb the pages the viewer is showing
          const task = ctx.pdfjs.open(source.bytes, source.password ? { password: source.password } : {});
          entry = { task, pdf: await task.promise };
          opened.set(source.id, entry);
        }
        const pdfPage = await entry.pdf.getPage(page.sourceIndex + 1);
        const list = await pdfPage.getOperatorList();
        const ids = new Set();
        const canvases = [];
        for (let i = 0; i < list.fnArray.length; i++) {
          const fn = list.fnArray[i];
          if (fn === OPS.paintImageXObject || fn === OPS.paintImageXObjectRepeat) {
            const id = list.argsArray[i][0];
            if (typeof id !== 'string' || ids.has(id)) continue;
            ids.add(id);
            const image = await waitObj(id.startsWith('g_') ? pdfPage.commonObjs : pdfPage.objs, id);
            const canvas = imageToCanvas(image);
            if (canvas) canvases.push(canvas);
          } else if (fn === OPS.paintInlineImageXObject) {
            const canvas = imageToCanvas(list.argsArray[i][0]);
            if (canvas) canvases.push(canvas);
          }
        }
        let found = false;
        for (const canvas of canvases) {
          if (canvas.width < minSide || canvas.height < minSide) continue;
          const key = fingerprint(canvas);
          if (seen.has(key)) continue;
          seen.add(key);
          found = true;
          const bytes = await util.canvasToBytes(canvas, 'image/png');
          const path = bla.fs.join(opts.folder, `${base}_image-${String(files.length + 1).padStart(3, '0')}.png`);
          await bla.fs.write(path, bytes);
          files.push(path);
          canvas.width = 0;
          canvas.height = 0;
        }
        if (found) pagesWithImages += 1;
        pdfPage.cleanup();
        await common.tick();
      }
    } finally {
      for (const { task } of opened.values()) task.destroy().catch(() => {});
    }
    if (hooks.onProgress) hooks.onProgress(1, 'Done');
    return { files, pagesWithImages };
  }

  async function openExtractImages(doc = common.activeDoc()) {
    if (!doc) return;
    const state = { folder: lastFolder };
    const saved = common.recall('extractImages', { skipSmall: true });
    const values = await ctx.ui.form({
      title: 'Extract Embedded Images',
      width: 480,
      submitLabel: 'Extract',
      description: 'Saves photos and illustrations inside the pages as PNG files at their original resolution.',
      values: saved,
      fields: [...common.scopeFields(doc, { label: 'Pages' }), { name: 'skipSmall', label: 'Skip very small images (under 32 pixels)', type: 'checkbox' }],
      validate: () => (state.folder ? null : 'Choose an output folder first.'),
      onOpen: (api) => addFolderField(api, state),
    });
    if (!values) return;
    common.remember('extractImages', values, ['skipSmall']);
    try {
      const result = await common.withProgress('Extracting images', (progress) =>
        extractImages(doc, { indices: common.resolveScope(doc, values), folder: state.folder, minSize: values.skipSmall ? 32 : 1 }, { onProgress: (f, t) => progress.update(f, t), isCancelled: () => progress.cancelled })
      );
      if (!result) ctx.ui.toast('Extraction cancelled.', { type: 'info' });
      else if (!result.files.length) ctx.ui.toast('No embedded images on the selected pages.', { type: 'info', timeout: 6000 });
      else doneToast(`${result.files.length} image(s) extracted.`, state.folder);
    } catch (err) {
      await ctx.ui.alert('The images could not be extracted.', { title: 'Extract Images', detail: util.errorMessage(err), type: 'error' });
    }
  }

  // ================================================================== images → PDF
  const PAGE_SIZE_OPTIONS = [
    { value: 'auto', label: 'Match image size' },
    { value: 'A4', label: 'A4 (210 × 297 mm)' },
    { value: 'A3', label: 'A3 (297 × 420 mm)' },
    { value: 'A5', label: 'A5 (148 × 210 mm)' },
    { value: 'Letter', label: 'Letter (216 × 279 mm)' },
    { value: 'Legal', label: 'Legal (216 × 356 mm)' },
  ];

  /** Reads image files → [{ name, path, bytes, mime, width, height, url }] (unreadable files are reported and skipped). */
  async function loadImages(files) {
    const out = [];
    const failed = [];
    for (const file of files) {
      try {
        const bytes = await bla.fs.read(file.path);
        const mime = sniffImageMime(bytes) || mimeOfName(file.name);
        const blob = new Blob([bytes], mime ? { type: mime } : undefined);
        const bitmap = await createImageBitmap(blob);
        out.push({ name: file.name, path: file.path, bytes, mime, width: bitmap.width, height: bitmap.height, url: URL.createObjectURL(blob) });
        bitmap.close();
      } catch {
        failed.push(file.name);
      }
    }
    if (failed.length) {
      ctx.ui.toast(failed.length === 1 ? `“${failed[0]}” could not be read as an image.` : `${failed.length} files could not be read as images.`, { type: 'error', timeout: 7000 });
    }
    return out;
  }

  /** images: [{ bytes, mime, name }]; opts as the form: { pageSize, orientation, margin (pt), fit } → PDF bytes */
  function imagesToPdf(images, opts = {}, onProgress) {
    return ctx.exporter.imagesToPdf(
      images.map((it) => ({ bytes: it.bytes, mime: it.mime, name: it.name })),
      { pageSize: opts.pageSize || 'auto', orientation: opts.orientation || 'auto', margin: Math.max(0, Number(opts.margin) || 0), fit: opts.fit === 'fill' ? 'fill' : 'contain', onProgress }
    );
  }

  async function openFromImages(initialFiles) {
    const u = common.units;
    const saved = common.recall('fromImages', { pageSize: 'auto', orientation: 'auto', margin: 0, fit: 'contain' });
    const items = [];
    const listEl = el('div.tl-img-list', { role: 'list' });
    const countEl = el('span.tl-img-count');
    const addBtn = el('button.btn', { type: 'button', dataset: { action: 'add-images' } }, ctx.ui.icon('image-plus'), el('span', { text: 'Add Images…' }));
    const clearBtn = el('button.btn.btn-ghost', { type: 'button', text: 'Clear' });
    const sizeSel = el('select.select', PAGE_SIZE_OPTIONS.map((o) => el('option', { value: o.value, text: o.label })));
    const orientSel = el('select.select', [['auto', 'Automatic (follow image)'], ['portrait', 'Portrait'], ['landscape', 'Landscape']].map(([v, t]) => el('option', { value: v, text: t })));
    const marginInput = el('input.input', { type: 'number', min: 0, step: u.step });
    const fitSel = el('select.select', [['contain', 'Fit (no enlarging)'], ['fill', 'Fill page']].map(([v, t]) => el('option', { value: v, text: t })));
    sizeSel.value = saved.pageSize;
    orientSel.value = saved.orientation;
    fitSel.value = saved.fit;
    marginInput.value = String(u.fromPt(saved.margin));
    let api = null;
    let drag = null;

    const syncOptions = () => {
      const auto = sizeSel.value === 'auto';
      orientSel.disabled = auto;
      fitSel.disabled = auto;
    };
    sizeSel.addEventListener('change', syncOptions);
    syncOptions();

    function render() {
      listEl.replaceChildren();
      if (!items.length) {
        listEl.append(el('div.empty-state', ctx.ui.icon('image-plus'), el('strong', { text: 'No images yet' }), el('span', { text: 'Click “Add Images…” or drop image files here.' })));
      }
      items.forEach((it, i) => {
        const up = el('button.btn.btn-icon.btn-sm', { type: 'button', disabled: i === 0, 'aria-label': 'Move up' }, ctx.ui.icon('arrow-up'));
        const down = el('button.btn.btn-icon.btn-sm', { type: 'button', disabled: i === items.length - 1, 'aria-label': 'Move down' }, ctx.ui.icon('arrow-down'));
        const remove = el('button.btn.btn-icon.btn-sm', { type: 'button', 'aria-label': 'Remove from list' }, ctx.ui.icon('x'));
        ctx.ui.setTip(up, 'Move up');
        ctx.ui.setTip(down, 'Move down');
        ctx.ui.setTip(remove, 'Remove from list');
        up.addEventListener('click', () => move(i, i - 1));
        down.addEventListener('click', () => move(i, i + 1));
        remove.addEventListener('click', () => {
          URL.revokeObjectURL(it.url);
          items.splice(i, 1);
          render();
        });
        listEl.append(
          el(
            'div.tl-img-item',
            { role: 'listitem', dataset: { index: String(i), name: it.name }, class: drag && drag.item === it ? 'is-dragging' : '' },
            el('span.tl-img-grip', ctx.ui.icon('grip-vertical')),
            el('span.tl-img-order', { text: String(i + 1) }),
            el('img.tl-img-thumb', { src: it.url, alt: '', draggable: false }),
            el('div.tl-img-meta', el('div.tl-img-name.truncate', { text: it.name }), el('div.subtle', { text: `${it.width} × ${it.height} px · ${util.formatBytes(it.bytes.length)}` })),
            el('div.tl-img-buttons', up, down, remove)
          )
        );
      });
      countEl.textContent = items.length ? `${items.length} image(s) → ${items.length} page(s)` : '';
      clearBtn.hidden = !items.length;
      if (api) api.setButtonEnabled('create', items.length > 0);
    }
    function move(from, to) {
      if (to < 0 || to >= items.length || from === to) return;
      const [it] = items.splice(from, 1);
      items.splice(to, 0, it);
      render();
    }
    async function addFiles(files) {
      if (!files.length) return;
      const loaded = await loadImages(files);
      items.push(...loaded);
      render();
    }
    addBtn.addEventListener('click', async () => {
      try {
        await addFiles(await bla.dialog.openFiles({ title: 'Choose Images', multi: true, filters: IMAGE_FILTERS }));
      } catch (err) {
        ctx.ui.toast(util.errorMessage(err), { type: 'error' });
      }
    });
    clearBtn.addEventListener('click', () => {
      for (const it of items) URL.revokeObjectURL(it.url);
      items.length = 0;
      render();
    });

    // reorder by dragging a row (pointer events: works the same for mouse, pen and touch)
    listEl.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || e.target.closest('button')) return;
      const row = e.target.closest('.tl-img-item');
      if (!row) return;
      drag = { item: items[Number(row.dataset.index)], startY: e.clientY, active: false };
      listEl.setPointerCapture(e.pointerId);
    });
    listEl.addEventListener('pointermove', (e) => {
      if (!drag) return;
      if (!drag.active && Math.abs(e.clientY - drag.startY) < 4) return;
      drag.active = true;
      const rows = [...listEl.querySelectorAll('.tl-img-item')];
      let target = rows.length - 1;
      for (let i = 0; i < rows.length; i++) {
        const r = rows[i].getBoundingClientRect();
        if (e.clientY < r.top + r.height / 2) {
          target = i;
          break;
        }
      }
      const from = items.indexOf(drag.item);
      if (target > from) target = Math.min(items.length - 1, e.clientY > rows[target].getBoundingClientRect().top + rows[target].getBoundingClientRect().height / 2 ? target : target - 1);
      if (target !== from && target >= 0) move(from, target);
      else if (!listEl.querySelector('.is-dragging')) render();
    });
    const endDrag = () => {
      if (!drag) return;
      drag = null;
      render();
    };
    listEl.addEventListener('pointerup', endDrag);
    listEl.addEventListener('pointercancel', endDrag);

    // files dropped onto the list
    listEl.addEventListener('dragover', (e) => {
      if (e.dataTransfer && [...e.dataTransfer.types].includes('Files')) {
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
      }
    });
    listEl.addEventListener('drop', async (e) => {
      if (!e.dataTransfer || !e.dataTransfer.files.length) return;
      e.preventDefault();
      const files = [];
      for (const file of e.dataTransfer.files) {
        const path = await bla.fs.pathForFile(file);
        if (path) files.push({ path, name: file.name });
      }
      addFiles(files);
    });

    const field = (label, control) => el('div.field', el('label.field-label', { text: label }), control);
    const body = el(
      'div.tl-img2pdf',
      el('div.tl-img-toolbar', addBtn, clearBtn, countEl),
      listEl,
      el(
        'div.form-grid.tl-img-options',
        Object.assign(field('Page size', sizeSel), { className: 'field half' }),
        Object.assign(field('Orientation', orientSel), { className: 'field half' }),
        Object.assign(field('Margin', el('div.input-affix.has-unit', marginInput, el('span.affix', { text: u.label }))), { className: 'field half' }),
        Object.assign(field('Image placement', fitSel), { className: 'field half' })
      )
    );
    sizeSel.dataset.field = 'pageSize';
    orientSel.dataset.field = 'orientation';
    marginInput.dataset.field = 'margin';
    fitSel.dataset.field = 'fit';

    const promise = ctx.ui.dialog({
      title: 'Create PDF from Images',
      width: 620,
      className: 'tl-dlg-img2pdf',
      body,
      footerNote: 'JPEGs are embedded as-is (no recompression).',
      buttons: [{ id: 'cancel', label: 'Cancel' }, { id: 'create', label: 'Create PDF', primary: true, disabled: true }],
      onOpen: (dialogApi) => {
        api = dialogApi;
      },
    });
    render();
    if (Array.isArray(initialFiles) && initialFiles.length) addFiles(initialFiles);
    const choice = await promise;
    const opts = { pageSize: sizeSel.value, orientation: orientSel.value, margin: u.toPt(marginInput.value), fit: fitSel.value };
    const cleanup = () => {
      for (const it of items) URL.revokeObjectURL(it.url);
    };
    if (choice !== 'create' || !items.length) {
      cleanup();
      return null;
    }
    common.remember('fromImages', opts, ['pageSize', 'orientation', 'margin', 'fit']);
    try {
      const bytes = await common.withProgress('Creating PDF', (progress) => imagesToPdf(items, opts, (f, t) => progress.update(f, t)), { cancellable: false });
      const name = `${util.safeFileName(util.stripExt(items[0].name), 'Images')}.pdf`;
      return await ctx.docs.openBytes(bytes, name);
    } catch (err) {
      await ctx.ui.alert('A PDF could not be created from these images.', { title: 'Create PDF from Images', detail: util.errorMessage(err), type: 'error' });
      return null;
    } finally {
      cleanup();
    }
  }

  function register() {
    const { commands } = ctx;
    commands.register({
      id: 'convert.fromImages',
      title: 'Create PDF from Images',
      icon: 'from-image',
      menu: { path: 'File', order: 7, label: 'Create PDF from &Images…' },
      run: (args) => openFromImages(args && args.files),
    });
    commands.register({
      id: 'convert.toImages',
      title: 'Export as Images',
      icon: 'to-image',
      menu: { path: 'File', submenu: '&Export', order: 42, label: 'Pages as &Images (PNG / JPEG)…' },
      enabled: common.hasDoc,
      run: () => openToImages(),
    });
    commands.register({
      id: 'convert.toText',
      title: 'Export as Text',
      icon: 'file-type',
      menu: { path: 'File', submenu: '&Export', order: 43, label: '&Text (.txt)…' },
      enabled: common.hasDoc,
      run: () => openToText(),
    });
    commands.register({
      id: 'convert.extractImages',
      title: 'Extract Embedded Images',
      icon: 'image',
      menu: { path: 'File', submenu: '&Export', order: 44, label: '&Embedded Images in Pages…' },
      enabled: common.hasDoc,
      run: () => openExtractImages(),
    });
    const panel = ctx.ui.toolsPanel;
    panel.add({ command: 'convert.fromImages', category: 'Convert', description: 'Combine photos or scans into a PDF', order: 10, keywords: 'jpg png photo scan image to pdf foto gambar ke' });
    panel.add({ command: 'convert.toImages', category: 'Convert', description: 'Save each page as PNG or JPEG', order: 20, keywords: 'pdf to image jpg png export ke gambar ekspor', home: false });
    panel.add({ command: 'convert.toText', category: 'Convert', description: 'Save the document text as a .txt file', order: 30, keywords: 'pdf to text txt copy ke teks salin', home: false });
    panel.add({ command: 'convert.extractImages', category: 'Convert', description: 'Pull photos and illustrations out of the pages', order: 40, keywords: 'extract images photos embedded ekstrak gambar foto tertanam', home: false });
  }

  return { register, openToImages, openToText, openFromImages, openExtractImages, exportImages, extractText, pageText, extractImages, imagesToPdf, loadImages };
}
