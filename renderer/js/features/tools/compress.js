// Compress / reduce file size (doc.compress).
//
// Pipeline: exporter.exportPdf(doc) → compressBytes(bytes, opts):
//   * 'light'   re-pack only: unfiltered streams are deflated, page thumbnails / private app data dropped,
//               object streams (the exporter already removed unreachable objects);
//   * 'medium' / 'strong' / 'custom'   additionally every SAFE image XObject is downsampled to the target dpi
//               (computed from the size the image is actually drawn at — content streams are scanned for `cm`/`Do`,
//               form XObjects included) and re-encoded as JPEG. A stream is replaced ONLY when the result is
//               smaller. Soft masks (alpha) are kept: the colour part becomes JPEG, the mask is only downsampled
//               (lossless Flate). Anything not understood is left untouched: CMYK / Indexed / Separation / Lab,
//               stencil & colour-key masks, /Decode arrays, JBIG2, JPX, CCITT, LZW, bit depths ≠ 8, TIFF predictors.
//   * rasterize   every page becomes one JPEG (for scans; text is no longer selectable, forms/links/bookmarks go).
// The result is verified with pdf.js (opens, same page count) before it is offered to the user.

import { PDFLib } from '../../core/pdflib.js';

const { PDFDocument, PDFName, PDFDict, PDFArray, PDFRef, PDFStream, PDFRawStream, PDFNumber, PDFBool, decodePDFRawStream } = PDFLib;
const N = (name) => PDFName.of(name);

export const LEVELS = {
  light: { label: 'Light', dpi: 0, quality: 0, rasterDpi: 200, rasterQuality: 0.8 },
  medium: { label: 'Medium', dpi: 150, quality: 0.75, rasterDpi: 150, rasterQuality: 0.75 },
  strong: { label: 'Strong', dpi: 96, quality: 0.6, rasterDpi: 96, rasterQuality: 0.6 },
};

const MIN_IMAGE_BYTES = 1024; // smaller images are not worth touching
const MAX_DECODE_PIXELS = 80e6;
const WS = new Set([0, 9, 10, 12, 13, 32]);
const DELIM = new Set([40, 41, 60, 62, 91, 93, 123, 125, 47, 37]); // ( ) < > [ ] { } / %

// ------------------------------------------------------------------------------------------------ byte helpers
async function pipe(bytes, transform) {
  const stream = new Blob([bytes]).stream().pipeThrough(transform);
  return new Uint8Array(await new Response(stream).arrayBuffer());
}
const deflate = (bytes) => pipe(bytes, new CompressionStream('deflate'));

/** Reverses the PNG predictors (DecodeParms /Predictor ≥ 10) of an 8-bit image. */
function unpredictPng(data, colors, columns) {
  const rowLen = columns * colors;
  const rows = Math.floor(data.length / (rowLen + 1));
  const out = new Uint8Array(rows * rowLen);
  for (let r = 0; r < rows; r++) {
    const src = r * (rowLen + 1);
    const type = data[src];
    const o = r * rowLen;
    const p = o - rowLen;
    for (let i = 0; i < rowLen; i++) {
      const raw = data[src + 1 + i];
      const a = i >= colors ? out[o + i - colors] : 0;
      const b = r > 0 ? out[p + i] : 0;
      const c = r > 0 && i >= colors ? out[p + i - colors] : 0;
      let v;
      switch (type) {
        case 1:
          v = raw + a;
          break;
        case 2:
          v = raw + b;
          break;
        case 3:
          v = raw + ((a + b) >> 1);
          break;
        case 4: {
          const pa = Math.abs(b - c);
          const pb = Math.abs(a - c);
          const pc = Math.abs(a + b - 2 * c);
          v = raw + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
          break;
        }
        default:
          v = raw;
      }
      out[o + i] = v & 255;
    }
  }
  return out;
}

/** Number of colour components declared by a JPEG's frame header (SOFn), or 0. */
function jpegComponents(bytes) {
  let i = 2;
  while (i + 9 < bytes.length) {
    if (bytes[i] !== 0xff) {
      i += 1;
      continue;
    }
    const marker = bytes[i + 1];
    if (marker === 0xff) {
      i += 1;
      continue;
    }
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return bytes[i + 9];
    if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      i += 2;
      continue;
    }
    i += 2 + ((bytes[i + 2] << 8) | bytes[i + 3]);
  }
  return 0;
}

// m then n (row-vector convention of PDF: point · m · n)
const mul = (m, n) => [
  m[0] * n[0] + m[1] * n[2],
  m[0] * n[1] + m[1] * n[3],
  m[2] * n[0] + m[3] * n[2],
  m[2] * n[1] + m[3] * n[3],
  m[4] * n[0] + m[5] * n[2] + n[4],
  m[4] * n[1] + m[5] * n[3] + n[5],
];
const IDENTITY = [1, 0, 0, 1, 0, 0];

// ------------------------------------------------------------------------------------------------ content scan
/**
 * Finds every `Do` of a content stream with the CTM in effect: [{ name, m }].
 * A deliberately small tokenizer: numbers, names, operators; strings, arrays, dictionaries and inline images
 * are skipped. Only q / Q / cm / Do matter.
 */
function scanDo(bytes) {
  const draws = [];
  const stack = [];
  let ctm = IDENTITY;
  let operands = [];
  const len = bytes.length;
  let i = 0;
  const readToken = () => {
    const start = i;
    while (i < len && !WS.has(bytes[i]) && !DELIM.has(bytes[i])) i += 1;
    let s = '';
    for (let k = start; k < i; k++) s += String.fromCharCode(bytes[k]);
    return s;
  };
  while (i < len) {
    const ch = bytes[i];
    if (WS.has(ch)) {
      i += 1;
    } else if (ch === 37) {
      while (i < len && bytes[i] !== 10 && bytes[i] !== 13) i += 1;
    } else if (ch === 40) {
      let depth = 1;
      i += 1;
      while (i < len && depth > 0) {
        if (bytes[i] === 92) i += 1;
        else if (bytes[i] === 40) depth += 1;
        else if (bytes[i] === 41) depth -= 1;
        i += 1;
      }
      operands.push(null);
    } else if (ch === 60) {
      if (bytes[i + 1] === 60) i += 2;
      else {
        while (i < len && bytes[i] !== 62) i += 1;
        i += 1;
        operands.push(null);
      }
    } else if (ch === 62) {
      i += bytes[i + 1] === 62 ? 2 : 1;
    } else if (ch === 91 || ch === 93 || ch === 123 || ch === 125 || ch === 41) {
      i += 1;
    } else if (ch === 47) {
      i += 1;
      const raw = readToken();
      operands.push({ name: raw.replace(/#([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16))) });
    } else {
      const token = readToken();
      if (!token) {
        i += 1;
        continue;
      }
      const c0 = token.charCodeAt(0);
      if ((c0 >= 48 && c0 <= 57) || c0 === 45 || c0 === 43 || c0 === 46) {
        operands.push(Number(token));
        continue;
      }
      if (token === 'q') stack.push(ctm);
      else if (token === 'Q') ctm = stack.pop() || ctm;
      else if (token === 'cm') {
        const m = operands.slice(-6);
        if (m.length === 6 && m.every((v) => typeof v === 'number' && Number.isFinite(v))) ctm = mul(m, ctm);
      } else if (token === 'Do') {
        const last = operands[operands.length - 1];
        if (last && typeof last.name === 'string') draws.push({ name: last.name, m: ctm });
      } else if (token === 'BI') {
        // inline image: skip to the EI that follows the binary data
        let j = i;
        while (j + 2 < len && !(bytes[j] === 73 && bytes[j + 1] === 68 && (j === 0 || WS.has(bytes[j - 1])) && WS.has(bytes[j + 2]))) j += 1;
        j += 3;
        while (j + 1 < len && !(WS.has(bytes[j - 1]) && bytes[j] === 69 && bytes[j + 1] === 73 && (j + 2 >= len || WS.has(bytes[j + 2])))) j += 1;
        i = Math.min(len, j + 2);
      }
      operands = [];
    }
  }
  return draws;
}

/**
 * Largest size (pt) at which every image XObject is drawn: Map<PDFRef, { w, h }>, plus the largest page dimension
 * (used when an image is never found in a content stream).
 */
function scanUsage(pdfDoc) {
  const context = pdfDoc.context;
  const usage = new Map();
  const formCache = new Map(); // form ref → [{ ref, m }] flattened image draws in form space
  const active = new Set();
  let maxPage = 0;
  let total = 0;

  const streamBytes = (stream) => {
    if (stream instanceof PDFRawStream) return decodePDFRawStream(stream).decode();
    if (stream && typeof stream.getUnencodedContents === 'function') return stream.getUnencodedContents();
    return null;
  };
  const matrixOf = (dict) => {
    const array = context.lookupMaybe(dict.get(N('Matrix')), PDFArray);
    if (!array || array.size() !== 6) return IDENTITY;
    const values = array.asArray().map((v) => context.lookup(v));
    return values.every((v) => v instanceof PDFNumber) ? values.map((v) => v.asNumber()) : IDENTITY;
  };

  /** Image draws of a content stream: [{ ref, m }] with m relative to the stream's own space. */
  function drawsOf(bytes, resources, depth) {
    const out = [];
    if (!bytes || !resources) return out;
    const xobjects = context.lookupMaybe(resources.get(N('XObject')), PDFDict);
    if (!xobjects) return out;
    for (const draw of scanDo(bytes)) {
      if (total > 20000) break;
      const ref = xobjects.get(N(draw.name));
      const target = context.lookup(ref);
      if (!(ref instanceof PDFRef) || !(target instanceof PDFStream)) continue;
      const subtype = target.dict.get(N('Subtype'));
      if (subtype === N('Image')) {
        out.push({ ref, m: draw.m });
        total += 1;
      } else if (subtype === N('Form') && depth < 6 && !active.has(ref)) {
        let inner = formCache.get(ref);
        if (!inner) {
          active.add(ref);
          try {
            const own = context.lookupMaybe(target.dict.get(N('Resources')), PDFDict) || resources;
            inner = drawsOf(streamBytes(target), own, depth + 1);
          } catch {
            inner = [];
          }
          active.delete(ref);
          formCache.set(ref, inner);
        }
        const base = mul(matrixOf(target.dict), draw.m);
        for (const d of inner) out.push({ ref: d.ref, m: mul(d.m, base) });
      }
    }
    return out;
  }

  for (const page of pdfDoc.getPages()) {
    const { width, height } = page.getSize();
    const unit = context.lookupMaybe(page.node.get(N('UserUnit')), PDFNumber);
    const k = unit ? unit.asNumber() || 1 : 1;
    maxPage = Math.max(maxPage, width * k, height * k);
    try {
      const contents = context.lookup(page.node.get(N('Contents')));
      const streams = contents instanceof PDFArray ? contents.asArray().map((v) => context.lookup(v)) : contents ? [contents] : [];
      const parts = streams.map(streamBytes).filter(Boolean);
      const size = parts.reduce((sum, p) => sum + p.length + 1, 0);
      const joined = new Uint8Array(size);
      let offset = 0;
      for (const p of parts) {
        joined.set(p, offset);
        offset += p.length;
        joined[offset++] = 10;
      }
      for (const d of drawsOf(joined, page.node.Resources(), 0)) {
        const w = Math.hypot(d.m[0], d.m[1]) * k;
        const h = Math.hypot(d.m[2], d.m[3]) * k;
        const known = usage.get(d.ref);
        if (!known) usage.set(d.ref, { w, h });
        else {
          known.w = Math.max(known.w, w);
          known.h = Math.max(known.h, h);
        }
      }
    } catch (err) {
      console.warn('[tools] page content could not be scanned for image sizes:', err);
    }
  }
  return { usage, maxPage: maxPage || 842 };
}

// ------------------------------------------------------------------------------------------------ images
/** What kind of image a stream is and whether it is safe to rewrite. */
function classifyImage(context, stream) {
  const dict = stream.dict;
  const num = (key) => {
    const v = context.lookup(dict.get(N(key)));
    return v instanceof PDFNumber ? v.asNumber() : undefined;
  };
  const width = num('Width');
  const height = num('Height');
  const info = { width, height, ok: false, reason: '', kind: '', comps: 0, predictor: 1 };
  const skip = (reason) => ({ ...info, reason });
  if (!(width > 0) || !(height > 0)) return skip('unreadable size');
  if (width * height > MAX_DECODE_PIXELS) return skip('too large');
  if (context.lookup(dict.get(N('ImageMask'))) === PDFBool.True) return skip('stencil mask');
  if (dict.has(N('Mask'))) return skip('masker');
  if (dict.has(N('Decode'))) return skip('Decode array');
  if (dict.has(N('Matte'))) return skip('Matte');
  if (num('BitsPerComponent') !== 8) return skip('bit depth');

  let cs = context.lookup(dict.get(N('ColorSpace')));
  let comps = 0;
  if (cs === N('DeviceRGB') || cs === N('CalRGB')) comps = 3;
  else if (cs === N('DeviceGray') || cs === N('CalGray')) comps = 1;
  else if (cs instanceof PDFArray && cs.size() >= 1) {
    const head = context.lookup(cs.get(0));
    if (head === N('ICCBased') && cs.size() >= 2) {
      const profile = context.lookup(cs.get(1));
      const n = profile instanceof PDFStream ? context.lookup(profile.dict.get(N('N'))) : null;
      comps = n instanceof PDFNumber && (n.asNumber() === 3 || n.asNumber() === 1) ? n.asNumber() : 0;
    } else if (head === N('CalRGB')) comps = 3;
    else if (head === N('CalGray')) comps = 1;
  }
  if (!comps) return skip('color space');

  let filter = context.lookup(dict.get(N('Filter')));
  let parms = context.lookup(dict.get(N('DecodeParms')));
  if (filter instanceof PDFArray) {
    if (filter.size() > 1) return skip('chained filters');
    if (parms instanceof PDFArray) parms = parms.size() ? context.lookup(parms.get(0)) : undefined;
    filter = filter.size() ? context.lookup(filter.get(0)) : undefined;
  }
  if (!filter) {
    if (stream.contents.length < width * height * comps) return skip('insufficient data');
    return { ...info, ok: true, kind: 'raw', comps };
  }
  if (filter === N('DCTDecode')) {
    const n = jpegComponents(stream.contents);
    if (n !== 1 && n !== 3) return skip('JPEG not RGB/gray');
    return { ...info, ok: true, kind: 'jpeg', comps };
  }
  if (filter === N('FlateDecode')) {
    let predictor = 1;
    if (parms instanceof PDFDict) {
      const get = (key, fallback) => {
        const v = context.lookup(parms.get(N(key)));
        return v instanceof PDFNumber ? v.asNumber() : fallback;
      };
      predictor = get('Predictor', 1);
      if (predictor !== 1) {
        if (predictor < 10) return skip('TIFF predictor');
        if (get('Colors', 1) !== comps || get('BitsPerComponent', 8) !== 8 || get('Columns', 1) !== width) return skip('predictor parameters');
      }
    }
    return { ...info, ok: true, kind: 'flate', comps, predictor };
  }
  return skip('unsupported filter');
}

/** Decodes a classified image to an ImageBitmap-compatible source at its native size. */
async function decodeImage(stream, info) {
  if (info.kind === 'jpeg') return createImageBitmap(new Blob([stream.contents], { type: 'image/jpeg' }));
  let data = info.kind === 'raw' ? stream.contents : decodePDFRawStream(stream).decode();
  if (info.predictor >= 10) data = unpredictPng(data, info.comps, info.width);
  const pixels = info.width * info.height;
  if (data.length < pixels * info.comps) throw new Error('truncated image data');
  const rgba = new Uint8ClampedArray(pixels * 4);
  if (info.comps === 3) {
    for (let p = 0, s = 0, d = 0; p < pixels; p++, s += 3, d += 4) {
      rgba[d] = data[s];
      rgba[d + 1] = data[s + 1];
      rgba[d + 2] = data[s + 2];
      rgba[d + 3] = 255;
    }
  } else {
    for (let p = 0, d = 0; p < pixels; p++, d += 4) {
      const v = data[p];
      rgba[d] = v;
      rgba[d + 1] = v;
      rgba[d + 2] = v;
      rgba[d + 3] = 255;
    }
  }
  return createImageBitmap(new ImageData(rgba, info.width, info.height));
}

/** Draws `source` (w×h) onto a new canvas of tw×th with high-quality resampling. */
async function resample(source, tw, th) {
  const canvas = document.createElement('canvas');
  canvas.width = tw;
  canvas.height = th;
  const g = canvas.getContext('2d', { willReadFrequently: true });
  g.fillStyle = '#ffffff';
  g.fillRect(0, 0, tw, th);
  if (source.width === tw && source.height === th) {
    g.drawImage(source, 0, 0);
  } else {
    let scaled = null;
    try {
      scaled = await createImageBitmap(source, { resizeWidth: tw, resizeHeight: th, resizeQuality: 'high' });
    } catch {
      scaled = null;
    }
    if (scaled) {
      g.drawImage(scaled, 0, 0);
      scaled.close();
    } else {
      g.imageSmoothingEnabled = true;
      g.imageSmoothingQuality = 'high';
      g.drawImage(source, 0, 0, tw, th);
    }
  }
  return canvas;
}

const canvasBlobBytes = (canvas, mime, quality) =>
  new Promise((resolve, reject) => {
    canvas.toBlob(async (blob) => (blob ? resolve(new Uint8Array(await blob.arrayBuffer())) : reject(new Error('The canvas could not be encoded.'))), mime, quality);
  });

export function createCompress(ctx, common) {
  const { util } = ctx;

  /** Opens PDF bytes with pdf.js just to prove they are a valid document. → page count */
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

  function resolveOptions(opts = {}) {
    const level = opts.level === 'custom' ? 'custom' : LEVELS[opts.level] ? opts.level : 'medium';
    if (level === 'custom') {
      const dpi = util.clamp(Math.round(Number(opts.dpi) || 150), 36, 600);
      const quality = util.clamp((Number(opts.quality) || 75) / 100, 0.1, 0.95);
      return { level, dpi, quality, rasterDpi: dpi, rasterQuality: quality, rasterize: !!opts.rasterize };
    }
    return { level, ...LEVELS[level], rasterize: !!opts.rasterize };
  }

  // ------------------------------------------------------------------ whole pages as images
  async function rasterize(input, o, hooks) {
    const task = ctx.pdfjs.open(input);
    const out = await PDFDocument.create({ updateMetadata: false });
    try {
      const pdf = await task.promise;
      for (let n = 1; n <= pdf.numPages; n++) {
        if (hooks.isCancelled()) throw common.cancelled();
        hooks.onProgress(0.05 + 0.85 * ((n - 1) / pdf.numPages), `Rasterizing page ${n} of ${pdf.numPages}…`);
        const page = await pdf.getPage(n);
        const base = page.getViewport({ scale: 1 });
        let s = o.rasterDpi / 72;
        const maxPixels = 36e6;
        if (base.width * base.height * s * s > maxPixels) s = Math.sqrt(maxPixels / (base.width * base.height));
        const viewport = page.getViewport({ scale: s });
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(viewport.width));
        canvas.height = Math.max(1, Math.round(viewport.height));
        await page.render({ canvas, viewport, background: '#ffffff' }).promise;
        const jpeg = await canvasBlobBytes(canvas, 'image/jpeg', o.rasterQuality);
        canvas.width = 0;
        canvas.height = 0;
        const image = await out.embedJpg(jpeg);
        const target = out.addPage([base.width, base.height]);
        target.drawImage(image, { x: 0, y: 0, width: base.width, height: base.height });
        page.cleanup();
        await common.tick();
      }
      const meta = await pdf.getMetadata().catch(() => null);
      const info = (meta && meta.info) || {};
      if (typeof info.Title === 'string' && info.Title) out.setTitle(info.Title);
      if (typeof info.Author === 'string' && info.Author) out.setAuthor(info.Author);
      if (typeof info.Subject === 'string' && info.Subject) out.setSubject(info.Subject);
      if (typeof info.Keywords === 'string' && info.Keywords) out.setKeywords([info.Keywords]);
      out.setProducer('BLA PDF');
      out.setModificationDate(new Date());
      return { bytes: await out.save({ useObjectStreams: true }), stats: { pages: pdf.numPages, rasterized: true, images: 0, recompressed: 0, skipped: 0 } };
    } finally {
      await task.destroy().catch(() => {});
    }
  }

  // ------------------------------------------------------------------ image XObjects
  async function recompressImages(pdfDoc, o, hooks, stats) {
    const context = pdfDoc.context;
    let scan;
    try {
      scan = scanUsage(pdfDoc);
    } catch (err) {
      console.warn('[tools] image usage scan failed, using page size limit:', err);
      scan = { usage: new Map(), maxPage: 842 };
    }
    const images = [];
    const softMasks = new Map(); // mask ref → parent ref
    for (const [ref, object] of context.enumerateIndirectObjects()) {
      if (!(object instanceof PDFRawStream) || object.dict.get(N('Subtype')) !== N('Image')) continue;
      images.push({ ref, stream: object });
      const mask = object.dict.get(N('SMask'));
      if (mask instanceof PDFRef) softMasks.set(mask, ref);
    }
    // a soft mask is drawn exactly as large as its parent
    for (const [maskRef, parentRef] of softMasks) {
      const parent = scan.usage.get(parentRef);
      if (parent && !scan.usage.has(maskRef)) scan.usage.set(maskRef, { ...parent });
    }
    stats.images = images.length;

    for (let n = 0; n < images.length; n++) {
      if (hooks.isCancelled()) throw common.cancelled();
      const { ref, stream } = images[n];
      hooks.onProgress(0.1 + 0.75 * (n / images.length), `Compressing image ${n + 1} of ${images.length}…`);
      const original = stream.contents;
      if (original.length < MIN_IMAGE_BYTES) {
        stats.skipped += 1;
        continue;
      }
      const info = classifyImage(context, stream);
      const isMask = softMasks.has(ref);
      if (!info.ok || (isMask && info.comps !== 1)) {
        stats.skipped += 1;
        stats.reasons[info.reason || 'masker'] = (stats.reasons[info.reason || 'masker'] || 0) + 1;
        continue;
      }
      const drawn = scan.usage.get(ref) || { w: scan.maxPage, h: scan.maxPage };
      const wantW = (drawn.w / 72) * o.dpi;
      const wantH = (drawn.h / 72) * o.dpi;
      let scale = Math.min(1, Math.max(wantW / info.width, wantH / info.height));
      if (scale > 0.9) scale = 1; // not worth resampling
      const tw = Math.max(1, Math.round(info.width * scale));
      const th = Math.max(1, Math.round(info.height * scale));
      if (isMask && scale === 1) {
        stats.skipped += 1; // alpha stays lossless: nothing to gain without downsampling
        continue;
      }
      let replacement = null;
      try {
        const source = await decodeImage(stream, info);
        const canvas = await resample(source, tw, th);
        if (typeof source.close === 'function') source.close();
        if (isMask) {
          const rgba = canvas.getContext('2d').getImageData(0, 0, tw, th).data;
          const gray = new Uint8Array(tw * th);
          for (let p = 0, s = 0; p < gray.length; p++, s += 4) gray[p] = rgba[s];
          replacement = { bytes: await deflate(gray), filter: 'FlateDecode', colorSpace: 'DeviceGray' };
        } else {
          replacement = { bytes: await canvasBlobBytes(canvas, 'image/jpeg', o.quality), filter: 'DCTDecode', colorSpace: 'DeviceRGB' };
        }
        canvas.width = 0;
        canvas.height = 0;
      } catch (err) {
        console.warn('[tools] image skipped (cannot be decoded):', err);
        stats.skipped += 1;
        continue;
      }
      // a JPEG that only gets re-encoded must pay off clearly, otherwise the quality loss is not worth it
      const limit = info.kind === 'jpeg' && scale === 1 ? original.length * 0.9 : original.length;
      if (replacement.bytes.length >= limit) {
        stats.kept += 1;
        continue;
      }
      const dict = stream.dict;
      dict.set(N('Width'), PDFNumber.of(tw));
      dict.set(N('Height'), PDFNumber.of(th));
      dict.set(N('Filter'), N(replacement.filter));
      dict.set(N('ColorSpace'), N(replacement.colorSpace));
      dict.set(N('BitsPerComponent'), PDFNumber.of(8));
      dict.delete(N('DecodeParms'));
      dict.delete(N('Interpolate'));
      context.assign(ref, PDFRawStream.of(dict, replacement.bytes));
      stats.recompressed += 1;
      stats.savedBytes += original.length - replacement.bytes.length;
      if (n % 2 === 1) await common.tick();
    }
  }

  /** Lossless housekeeping: deflate streams stored without a filter, drop thumbnails and private app data. */
  async function repack(pdfDoc) {
    const context = pdfDoc.context;
    for (const [ref, object] of context.enumerateIndirectObjects()) {
      if (!(object instanceof PDFRawStream)) continue;
      const dict = object.dict;
      if (dict.has(N('Filter')) || object.contents.length < 256) continue;
      const type = dict.get(N('Type'));
      if (type === N('Metadata') || type === N('XRef') || type === N('ObjStm')) continue;
      try {
        const packed = await deflate(object.contents);
        if (packed.length < object.contents.length) {
          dict.set(N('Filter'), N('FlateDecode'));
          dict.delete(N('DecodeParms'));
          context.assign(ref, PDFRawStream.of(dict, packed));
        }
      } catch {
        /* leave the stream as it is */
      }
    }
    for (const page of pdfDoc.getPages()) page.node.delete(N('Thumb'));
    pdfDoc.catalog.delete(N('PieceInfo'));
  }

  /**
   * Compresses PDF bytes (not encrypted).
   *   opts  { level: 'light' | 'medium' | 'strong' | 'custom', dpi?, quality? (1…95), rasterize? }
   *   hooks { onProgress?(fraction, text), isCancelled?() }
   * → { bytes, before, after, reduced, stats }   (`bytes` is the INPUT when the result would not be smaller)
   */
  async function compressBytes(input, opts = {}, hooks = {}) {
    if (!(input instanceof Uint8Array) || !input.length) throw new Error('No PDF data to compress.');
    const o = resolveOptions(opts);
    const h = {
      onProgress: typeof hooks.onProgress === 'function' ? hooks.onProgress : () => {},
      isCancelled: typeof hooks.isCancelled === 'function' ? hooks.isCancelled : () => false,
    };
    const stats = { level: o.level, images: 0, recompressed: 0, skipped: 0, kept: 0, savedBytes: 0, reasons: {}, rasterized: false, pages: 0 };
    let output;
    h.onProgress(0.02, 'Reading document…');
    const pagesBefore = await verify(input);
    stats.pages = pagesBefore;
    if (o.rasterize) {
      const result = await rasterize(input, o, h);
      output = result.bytes;
      Object.assign(stats, result.stats);
    } else {
      let pdfDoc;
      try {
        pdfDoc = await PDFDocument.load(input, { updateMetadata: false, throwOnInvalidObject: false });
      } catch (err) {
        throw new Error(`The document structure could not be processed for compression. Details: ${util.errorMessage(err)}`);
      }
      if (o.dpi > 0) await recompressImages(pdfDoc, o, h, stats);
      if (h.isCancelled()) throw common.cancelled();
      h.onProgress(0.88, 'Rebuilding file…');
      await repack(pdfDoc);
      output = await pdfDoc.save({ useObjectStreams: true, updateFieldAppearances: false });
    }
    if (h.isCancelled()) throw common.cancelled();
    h.onProgress(0.96, 'Checking result…');
    let pagesAfter = 0;
    try {
      pagesAfter = await verify(output);
    } catch (err) {
      throw new Error(`The compressed result failed verification and was discarded (the original is unchanged). Details: ${util.errorMessage(err)}`);
    }
    if (pagesAfter !== pagesBefore) throw new Error('The compressed result failed verification (page count changed) and was discarded. The original is unchanged.');
    h.onProgress(1, 'Done');
    const reduced = output.length < input.length;
    return { bytes: reduced ? output : input, before: input.length, after: reduced ? output.length : input.length, reduced, stats };
  }

  /** Protects finished PDF bytes with the exporter-style `encrypt` options. */
  async function encryptBytes(bytes, encrypt) {
    const pdfDoc = await PDFDocument.load(bytes, { updateMetadata: false, throwOnInvalidObject: false });
    pdfDoc.encrypt({ ...encrypt });
    return pdfDoc.save({ useObjectStreams: true, updateFieldAppearances: false });
  }

  // ------------------------------------------------------------------ UI
  const percent = (before, after) => (before > 0 ? Math.round((1 - after / before) * 100) : 0);

  async function resultDialog(doc, result, baseline) {
    const { el } = util;
    const saved = percent(baseline, result.after);
    const reduced = result.reduced && result.after < baseline;
    const s = result.stats;
    const lines = [];
    if (s.rasterized) lines.push(`${s.pages} page(s) turned into images. Text can no longer be selected or searched.`);
    else if (s.level !== 'light') {
      if (s.images) {
        const untouched = s.images - s.recompressed;
        lines.push(`${s.recompressed} of ${s.images} images recompressed${untouched ? `; ${untouched} others already compact or not compressible, left as-is` : ''}.`);
      }
      else lines.push('This document has no images that can be compressed.');
    }
    if (!reduced) lines.push('This file is already compact — the result is not smaller, so there is nothing to save.');
    const body = el(
      'div.tl-compress-result',
      { dataset: { before: String(baseline), after: String(result.after), reduced: reduced ? '1' : '0' } },
      el(
        'div.tl-compress-sizes',
        el('div.tl-size', el('span.tl-size-label', { text: 'Before' }), el('strong', { text: util.formatBytes(baseline) })),
        ctx.ui.icon('arrow-right'),
        el('div.tl-size', el('span.tl-size-label', { text: 'After' }), el('strong', { text: util.formatBytes(reduced ? result.after : baseline) })),
        el('span.badge', { class: reduced ? 'badge-success' : '', text: reduced ? `−${saved}%` : '0%' })
      ),
      el('div.tl-compress-notes', lines.map((text) => el('p', { text })))
    );
    const buttons = reduced
      ? [{ id: 'close', label: 'Close' }, { id: 'open', label: 'Open in New Tab' }, { id: 'save', label: 'Save As…', primary: true }]
      : [{ id: 'close', label: 'Close', primary: true }];
    return ctx.ui.dialog({ title: 'Compression Result', width: 460, className: 'tl-dlg-compress-result', body, buttons });
  }

  /** Runs the compression of `doc` with `opts` behind a progress dialog. → compressBytes result + baseline | null */
  async function run(doc, opts) {
    return common.withProgress(
      'Compressing document',
      async (progress) => {
        const exported = await ctx.exporter.exportPdf(doc, { onProgress: (f, text) => progress.update(typeof f === 'number' ? f * 0.25 : null, text) });
        if (progress.cancelled) throw common.cancelled();
        const result = await compressBytes(exported, opts, {
          onProgress: (f, text) => progress.update(0.25 + f * 0.75, text),
          isCancelled: () => progress.cancelled,
        });
        // What the user compares with: the file on disk when there is one and it is up to date.
        let baseline = exported.length;
        if (doc.filePath && !doc.dirty) {
          try {
            const stat = await ctx.bla.fs.stat(doc.filePath);
            if (stat && stat.exists && stat.size > 0) baseline = stat.size;
          } catch {
            /* keep the exported size */
          }
        }
        return { ...result, baseline };
      },
      { text: doc.name }
    );
  }

  async function saveResult(doc, result) {
    const base = util.safeFileName(util.stripExt(doc.name), 'Document');
    const folder = doc.filePath ? ctx.bla.fs.dirname(doc.filePath) : '';
    const suggested = `${base} (compressed).pdf`;
    for (;;) {
      const path = await ctx.bla.dialog.saveFile({ title: 'Save Compressed File', defaultPath: folder ? ctx.bla.fs.join(folder, suggested) : suggested, filters: [{ name: 'PDF Document', extensions: ['pdf'] }] });
      if (!path) return null;
      if (ctx.docs.findByPath(path)) {
        await ctx.ui.alert(`“${ctx.bla.fs.basename(path)}” is open in this app.`, { title: 'Cannot Save', detail: 'Save the compressed file under another name or location.', type: 'error' });
        continue;
      }
      try {
        const encrypt = doc.encryptOptions();
        const bytes = encrypt ? await encryptBytes(result.bytes, encrypt) : result.bytes;
        await ctx.bla.fs.write(path, bytes);
      } catch (err) {
        await ctx.ui.alert('The compressed file could not be saved.', { title: 'Save Failed', detail: util.errorMessage(err), type: 'error' });
        return null;
      }
      ctx.ui.toast(`Saved: ${ctx.bla.fs.basename(path)}`, { type: 'success', timeout: 6000, action: { label: 'Show in Folder', run: () => ctx.bla.shell.showItemInFolder(path) } });
      return path;
    }
  }

  async function open(doc = common.activeDoc()) {
    if (!doc) return;
    const saved = common.recall('compress', { level: 'medium', dpi: 120, quality: 70, rasterize: false });
    let sizeText = 'This document has not been saved to a file yet.';
    if (doc.filePath) {
      try {
        const stat = await ctx.bla.fs.stat(doc.filePath);
        if (stat && stat.exists) sizeText = `Current file size: ${util.formatBytes(stat.size)}${doc.dirty ? ' (not including unsaved changes)' : ''}`;
      } catch {
        /* unknown size */
      }
    }
    const values = await ctx.ui.form({
      title: 'Reduce File Size',
      width: 520,
      submitLabel: 'Compress',
      description: `${doc.name} — ${sizeText}`,
      values: { ...saved, rasterize: false },
      fields: [
        {
          name: 'level',
          label: 'Compression level',
          type: 'radio',
          options: [
            { value: 'light', label: 'Light — rebuild the file only, images unchanged' },
            { value: 'medium', label: 'Medium — images ~150 dpi, good quality (recommended)' },
            { value: 'strong', label: 'Strong — images ~96 dpi, smallest size for screen' },
            { value: 'custom', label: 'Custom' },
          ],
        },
        { name: 'dpi', label: 'Image resolution', type: 'number', unit: 'dpi', min: 36, max: 600, integer: true, half: true, required: true, visibleIf: { level: 'custom' } },
        { name: 'quality', label: 'JPEG quality', type: 'range', min: 10, max: 95, step: 5, unit: '%', half: true, visibleIf: { level: 'custom' } },
        { name: 'rasterize', label: 'Rasterize whole pages (for scans; text can no longer be selected)', type: 'checkbox' },
        { type: 'info', tone: 'warning', text: 'Rasterizing turns every page into a single image: text, links, bookmarks and form fields are lost.', visibleIf: { rasterize: true } },
      ],
      footerNote: 'The open document is not changed.',
    });
    if (!values) return;
    common.remember('compress', values, ['level', 'dpi', 'quality']);
    let result;
    try {
      result = await run(doc, values);
    } catch (err) {
      await ctx.ui.alert('The document could not be compressed.', { title: 'Reduce File Size', detail: util.errorMessage(err), type: 'error' });
      return;
    }
    if (!result) {
      ctx.ui.toast('Compression cancelled.', { type: 'info' });
      return;
    }
    const choice = await resultDialog(doc, result, result.baseline);
    if (choice === 'save') await saveResult(doc, result);
    else if (choice === 'open') {
      const name = `${util.safeFileName(util.stripExt(doc.name), 'Document')} (compressed).pdf`;
      const opened = await ctx.docs.openBytes(result.bytes, name);
      if (opened && doc.security && doc.security.mode === 'password') opened.setSecurity({ ...doc.security }, { silent: true });
    }
  }

  function register() {
    ctx.commands.register({
      id: 'doc.compress',
      title: 'Reduce File Size',
      icon: 'compress',
      menu: { path: 'File', order: 37, label: 'Reduce File &Size…' },
      enabled: common.hasDoc,
      run: () => open(),
    });
    ctx.ui.toolsPanel.add({ command: 'doc.compress', category: 'More', description: 'Compress images to make the file smaller', order: 10, keywords: 'compress reduce size optimize kompres kecilkan ukuran optimasi' });
  }

  return { register, open, run, compressBytes, encryptBytes, verify, LEVELS };
}
