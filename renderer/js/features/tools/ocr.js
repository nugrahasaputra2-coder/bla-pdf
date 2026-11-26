// Kenali Teks / OCR (doc.ocr): makes scanned pages searchable and copyable — fully offline.
//
// Pipeline: exporter.exportPdf(doc) → ocrBytes(bytes, opts):
//   * every selected page is rendered upright with pdf.js (dpi per source kind, see SOURCES), the background is
//     flattened (flattenBackground: divides by a blurred copy → shadows/uneven light/tinted paper become white),
//     and the page is recognised (photos: twice, the second time without table rules — mergeLines) by
//     tesseract.js (WASM, vendored in app/vendor/tesseract: worker, LSTM core, ind/eng traineddata — nothing is
//     fetched from the network; everything comes from bla://app/vendor/tesseract/);
//   * each recognised word becomes INVISIBLE text (render mode 3, Helvetica/WinAnsi) placed on the word's
//     baseline: the baseline is converted from canvas pixels to PDF user space with viewport.convertToPdfPoint,
//     so /Rotate, CropBox offsets and skewed scans are handled; Tz squeezes the word to the recognised width;
//   * pages that already contain text are skipped (optional), the page content itself is never changed;
//   * the result is verified with pdf.js (opens, same page count).
// The result opens in a NEW tab — the open document is not changed.

import { PDFLib } from '../../core/pdflib.js';
import { OPS } from '../../../../vendor/pdfjs/build/pdf.min.mjs';

const {
  PDFDocument, StandardFonts, TextRenderingMode,
  pushGraphicsState, popGraphicsState, beginText, endText, setFontAndSize, setTextRenderingMode,
  setCharacterSqueeze, setTextMatrix, showText,
} = PDFLib;

const TESS_BASE = new URL('../../../../vendor/tesseract/', import.meta.url).href.replace(/\/$/, '');
const TEXT_THRESHOLD = 10; // a page with at least this many non-space characters "already has text"

/**
 * Source kinds. Measured on a phone photo of a printed table (98 expected words, see ARCHITECTURE F7):
 *   scan settings 33/98 words (+ lots of noise from the wall/tape) → photo settings 76/98, 9 stray words.
 *   dpi       render resolution of the page (capped at maxPixels)
 *   passes[].psm  tesseract page segmentation: 3 = automatic layout (reading order for normal pages),
 *             11 = sparse text (finds the cells of tables and text scattered on a photo)
 *   minConf   words below this confidence are dropped (noise from pictures, speckles, backgrounds)
 *   passes    recognitions per page; a later pass adds the words the earlier ones missed (mergeLines).
 *             noRules = table rules removed first (removeRules): small cell content — single digits in a QTY
 *             column, a short line squeezed between rules like "BLOK A -21" — is no longer glued to the lines.
 *             Same photo: one pass 76/99 words (QTY digits 1, 7, 1, 4 and BLOK A -21 missing) → two passes 90/99,
 *             the whole QTY column and BLOK A -21 read correctly.
 */
export const SOURCES = {
  scan: { label: 'Scan (scanner)', dpi: 300, maxPixels: 12e6, minConf: 15, passes: [{ psm: '3' }] },
  photo: {
    label: 'Document photo (camera/phone)', dpi: 450, maxPixels: 16e6, minConf: 40,
    passes: [{ psm: '11' }, { psm: '3', noRules: true }],
  },
};

export const LANGUAGES = {
  'ind+eng': 'Indonesian + English',
  eng: 'English',
  ind: 'Indonesian',
};

let tesseractModule = null;
async function loadTesseract() {
  if (!tesseractModule) {
    const mod = await import(`${TESS_BASE}/tesseract.esm.min.js`);
    tesseractModule = mod.default || mod;
  }
  return tesseractModule;
}

/** Characters Helvetica (WinAnsi) can show; anything else is dropped from the invisible layer. */
function encodable(font, text) {
  const encoding = font.embedder && font.embedder.encoding;
  const normalized = String(text).normalize('NFKC').replace(/[‐-‒]/g, '-');
  if (!encoding || typeof encoding.canEncodeUnicodeCodePoint !== 'function') return normalized.replace(/[^\x20-\x7e]/g, '');
  let out = '';
  for (const ch of normalized) if (encoding.canEncodeUnicodeCodePoint(ch.codePointAt(0))) out += ch;
  return out;
}

const fmt = (v) => Math.round(v * 1000) / 1000;

/** y of the (possibly sloped) baseline at canvas x. */
function baselineAt(baseline, x) {
  const dx = baseline.x1 - baseline.x0;
  if (!dx) return baseline.y0;
  return baseline.y0 + ((x - baseline.x0) * (baseline.y1 - baseline.y0)) / dx;
}

/**
 * Prepares a rendered page for recognition, in place: grayscale divided by its own blurred background
 * (≈ local mean over 1/30 of the width). Uneven lighting, shadows, tinted paper and coloured table fills
 * become flat white while text stays dark — tesseract's global threshold then works on photos too.
 * Only the image handed to tesseract changes; the page itself is never modified.
 */
function flattenBackground(canvas) {
  const w = canvas.width;
  const h = canvas.height;
  const k = 8; // the background is smooth: blur a 1/8 copy (fast, little memory) and scale it back up
  const sw = Math.max(1, Math.round(w / k));
  const sh = Math.max(1, Math.round(h / k));
  const small = document.createElement('canvas');
  small.width = sw;
  small.height = sh;
  const sg = small.getContext('2d');
  sg.drawImage(canvas, 0, 0, sw, sh);
  const blurred = document.createElement('canvas');
  blurred.width = sw;
  blurred.height = sh;
  const bg = blurred.getContext('2d');
  // edges: draw the copy stretched a little first so the blur does not pull in transparent pixels
  bg.drawImage(small, -2, -2, sw + 4, sh + 4);
  bg.filter = `blur(${Math.max(1, w / 30 / 1.73 / k).toFixed(2)}px)`;
  bg.drawImage(small, 0, 0);
  bg.filter = 'none';
  const full = document.createElement('canvas');
  full.width = w;
  full.height = h;
  const fg = full.getContext('2d');
  fg.imageSmoothingEnabled = true;
  fg.drawImage(blurred, 0, 0, w, h);
  const back = fg.getImageData(0, 0, w, h).data;
  full.width = 0;
  small.width = 0;
  blurred.width = 0;
  const g = canvas.getContext('2d');
  const img = g.getImageData(0, 0, w, h);
  const d = img.data;
  for (let i = 0; i < d.length; i += 4) {
    const v = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
    const m = 0.299 * back[i] + 0.587 * back[i + 1] + 0.114 * back[i + 2];
    const out = Math.min(255, (v / Math.max(1, m)) * 235);
    d[i] = d[i + 1] = d[i + 2] = out;
    d[i + 3] = 255;
  }
  g.putImageData(img, 0, 0);
}

/**
 * Pixels per PDF unit of the most detailed image painted on the page (null when the page has no images).
 * Walks the operator list, tracking the CTM through save/restore/transform: an image fills the unit square, so
 * its painted size is the length of the CTM's column vectors. Both axes must not be enlarged → min per image.
 */
async function nativeImageScale(page) {
  let list;
  try {
    list = await page.getOperatorList();
  } catch {
    return null;
  }
  const mul = (m, n) => [
    m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1],
    m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3],
    m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5],
  ];
  let ctm = [1, 0, 0, 1, 0, 0];
  const stack = [];
  let best = 0;
  const image = (w, h) => {
    const sx = Math.hypot(ctm[0], ctm[1]);
    const sy = Math.hypot(ctm[2], ctm[3]);
    // ignore tiny images (logos, icons): they are not the scanned page
    if (!(w > 0 && h > 0 && sx > 0 && sy > 0) || sx * sy < 72 * 72) return;
    best = Math.max(best, Math.min(w / sx, h / sy));
  };
  const { fnArray, argsArray } = list;
  for (let i = 0; i < fnArray.length; i++) {
    const fn = fnArray[i];
    const args = argsArray[i];
    if (fn === OPS.save) stack.push(ctm);
    else if (fn === OPS.restore) ctm = stack.pop() || [1, 0, 0, 1, 0, 0];
    else if (fn === OPS.transform && args) ctm = mul(ctm, args);
    else if (fn === OPS.paintFormXObjectBegin && args) {
      stack.push(ctm);
      if (Array.isArray(args[0]) && args[0].length === 6) ctm = mul(ctm, args[0]);
    } else if (fn === OPS.paintFormXObjectEnd) ctm = stack.pop() || [1, 0, 0, 1, 0, 0];
    else if (fn === OPS.paintImageXObject && args) image(args[1], args[2]);
    else if (fn === OPS.paintInlineImageXObject && args && args[0]) image(args[0].width, args[0].height);
  }
  return best || null;
}

/** Flattens tesseract's blocks → paragraphs → lines → words into [{ bbox, baseline, words: [...] }]. */
function linesOf(data) {
  const out = [];
  for (const block of (data && data.blocks) || []) {
    for (const para of block.paragraphs || []) {
      for (const line of para.lines || []) {
        const words = (line.words || []).filter((w) => w && w.bbox && String(w.text || '').trim());
        if (words.length) out.push({ bbox: line.bbox, baseline: line.baseline, words });
      }
    }
  }
  return out;
}

/**
 * Removes table rules from a flattened (grayscale) canvas, in place: every dark run longer than 3 % of the width
 * (horizontal) or 2 % of the height (vertical) becomes white. Letters are far shorter than that, so they stay;
 * what goes are the cell borders that tesseract otherwise merges with small cell content.
 */
function removeRules(canvas) {
  const w = canvas.width;
  const h = canvas.height;
  const g = canvas.getContext('2d', { willReadFrequently: true });
  const img = g.getImageData(0, 0, w, h);
  const d = img.data;
  const DARK = 160;
  const minH = Math.max(8, Math.round(w * 0.03));
  const minV = Math.max(8, Math.round(h * 0.02));
  const dark = new Uint8Array(w * h);
  for (let p = 0, i = 0; p < dark.length; p++, i += 4) dark[p] = d[i] < DARK ? 1 : 0;
  const kill = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    let start = -1;
    for (let x = 0; x <= w; x++) {
      const on = x < w && dark[row + x];
      if (on && start < 0) start = x;
      else if (!on && start >= 0) {
        if (x - start >= minH) kill.fill(1, row + start, row + x);
        start = -1;
      }
    }
  }
  for (let x = 0; x < w; x++) {
    let start = -1;
    for (let y = 0; y <= h; y++) {
      const on = y < h && dark[y * w + x];
      if (on && start < 0) start = y;
      else if (!on && start >= 0) {
        if (y - start >= minV) for (let k = start; k < y; k++) kill[k * w + x] = 1;
        start = -1;
      }
    }
  }
  for (let p = 0, i = 0; p < kill.length; p++, i += 4) if (kill[p]) d[i] = d[i + 1] = d[i + 2] = 255;
  g.putImageData(img, 0, 0);
}

/** A word worth writing: confident enough and not just a table rule or speck read as "|", "—", "_". */
function keepWord(word, minConf) {
  return Number(word.confidence) >= minConf && /[\p{L}\p{N}]/u.test(String(word.text));
}

/**
 * Merges the kept words of several recognitions of the same page (same canvas size) → lines in reading order.
 * A word of a later pass is added where no kept word overlaps it (> 30 % of the smaller box), and replaces the
 * overlapping words when it is clearly more confident (+10) than all of them.
 */
function mergeLines(passes, minConf) {
  const area = (b) => Math.max(1, (b.x1 - b.x0) * (b.y1 - b.y0));
  const overlap = (a, b) => {
    const ix = Math.max(0, Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0));
    const iy = Math.max(0, Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0));
    return (ix * iy) / Math.min(area(a), area(b));
  };
  const lines = [];
  passes.forEach((passLines, n) => {
    for (const line of passLines) {
      const words = [];
      for (const word of line.words) {
        if (!keepWord(word, minConf)) continue;
        if (n === 0) {
          words.push(word);
          continue;
        }
        const hits = [];
        for (const other of lines) for (const w of other.words) if (overlap(w.bbox, word.bbox) > 0.3) hits.push([other, w]);
        if (!hits.length) words.push(word);
        else if (hits.every(([, w]) => Number(word.confidence) > Number(w.confidence) + 10)) {
          for (const [other, w] of hits) other.words = other.words.filter((x) => x !== w);
          words.push(word);
        }
      }
      if (words.length) lines.push({ ...line, words });
    }
  });
  // reading order: lines whose vertical centres lie within half a line height form one row, left to right
  const kept = lines.filter((line) => line.words.length);
  const mid = (line) => (line.bbox.y0 + line.bbox.y1) / 2;
  kept.sort((a, b) => mid(a) - mid(b));
  const rows = [];
  for (const line of kept) {
    const row = rows[rows.length - 1];
    const tol = 0.5 * Math.max(1, line.bbox.y1 - line.bbox.y0);
    if (row && Math.abs(mid(line) - row.mid) <= tol) row.lines.push(line);
    else rows.push({ mid: mid(line), lines: [line] });
  }
  return rows.flatMap((row) => row.lines.sort((a, b) => a.bbox.x0 - b.bbox.x0));
}

export function createOcr(ctx, common) {
  const { util } = ctx;

  async function verify(bytes) {
    const task = ctx.pdfjs.open(bytes);
    try {
      const pdf = await task.promise;
      await pdf.getPage(1);
      return pdf.numPages;
    } finally {
      await task.destroy().catch(() => {});
    }
  }

  /** Starts a tesseract worker that loads everything from the vendored files. */
  async function createWorker(langs, logger) {
    const Tesseract = await loadTesseract();
    return Tesseract.createWorker(langs, 1, {
      workerPath: `${TESS_BASE}/worker.min.js`,
      corePath: `${TESS_BASE}/core`,
      langPath: `${TESS_BASE}/lang`,
      gzip: true,
      cacheMethod: 'none',
      workerBlobURL: false,
      logger,
      errorHandler: (err) => console.warn('[ocr] worker:', err),
    });
  }

  /** Writes the invisible words of one recognised page. → number of words written */
  function writeTextLayer(page, fontKey, font, lines, viewport, minConf) {
    const ops = [pushGraphicsState(), beginText(), setTextRenderingMode(TextRenderingMode.Invisible)];
    let count = 0;
    for (const line of lines) {
      const lh = Math.max(1, line.bbox.y1 - line.bbox.y0);
      const baseline = line.baseline && Number.isFinite(line.baseline.y0) && line.baseline.x1 !== line.baseline.x0
        ? line.baseline
        : { x0: line.bbox.x0, y0: line.bbox.y1 - lh * 0.22, x1: line.bbox.x1, y1: line.bbox.y1 - lh * 0.22 };
      line.words.forEach((word, i) => {
        if (!keepWord(word, minConf)) return;
        const next = line.words[i + 1];
        let text = encodable(font, String(word.text).trim());
        if (!text) return;
        const x0 = word.bbox.x0;
        // a trailing space up to the next word keeps copy/paste spacing natural
        const withSpace = next && next.bbox.x0 > word.bbox.x1;
        const x1 = withSpace ? next.bbox.x0 : word.bbox.x1;
        if (withSpace) text += ' ';
        if (x1 - x0 < 1) return;
        const [ax, ay] = viewport.convertToPdfPoint(x0, baselineAt(baseline, x0));
        const [bx, by] = viewport.convertToPdfPoint(x1, baselineAt(baseline, x1));
        const length = Math.hypot(bx - ax, by - ay);
        if (!(length > 0.1)) return;
        // font size from the part of the line above the baseline (ascender ≈ 0.72 em) or the whole line height
        const above = Math.max(1, baselineAt(baseline, x0) - Math.min(line.bbox.y0, word.bbox.y0));
        const size = Math.max(1, Math.max(above / 0.72, lh * 0.8) / viewport.scale);
        const natural = font.widthOfTextAtSize(text, size);
        if (!(natural > 0)) return;
        const cos = (bx - ax) / length;
        const sin = (by - ay) / length;
        ops.push(
          setFontAndSize(fontKey, fmt(size)),
          setCharacterSqueeze(fmt(util.clamp((100 * length) / natural, 1, 1000))),
          setTextMatrix(fmt(cos), fmt(sin), fmt(-sin), fmt(cos), fmt(ax), fmt(ay)),
          showText(font.encodeText(text))
        );
        count += 1;
      });
    }
    ops.push(endText(), popGraphicsState());
    if (count) page.pushOperators(...ops);
    return count;
  }

  /**
   * Adds an invisible OCR text layer to PDF bytes (not encrypted).
   *   opts  { pages?: number[] (0-based, default all), langs?: 'ind+eng' | 'eng' | 'ind', skipText?: boolean (default true),
   *           source?: 'scan' | 'photo' (default 'scan', see SOURCES) }
   *   hooks { onProgress?(fraction, text), isCancelled?() }
   * → { bytes, stats: { pages, selected, recognized, skipped, words } }
   */
  async function ocrBytes(input, opts = {}, hooks = {}) {
    if (!(input instanceof Uint8Array) || !input.length) throw new Error('No PDF data to recognize.');
    const onProgress = typeof hooks.onProgress === 'function' ? hooks.onProgress : () => {};
    const isCancelled = typeof hooks.isCancelled === 'function' ? hooks.isCancelled : () => false;
    const langs = LANGUAGES[opts.langs] ? opts.langs : 'ind+eng';
    const skipText = opts.skipText !== false;
    const source = SOURCES[opts.source] || SOURCES.scan;
    const stats = { pages: 0, selected: 0, recognized: 0, skipped: 0, empty: 0, words: 0 };

    onProgress(0.01, 'Reading document…');
    let pdfDoc;
    try {
      pdfDoc = await PDFDocument.load(input, { updateMetadata: false, throwOnInvalidObject: false });
    } catch (err) {
      throw new Error(`The document structure could not be processed. Details: ${util.errorMessage(err)}`);
    }
    const task = ctx.pdfjs.open(input);
    let worker = null;
    let pageShare = { base: 0.1, span: 0.85 }; // where the current page's recognition sits on the progress bar
    let pageLabel = '';
    let passIndex = 0; // recognition pass of the current page (progress bar)
    try {
      const pdf = await task.promise;
      stats.pages = pdf.numPages;
      const wanted = (Array.isArray(opts.pages) && opts.pages.length ? opts.pages : Array.from({ length: pdf.numPages }, (_, i) => i))
        .filter((i) => Number.isInteger(i) && i >= 0 && i < pdf.numPages);
      stats.selected = wanted.length;
      const pages = pdfDoc.getPages();
      let font = null;
      let fontRef = null;

      for (let n = 0; n < wanted.length; n++) {
        if (isCancelled()) throw common.cancelled();
        const index = wanted[n];
        pageShare = { base: 0.1 + 0.85 * (n / wanted.length), span: 0.85 / wanted.length };
        pageLabel = `Page ${index + 1} (${n + 1} of ${wanted.length})`;
        onProgress(pageShare.base, `${pageLabel}: checking…`);
        const page = await pdf.getPage(index + 1);
        try {
          if (skipText) {
            const content = await page.getTextContent();
            const chars = content.items.reduce((sum, item) => sum + String(item.str || '').replace(/\s+/g, '').length, 0);
            if (chars >= TEXT_THRESHOLD) {
              stats.skipped += 1;
              continue;
            }
          }
          if (!worker) {
            onProgress(pageShare.base, 'Preparing OCR engine…');
            worker = await createWorker(langs, (m) => {
              if (m && m.status === 'recognizing text' && typeof m.progress === 'number') {
                const done = (passIndex + m.progress) / source.passes.length;
                onProgress(pageShare.base + pageShare.span * (0.15 + 0.8 * done), `${pageLabel}: recognizing text… ${Math.round(done * 100)}%`);
              }
            });
            // user_defined_dpi: without it tesseract guesses the resolution (and logs about it); the guess is
            // often wrong for upscaled photos and costs a lot of accuracy
            await worker.setParameters({ user_defined_dpi: '300' });
            if (isCancelled()) throw common.cancelled();
          }
          const base = page.getViewport({ scale: 1 });
          let s = source.dpi / 72;
          if (base.width * base.height * s * s > source.maxPixels) s = Math.sqrt(source.maxPixels / (base.width * base.height));
          const viewport = page.getViewport({ scale: s });
          const canvas = document.createElement('canvas');
          canvas.width = Math.max(1, Math.round(viewport.width));
          canvas.height = Math.max(1, Math.round(viewport.height));
          onProgress(pageShare.base + pageShare.span * 0.05, `${pageLabel}: rendering…`);
          // pdf.js enlarges images WITHOUT smoothing (blocky pixels — measured 27/98 words instead of 75/98 on a
          // phone photo). When the scan image has fewer pixels than the target, render at the image's own
          // resolution and enlarge smoothly here instead.
          const native = await nativeImageScale(page);
          if (native && native < s * 0.95) {
            const low = page.getViewport({ scale: Math.max(0.5, native) });
            const lowCanvas = document.createElement('canvas');
            lowCanvas.width = Math.max(1, Math.round(low.width));
            lowCanvas.height = Math.max(1, Math.round(low.height));
            await page.render({ canvas: lowCanvas, viewport: low, background: '#ffffff' }).promise;
            const g = canvas.getContext('2d');
            g.imageSmoothingEnabled = true;
            g.imageSmoothingQuality = 'high';
            g.drawImage(lowCanvas, 0, 0, canvas.width, canvas.height);
            lowCanvas.width = 0;
          } else {
            await page.render({ canvas, viewport, background: '#ffffff' }).promise;
          }
          if (isCancelled()) throw common.cancelled();
          onProgress(pageShare.base + pageShare.span * 0.1, `${pageLabel}: preparing image…`);
          flattenBackground(canvas);
          await common.tick();
          const passes = [];
          for (passIndex = 0; passIndex < source.passes.length; passIndex++) {
            const pass = source.passes[passIndex];
            let input = canvas;
            if (pass.noRules) {
              input = document.createElement('canvas');
              input.width = canvas.width;
              input.height = canvas.height;
              input.getContext('2d').drawImage(canvas, 0, 0);
              removeRules(input);
              await common.tick();
            }
            await worker.setParameters({ tessedit_pageseg_mode: pass.psm });
            const result = await worker.recognize(input, {}, { blocks: true, text: true });
            if (input !== canvas) input.width = 0;
            if (isCancelled()) throw common.cancelled();
            passes.push(linesOf(result && result.data));
          }
          passIndex = 0;
          canvas.width = 0;
          canvas.height = 0;
          const lines = mergeLines(passes, source.minConf);
          if (!font) {
            font = await pdfDoc.embedFont(StandardFonts.Helvetica);
            fontRef = font.ref;
          }
          const target = pages[index];
          const fontKey = target.node.newFontDictionary(font.name, fontRef);
          const words = writeTextLayer(target, fontKey, font, lines, viewport, source.minConf);
          stats.words += words;
          if (words) stats.recognized += 1;
          else stats.empty += 1;
        } finally {
          page.cleanup();
        }
        await common.tick();
      }
      if (isCancelled()) throw common.cancelled();
      onProgress(0.95, 'Building file…');
      pdfDoc.setProducer('BLA PDF');
      pdfDoc.setModificationDate(new Date());
      const output = await pdfDoc.save({ useObjectStreams: true, updateFieldAppearances: false });
      onProgress(0.97, 'Checking result…');
      let after = 0;
      try {
        after = await verify(output);
      } catch (err) {
        throw new Error(`The OCR result failed verification and was discarded (the original is unchanged). Details: ${util.errorMessage(err)}`);
      }
      if (after !== stats.pages) throw new Error('The OCR result failed verification (page count changed) and was discarded.');
      onProgress(1, 'Done');
      return { bytes: output, stats };
    } finally {
      if (worker) await worker.terminate().catch(() => {});
      await task.destroy().catch(() => {});
    }
  }

  /** Runs OCR on `doc` with `opts` behind a progress dialog. → ocrBytes result | null when cancelled */
  async function run(doc, opts) {
    return common.withProgress(
      'Recognizing text (OCR)',
      async (progress) => {
        const exported = await ctx.exporter.exportPdf(doc, { onProgress: (f, text) => progress.update(typeof f === 'number' ? f * 0.08 : null, text) });
        if (progress.cancelled) throw common.cancelled();
        return ocrBytes(exported, opts, {
          onProgress: (f, text) => progress.update(0.08 + f * 0.92, text),
          isCancelled: () => progress.cancelled,
        });
      },
      { text: doc.name }
    );
  }

  async function open(doc = common.activeDoc(), args = {}) {
    if (!doc) return null;
    const saved = common.recall('ocr', { source: 'scan', langs: 'ind+eng', skipText: true });
    const values = await ctx.ui.form({
      title: 'Recognize Text (OCR)',
      width: 500,
      submitLabel: 'Recognize Text',
      description: `${doc.name} — text on scanned pages is recognized so it can be searched, selected and copied.`,
      values: { ...saved, ...(args.values || {}) },
      fields: [
        {
          name: 'source',
          label: 'Page source',
          type: 'select',
          options: Object.entries(SOURCES).map(([value, s]) => ({ value, label: s.label })),
          hint: 'Choose "Document photo" for camera/phone photos: backgrounds, shadows and tables are handled more carefully (a little slower).',
        },
        {
          name: 'langs',
          label: 'Document language',
          type: 'select',
          options: Object.entries(LANGUAGES).map(([value, label]) => ({ value, label })),
        },
        ...common.scopeFields(doc),
        { name: 'skipText', label: 'Skip pages that already contain text', type: 'checkbox' },
      ],
      validate: (v) => (common.resolveScope(doc, v).length ? null : 'No pages selected.'),
      footerNote: 'Processed on this computer, no internet needed. The result opens in a new tab.',
    });
    if (!values) return null;
    common.remember('ocr', values, ['source', 'langs', 'skipText']);
    const pages = common.resolveScope(doc, values);
    let result;
    try {
      result = await run(doc, { source: values.source, langs: values.langs, skipText: values.skipText, pages });
    } catch (err) {
      await ctx.ui.alert('The text could not be recognized.', { title: 'Recognize Text (OCR)', detail: util.errorMessage(err), type: 'error' });
      return null;
    }
    if (!result) {
      ctx.ui.toast('OCR cancelled.', { type: 'info' });
      return null;
    }
    const s = result.stats;
    if (!s.recognized) {
      const detail = s.skipped === s.selected
        ? 'All selected pages already contain text. Uncheck "Skip pages that already contain text" to recognize them anyway.'
        : 'No readable text on the selected pages. Make sure the scan is sharp enough and the language matches.';
      await ctx.ui.alert('No new text was added.', { title: 'Recognize Text (OCR)', detail, type: 'info' });
      return { ...result, opened: null };
    }
    const name = `${util.safeFileName(util.stripExt(doc.name), 'Document')} (OCR).pdf`;
    const opened = await ctx.docs.openBytes(result.bytes, name);
    if (opened && doc.security && doc.security.mode === 'password') opened.setSecurity({ ...doc.security }, { silent: true });
    const parts = [`${s.words} words recognized on ${s.recognized} page(s)`];
    if (s.skipped) parts.push(`${s.skipped} page(s) already contained text`);
    ctx.ui.toast(`${parts.join('; ')}. The text can now be searched (Ctrl+F) and copied.`, { type: 'success', timeout: 7000 });
    return { ...result, opened };
  }

  function register() {
    ctx.commands.register({
      id: 'doc.ocr',
      title: 'Recognize Text (OCR)…',
      icon: 'scan-text',
      menu: { path: 'Tools', order: 40, label: '&Recognize Text (OCR)…', separatorBefore: true },
      enabled: common.hasDoc,
      run: (args) => open(undefined, args || {}),
    });
    ctx.ui.toolsPanel.add({ command: 'doc.ocr', category: 'More', description: 'Make scanned text searchable and copyable', order: 12, keywords: 'ocr recognize text scan searchable kenali teks pindai pindaian' });
  }

  return { register, open, run, ocrBytes, LANGUAGES, SOURCES };
}
