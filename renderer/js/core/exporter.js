// ctx.exporter — bakes a DocModel into a PDF (ARCHITECTURE.md §4.9, real API in §8 "F3").
//
//   exporter.exportPdf(doc, { pageIds?, flattenForms?, encrypt?, meta?, onProgress? }) → Promise<Uint8Array>
//   exporter.exportPages(doc, pageIds, opts?)                                          → Promise<Uint8Array>
//   exporter.imagesToPdf([{ bytes, mime, name? }], { pageSize?, orientation?, margin?, fit? }) → Promise<Uint8Array>
//   exporter.pageToPdfMatrix(doc, page) → Promise<matrix>      page space → PDF user space of a page
//
// How a document is written:
//   1. Form values typed by the user live in pdf.js (annotationStorage) → `source.pdf.saveDocument()` gives the
//      source bytes with those values.
//   2. The primary source is edited IN PLACE with pdf-lib (keeps AcroForm, bookmarks, links, metadata); pages of
//      other sources are copied in; blank pages are created. The page tree is rebuilt flat in the final order.
//      A page used more than once becomes a separate page object that shares content streams and resources.
//      Pages that are gone are deleted together with their form widgets, and everything that is no longer
//      reachable is dropped (so removed pages do not linger in the file).
//   3. Final /Rotate = built-in rotation + PageModel.rotation; PageModel.crop → /CropBox.
//   4. Objects are drawn from their display list (core/objects.js) into ONE content stream per page, inside
//      `q <page→PDF matrix> cm … Q`, i.e. in page space. That matrix is the inverse of the pdf.js viewport
//      transform, so pages with /Rotate, offset boxes or /UserUnit need no special cases.
//   5. A source opened with a password is written WITHOUT encryption unless `encrypt` is given.

import { PDFLib, fontkit } from './pdflib.js';
import { invert, rectToPdf, blankPageToPdfMatrix, transformRect, normalizeRotation } from './geometry.js';
import { displayList, parseColor, objectBox } from './objects.js';
import { SYNTH_BOLD_STROKE, SYNTH_ITALIC_SKEW } from './textlayout.js';

const {
  PDFDocument, PDFName, PDFDict, PDFArray, PDFRef, PDFStream, PDFNumber, PDFHexString, PDFString, PDFPageLeaf, PDFPageTree,
  pushGraphicsState, popGraphicsState, concatTransformationMatrix, moveTo, lineTo, appendBezierCurve, closePath,
  stroke, fill, fillAndStroke, setLineWidth, setLineCap, setLineJoin, setDashPattern, setGraphicsState,
  setFillingRgbColor, setStrokingRgbColor, beginText, endText, setFontAndSize, setTextMatrix, showText,
  setTextRenderingMode, drawObject, degrees,
} = PDFLib;

const N = (name) => PDFName.of(name);
const PRODUCER = 'BLA PDF';
const PAGE_SIZES = { A4: [595.28, 841.89], Letter: [612, 792], A3: [841.89, 1190.55], A5: [419.53, 595.28], Legal: [612, 1008] };
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * @cantoo/pdf-lib 2.11 calls `subset.encode()` whenever that method exists, but the subsetter of
 * @pdf-lib/fontkit 1.x needs a stream there (it offers `encodeStream()` instead) → font subsetting crashed.
 * Prefer encodeStream() when the registered fontkit has it. See app/vendor/VENDOR.md.
 */
function installSubsetShim() {
  const proto = PDFLib.CustomFontSubsetEmbedder && PDFLib.CustomFontSubsetEmbedder.prototype;
  if (!proto || proto.__blaPatched) return;
  const original = proto.serializeFont;
  proto.serializeFont = function serializeFont() {
    const subset = this.subset;
    if (!subset || typeof subset.encodeStream !== 'function') return original.call(this);
    return new Promise((resolve, reject) => {
      const parts = [];
      subset
        .encodeStream()
        .on('data', (bytes) => parts.push(bytes))
        .on('end', () => resolve(PDFLib.mergeUint8Arrays(parts)))
        .on('error', reject);
    });
  };
  proto.__blaPatched = true;
}

function exportError(message, cause) {
  const err = new Error(message);
  if (cause) err.cause = cause;
  err.blaExport = true;
  return err;
}

export function createExporter(ctx) {
  installSubsetShim();

  // ------------------------------------------------------------------ sources
  /** Bytes of a source including the form values the user typed. */
  async function sourceBytes(source) {
    let storage = null;
    try {
      storage = source.pdf.annotationStorage;
    } catch {
      storage = null;
    }
    if (!storage || !(storage.size > 0)) return source.bytes;
    try {
      const saved = await source.pdf.saveDocument();
      if (saved instanceof Uint8Array && saved.length) return saved;
    } catch (err) {
      throw exportError(`Form data in “${source.name}” could not be saved. ${ctx.util.errorMessage(err)}`, err);
    }
    return source.bytes;
  }

  async function loadPdfLib(source) {
    const bytes = await sourceBytes(source);
    try {
      return await PDFDocument.load(bytes, {
        password: source.password || undefined,
        updateMetadata: false,
        throwOnInvalidObject: false,
      });
    } catch (err) {
      const name = String((err && err.name) || '');
      const text = String((err && err.message) || err);
      if (/Encrypted/i.test(name) || /encrypted|password/i.test(text)) {
        // Files that only restrict permissions (owner password, EMPTY user password) open without any prompt in
        // pdf.js; pdf-lib needs that empty password spelled out.
        if (!source.password) {
          try {
            return await PDFDocument.load(bytes, { password: '', updateMetadata: false, throwOnInvalidObject: false });
          } catch {
            /* fall through to the message below */
          }
        }
        throw exportError(`“${source.name}” is password protected and cannot be opened for saving. Reopen the file with the correct password, then try again.`, err);
      }
      throw exportError(`The structure of “${source.name}” could not be processed for saving (the file may be corrupt or use unsupported PDF features). Details: ${text}`, err);
    }
  }

  /** Page leaves of a pdf-lib document in page order: [{ leaf, ref }]. */
  function collectLeaves(pdfDoc) {
    const leaves = [];
    pdfDoc.catalog.Pages().traverse((node, ref) => {
      if (node instanceof PDFPageLeaf) leaves.push({ leaf: node, ref });
    });
    return leaves;
  }

  /** Copies attributes a page inherits from its ancestors into the page itself (before it gets a new parent). */
  function materializeInherited(leaf) {
    for (const key of ['Resources', 'MediaBox', 'CropBox', 'Rotate']) {
      const name = N(key);
      if (leaf.has(name)) continue;
      const value = leaf.getInheritableAttribute(name);
      if (value) leaf.set(name, value);
    }
  }

  const refsOf = (array) => (array instanceof PDFArray ? array.asArray() : []);

  function removeFromArray(array, object) {
    if (!(array instanceof PDFArray)) return false;
    for (let i = array.size() - 1; i >= 0; i--) {
      if (array.get(i) === object) {
        array.remove(i);
        return true;
      }
    }
    return false;
  }

  const subtypeOf = (dict) => {
    const s = dict instanceof PDFDict ? dict.get(N('Subtype')) : null;
    return s instanceof PDFName ? s.decodeText() : '';
  };

  // ------------------------------------------------------------------ forms of removed / duplicated pages
  /** Detaches the form widgets of a page that is being removed, deleting fields that end up without widgets. */
  function pruneWidgets(pdfDoc, leaf) {
    const context = pdfDoc.context;
    const acroForm = context.lookupMaybe(pdfDoc.catalog.get(N('AcroForm')), PDFDict);
    if (!acroForm) return;
    const fields = context.lookupMaybe(acroForm.get(N('Fields')), PDFArray);
    const dropField = (ref, depth = 0) => {
      const dict = context.lookupMaybe(ref, PDFDict);
      const parentRef = dict ? dict.get(N('Parent')) : null;
      const parent = parentRef ? context.lookupMaybe(parentRef, PDFDict) : null;
      if (parent && depth < 32) {
        const kids = context.lookupMaybe(parent.get(N('Kids')), PDFArray);
        removeFromArray(kids, ref);
        if (kids && kids.size() === 0) dropField(parentRef, depth + 1);
      } else if (fields) {
        removeFromArray(fields, ref);
      }
      const order = context.lookupMaybe(acroForm.get(N('CO')), PDFArray);
      removeFromArray(order, ref);
    };
    for (const ref of refsOf(context.lookupMaybe(leaf.get(N('Annots')), PDFArray))) {
      const dict = context.lookupMaybe(ref, PDFDict);
      if (!dict || subtypeOf(dict) !== 'Widget' || !(ref instanceof PDFRef)) continue;
      dropField(ref);
    }
  }

  /** [x1, y1, x2, y2] of a PDF rectangle array, normalised; null when malformed. */
  function rectOf(context, value) {
    const array = context.lookupMaybe(value, PDFArray);
    if (!array || array.size() < 4) return null;
    const v = [];
    for (let i = 0; i < 4; i++) {
      const n = context.lookup(array.get(i));
      if (!(n instanceof PDFNumber)) return null;
      v.push(n.asNumber());
    }
    return [Math.min(v[0], v[2]), Math.min(v[1], v[3]), Math.max(v[0], v[2]), Math.max(v[1], v[3])];
  }

  /** Operators that paint the normal appearance of a widget onto its page (a duplicate page shows fields as a picture). */
  function widgetAppearanceOps(pdfPage, widget) {
    const context = pdfPage.doc.context;
    const flags = context.lookupMaybe(widget.get(N('F')), PDFNumber);
    if (flags && (flags.asNumber() & (2 | 32))) return []; // hidden / no view
    const rect = rectOf(context, widget.get(N('Rect')));
    const ap = context.lookupMaybe(widget.get(N('AP')), PDFDict);
    if (!rect || !ap) return [];
    let normal = ap.get(N('N'));
    let resolved = context.lookup(normal);
    if (resolved instanceof PDFDict && !(resolved instanceof PDFStream)) {
      const state = widget.get(N('AS'));
      if (!(state instanceof PDFName)) return [];
      normal = resolved.get(state);
      resolved = context.lookup(normal);
    }
    if (!(normal instanceof PDFRef) || !(resolved instanceof PDFStream)) return [];
    const bbox = rectOf(context, resolved.dict.get(N('BBox'))) || [0, 0, rect[2] - rect[0], rect[3] - rect[1]];
    const matrixArray = context.lookupMaybe(resolved.dict.get(N('Matrix')), PDFArray);
    let matrix = [1, 0, 0, 1, 0, 0];
    if (matrixArray && matrixArray.size() === 6) {
      const values = matrixArray.asArray().map((v) => context.lookup(v));
      if (values.every((v) => v instanceof PDFNumber)) matrix = values.map((v) => v.asNumber());
    }
    const tb = transformRect(matrix, { x: bbox[0], y: bbox[1], w: bbox[2] - bbox[0], h: bbox[3] - bbox[1] });
    if (!(tb.w > 0) || !(tb.h > 0)) return [];
    const sx = (rect[2] - rect[0]) / tb.w;
    const sy = (rect[3] - rect[1]) / tb.h;
    const name = pdfPage.node.newXObject('BlaField', normal);
    return [pushGraphicsState(), concatTransformationMatrix(sx, 0, 0, sy, rect[0] - tb.x * sx, rect[1] - tb.y * sy), drawObject(name), popGraphicsState()];
  }

  /**
   * A second page object for a page that is used more than once. Content streams and resources are shared (no
   * growth in file size); the dictionaries pdf-lib edits per page are copied. Form widgets cannot belong to two
   * pages, so the duplicate gets their current appearance drawn as page content instead.
   */
  function duplicateLeaf(context, origin) {
    const src = origin.leaf;
    const map = new Map();
    for (const [key, value] of src.entries()) map.set(key, value);
    map.delete(N('StructParents'));
    map.delete(N('B'));

    const contents = context.lookup(src.get(N('Contents')));
    if (contents instanceof PDFArray) map.set(N('Contents'), context.obj(contents.asArray().slice()));

    const resources = context.lookupMaybe(src.get(N('Resources')), PDFDict);
    if (resources) {
      const copy = context.obj({});
      for (const [key, value] of resources.entries()) {
        const inner = context.lookup(value);
        if (['Font', 'XObject', 'ExtGState'].includes(key.decodeText()) && inner instanceof PDFDict && !(inner instanceof PDFStream)) {
          const innerCopy = context.obj({});
          for (const [k, v] of inner.entries()) innerCopy.set(k, v);
          copy.set(key, innerCopy);
        } else {
          copy.set(key, value);
        }
      }
      map.set(N('Resources'), copy);
    }

    const widgets = [];
    const annots = [];
    for (const ref of refsOf(context.lookupMaybe(src.get(N('Annots')), PDFArray))) {
      const dict = context.lookupMaybe(ref, PDFDict);
      if (!dict) continue;
      if (subtypeOf(dict) === 'Widget') widgets.push(dict);
      else annots.push(dict);
    }
    map.delete(N('Annots'));
    const leaf = PDFPageLeaf.fromMapWithContext(map, context);
    const ref = context.register(leaf);
    if (annots.length) {
      const list = context.obj([]);
      for (const dict of annots) {
        const clone = PDFDict.fromMapWithContext(new Map(dict.entries()), context);
        clone.set(N('P'), ref);
        clone.delete(N('Popup'));
        list.push(context.register(clone));
      }
      leaf.set(N('Annots'), list);
    }
    return { leaf, ref, widgets };
  }

  /** Makes a foreign document safe to copy pages from: static form appearance, no links that drag other pages along. */
  function prepareForeign(srcDoc, leaves) {
    if (srcDoc.catalog.has(N('AcroForm'))) {
      try {
        srcDoc.getForm().flatten();
      } catch (err) {
        console.warn('[exporter] form on inserted page could not be flattened:', err);
      }
    }
    const context = srcDoc.context;
    for (const { leaf } of leaves) {
      const annots = context.lookupMaybe(leaf.get(N('Annots')), PDFArray);
      if (!annots) continue;
      for (let i = annots.size() - 1; i >= 0; i--) {
        const dict = context.lookupMaybe(annots.get(i), PDFDict);
        if (!dict) continue;
        const type = subtypeOf(dict);
        if (type === 'Widget') {
          annots.remove(i); // orphan widget (its field was not flattened): cannot work in the target document
          continue;
        }
        if (type !== 'Link') continue;
        const action = context.lookupMaybe(dict.get(N('A')), PDFDict);
        const actionType = action && action.get(N('S')) instanceof PDFName ? action.get(N('S')).decodeText() : '';
        if (dict.has(N('Dest')) || actionType === 'GoTo') annots.remove(i);
      }
    }
  }

  /** Removes bookmarks' / links' targets that point at deleted pages, so nothing references a missing page. */
  function neutralizeDestinations(pdfDoc, removed, keptLeaves) {
    if (!removed.size) return;
    const context = pdfDoc.context;
    const targetsRemoved = (dict) => {
      const dest = context.lookup(dict.get(N('Dest')));
      if (dest instanceof PDFArray && dest.size() && removed.has(dest.get(0))) return 'Dest';
      const action = context.lookupMaybe(dict.get(N('A')), PDFDict);
      if (action) {
        const d = context.lookup(action.get(N('D')));
        if (d instanceof PDFArray && d.size() && removed.has(d.get(0))) return 'A';
      }
      return null;
    };
    // bookmarks: the entry stays (like Acrobat) but no longer jumps anywhere
    const outlines = context.lookupMaybe(pdfDoc.catalog.get(N('Outlines')), PDFDict);
    const seen = new Set();
    const walk = (ref) => {
      let current = ref;
      while (current instanceof PDFRef && !seen.has(current)) {
        seen.add(current);
        const item = context.lookupMaybe(current, PDFDict);
        if (!item) return;
        const key = targetsRemoved(item);
        if (key) item.delete(N(key));
        walk(item.get(N('First')));
        current = item.get(N('Next'));
      }
    };
    if (outlines) walk(outlines.get(N('First')));
    // links on the remaining pages
    for (const { leaf } of keptLeaves) {
      const annots = context.lookupMaybe(leaf.get(N('Annots')), PDFArray);
      if (!annots) continue;
      for (let i = annots.size() - 1; i >= 0; i--) {
        const dict = context.lookupMaybe(annots.get(i), PDFDict);
        if (dict && subtypeOf(dict) === 'Link' && targetsRemoved(dict)) annots.remove(i);
      }
    }
    const open = context.lookup(pdfDoc.catalog.get(N('OpenAction')));
    if (open instanceof PDFArray && open.size() && removed.has(open.get(0))) pdfDoc.catalog.delete(N('OpenAction'));
  }

  /** Deletes every indirect object that cannot be reached from the trailer (removed pages, stale xref streams…). */
  function collectGarbage(pdfDoc) {
    const context = pdfDoc.context;
    const live = new Set();
    const stack = [];
    for (const key of ['Root', 'Info', 'Encrypt', 'ID']) {
      if (context.trailerInfo[key]) stack.push(context.trailerInfo[key]);
    }
    while (stack.length) {
      const item = stack.pop();
      if (item instanceof PDFRef) {
        if (live.has(item)) continue;
        live.add(item);
        const target = context.lookup(item);
        if (target) stack.push(target);
      } else if (item instanceof PDFStream) {
        stack.push(item.dict);
      } else if (item instanceof PDFDict) {
        for (const value of item.values()) stack.push(value);
      } else if (item instanceof PDFArray) {
        for (const value of item.asArray()) stack.push(value);
      }
    }
    let removed = 0;
    for (const [ref] of context.enumerateIndirectObjects()) {
      if (!live.has(ref)) {
        context.delete(ref);
        removed += 1;
      }
    }
    return removed;
  }

  // ------------------------------------------------------------------ drawing objects
  function pathOps(d) {
    const ops = [];
    for (const c of d) {
      if (c[0] === 'M') ops.push(moveTo(c[1], c[2]));
      else if (c[0] === 'L') ops.push(lineTo(c[1], c[2]));
      else if (c[0] === 'C') ops.push(appendBezierCurve(c[1], c[2], c[3], c[4], c[5], c[6]));
      else if (c[0] === 'Z') ops.push(closePath());
    }
    return ops;
  }

  function pathItemOps(item) {
    const ops = [];
    const hasStroke = !!item.stroke && item.width > 0;
    if (!item.fill && !hasStroke) return ops;
    if (item.fill) ops.push(setFillingRgbColor(...parseColor(item.fill)));
    if (hasStroke) {
      ops.push(setStrokingRgbColor(...parseColor(item.stroke)), setLineWidth(item.width), setLineCap(item.cap === 'round' ? 1 : 0), setLineJoin(item.join === 'round' ? 1 : 0));
      ops.push(setDashPattern(item.dash || [], 0));
    }
    ops.push(...pathOps(item.d));
    ops.push(item.fill && hasStroke ? fillAndStroke() : item.fill ? fill() : stroke());
    return ops;
  }

  /** Per-page resource names (one name per font / image / graphics state, however often it is used). */
  function pageResources(pdfPage) {
    const fonts = new Map();
    const images = new Map();
    const states = new Map();
    return {
      font(font) {
        if (!fonts.has(font)) fonts.set(font, pdfPage.node.newFontDictionary('BlaF', font.ref));
        return fonts.get(font);
      },
      image(image) {
        if (!images.has(image)) images.set(image, pdfPage.node.newXObject('BlaIm', image.ref));
        return images.get(image);
      },
      state(opacity, blend) {
        const key = `${opacity}|${blend || ''}`;
        if (!states.has(key)) {
          const dict = { Type: 'ExtGState', ca: opacity, CA: opacity };
          if (blend === 'multiply') dict.BM = 'Multiply';
          states.set(key, pdfPage.node.newExtGState('BlaGS', pdfPage.doc.context.obj(dict)));
        }
        return states.get(key);
      },
    };
  }

  function encodeRun(font, text) {
    try {
      return font.encodeText(text);
    } catch {
      // a character slipped through that this font cannot encode → keep the rest readable
      let safe = '';
      for (const ch of text) {
        try {
          font.encodeText(ch);
          safe += ch;
        } catch {
          safe += '?';
        }
      }
      return font.encodeText(safe);
    }
  }

  function textItemOps(item, res, env) {
    const font = env.fonts.get(item.face.key);
    if (!font) return [];
    const color = parseColor(item.color);
    const ops = [beginText(), setFillingRgbColor(...color)];
    if (item.synthBold) ops.push(setStrokingRgbColor(...color), setLineWidth(item.size * SYNTH_BOLD_STROKE), setTextRenderingMode(2));
    else ops.push(setTextRenderingMode(0));
    ops.push(setFontAndSize(res.font(font), item.size));
    // page space is y-down: flip the text back upright (and lean it for synthetic italics)
    ops.push(setTextMatrix(1, 0, item.synthItalic ? SYNTH_ITALIC_SKEW : 0, -1, item.x, item.y));
    ops.push(showText(encodeRun(font, item.text)), endText());
    return ops;
  }

  function imageItemOps(item, res, env) {
    const image = env.images.get(item.assetId);
    if (!image || !(item.w > 0) || !(item.h > 0)) return [];
    // unit square (y up) → rect (y down)
    return [pushGraphicsState(), concatTransformationMatrix(item.w, 0, 0, -item.h, item.x, item.y + item.h), drawObject(res.image(image)), popGraphicsState()];
  }

  function listOps(list, res, env) {
    const body = [];
    for (const item of list.items) {
      if (item.t === 'path') body.push(...pathItemOps(item));
      else if (item.t === 'text') body.push(...textItemOps(item, res, env));
      else if (item.t === 'image') body.push(...imageItemOps(item, res, env));
    }
    if (!body.length) return [];
    const ops = [pushGraphicsState()];
    if (list.matrix) ops.push(concatTransformationMatrix(...list.matrix));
    if (list.opacity < 1 || list.blend) ops.push(setGraphicsState(res.state(list.opacity, list.blend)));
    ops.push(...body, popGraphicsState());
    return ops;
  }

  function pdfDate(date) {
    const p = (n, l = 2) => String(n).padStart(l, '0');
    return `D:${date.getUTCFullYear()}${p(date.getUTCMonth() + 1)}${p(date.getUTCDate())}${p(date.getUTCHours())}${p(date.getUTCMinutes())}${p(date.getUTCSeconds())}Z`;
  }

  /** A sticky note becomes a real /Text annotation (its text is in /Contents) with the icon as appearance stream. */
  function addNote(pdfPage, obj, matrix, env) {
    const context = pdfPage.doc.context;
    const list = displayList(obj, env);
    const rect = rectToPdf(matrix, objectBox(obj));
    const ops = [pushGraphicsState(), concatTransformationMatrix(...matrix)];
    for (const item of list.items) if (item.t === 'path') ops.push(...pathItemOps(item));
    ops.push(popGraphicsState());
    const appearance = context.register(context.formXObject(ops, { BBox: rect, Matrix: [1, 0, 0, 1, 0, 0] }));
    const dict = context.obj({
      Type: 'Annot',
      Subtype: 'Text',
      Rect: rect,
      Name: 'Comment',
      C: parseColor(obj.color || '#ffd54a'),
      F: 4, // print
      Open: false,
      AP: { N: appearance },
      P: pdfPage.ref,
    });
    dict.set(N('Contents'), PDFHexString.fromText(String(obj.text || '')));
    dict.set(N('M'), PDFString.of(pdfDate(new Date())));
    if (env.author) dict.set(N('T'), PDFHexString.fromText(env.author));
    if (list.opacity < 1) dict.set(N('CA'), PDFNumber.of(list.opacity));
    pdfPage.node.addAnnot(context.register(dict));
  }

  function drawObjects(pdfPage, objects, matrix, env) {
    const res = pageResources(pdfPage);
    const ops = [];
    for (const obj of objects) {
      if (obj.type === 'redact') continue; // unapplied redaction marks are never written (features/tools/redact.js applies them)
      if (obj.type === 'note') {
        addNote(pdfPage, obj, matrix, env);
        continue;
      }
      ops.push(...listOps(displayList(obj, env), res, env));
    }
    if (ops.length) pdfPage.pushOperators(pushGraphicsState(), concatTransformationMatrix(...matrix), ...ops, popGraphicsState());
  }

  // ------------------------------------------------------------------ fonts & images used by objects
  async function embedFonts(pdfDoc, pages, env, subset) {
    const texts = [];
    for (const page of pages) for (const obj of page.objects) if (obj.type === 'text') texts.push(obj);
    if (!texts.length) return;
    await ctx.textlayout.ensureFonts(texts);
    const faces = new Map();
    for (const obj of texts) {
      for (const line of ctx.textlayout.layout(obj).lines) for (const run of line.runs) faces.set(run.face.key, run.face);
    }
    let registered = false;
    for (const face of faces.values()) {
      if (face.kind === 'standard') {
        env.fonts.set(face.key, await pdfDoc.embedFont(face.pdfName));
        continue;
      }
      if (!face.bytes) continue; // font file could not be loaded: its runs are skipped (layout already fell back)
      if (!registered) {
        if (!fontkit) throw exportError('The font component (fontkit) is not loaded, so text using system fonts cannot be saved.');
        pdfDoc.registerFontkit(fontkit);
        registered = true;
      }
      env.fonts.set(face.key, await pdfDoc.embedFont(face.bytes, { subset }));
      env.customFonts += 1;
    }
  }

  async function embedImages(pdfDoc, doc, pages, env) {
    const ids = new Set();
    for (const page of pages) for (const obj of page.objects) if (obj.type === 'image' && obj.assetId) ids.add(obj.assetId);
    for (const id of ids) {
      const asset = doc.assets.get(id);
      if (!asset) {
        console.warn('[exporter] aset gambar tidak ditemukan:', id);
        continue;
      }
      try {
        env.images.set(id, asset.mime === 'image/png' ? await pdfDoc.embedPng(asset.bytes) : await pdfDoc.embedJpg(asset.bytes));
      } catch (err) {
        throw exportError(`One of the added images could not be embedded in the PDF (unreadable ${asset.mime === 'image/png' ? 'PNG' : 'JPEG'}). Remove that image and try again.`, err);
      }
    }
  }

  // ------------------------------------------------------------------ the export itself
  function resolvePages(doc, pageIds) {
    if (pageIds === undefined || pageIds === null) return [...doc.pages];
    const ids = Array.isArray(pageIds) ? pageIds : [pageIds];
    const pages = [];
    for (const id of ids) {
      const page = doc.pageById(id);
      if (!page) throw exportError('One of the requested pages no longer exists in this document.');
      pages.push(page);
    }
    return pages;
  }

  /** Page space → PDF user space of a page (inverse of the pdf.js viewport transform). */
  async function pageToPdfMatrix(doc, page) {
    const source = doc.sourceOf(page);
    if (!source) return blankPageToPdfMatrix(page.height);
    const pdfPage = await source.getPage(page.sourceIndex);
    return invert(pdfPage.getViewport({ scale: 1 }).transform);
  }

  async function build(doc, pages, opts, report, subset) {
    // ---- 1. documents ------------------------------------------------------------------------------------
    report(0.02, 'Preparing document…');
    const usedSources = new Map(); // sourceId → Set<index>
    for (const page of pages) {
      if (!page.sourceId) continue;
      if (!doc.sources.has(page.sourceId)) throw exportError('The source of one of the pages is no longer available.');
      if (!usedSources.has(page.sourceId)) usedSources.set(page.sourceId, new Set());
      usedSources.get(page.sourceId).add(page.sourceIndex);
    }
    const baseId = doc.primarySourceId && usedSources.has(doc.primarySourceId) ? doc.primarySourceId : null;
    const pdfDoc = baseId ? await loadPdfLib(doc.sources.get(baseId)) : await PDFDocument.create({ updateMetadata: false });
    const context = pdfDoc.context;
    const origins = new Map(); // `${sourceId}:${index}` → { leaf, ref, used }
    const key = (sourceId, index) => `${sourceId}:${index}`;

    let baseLeaves = [];
    if (baseId) {
      baseLeaves = collectLeaves(pdfDoc);
      baseLeaves.forEach((entry, index) => {
        entry.used = 0;
        origins.set(key(baseId, index), entry);
      });
    }
    await tick();

    let done = 0;
    for (const [sourceId, indexSet] of usedSources) {
      if (sourceId === baseId) continue;
      const source = doc.sources.get(sourceId);
      report(0.05 + 0.2 * (done / Math.max(1, usedSources.size)), `Copying pages from ${source.name}…`);
      const srcDoc = await loadPdfLib(source);
      const srcLeaves = collectLeaves(srcDoc);
      const indices = [...indexSet].sort((a, b) => a - b).filter((i) => i >= 0 && i < srcLeaves.length);
      prepareForeign(srcDoc, indices.map((i) => srcLeaves[i]));
      const copied = await pdfDoc.copyPages(srcDoc, indices);
      indices.forEach((index, n) => origins.set(key(sourceId, index), { leaf: copied[n].node, ref: copied[n].ref, used: 0 }));
      done += 1;
      await tick();
    }

    // ---- 2. final page list ------------------------------------------------------------------------------
    const tree = PDFPageTree.withContext(context);
    const treeRef = context.register(tree);
    const finals = []; // { leaf, ref, widgets? }
    for (const page of pages) {
      if (!page.sourceId) {
        const leaf = PDFPageLeaf.withContextAndParent(context, treeRef);
        leaf.set(N('MediaBox'), context.obj([0, 0, page.width, page.height]));
        finals.push({ leaf, ref: context.register(leaf) });
        continue;
      }
      const origin = origins.get(key(page.sourceId, page.sourceIndex));
      if (!origin) {
        const source = doc.sources.get(page.sourceId);
        throw exportError(`Page ${page.sourceIndex + 1} of “${source.name}” could not be found while saving (that file has an unusual page structure).`);
      }
      if (origin.used === 0) {
        materializeInherited(origin.leaf);
        finals.push({ leaf: origin.leaf, ref: origin.ref });
      } else {
        finals.push(duplicateLeaf(context, origin));
      }
      origin.used += 1;
    }

    const removed = new Set();
    for (const entry of baseLeaves) {
      if (entry.used > 0) continue;
      pruneWidgets(pdfDoc, entry.leaf);
      removed.add(entry.ref);
    }

    const kids = tree.Kids();
    for (const entry of finals) {
      kids.push(entry.ref);
      entry.leaf.setParent(treeRef);
    }
    tree.set(N('Count'), PDFNumber.of(finals.length));
    pdfDoc.catalog.set(N('Pages'), treeRef);
    for (const ref of removed) context.delete(ref);
    neutralizeDestinations(pdfDoc, removed, finals);

    const pdfPages = pdfDoc.getPages();
    if (pdfPages.length !== finals.length || pdfPages.some((p, i) => p.ref !== finals[i].ref)) {
      throw exportError('The resulting page order is inconsistent. The document was not saved.');
    }

    // ---- 3. fonts, images --------------------------------------------------------------------------------
    report(0.3, 'Preparing fonts and images…');
    const env = { textlayout: ctx.textlayout, fonts: new Map(), images: new Map(), customFonts: 0, author: (opts.meta && opts.meta.author) || doc.meta.author || '' };
    await embedFonts(pdfDoc, pages, env, subset);
    await embedImages(pdfDoc, doc, pages, env);

    // ---- 4. per page: rotation, crop, objects ------------------------------------------------------------
    for (let i = 0; i < pages.length; i++) {
      const page = pages[i];
      const pdfPage = pdfPages[i];
      const source = doc.sourceOf(page);
      const builtIn = source ? (source.pageSizes[page.sourceIndex] || {}).rotate || 0 : 0;
      pdfPage.setRotation(degrees(normalizeRotation(builtIn + (page.rotation || 0))));
      const needsMatrix = !!page.crop || page.objects.some((o) => o.type !== 'redact');
      const matrix = needsMatrix ? await pageToPdfMatrix(doc, page) : null;
      if (page.crop) {
        const [x1, y1, x2, y2] = rectToPdf(matrix, page.crop);
        pdfPage.node.set(N('CropBox'), context.obj([x1, y1, x2, y2]));
        for (const box of ['TrimBox', 'ArtBox', 'BleedBox']) pdfPage.node.delete(N(box));
      }
      if (finals[i].widgets && finals[i].widgets.length) {
        const ops = [];
        for (const widget of finals[i].widgets) ops.push(...widgetAppearanceOps(pdfPage, widget));
        if (ops.length) pdfPage.pushOperators(...ops);
      }
      if (page.objects.some((o) => o.type !== 'redact')) drawObjects(pdfPage, page.objects, matrix, env);
      if (i % 8 === 7 || i === pages.length - 1) {
        report(0.35 + 0.4 * ((i + 1) / pages.length), `Writing page ${i + 1} of ${pages.length}…`);
        await tick();
      }
    }

    // ---- 5. metadata, forms ------------------------------------------------------------------------------
    const meta = { ...doc.meta, ...(opts.meta || {}) };
    if (typeof meta.title === 'string') pdfDoc.setTitle(meta.title);
    if (typeof meta.author === 'string') pdfDoc.setAuthor(meta.author);
    if (typeof meta.subject === 'string') pdfDoc.setSubject(meta.subject);
    if (typeof meta.keywords === 'string') pdfDoc.setKeywords([meta.keywords]);
    const now = new Date();
    if (!baseId) {
      pdfDoc.setCreator(PRODUCER);
      pdfDoc.setCreationDate(now);
    }
    pdfDoc.setProducer(PRODUCER);
    pdfDoc.setModificationDate(now);

    if (opts.flattenForms && pdfDoc.catalog.has(N('AcroForm'))) {
      try {
        pdfDoc.getForm().flatten();
      } catch (err) {
        // Field values are still stored (and shown by every viewer); only the "make static" step failed.
        console.warn('[exporter] formulir tidak dapat diratakan:', err);
        if (opts.strictFlatten) throw exportError(`The form could not be flattened. ${ctx.util.errorMessage(err)}`, err);
      }
    }

    // ---- 6. write ----------------------------------------------------------------------------------------
    report(0.8, 'Assembling file…');
    await tick();
    try {
      await pdfDoc.flush();
    } catch (err) {
      const failure = exportError(`Fonts or images could not be embedded in the PDF. ${ctx.util.errorMessage(err)}`, err);
      failure.blaEmbedFailed = env.customFonts > 0 && subset;
      throw failure;
    }
    collectGarbage(pdfDoc);
    if (opts.encrypt) {
      const { userPassword = '', ownerPassword, permissions } = opts.encrypt;
      if (!userPassword && !ownerPassword) throw exportError('The password to protect the document has not been entered.');
      pdfDoc.encrypt({ userPassword, ownerPassword: ownerPassword || userPassword, permissions: permissions || {} });
    }
    report(0.88, 'Writing file…');
    const bytes = await pdfDoc.save({ useObjectStreams: true, updateFieldAppearances: false });
    report(1, 'Done');
    return bytes;
  }

  /**
   * Exports a DocModel.
   *   pageIds       pages to write, in the given order (default: all pages in document order)
   *   flattenForms  turn form fields into static page content
   *   encrypt       { userPassword, ownerPassword?, permissions? } (pdf-lib permission names)
   *   meta          overrides doc.meta { title, author, subject, keywords }
   *   onProgress    (fraction 0…1, text)
   */
  async function exportPdf(doc, opts = {}) {
    if (!doc || !doc.isDocModel) throw exportError('There is no document to save.');
    if (doc.disposed) throw exportError('This document is already closed.');
    const pages = resolvePages(doc, opts.pageIds);
    if (!pages.length) throw exportError('There are no pages to save.');
    const report = (fraction, text) => {
      if (typeof opts.onProgress !== 'function') return;
      try {
        opts.onProgress(fraction, text);
      } catch (err) {
        console.warn('[exporter] onProgress gagal:', err);
      }
    };
    try {
      try {
        return await build(doc, pages, opts, report, true);
      } catch (err) {
        if (!(err && err.blaEmbedFailed)) throw err;
        // Some font files cannot be subset by fontkit: embed them whole instead (larger file, still correct).
        console.warn('[exporter] subset font gagal, font ditanam utuh:', err.cause || err);
        return await build(doc, pages, opts, report, false);
      }
    } catch (err) {
      if (err && err.blaExport) throw err;
      console.error('[exporter] ekspor gagal:', err);
      throw exportError(`The document could not be assembled into a PDF. Details: ${ctx.util.errorMessage(err)}`, err);
    }
  }

  const exportPages = (doc, pageIds, opts = {}) => exportPdf(doc, { ...opts, pageIds });

  // ------------------------------------------------------------------ images → PDF
  /** PNG / JPEG are embedded as they are; other formats the browser can decode are converted to PNG first. */
  async function normalizeImage(item) {
    const mime = String(item.mime || '').toLowerCase();
    if (mime === 'image/png' || mime === 'image/jpeg' || mime === 'image/jpg') {
      return { bytes: item.bytes, mime: mime === 'image/png' ? 'image/png' : 'image/jpeg' };
    }
    let bitmap;
    try {
      bitmap = await createImageBitmap(new Blob([item.bytes], mime ? { type: mime } : undefined));
    } catch (err) {
      throw exportError(`Image “${item.name || 'unnamed'}” could not be read (unsupported format).`, err);
    }
    const canvas = document.createElement('canvas');
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    canvas.getContext('2d').drawImage(bitmap, 0, 0);
    bitmap.close();
    return { bytes: await ctx.util.canvasToBytes(canvas, 'image/png'), mime: 'image/png' };
  }

  /**
   * One page per image.
   *   pageSize     'auto' (page = image at `dpi`, default 96) | 'A4' | 'Letter' | 'A3' | 'A5' | 'Legal' | { width, height } (pt)
   *   orientation  'auto' (follows the image) | 'portrait' | 'landscape'     (ignored for pageSize 'auto')
   *   margin       pt (default 0 for 'auto', 28 otherwise)
   *   fit          'contain' (default; never enlarges beyond the box) | 'fill' (stretch to the box, keeps ratio, may enlarge)
   */
  async function imagesToPdf(items, opts = {}) {
    const list = (Array.isArray(items) ? items : [items]).filter((it) => it && it.bytes instanceof Uint8Array && it.bytes.length);
    if (!list.length) throw exportError('There are no images to convert to PDF.');
    const pdfDoc = await PDFDocument.create({ updateMetadata: false });
    const pageSize = opts.pageSize || 'auto';
    const auto = pageSize === 'auto';
    const margin = Number.isFinite(Number(opts.margin)) ? Math.max(0, Number(opts.margin)) : auto ? 0 : 28;
    const dpi = Number(opts.dpi) > 0 ? Number(opts.dpi) : 96;
    for (let i = 0; i < list.length; i++) {
      const normal = await normalizeImage(list[i]);
      let image;
      try {
        image = normal.mime === 'image/png' ? await pdfDoc.embedPng(normal.bytes) : await pdfDoc.embedJpg(normal.bytes);
      } catch (err) {
        throw exportError(`Image “${list[i].name || `ke-${i + 1}`}” could not be embedded in the PDF (the file may be corrupt).`, err);
      }
      const iw = (image.width * 72) / dpi;
      const ih = (image.height * 72) / dpi;
      let pw;
      let ph;
      if (auto) {
        pw = iw + 2 * margin;
        ph = ih + 2 * margin;
      } else {
        const base = typeof pageSize === 'string' ? PAGE_SIZES[pageSize] || PAGE_SIZES.A4 : [Number(pageSize.width) || PAGE_SIZES.A4[0], Number(pageSize.height) || PAGE_SIZES.A4[1]];
        const landscape = opts.orientation === 'landscape' || (opts.orientation !== 'portrait' && iw > ih);
        const long = Math.max(base[0], base[1]);
        const short = Math.min(base[0], base[1]);
        pw = landscape ? long : short;
        ph = landscape ? short : long;
      }
      const boxW = Math.max(1, pw - 2 * margin);
      const boxH = Math.max(1, ph - 2 * margin);
      let s = Math.min(boxW / iw, boxH / ih);
      if (opts.fit !== 'fill') s = Math.min(1, s);
      const w = iw * s;
      const h = ih * s;
      const page = pdfDoc.addPage([pw, ph]);
      page.drawImage(image, { x: (pw - w) / 2, y: (ph - h) / 2, width: w, height: h });
      if (typeof opts.onProgress === 'function') opts.onProgress((i + 1) / list.length, `Image ${i + 1} of ${list.length}`);
      await tick();
    }
    pdfDoc.setProducer(PRODUCER);
    pdfDoc.setCreator(PRODUCER);
    const now = new Date();
    pdfDoc.setCreationDate(now);
    pdfDoc.setModificationDate(now);
    return pdfDoc.save({ useObjectStreams: true });
  }

  return { init() {}, exportPdf, exportPages, imagesToPdf, pageToPdfMatrix, pruneWidgets, collectGarbage, PAGE_SIZES };
}
