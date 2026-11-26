// Redaction (doc.applyRedactions · doc.redactSearch): removes content permanently, like Acrobat's Redact tool.
//
// Marking: "Redact Text" / "Redact Area" (features/annotate) and "Find Text to Redact…" (here) add objects of
// type `redact` (quads in page space). Marks are only a plan: they are drawn as red boxes on screen, the exporter
// skips them, and nothing is removed until Apply Redactions.
//
// Apply (applyBytes): exporter.exportPdf(doc) (marks skipped) → for every page with marks:
//   * the page is rendered with pdf.js (print intent, form values and printable annotations included),
//     the marked rectangles are painted solid black on the pixels;
//   * the page's content stream, resources, annotations and form widgets are REPLACED by that single image,
//     so text, vectors and images under the marks no longer exist in the file;
//   * the page's text outside the marks is written back as an invisible layer (Helvetica/WinAnsi) so the page
//     stays searchable and copyable; characters that overlap a mark are dropped;
//   * structure tree / MarkInfo (may hold alternate text) are removed, unreachable objects are garbage collected.
// The result is verified with pdf.js and opens in a NEW tab — the open document is not changed.
// Pages without marks are kept exactly as exported (vector text, links, forms).

import { PDFLib } from '../../core/pdflib.js';
import { unionRects, rectToPdf } from '../../core/geometry.js';
import { newMeta } from '../annotate/common.js';
import { el } from '../../core/util.js';
import { AnnotationMode } from '../../../../vendor/pdfjs/build/pdf.min.mjs';

const {
  PDFDocument, PDFName, StandardFonts, TextRenderingMode,
  pushGraphicsState, popGraphicsState, beginText, endText, setFontAndSize, setTextRenderingMode,
  setCharacterSqueeze, setTextMatrix, showText, concatTransformationMatrix, drawObject,
} = PDFLib;

const N = (name) => PDFName.of(name);
const DPI = 200;
const MAX_PIXELS = 14e6;
const fmt = (v) => Math.round(v * 1000) / 1000;

/** Characters Helvetica (WinAnsi) can show; anything else is dropped from the invisible layer. */
function encodable(font, text) {
  const encoding = font.embedder && font.embedder.encoding;
  const normalized = String(text).normalize('NFKC').replace(/[‐-‒]/g, '-');
  if (!encoding || typeof encoding.canEncodeUnicodeCodePoint !== 'function') return normalized.replace(/[^\x20-\x7e]/g, '');
  let out = '';
  for (const ch of normalized) if (encoding.canEncodeUnicodeCodePoint(ch.codePointAt(0))) out += ch;
  return out;
}

let measureCtx = null;
/** Relative advance widths of the characters of `str` (proportional estimate, sums to 1). */
function charShares(str) {
  const chars = [...str];
  if (!measureCtx) {
    measureCtx = document.createElement('canvas').getContext('2d');
    measureCtx.font = '20px Helvetica, Arial, sans-serif';
  }
  const widths = chars.map((ch) => Math.max(2, measureCtx.measureText(ch).width));
  const total = widths.reduce((a, b) => a + b, 0) || 1;
  return { chars, shares: widths.map((w) => w / total) };
}

/**
 * Geometry of a pdf.js text item in PDF user space: origin, unit direction, font height.
 * → { ox, oy, ux, uy, vx, vy, size, length } | null
 */
function itemFrame(item) {
  const [a, b, c, d, e, f] = item.transform || [];
  const size = Math.hypot(c, d) || Math.hypot(a, b);
  const len = Math.hypot(a, b);
  if (!(size > 0) || !(len > 0)) return null;
  const ux = a / len;
  const uy = b / len;
  // perpendicular "up" vector; follows the item's own c,d when it is sane, else +90°
  let vx = -uy;
  let vy = ux;
  const ch = Math.hypot(c, d);
  if (ch > 0 && (c * vx + d * vy) / ch < 0) {
    vx = -vx;
    vy = -vy;
  }
  const length = Math.abs(Number(item.width) || 0) || Math.abs(Number(item.height) || 0);
  return { ox: e, oy: f, ux, uy, vx, vy, size, length };
}

/** Corner points (PDF user space) of the span [t0, t1] along an item's baseline. */
function spanCorners(fr, t0, t1) {
  const lo = -0.22 * fr.size;
  const hi = 0.88 * fr.size;
  const pt = (t, h) => [fr.ox + fr.ux * t + fr.vx * h, fr.oy + fr.uy * t + fr.vy * h];
  return [pt(t0, lo), pt(t1, lo), pt(t1, hi), pt(t0, hi)];
}

const boundsOf = (pts) => {
  const xs = pts.map((p) => p[0]);
  const ys = pts.map((p) => p[1]);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
};

/** True when a character box overlaps a redaction rectangle enough to be considered covered. */
function covered(box, rects) {
  const w = box[2] - box[0];
  const h = box[3] - box[1];
  for (const r of rects) {
    const ox = Math.min(box[2], r[2]) - Math.max(box[0], r[0]);
    const oy = Math.min(box[3], r[3]) - Math.max(box[1], r[1]);
    if (ox > Math.max(0.01, w * 0.15) && oy > Math.max(0.01, h * 0.25)) return true;
  }
  return false;
}

const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function createRedact(ctx, common) {
  const { util, ui } = ctx;

  const marksOf = (page) => (page && Array.isArray(page.objects) ? page.objects.filter((o) => o.type === 'redact') : []);
  const countMarks = (doc) => (doc ? doc.pages.reduce((n, page) => n + marksOf(page).length, 0) : 0);
  const hasMarks = () => countMarks(common.activeDoc()) > 0;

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

  /** Mark rectangles per page index, in PDF user space ([x1,y1,x2,y2]). */
  async function collectMarks(doc) {
    const out = new Map();
    for (let i = 0; i < doc.pages.length; i++) {
      const page = doc.pages[i];
      const marks = marksOf(page);
      if (!marks.length) continue;
      const m = await ctx.exporter.pageToPdfMatrix(doc, page);
      const rects = [];
      for (const mark of marks) {
        const quads = Array.isArray(mark.quads) && mark.quads.length ? mark.quads : [{ x: mark.x, y: mark.y, w: mark.w, h: mark.h }];
        for (const q of quads) {
          if (!(q.w > 0) || !(q.h > 0)) continue;
          const r = rectToPdf(m, q);
          rects.push([Math.min(r[0], r[2]), Math.min(r[1], r[3]), Math.max(r[0], r[2]), Math.max(r[1], r[3])]);
        }
      }
      if (rects.length) out.set(i, rects);
    }
    return out;
  }

  /** Writes the invisible text of `items` that is not under `rects`. → { kept, removed } characters */
  function writeTextLayer(target, fontKey, font, items, rects) {
    const ops = [pushGraphicsState(), beginText(), setTextRenderingMode(TextRenderingMode.Invisible)];
    let kept = 0;
    let removed = 0;
    let runs = 0;
    for (const item of items) {
      const str = String(item.str || '');
      if (!str.trim()) continue;
      const fr = itemFrame(item);
      if (!fr || !(fr.length > 0)) continue;
      const { chars, shares } = charShares(str);
      let t = 0;
      let run = null; // { t0, t1, text }
      const flush = () => {
        if (!run) return;
        const text = encodable(font, run.text);
        const length = run.t1 - run.t0;
        if (text.trim() && length > 0.05) {
          const natural = font.widthOfTextAtSize(text, fr.size);
          if (natural > 0) {
            const x = fr.ox + fr.ux * run.t0;
            const y = fr.oy + fr.uy * run.t0;
            ops.push(
              setFontAndSize(fontKey, fmt(fr.size)),
              setCharacterSqueeze(fmt(util.clamp((100 * length) / natural, 1, 1000))),
              setTextMatrix(fmt(fr.ux), fmt(fr.uy), fmt(fr.vx), fmt(fr.vy), fmt(x), fmt(y)),
              showText(font.encodeText(text))
            );
            runs += 1;
          }
        }
        run = null;
      };
      chars.forEach((ch, i) => {
        const t0 = t;
        const t1 = t + shares[i] * fr.length;
        t = t1;
        const isCovered = covered(boundsOf(spanCorners(fr, t0, t1)), rects);
        if (isCovered) {
          if (ch.trim()) removed += 1;
          flush();
          return;
        }
        if (ch.trim()) kept += 1;
        if (!run) run = { t0, t1, text: ch };
        else {
          run.t1 = t1;
          run.text += ch;
        }
      });
      flush();
    }
    ops.push(endText(), popGraphicsState());
    if (runs) target.pushOperators(...ops);
    return { kept, removed };
  }

  /**
   * Applies the redaction marks of `doc`.
   * hooks { onProgress?(fraction, text), isCancelled?() }
   * → { bytes, stats: { pages, redactedPages, marks, removedChars } } | null when nothing is marked
   */
  async function applyBytes(doc, hooks = {}) {
    const onProgress = typeof hooks.onProgress === 'function' ? hooks.onProgress : () => {};
    const isCancelled = typeof hooks.isCancelled === 'function' ? hooks.isCancelled : () => false;
    const marks = await collectMarks(doc);
    if (!marks.size) return null;
    const stats = { pages: doc.pages.length, redactedPages: 0, marks: countMarks(doc), removedChars: 0 };

    onProgress(0.01, 'Preparing document…');
    const exported = await ctx.exporter.exportPdf(doc, { onProgress: (f, text) => onProgress(typeof f === 'number' ? f * 0.15 : null, text) });
    if (isCancelled()) throw common.cancelled();
    let pdfDoc;
    try {
      pdfDoc = await PDFDocument.load(exported, { updateMetadata: false, throwOnInvalidObject: false });
    } catch (err) {
      throw new Error(`The document structure could not be processed. Details: ${util.errorMessage(err)}`);
    }
    const task = ctx.pdfjs.open(exported);
    try {
      const pdf = await task.promise;
      if (pdf.numPages !== doc.pages.length) throw new Error('The exported document has an unexpected page count.');
      const pages = pdfDoc.getPages();
      let font = null;
      const indices = [...marks.keys()].sort((a, b) => a - b);
      for (let n = 0; n < indices.length; n++) {
        if (isCancelled()) throw common.cancelled();
        const index = indices[n];
        const rects = marks.get(index);
        const label = `Page ${index + 1} (${n + 1} of ${indices.length})`;
        const base = 0.15 + 0.75 * (n / indices.length);
        const span = 0.75 / indices.length;
        onProgress(base, `${label}: reading text…`);
        const page = await pdf.getPage(index + 1);
        try {
          const content = await page.getTextContent();
          const unit = page.getViewport({ scale: 1 });
          let s = DPI / 72;
          if (unit.width * unit.height * s * s > MAX_PIXELS) s = Math.sqrt(MAX_PIXELS / (unit.width * unit.height));
          const viewport = page.getViewport({ scale: s });
          const canvas = document.createElement('canvas');
          canvas.width = Math.max(1, Math.round(viewport.width));
          canvas.height = Math.max(1, Math.round(viewport.height));
          onProgress(base + span * 0.2, `${label}: rendering…`);
          await page.render({
            canvas,
            viewport,
            background: '#ffffff',
            intent: 'print',
            annotationMode: AnnotationMode.ENABLE_STORAGE,
          }).promise;
          if (isCancelled()) throw common.cancelled();
          const g = canvas.getContext('2d');
          g.setTransform(1, 0, 0, 1, 0, 0);
          g.fillStyle = '#000000';
          for (const r of rects) {
            const [x1, y1, x2, y2] = boundsOf([[r[0], r[1]], [r[2], r[1]], [r[2], r[3]], [r[0], r[3]]].map(([x, y]) => viewport.convertToViewportPoint(x, y)));
            const x = Math.floor(Math.min(x1, x2)) - 1;
            const y = Math.floor(Math.min(y1, y2)) - 1;
            g.fillRect(x, y, Math.ceil(Math.max(x1, x2)) + 1 - x, Math.ceil(Math.max(y1, y2)) + 1 - y);
          }
          onProgress(base + span * 0.6, `${label}: encoding…`);
          const jpg = await util.canvasToBytes(canvas, 'image/jpeg', 0.9);
          const png = await util.canvasToBytes(canvas, 'image/png');
          const image = png.length <= jpg.length * 1.15 ? await pdfDoc.embedPng(png) : await pdfDoc.embedJpg(jpg);
          const W = canvas.width;
          const H = canvas.height;
          canvas.width = 0;
          canvas.height = 0;

          // ---- replace the page content
          const target = pages[index];
          const node = target.node;
          ctx.exporter.pruneWidgets(pdfDoc, node);
          for (const key of ['Annots', 'Contents', 'StructParents', 'Group', 'Thumb', 'PieceInfo', 'Metadata', 'AA', 'B']) node.delete(N(key));
          node.set(N('Resources'), pdfDoc.context.obj({}));
          const imageKey = node.newXObject('Im', image.ref);
          // image unit square → canvas pixels (= viewport units, y down) → PDF user space
          const o = viewport.convertToPdfPoint(0, H);
          const ex = viewport.convertToPdfPoint(W, H);
          const ey = viewport.convertToPdfPoint(0, 0);
          target.pushOperators(
            pushGraphicsState(),
            concatTransformationMatrix(fmt(ex[0] - o[0]), fmt(ex[1] - o[1]), fmt(ey[0] - o[0]), fmt(ey[1] - o[1]), fmt(o[0]), fmt(o[1])),
            drawObject(imageKey),
            popGraphicsState()
          );
          if (!font) font = await pdfDoc.embedFont(StandardFonts.Helvetica);
          const fontKey = node.newFontDictionary(font.name, font.ref);
          const { removed } = writeTextLayer(target, fontKey, font, content.items || [], rects);
          stats.removedChars += removed;
          stats.redactedPages += 1;
        } finally {
          page.cleanup();
        }
        await common.tick();
      }
      if (isCancelled()) throw common.cancelled();
      onProgress(0.92, 'Building file…');
      // the structure tree may hold alternate text / ActualText of the removed content
      pdfDoc.catalog.delete(N('StructTreeRoot'));
      pdfDoc.catalog.delete(N('MarkInfo'));
      pdfDoc.setProducer('BLA PDF');
      pdfDoc.setModificationDate(new Date());
      ctx.exporter.collectGarbage(pdfDoc);
      const output = await pdfDoc.save({ useObjectStreams: true, updateFieldAppearances: false });
      onProgress(0.96, 'Checking result…');
      let after = 0;
      try {
        after = await verify(output);
      } catch (err) {
        throw new Error(`The redacted result failed verification and was discarded (the original is unchanged). Details: ${util.errorMessage(err)}`);
      }
      if (after !== stats.pages) throw new Error('The redacted result failed verification (page count changed) and was discarded.');
      onProgress(1, 'Done');
      return { bytes: output, stats };
    } finally {
      await task.destroy().catch(() => {});
    }
  }

  async function apply(doc = common.activeDoc(), args = {}) {
    if (!doc) return null;
    const total = countMarks(doc);
    if (!total) {
      await ui.alert('There are no redaction marks in this document.', {
        title: 'Apply Redactions',
        detail: 'Mark content first with Redact Text, Redact Area or Find Text to Redact (Tools ▸ Redact).',
        type: 'info',
      });
      return null;
    }
    const pageCount = doc.pages.filter((p) => marksOf(p).length).length;
    if (!args.confirmed) {
      const choice = await ui.dialog({
        title: 'Apply Redactions',
        width: 500,
        body: el(
          'div.dlg-message',
          el('div.dlg-message-icon.is-danger', ui.icon('triangle-alert')),
          el(
            'div.dlg-message-text',
            el('strong', { text: `Permanently remove the content under ${total} mark(s) on ${pageCount} page(s)?` }),
            el('div.dlg-message-detail', {
              text: 'The redacted copy opens in a new tab; this document is not changed. On redacted pages the content becomes an image with black boxes, and the remaining text is kept as a searchable layer. Pages without marks are unchanged. Bookmarks, document properties and attachments are not cleaned — check them before sharing.',
            })
          )
        ),
        buttons: [
          { id: 'cancel', label: 'Cancel' },
          { id: 'apply', label: 'Apply Redactions', primary: true, danger: true },
        ],
      });
      if (choice !== 'apply') return null;
    }
    let result;
    try {
      result = await common.withProgress(
        'Applying redactions',
        (progress) => applyBytes(doc, { onProgress: (f, text) => progress.update(f, text), isCancelled: () => progress.cancelled }),
        { text: doc.name }
      );
    } catch (err) {
      await ui.alert('The redactions could not be applied.', { title: 'Apply Redactions', detail: util.errorMessage(err), type: 'error' });
      return null;
    }
    if (!result) {
      ui.toast('Redaction cancelled.', { type: 'info' });
      return null;
    }
    const name = `${util.safeFileName(util.stripExt(doc.name), 'Document')} (Redacted).pdf`;
    const opened = await ctx.docs.openBytes(result.bytes, name);
    if (opened && doc.security && doc.security.mode === 'password') opened.setSecurity({ ...doc.security }, { silent: true });
    ui.toast(`${total} redaction(s) applied on ${result.stats.redactedPages} page(s). Save the redacted copy to keep it.`, { type: 'success', timeout: 7000 });
    return { ...result, opened };
  }

  // ------------------------------------------------------------------ Find Text to Redact
  /** Matches of `pattern` on one page. → array of quads arrays (page space), with the matched text */
  async function findOnPage(doc, page, regex) {
    const source = doc.sourceOf(page);
    if (!source) return [];
    const pdfPage = await source.getPage(page.sourceIndex);
    const viewport = pdfPage.getViewport({ scale: 1 });
    const content = await pdfPage.getTextContent();
    // page string with a map back to (item, char span)
    let text = '';
    const map = []; // per UTF-16 unit of `text`: { item, t0, t1 } | null
    const items = content.items || [];
    items.forEach((item, idx) => {
      const str = String(item.str || '');
      const fr = itemFrame(item);
      if (str && fr && fr.length > 0) {
        const { chars, shares } = charShares(str);
        let t = 0;
        chars.forEach((ch, i) => {
          const t1 = t + shares[i] * fr.length;
          for (let k = 0; k < ch.length; k++) map.push({ item: idx, fr, t0: t, t1 });
          text += ch;
          t = t1;
        });
      } else if (str) {
        for (let k = 0; k < str.length; k++) map.push(null);
        text += str;
      }
      if (item.hasEOL) {
        text += '\n';
        map.push(null);
      }
    });
    const out = [];
    regex.lastIndex = 0;
    let m;
    while ((m = regex.exec(text))) {
      if (!m[0].length) {
        regex.lastIndex += 1;
        continue;
      }
      const spans = new Map(); // item → { fr, t0, t1 }
      for (let i = m.index; i < m.index + m[0].length; i++) {
        const c = map[i];
        if (!c || !String(text[i]).trim()) continue;
        const s = spans.get(c.item);
        if (s) {
          s.t0 = Math.min(s.t0, c.t0);
          s.t1 = Math.max(s.t1, c.t1);
        } else spans.set(c.item, { fr: c.fr, t0: c.t0, t1: c.t1 });
      }
      const quads = [];
      for (const s of spans.values()) {
        const pts = spanCorners(s.fr, s.t0, s.t1).map(([x, y]) => viewport.convertToViewportPoint(x, y));
        const [x1, y1, x2, y2] = boundsOf(pts);
        const r = { x: x1 - 0.5, y: y1 - 0.5, w: x2 - x1 + 1, h: y2 - y1 + 1 };
        if (r.w > 0.5 && r.h > 0.5) quads.push({ x: Math.round(r.x * 100) / 100, y: Math.round(r.y * 100) / 100, w: Math.round(r.w * 100) / 100, h: Math.round(r.h * 100) / 100 });
      }
      if (quads.length) out.push({ quads, text: m[0] });
    }
    return out;
  }

  function buildRegex(query, { matchCase, wholeWord }) {
    const parts = String(query).trim().split(/\s+/).filter(Boolean).map(escapeRegExp);
    if (!parts.length) return null;
    let src = parts.join('\\s*');
    if (wholeWord) src = `(?<![\\p{L}\\p{N}_])${src}(?![\\p{L}\\p{N}_])`;
    return new RegExp(src, matchCase ? 'gu' : 'giu');
  }

  /** Marks every occurrence of `query`. → number of marks added */
  async function markMatches(doc, query, opts = {}) {
    const regex = buildRegex(query, opts);
    if (!regex) return 0;
    const found = [];
    for (const page of doc.pages) {
      const matches = await findOnPage(doc, page, regex);
      if (matches.length) found.push({ page, matches });
    }
    if (!found.length) return 0;
    let added = 0;
    doc.transact('Mark text for redaction', () => {
      for (const { page, matches } of found) {
        for (const { quads, text } of matches) {
          doc.addObject(page.id, { type: 'redact', quads, ...unionRects(quads), meta: newMeta(ctx, { text: text.replace(/\s+/g, ' ').slice(0, 160) }) });
          added += 1;
        }
      }
    });
    return added;
  }

  async function search(doc = common.activeDoc(), args = {}) {
    if (!doc) return null;
    const saved = common.recall('redactSearch', { query: '', matchCase: false, wholeWord: false });
    const values = args.values
      ? { ...saved, ...args.values }
      : await ui.form({
          title: 'Find Text to Redact',
          width: 460,
          submitLabel: 'Mark All',
          description: `${doc.name} — every occurrence is marked for redaction. Nothing is removed until you choose Apply Redactions.`,
          values: saved,
          fields: [
            { name: 'query', label: 'Text to find', type: 'text', placeholder: 'e.g. a name, account number…' },
            { name: 'matchCase', label: 'Match case', type: 'checkbox' },
            { name: 'wholeWord', label: 'Whole words only', type: 'checkbox' },
          ],
          validate: (v) => (String(v.query || '').trim() ? null : 'Enter the text to find.'),
          footerNote: 'Scanned pages need Recognize Text (OCR) first.',
        });
    if (!values) return null;
    common.remember('redactSearch', values, ['matchCase', 'wholeWord']);
    let added = 0;
    try {
      added = await markMatches(doc, values.query, values);
    } catch (err) {
      await ui.alert('The text could not be searched.', { title: 'Find Text to Redact', detail: util.errorMessage(err), type: 'error' });
      return null;
    }
    if (!added) ui.toast(`“${String(values.query).trim()}” was not found.`, { type: 'info' });
    else ui.toast(`${added} occurrence(s) marked for redaction. Choose Apply Redactions to remove them.`, { type: 'success', timeout: 6000 });
    return added;
  }

  // ------------------------------------------------------------------ save guard
  const skipOnce = new WeakSet();
  async function guardSave(doc) {
    const total = countMarks(doc);
    if (!total) return true;
    if (skipOnce.has(doc)) {
      skipOnce.delete(doc);
      return true;
    }
    const choice = await ui.dialog({
      title: 'Redactions Not Applied',
      width: 480,
      body: el(
        'div.dlg-message',
        el('div.dlg-message-icon.is-danger', ui.icon('triangle-alert')),
        el(
          'div.dlg-message-text',
          el('strong', { text: `“${doc.name}” has ${total} redaction mark(s) that have not been applied.` }),
          el('div.dlg-message-detail', {
            text: 'Marks are not saved and the content under them is still in the file. Apply Redactions to remove it permanently.',
          })
        )
      ),
      buttons: [
        { id: 'cancel', label: 'Cancel' },
        { id: 'save', label: 'Save Without Applying' },
        { id: 'apply', label: 'Apply Redactions…', primary: true },
      ],
    });
    if (choice === 'save') return true;
    if (choice === 'apply') setTimeout(() => apply(doc), 0);
    return false;
  }

  function register() {
    ctx.commands.register({
      id: 'doc.applyRedactions',
      title: 'Apply Redactions…',
      icon: 'shield-check',
      menu: { path: 'Tools', order: 44, label: 'Apply Re&dactions…' },
      enabled: hasMarks,
      run: (args) => apply(undefined, args || {}),
    });
    ctx.commands.register({
      id: 'doc.redactSearch',
      title: 'Find Text to Redact…',
      icon: 'file-search',
      menu: { path: 'Tools', order: 43, label: 'Find Text to Redact…', separatorBefore: true },
      enabled: common.hasDoc,
      run: (args) => search(undefined, args || {}),
    });
    ctx.ui.toolsPanel.add({ command: 'doc.redactSearch', category: 'Protect', description: 'Mark every occurrence of a word or number', order: 20, keywords: 'redact redaction find search sensor sensor hapus permanen hitamkan' });
    ctx.ui.toolsPanel.add({ command: 'doc.applyRedactions', category: 'Protect', description: 'Permanently remove marked content', order: 21, keywords: 'redact redaction apply sensor hapus permanen hitamkan' });
    if (typeof ctx.docs.addSaveGuard === 'function') ctx.docs.addSaveGuard(guardSave);
    ctx.bus.on('doc:changed', () => ctx.commands.refresh());
  }

  return { register, apply, applyBytes, search, markMatches, countMarks };
}
