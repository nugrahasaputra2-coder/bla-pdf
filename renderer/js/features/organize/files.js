// File helpers shared by insert / replace / merge / split: recognising PDFs and images, reading inputs that come
// from a native dialog ({ path, name, size }), from a drop (File) or from memory ({ bytes, name }), and loading
// them as page sources.

import { disposeSource } from '../../core/sources.js';

export const IMAGE_EXTENSIONS = ['png', 'jpg', 'jpeg', 'webp', 'bmp', 'gif'];
export const FILTERS = {
  pdf: [{ name: 'PDF Document', extensions: ['pdf'] }],
  image: [{ name: 'Images (PNG, JPEG, WebP, BMP, GIF)', extensions: IMAGE_EXTENSIONS }],
  any: [
    { name: 'PDFs and images', extensions: ['pdf', ...IMAGE_EXTENSIONS] },
    { name: 'PDF Document', extensions: ['pdf'] },
    { name: 'Images', extensions: IMAGE_EXTENSIONS },
  ],
};

export const MM_PER_PT = 25.4 / 72;
export const mm = (pt) => Math.round(pt * MM_PER_PT);
export const pt = (millimetres) => millimetres / MM_PER_PT;

const IMAGE_MIMES = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', bmp: 'image/bmp', gif: 'image/gif' };

function startsWith(bytes, signature, offset = 0) {
  if (!bytes || bytes.length < offset + signature.length) return false;
  for (let i = 0; i < signature.length; i++) if (bytes[offset + i] !== signature[i]) return false;
  return true;
}

/** → { kind: 'pdf' | 'image' | null, mime } judged by content first (a wrong extension must not matter), then by name. */
export function sniff(name, bytes) {
  const ext = (/\.([^.\\/]+)$/.exec(String(name || '')) || [])[1];
  const lower = ext ? ext.toLowerCase() : '';
  if (bytes && bytes.length) {
    const head = bytes.subarray(0, Math.min(bytes.length, 1024));
    for (let i = 0; i + 4 < head.length; i++) {
      if (head[i] === 0x25 && head[i + 1] === 0x50 && head[i + 2] === 0x44 && head[i + 3] === 0x46 && head[i + 4] === 0x2d) return { kind: 'pdf', mime: 'application/pdf' };
    }
    if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47])) return { kind: 'image', mime: 'image/png' };
    if (startsWith(bytes, [0xff, 0xd8, 0xff])) return { kind: 'image', mime: 'image/jpeg' };
    if (startsWith(bytes, [0x47, 0x49, 0x46, 0x38])) return { kind: 'image', mime: 'image/gif' };
    if (startsWith(bytes, [0x42, 0x4d])) return { kind: 'image', mime: 'image/bmp' };
    if (startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) && startsWith(bytes, [0x57, 0x45, 0x42, 0x50], 8)) return { kind: 'image', mime: 'image/webp' };
  }
  if (lower === 'pdf') return { kind: 'pdf', mime: 'application/pdf' };
  if (IMAGE_MIMES[lower]) return { kind: 'image', mime: IMAGE_MIMES[lower] };
  return { kind: null, mime: '' };
}

/** Normalises an input to { name, bytes, size, path }. Throws with an Indonesian message when it cannot be read. */
export async function readInput(ctx, input) {
  if (input && input.bytes instanceof Uint8Array) {
    return { name: input.name || 'Document', bytes: input.bytes, size: input.bytes.length, path: input.path || null };
  }
  if (input && typeof File !== 'undefined' && input.file instanceof File) {
    const bytes = new Uint8Array(await input.file.arrayBuffer());
    return { name: input.file.name || 'File', bytes, size: bytes.length, path: null };
  }
  if (input && typeof input.path === 'string' && input.path) {
    const bytes = await ctx.bla.fs.read(input.path);
    return { name: input.name || ctx.bla.fs.basename(input.path), bytes, size: bytes.length, path: input.path };
  }
  throw new Error('The file could not be read.');
}

/**
 * Loads one input as a page source of `doc` (PDF: as it is, with the password dialog of the core loader;
 * image: converted to a one-page PDF first).
 * → { name, source, pageCount, kind, size }.  Throws; `ctx.pdfjs.isCancelled(err)` = password dialog dismissed.
 */
export async function loadAsSource(ctx, doc, input, opts = {}) {
  const file = await readInput(ctx, input);
  if (!file.bytes.length) throw new Error(`“${file.name}” is empty (0 bytes).`);
  const type = sniff(file.name, file.bytes);
  if (!type.kind) throw new Error(`“${file.name}” is not a supported PDF or image file (PNG, JPEG, WebP, BMP, GIF).`);
  if (opts.accept && !opts.accept.includes(type.kind)) {
    throw new Error(type.kind === 'pdf' ? `“${file.name}” is a PDF, not an image.` : `“${file.name}” is an image, not a PDF.`);
  }
  let bytes = file.bytes;
  if (type.kind === 'image') {
    bytes = await ctx.exporter.imagesToPdf([{ bytes: file.bytes, mime: type.mime, name: file.name }], opts.image || { pageSize: 'auto' });
  }
  const source = await doc.addSource(bytes, file.name, { interactive: opts.interactive !== false, password: opts.password });
  return { name: file.name, source, pageCount: source.pageCount, kind: type.kind, size: file.size, path: file.path };
}

/**
 * Loads several inputs. Problems never stop the remaining files:
 * → { loaded: [{ name, source, pageCount, kind, size }], skipped: [{ name, reason }] }
 */
export async function loadManyAsSources(ctx, doc, inputs, opts = {}) {
  const loaded = [];
  const skipped = [];
  let index = 0;
  for (const input of inputs) {
    if (typeof opts.onProgress === 'function') opts.onProgress(index / inputs.length, input);
    if (opts.isCancelled && opts.isCancelled()) break;
    index += 1;
    const name = (input && (input.name || (input.file && input.file.name) || (input.path && ctx.bla.fs.basename(input.path)))) || 'File';
    try {
      loaded.push(await loadAsSource(ctx, doc, input, opts));
    } catch (err) {
      if (ctx.pdfjs.isCancelled(err)) skipped.push({ name, reason: 'locked — no password entered' });
      else skipped.push({ name, reason: describeFailure(ctx, err, name) });
    }
  }
  return { loaded, skipped };
}

/** Short reason (without repeating the file name) for the "dilewati" list. */
export function describeFailure(ctx, err, name) {
  const code = err && err.code;
  if (code === 'EPDF_INVALID') return 'corrupt or not a valid PDF file';
  if (code === 'EPDF_EMPTY') return 'empty (0 bytes)';
  if (code === 'EPDF_PASSWORD') return 'password locked';
  let text = ctx.util.errorMessage(err);
  // messages of the loaders start with “name” … — the list already shows the name
  const prefix = `“${name}” `;
  if (text.startsWith(prefix)) text = text.slice(prefix.length);
  return text.replace(/\.$/, '');
}

/** Removes sources that were loaded but never used for a page (dialog cancelled, …). */
export function releaseSources(doc, sources, previousPrimary) {
  for (const source of sources) {
    if (!source || doc.pages.some((p) => p.sourceId === source.id)) continue;
    doc.sources.delete(source.id);
    if (doc.primarySourceId === source.id) doc.primarySourceId = previousPrimary || null;
    disposeSource(source);
  }
}

/** Multi-line text for an alert listing skipped files. */
export function skippedText(skipped) {
  return skipped.map((s) => `• ${s.name} — ${s.reason}`).join('\n');
}

/** "nama.pdf" not in `taken` (case-insensitive) → itself; otherwise "nama (2).pdf", "nama (3).pdf", … */
export function uniqueFileName(name, taken) {
  const has = (n) => taken.has(n.toLowerCase());
  if (!has(name)) return name;
  const m = /^(.*?)(\.[^.]+)?$/.exec(name);
  for (let n = 2; ; n++) {
    const candidate = `${m[1]} (${n})${m[2] || ''}`;
    if (!has(candidate)) return candidate;
  }
}
