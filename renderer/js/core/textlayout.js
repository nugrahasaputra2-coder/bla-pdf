// ctx.textlayout — fonts + line breaking for `text` objects (ARCHITECTURE.md §4.5, §8 "F3").
//
// ONE implementation shared by the object layer (screen), the canvas painter (thumbnails / image export) and the
// exporter (PDF), so a text box wraps and sits identically everywhere:
//
//   * widths come from the metrics of the font that gets EMBEDDED: the AFM tables of the 14 standard fonts
//     (pdf-lib StandardFontEmbedder) or fontkit on the system font file — never from the browser;
//   * the baseline comes from the browser's font ascent/descent of the face used on screen, so the in-place
//     editor (a <textarea> with the same font) lines up with the rendered object;
//   * the screen draws every run at the computed x with `textLength` = computed width, the PDF draws the same
//     run at the same x and advances by the same glyph widths.
//
// Font choice for an object { fontFamily, bold, italic, text }:
//   'Helvetica' | 'Times' | 'Courier' and every character WinAnsi-encodable → PDF standard font (nothing embedded);
//   otherwise the system font of that name (standard names map to Arial / Times New Roman / Courier New) is
//   embedded as a subset. Characters the chosen font lacks are taken from a fallback chain of system fonts
//   (per run); characters no font has are drawn as '?'.
//
//   textlayout.layout(obj)        → { lines, width, height, provisional }       (sync; see below)
//   textlayout.ensureFonts(objs)  → Promise        loads whatever the objects need for an exact layout
//   textlayout.measure(obj)       → { w, h }       natural size of the box (w only meaningful for autoWidth)
//   textlayout.fit(obj)           → Promise<{ w, h }>   ensureFonts + measure
//   textlayout.cssFont(obj)       → { family, weight, style }   CSS of the object's primary face (text editor)
//   textlayout.families()         → Promise<[{ family, standard }]>   for font pickers
//
// `layout()` is synchronous. While a needed font file is still loading it answers with browser measurements
// (`provisional: true`) and starts the load; the bus event `textlayout:fonts` tells listeners to lay out again.

import { PDFLib, fontkit } from './pdflib.js';

export const TEXT_DEFAULTS = Object.freeze({
  fontFamily: 'Helvetica',
  fontSize: 12,
  color: '#000000',
  bold: false,
  italic: false,
  align: 'left',
  lineHeight: 1.25,
  padding: 0,
});

/** The three PDF standard families: CSS stack used on screen, system substitute, and the 4 PDF font names. */
const STANDARD = {
  Helvetica: { css: 'Arial, Helvetica, sans-serif', system: 'Arial', names: ['Helvetica', 'Helvetica-Bold', 'Helvetica-Oblique', 'Helvetica-BoldOblique'] },
  Times: { css: '"Times New Roman", Times, serif', system: 'Times New Roman', names: ['Times-Roman', 'Times-Bold', 'Times-Italic', 'Times-BoldItalic'] },
  Courier: { css: '"Courier New", Courier, monospace', system: 'Courier New', names: ['Courier', 'Courier-Bold', 'Courier-Oblique', 'Courier-BoldOblique'] },
};

/** System fonts tried (in order) for characters the chosen font does not have. */
const FALLBACK_FAMILIES = ['Segoe UI', 'Arial', 'Tahoma', 'Segoe UI Symbol', 'Malgun Gothic', 'DengXian', 'SimHei', 'Leelawadee UI', 'Nirmala UI', 'Ebrima', 'Segoe UI Emoji'];

const SYNTH_ITALIC_SKEW = 0.2126; // tan(12°)
export const SYNTH_BOLD_STROKE = 0.035; // stroke width as a fraction of the font size
export { SYNTH_ITALIC_SKEW };

const CJK = /[\u2E80-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF00-\uFFEF]/;
const isSpace = (ch) => ch === ' ' || ch === '\u00a0' || ch === '\u3000';

const quoteFamily = (name) => `"${String(name).replace(/["\\]/g, '')}"`;

export function createTextLayout(ctx) {
  const measureCanvas = document.createElement('canvas');
  const measure2d = measureCanvas.getContext('2d');
  const standardFaces = new Map(); // pdf name → face
  const fileFaces = new Map(); // file path → face
  let fontList = null; // [{ family, style, file, weight, bold, italic }]
  let byFamily = new Map(); // lower-case family → entries
  let listPromise = null;
  let notifyQueued = false;
  let faceCounter = 0;

  // ------------------------------------------------------------------ font list
  function loadList() {
    if (!listPromise) {
      listPromise = Promise.resolve()
        .then(() => ctx.bla.fonts.list())
        .then((list) => {
          fontList = Array.isArray(list) ? list : [];
          byFamily = new Map();
          for (const entry of fontList) {
            const key = String(entry.family || '').toLowerCase();
            if (!key) continue;
            if (!byFamily.has(key)) byFamily.set(key, []);
            byFamily.get(key).push(entry);
          }
          notify();
          return fontList;
        })
        .catch((err) => {
          console.warn('[textlayout] daftar font sistem tidak dapat dibaca:', err);
          fontList = [];
          return fontList;
        });
    }
    return listPromise;
  }

  function notify() {
    if (notifyQueued) return;
    notifyQueued = true;
    queueMicrotask(() => {
      notifyQueued = false;
      ctx.bus.emit('textlayout:fonts', {});
    });
  }

  /** Best file of a family for the wanted style, or null. */
  function pickEntry(family, bold, italic) {
    const list = byFamily.get(String(family || '').toLowerCase());
    if (!list || !list.length) return null;
    const target = bold ? 700 : 400;
    let best = null;
    let bestScore = Infinity;
    for (const entry of list) {
      const weight = Number(entry.weight) || (entry.bold ? 700 : 400);
      const score = (!!entry.italic === !!italic ? 0 : 10000) + Math.abs(weight - target) + (/condensed|narrow|light|black|semi/i.test(entry.style || '') ? 50 : 0);
      if (score < bestScore) {
        best = entry;
        bestScore = score;
      }
    }
    return best;
  }

  // ------------------------------------------------------------------ faces
  /** Ascent / descent (fractions of the em) the browser uses for a CSS font — the editor's line boxes use them. */
  function browserMetrics(cssFont) {
    try {
      measure2d.font = cssFont.replace('{size}', '1000px');
      const m = measure2d.measureText('Hg');
      const ascent = m.fontBoundingBoxAscent / 1000;
      const descent = m.fontBoundingBoxDescent / 1000;
      if (ascent > 0 && descent >= 0) return { ascent, descent };
    } catch {
      /* fall through */
    }
    return { ascent: 0.9, descent: 0.22 };
  }

  function standardFace(family, bold, italic) {
    const def = STANDARD[family];
    const pdfName = def.names[(bold ? 1 : 0) + (italic ? 2 : 0)];
    let face = standardFaces.get(pdfName);
    if (face) return face;
    const embedder = PDFLib.StandardFontEmbedder.for(pdfName);
    const css = { family: def.css, weight: bold ? '700' : '400', style: italic ? 'italic' : 'normal' };
    const widths = new Map();
    face = {
      key: `std:${pdfName}`,
      kind: 'standard',
      pdfName,
      family,
      bold: !!bold,
      italic: !!italic,
      css,
      ready: true,
      ...browserMetrics(`${css.style} ${css.weight} {size} ${css.family}`),
      has: (cp) => embedder.encoding.canEncodeUnicodeCodePoint(cp),
      widthOf(text) {
        let w = widths.get(text);
        if (w === undefined) {
          w = embedder.widthOfTextAtSize(text, 1);
          if (widths.size > 20000) widths.clear();
          widths.set(text, w);
        }
        return w;
      },
    };
    standardFaces.set(pdfName, face);
    return face;
  }

  function fileFace(entry) {
    let face = fileFaces.get(entry.file);
    if (face) return face;
    const cssName = `blaf-${++faceCounter}`;
    const widths = new Map();
    face = {
      key: `file:${entry.file}`,
      kind: 'file',
      file: entry.file,
      family: entry.family,
      bold: !!entry.bold,
      italic: !!entry.italic,
      // Until the exact file is registered the installed family of the same name stands in.
      css: { family: `${quoteFamily(cssName)}, ${quoteFamily(entry.family)}, Arial, sans-serif`, weight: '400', style: 'normal' },
      cssName,
      ready: false,
      failed: false,
      bytes: null,
      font: null,
      ascent: 0.9,
      descent: 0.22,
      promise: null,
      has(cp) {
        return face.font ? face.font.hasGlyphForCodePoint(cp) : true;
      },
      widthOf(text) {
        let w = widths.get(text);
        if (w !== undefined) return w;
        if (face.font) {
          const { glyphs } = face.font.layout(text);
          let total = 0;
          for (let i = 0; i < glyphs.length; i++) total += glyphs[i].advanceWidth;
          w = total / face.font.unitsPerEm;
        } else {
          // provisional: the browser's idea of the installed font
          measure2d.font = `${entry.italic ? 'italic' : 'normal'} ${entry.bold ? '700' : '400'} 1000px ${quoteFamily(entry.family)}, Arial, sans-serif`;
          w = measure2d.measureText(text).width / 1000;
          return w; // not cached: replaced by exact metrics once the file is loaded
        }
        if (widths.size > 20000) widths.clear();
        widths.set(text, w);
        return w;
      },
    };
    fileFaces.set(entry.file, face);
    return face;
  }

  /** Loads the font file of a face: fontkit metrics + a FontFace so the screen draws exactly this file. */
  function loadFace(face) {
    if (face.kind !== 'file' || face.ready || face.failed) return Promise.resolve(face);
    if (!face.promise) {
      face.promise = (async () => {
        try {
          const bytes = await ctx.bla.fonts.read(face.file);
          const font = fontkit.create(bytes);
          if (!font || typeof font.layout !== 'function') throw new Error('unsupported font format');
          const fontFace = new FontFace(face.cssName, bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
          await fontFace.load();
          document.fonts.add(fontFace);
          face.bytes = bytes;
          face.font = font;
          Object.assign(face, browserMetrics(`normal 400 {size} ${quoteFamily(face.cssName)}`));
          face.ready = true;
        } catch (err) {
          console.warn(`[textlayout] font “${face.family}” tidak dapat dimuat:`, err);
          face.failed = true;
        }
        notify();
        return face;
      })();
    }
    return face.promise;
  }

  const isStandardFamily = (family) => Object.prototype.hasOwnProperty.call(STANDARD, family);

  function winAnsiOnly(face, text) {
    for (const ch of text) {
      if (ch === '\n' || ch === '\r' || ch === '\t') continue;
      if (!face.has(ch.codePointAt(0))) return false;
    }
    return true;
  }

  /**
   * Faces of an object: primary + fallback chain (lazily extended).
   * `pending` = something that would change the result is not loaded yet (font list / font file).
   */
  function facesFor(obj) {
    const family = obj.fontFamily || TEXT_DEFAULTS.fontFamily;
    const bold = !!obj.bold;
    const italic = !!obj.italic;
    const text = String(obj.text ?? '');
    if (isStandardFamily(family)) {
      const std = standardFace(family, bold, italic);
      if (winAnsiOnly(std, text)) return { primary: std, chain: [std], pending: false, standardFallback: std };
    }
    const std = standardFace(isStandardFamily(family) ? family : 'Helvetica', bold, italic);
    if (!fontList) {
      loadList();
      return { primary: std, chain: [std], pending: true, standardFallback: std };
    }
    const wanted = isStandardFamily(family) ? STANDARD[family].system : family;
    const entry = pickEntry(wanted, bold, italic) || pickEntry('Arial', bold, italic) || pickEntry('Segoe UI', bold, italic);
    if (!entry) return { primary: std, chain: [std], pending: false, standardFallback: std };
    const primary = fileFace(entry);
    if (primary.failed) return { primary: std, chain: [std], pending: false, standardFallback: std };
    const chain = [primary];
    let pending = !primary.ready;
    if (!primary.ready) loadFace(primary);
    else {
      // extend with fallbacks only while some character is still uncovered
      const missing = new Set();
      for (const ch of text) {
        if (ch === '\n' || ch === '\r' || ch === '\t' || isSpace(ch)) continue;
        const cp = ch.codePointAt(0);
        if (!primary.has(cp)) missing.add(cp);
      }
      for (const name of FALLBACK_FAMILIES) {
        if (!missing.size) break;
        const fb = pickEntry(name, false, false);
        if (!fb || fb.file === entry.file) continue;
        const face = fileFace(fb);
        if (face.failed) continue;
        if (!face.ready) {
          loadFace(face);
          pending = true;
          break; // decide about further fallbacks once this one is known
        }
        let used = false;
        for (const cp of [...missing]) {
          if (face.has(cp)) {
            missing.delete(cp);
            used = true;
          }
        }
        if (used) chain.push(face);
      }
    }
    return { primary, chain, pending, standardFallback: std };
  }

  // ------------------------------------------------------------------ runs & tokens
  /** Splits one paragraph into runs of one face each: [{ text, face }]. Unknown characters become '?'. */
  function segment(paragraph, faces) {
    const runs = [];
    let current = null;
    for (const raw of paragraph) {
      let ch = raw;
      const cp = ch.codePointAt(0);
      let face = null;
      if (isSpace(ch) && current) face = current.face;
      else {
        face = faces.chain.find((f) => f.has(cp)) || null;
        if (!face) {
          if (cp < 32 || cp === 0x200b || cp === 0xfeff) continue; // control / zero-width: drop
          ch = '?';
          face = faces.primary;
        }
      }
      if (current && current.face === face) current.text += ch;
      else {
        current = { text: ch, face };
        runs.push(current);
      }
    }
    return runs;
  }

  /**
   * Tokens of a paragraph: maximal pieces that stay together on a line. A token is either whitespace
   * (space: true — hangs at a line end) or a word; CJK characters are tokens of their own.
   */
  function tokenize(runs) {
    const tokens = [];
    let token = null;
    const flush = () => {
      if (token) tokens.push(token);
      token = null;
    };
    for (const run of runs) {
      let piece = '';
      let pieceSpace = null;
      const emit = () => {
        if (!piece) return;
        if (!token || token.space !== pieceSpace) {
          flush();
          token = { space: pieceSpace, parts: [], width: 0 };
        }
        const width = run.face.widthOf(piece);
        token.parts.push({ text: piece, face: run.face, width });
        token.width += width;
        piece = '';
      };
      for (const ch of run.text) {
        const space = isSpace(ch);
        if (CJK.test(ch)) {
          emit();
          flush();
          token = { space: false, parts: [{ text: ch, face: run.face, width: run.face.widthOf(ch) }], width: 0 };
          token.width = token.parts[0].width;
          flush();
          pieceSpace = null;
          continue;
        }
        if (pieceSpace !== null && space !== pieceSpace) emit();
        pieceSpace = space;
        piece += ch;
      }
      emit();
    }
    flush();
    return tokens;
  }

  /** Splits a word that is wider than the line into pieces that fit (at least one character each). */
  function breakWord(token, maxWidth) {
    const pieces = [];
    let current = { space: false, parts: [], width: 0 };
    for (const part of token.parts) {
      let text = '';
      let width = 0;
      for (const ch of part.text) {
        const w = part.face.widthOf(text + ch);
        if (current.width + w > maxWidth && (current.parts.length || text)) {
          if (text) current.parts.push({ text, face: part.face, width });
          current.width += width;
          pieces.push(current);
          current = { space: false, parts: [], width: 0 };
          text = ch;
          width = part.face.widthOf(ch);
        } else {
          text += ch;
          width = w;
        }
      }
      if (text) {
        current.parts.push({ text, face: part.face, width });
        current.width += width;
      }
    }
    if (current.parts.length) pieces.push(current);
    return pieces;
  }

  // ------------------------------------------------------------------ layout
  function styleOf(obj) {
    const size = Number(obj.fontSize) > 0 ? Number(obj.fontSize) : TEXT_DEFAULTS.fontSize;
    const lineHeight = Number(obj.lineHeight) > 0 ? Number(obj.lineHeight) : TEXT_DEFAULTS.lineHeight;
    const padding = Number(obj.padding) > 0 ? Number(obj.padding) : 0;
    const align = obj.align === 'center' || obj.align === 'right' ? obj.align : 'left';
    return { size, lineHeight, padding, align, pitch: size * lineHeight };
  }

  /**
   * Lays a text object out.
   * → { lines: [{ index, x, y (baseline), top, width, runs: [{ text, x, width, face, synthBold, synthItalic }] }],
   *     width, height (natural box size incl. padding), size, pitch, provisional }
   * Coordinates are page space (the object's rotation is NOT applied — it turns the whole box around its centre).
   */
  function layout(obj) {
    const style = styleOf(obj);
    const faces = facesFor(obj);
    const text = String(obj.text ?? '').replace(/\r\n?/g, '\n').replace(/\t/g, '    ');
    const boxWidth = Number(obj.w) > 0 ? Number(obj.w) : 0;
    const wrapWidth = obj.autoWidth || !boxWidth ? Infinity : Math.max(1, boxWidth - 2 * style.padding);
    const em = (v) => v * style.size;
    const rows = []; // [{ tokens }]

    for (const paragraph of text.split('\n')) {
      const tokens = tokenize(segment(paragraph, faces));
      let row = [];
      let width = 0; // width of the row including spaces before the next word
      let hasWord = false;
      const pushRow = () => {
        rows.push(row);
        row = [];
        width = 0;
        hasWord = false;
      };
      for (const token of tokens) {
        if (token.space) {
          row.push(token);
          width += em(token.width);
          continue;
        }
        const w = em(token.width);
        if (hasWord && width + w > wrapWidth + 0.01) pushRow();
        if (w > wrapWidth + 0.01 && !hasWord) {
          // a single word wider than the box: break it (the first piece shares the row with leading spaces)
          const pieces = breakWord(token, Math.max(1, wrapWidth) / style.size);
          pieces.forEach((piece, i) => {
            if (i > 0) pushRow();
            row.push(piece);
            width += em(piece.width);
            hasWord = true;
          });
          continue;
        }
        row.push(token);
        width += w;
        hasWord = true;
      }
      rows.push(row);
    }

    const primary = faces.primary;
    const firstBaseline = style.padding + (style.pitch - em(primary.ascent + primary.descent)) / 2 + em(primary.ascent);
    const lines = [];
    let natural = 0;
    rows.forEach((row, index) => {
      // visible width: everything up to the last word (trailing spaces hang)
      let last = row.length - 1;
      while (last >= 0 && row[last].space) last -= 1;
      let visible = 0;
      for (let i = 0; i <= last; i++) visible += em(row[i].width);
      natural = Math.max(natural, visible);
      lines.push({ index, row, visible });
    });
    const inner = Number.isFinite(wrapWidth) ? wrapWidth : natural;
    const k = style.align === 'center' ? 0.5 : style.align === 'right' ? 1 : 0;
    const x0 = (Number(obj.x) || 0) + style.padding;
    const y0 = Number(obj.y) || 0;
    const out = lines.map(({ index, row, visible }) => {
      const lineX = x0 + (inner - visible) * k;
      const runs = [];
      let x = lineX;
      let run = null;
      for (const token of row) {
        for (const part of token.parts) {
          const w = em(part.width);
          if (run && run.face === part.face) {
            run.text += part.text;
            run.width += w;
          } else {
            run = { text: part.text, x, width: w, face: part.face, synthBold: !!obj.bold && !part.face.bold, synthItalic: !!obj.italic && !part.face.italic };
            runs.push(run);
          }
          x += w;
        }
      }
      return { index, x: lineX, y: y0 + firstBaseline + index * style.pitch, top: y0 + style.padding + index * style.pitch, width: visible, runs };
    });
    return {
      lines: out,
      width: natural + 2 * style.padding,
      height: Math.max(1, out.length) * style.pitch + 2 * style.padding,
      size: style.size,
      pitch: style.pitch,
      padding: style.padding,
      align: style.align,
      provisional: faces.pending,
      primary,
    };
  }

  /** Natural size of the box: { w, h }. For wrapped text `w` stays the object's width. */
  function measure(obj) {
    const result = layout(obj);
    const w = obj.autoWidth || !(Number(obj.w) > 0) ? Math.max(result.width, result.size * 0.5) : Number(obj.w);
    return { w, h: result.height, provisional: result.provisional };
  }

  /** Loads the font list and every font file the given text object(s) need. Resolves when layouts are exact. */
  async function ensureFonts(objs) {
    const list = (Array.isArray(objs) ? objs : [objs]).filter((o) => o && o.type === 'text');
    if (!list.length) return;
    for (let round = 0; round < 24; round++) {
      let pending = false;
      const waits = [];
      for (const obj of list) {
        const faces = facesFor(obj);
        if (!faces.pending) continue;
        pending = true;
        if (!fontList) waits.push(loadList());
        for (const face of fileFaces.values()) if (face.promise && !face.ready && !face.failed) waits.push(face.promise);
      }
      if (!pending || !waits.length) return;
      await Promise.all(waits);
    }
  }

  async function fit(obj) {
    await ensureFonts(obj);
    const { w, h } = measure(obj);
    return { w, h };
  }

  /** CSS font of the object's primary face (for the in-place editor). */
  function cssFont(obj) {
    const { primary } = facesFor(obj);
    return { family: primary.css.family, weight: primary.css.weight, style: primary.css.style, synthBold: !!obj.bold && !primary.bold, synthItalic: !!obj.italic && !primary.italic };
  }

  /** Families for a font picker: the three PDF standard families first, then installed fonts. */
  async function families() {
    await loadList();
    const seen = new Set();
    const out = Object.keys(STANDARD).map((family) => ({ family, standard: true }));
    for (const entry of fontList) {
      const key = String(entry.family || '').toLowerCase();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      out.push({ family: entry.family, standard: false });
    }
    return out;
  }

  return {
    init() {
      // Warm the font list in the background; nothing waits for it at start-up.
      loadList();
    },
    get ready() {
      return loadList().then(() => undefined);
    },
    DEFAULTS: TEXT_DEFAULTS,
    STANDARD_FAMILIES: Object.keys(STANDARD),
    SYNTH_BOLD_STROKE,
    SYNTH_ITALIC_SKEW,
    layout,
    measure,
    fit,
    ensureFonts,
    cssFont,
    families,
    isStandardFamily,
  };
}
