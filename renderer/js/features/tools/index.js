// Fitur ALAT DOKUMEN (features/tools). One module per tool; each registers its own commands, menu entries,
// "Semua Alat" tiles and toolbar buttons in register():
//   watermark.js    doc.watermark · doc.removeWatermark
//   pagenumbers.js  doc.pageNumbers · doc.headerFooter · doc.bates · doc.removeHeaderFooter
//   compress.js     doc.compress
//   protect.js      doc.protect · doc.removeProtection (+ padlock in tab / status bar)
//   convert.js      convert.toImages · convert.fromImages · convert.toText · convert.extractImages
//   properties.js   doc.properties (Deskripsi · Keamanan · Font)
//   crop.js         page.crop (interactive tool `crop`) · page.removeCrop
//   snapshot.js     tool.snapshot (tool `snapshot`) · tool.snapshotSave
//   prefs.js        app.preferences (+ default tool / author, reopening the last documents)
//   ocr.js          doc.ocr
//   redact.js       doc.applyRedactions · doc.redactSearch (+ save guard for unapplied marks)
//   update.js       app.checkUpdate (+ automatic check of the shared update folder, "Perbarui" toast)
// Contract: ARCHITECTURE.md "F7 — Alat dokumen".

import { createCommon } from './common.js';
import { createWatermark } from './watermark.js';
import { createPageNumbers } from './pagenumbers.js';
import { createCompress } from './compress.js';
import { createProtect } from './protect.js';
import { createConvert } from './convert.js';
import { createOcr } from './ocr.js';
import { createRedact } from './redact.js';
import { createProperties } from './properties.js';
import { createCrop, marginsToCrop, cropToMargins } from './crop.js';
import { createSnapshot } from './snapshot.js';
import { createPrefs } from './prefs.js';
import { createUpdate } from './update.js';

export { marginsToCrop, cropToMargins };

export function init(ctx) {
  const common = createCommon(ctx);
  const watermark = createWatermark(ctx, common);
  const pageNumbers = createPageNumbers(ctx, common);
  const compress = createCompress(ctx, common);
  const protect = createProtect(ctx, common);
  const convert = createConvert(ctx, common);
  const ocr = createOcr(ctx, common);
  const redact = createRedact(ctx, common);
  const properties = createProperties(ctx, common, protect);
  const crop = createCrop(ctx, common);
  const snapshot = createSnapshot(ctx, common);
  const prefs = createPrefs(ctx, common);
  const update = createUpdate(ctx);
  for (const mod of [watermark, pageNumbers, compress, protect, convert, ocr, redact, properties, crop, snapshot, prefs, update]) mod.register();

  ctx.bus.on('tool:changed', () => ctx.commands.refresh());
  ctx.bus.on('doc:activated', () => ctx.commands.refresh());

  ctx.toolsFeature = {
    common, watermark, pageNumbers, compress, protect, convert, ocr, redact, properties, crop, snapshot, prefs, update,
    openProperties: (opts) => properties.open(undefined, opts),
    openCrop: () => crop.start(),
    openPreferences: () => prefs.open(),
    marginsToCrop, cropToMargins,
  };
}
