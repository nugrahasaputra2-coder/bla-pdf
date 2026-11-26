// pdf-lib (fork @cantoo/pdf-lib, ESM build) and fontkit (UMD global loaded by index.html).
// ctx.PDFLib / ctx.fontkit point here. Register fontkit on a document before embedding custom fonts:
//   const doc = await PDFLib.PDFDocument.create(); doc.registerFontkit(fontkit);

import * as PDFLib from '../../../vendor/pdf-lib/pdf-lib.esm.min.js';

const fontkit = globalThis.fontkit;
if (!fontkit) {
  console.error('[pdflib] fontkit tidak termuat — periksa <script src="../vendor/fontkit/fontkit.umd.min.js"> di index.html');
}

export { PDFLib, fontkit };
