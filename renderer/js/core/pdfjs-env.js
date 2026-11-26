// Locations of the vendored pdf.js assets (same-origin bla://app/vendor/pdfjs/…).
// Shared by the main renderer (core/pdfjs.js) and the hidden print window (print.js).

export const PDFJS_BASE = new URL('../../../vendor/pdfjs/', import.meta.url).href;
export const PDFJS_WORKER_SRC = `${PDFJS_BASE}build/pdf.worker.min.mjs`;

/** Options every getDocument() call needs so CMaps, standard fonts, wasm decoders and ICC profiles resolve offline. */
export function pdfjsDocumentOptions() {
  return {
    cMapUrl: `${PDFJS_BASE}cmaps/`,
    cMapPacked: true,
    standardFontDataUrl: `${PDFJS_BASE}standard_fonts/`,
    wasmUrl: `${PDFJS_BASE}wasm/`,
    iccUrl: `${PDFJS_BASE}iccs/`,
  };
}
