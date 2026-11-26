// Runs inside the hidden print window (print.html?job=<id>). Rasterises every page of the PDF published at
// bla://app/__mem/<id> into one image per sheet, then reports through window.__blaPrintStatus so the main
// process (app/main/ipc/print.js) can call webContents.print().

import * as pdfjsLib from '../../vendor/pdfjs/build/pdf.min.mjs';
import { PDFJS_WORKER_SRC, pdfjsDocumentOptions } from './core/pdfjs-env.js';

const status = (window.__blaPrintStatus = { done: false, pages: 0, rendered: 0, width: 595, height: 842, error: null });

const MAX_SIDE_PX = 4400;
const MAX_AREA_PX = 16 * 1000 * 1000;

function pickDpi(pageCount) {
  if (pageCount > 80) return 130;
  if (pageCount > 30) return 150;
  return 200;
}

async function renderPage(pdf, pageNumber, dpi) {
  const page = await pdf.getPage(pageNumber);
  const base = page.getViewport({ scale: 1 });
  let scale = dpi / 72;
  scale = Math.min(scale, MAX_SIDE_PX / Math.max(base.width, base.height), Math.sqrt(MAX_AREA_PX / (base.width * base.height)));
  const viewport = page.getViewport({ scale });
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.floor(viewport.width));
  canvas.height = Math.max(1, Math.floor(viewport.height));
  await page.render({ canvas, viewport, intent: 'print', background: '#ffffff' }).promise;

  const blob = await new Promise((resolve, reject) => {
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('The page could not be rendered.'))), 'image/png');
  });
  // Release the canvas backing store right away — large documents would otherwise exhaust memory.
  canvas.width = 0;
  canvas.height = 0;
  page.cleanup();

  const img = new Image();
  img.alt = '';
  img.src = URL.createObjectURL(blob);
  await img.decode();
  const sheet = document.createElement('div');
  sheet.className = `sheet ${base.width > base.height ? 'is-landscape' : 'is-portrait'}`;
  sheet.append(img);
  return { sheet, width: base.width, height: base.height };
}

async function main() {
  const params = new URLSearchParams(location.search);
  document.title = params.get('title') || 'Document';
  const job = params.get('job') || '';
  if (!/^[0-9a-f]{16,64}$/.test(job)) throw new Error('Invalid print job.');
  const response = await fetch(`/__mem/${job}`);
  if (!response.ok) throw new Error('Document data not found.');
  const data = new Uint8Array(await response.arrayBuffer());

  pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER_SRC;
  // pdf.js 6: a document is released through its loading task (PDFDocumentProxy has no destroy()).
  const loadingTask = pdfjsLib.getDocument({ data, ...pdfjsDocumentOptions() });
  const pdf = await loadingTask.promise;
  status.pages = pdf.numPages;
  const dpi = pickDpi(pdf.numPages);
  for (let n = 1; n <= pdf.numPages; n++) {
    const { sheet, width, height } = await renderPage(pdf, n, dpi);
    if (n === 1) {
      status.width = width;
      status.height = height;
    }
    document.body.append(sheet);
    status.rendered = n;
  }
  await loadingTask.destroy().catch(() => {});
}

main()
  .catch((err) => {
    console.error('[print]', err);
    status.error = (err && err.message) || String(err);
  })
  .finally(() => {
    status.done = true;
  });
