// PDF sources of a document (ARCHITECTURE.md §4.3): the original bytes + the pdf.js document that renders them.
// A source is immutable: pages of a DocModel only point at (sourceId, sourceIndex).
//
//   Source = {
//     id, name, bytes: Uint8Array, pdf: PDFDocumentProxy, task (pdf.js loading task), password|null,
//     pageCount, pageSizes: [{ width, height, rotate, userUnit }]   // page space at scale 1 (§4.4), every page
//     getPage(index) → Promise<PDFPageProxy>                         // 0-based
//     textContent(index) → Promise<TextContent>                     // cached pdf.js getTextContent()
//     pageText(index) → Promise<{ text, map }>                      // cached plain text + offset → item map (search)
//     outline() → Promise<array|null> · fieldObjects() → Promise<Map|null>   (cached)
//   }

import { uid } from './util.js';

const SIZE_BATCH = 24;

/**
 * Joins the text items of a page into one searchable string.
 * `map[k]` = [stringOffset, itemIndex, divIndex] for every item that contributed text, in ascending offset
 * order; divIndex is the position of the item's span in pdf.js `TextLayer.textDivs` (one per item with `str`).
 */
export function buildPageText(textContent) {
  const parts = [];
  const map = [];
  let offset = 0;
  let divIndex = -1;
  const items = textContent.items;
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (typeof item.str !== 'string') continue;
    divIndex += 1;
    if (item.str) {
      map.push([offset, i, divIndex]);
      parts.push(item.str);
      offset += item.str.length;
    }
    if (item.hasEOL) {
      // A line break separates words, unless the line ends with a hyphenated word break.
      parts.push('\n');
      offset += 1;
    }
  }
  return { text: parts.join(''), map };
}

/** Loads a PDF and measures every page. `opts`: { password?, interactive?, onProgress?(fraction) }. */
export async function loadSource(ctx, bytes, name, opts = {}) {
  const { pdf, task, password } = await ctx.pdfjs.load(bytes, { name, password: opts.password, interactive: opts.interactive !== false });
  try {
    const pageCount = pdf.numPages;
    const pageSizes = new Array(pageCount);
    for (let start = 0; start < pageCount; start += SIZE_BATCH) {
      const end = Math.min(pageCount, start + SIZE_BATCH);
      const batch = [];
      for (let i = start; i < end; i++) {
        batch.push(
          pdf.getPage(i + 1).then((page) => {
            const vp = page.getViewport({ scale: 1 });
            pageSizes[i] = { width: vp.width, height: vp.height, rotate: page.rotate, userUnit: page.userUnit || 1 };
          })
        );
      }
      await Promise.all(batch);
      if (typeof opts.onProgress === 'function') opts.onProgress(end / pageCount);
    }

    const textCache = new Map();
    const pageTextCache = new Map();
    let outlinePromise = null;
    let fieldsPromise = null;

    const source = {
      id: uid('src'),
      name,
      bytes,
      pdf,
      task,
      password: password || null,
      pageCount,
      pageSizes,
      /** Number of live form-render operations; while > 0, annotationStorage writes are not user edits. */
      formMuted: 0,
      getPage: (index) => pdf.getPage(index + 1),
      textContent(index) {
        let promise = textCache.get(index);
        if (!promise) {
          promise = pdf.getPage(index + 1).then((page) => page.getTextContent());
          promise.catch(() => textCache.delete(index));
          textCache.set(index, promise);
        }
        return promise;
      },
      pageText(index) {
        let promise = pageTextCache.get(index);
        if (!promise) {
          promise = source.textContent(index).then(buildPageText);
          promise.catch(() => pageTextCache.delete(index));
          pageTextCache.set(index, promise);
        }
        return promise;
      },
      outline() {
        outlinePromise = outlinePromise || pdf.getOutline().catch(() => null);
        return outlinePromise;
      },
      fieldObjects() {
        fieldsPromise = fieldsPromise || pdf.getFieldObjects().catch(() => null);
        return fieldsPromise;
      },
      destroyed: false,
    };
    return source;
  } catch (err) {
    await task.destroy().catch(() => {});
    throw ctx.pdfjs.describeError(err, name);
  }
}

/** Releases the pdf.js document (worker, fonts, caches). Safe to call more than once. */
export function disposeSource(source) {
  if (!source || source.destroyed) return;
  source.destroyed = true;
  try {
    source.pdf.annotationStorage.onSetModified = null;
  } catch {
    /* storage already gone */
  }
  source.task.destroy().catch(() => {});
}
