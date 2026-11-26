// ctx.docs — document / tab manager (ARCHITECTURE.md §4.1, real API in §8 "F2").
//
//   docs.list (same array for the whole session) · docs.active (DocModel|null)
//   docs.openPaths(paths) → Promise<DocModel[]>      one tab per file; a file that is already open is activated
//   docs.openBytes(bytes, name, { filePath?, dirty? }) → Promise<DocModel|null>
//   docs.create(name?, { width?, height?, pages? }) → DocModel      blank document
//   docs.activate(doc) · docs.close(doc, { force? }) → Promise<bool> · docs.closeAll() → Promise<bool>
//   docs.save(doc?) / docs.saveAs(doc?) → Promise<bool>      export through ctx.exporter, atomic write
//   docs.print(doc?) → Promise<bool>
//   docs.confirmCloseAll() → Promise<bool>                    used by the window-close flow
//   docs.findByPath(path) → DocModel|null
//
// Events: doc:opened {doc} · doc:closed {doc} · doc:activated {doc|null} · doc:saved {doc}
// (doc:dirty / doc:changed come from DocModel). The shell follows them for tabs, window title and views.

import { DocModel } from './docmodel.js';
import { el } from './util.js';

const PDF_FILTERS = [{ name: 'PDF Document', extensions: ['pdf'] }];
const A4 = { width: 595.28, height: 841.89 };
const LOCKED_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);

const normalizePath = (p) => String(p || '').replace(/\//g, '\\').toLowerCase();

export function createDocs(ctx) {
  const { bus, bla, util } = ctx;
  const opening = new Map(); // normalized path → Promise<DocModel>
  const busy = new WeakSet(); // documents with a save in flight
  const saveGuards = []; // async (doc, path) => boolean — false cancels a save/copy (e.g. digitally signed docs)

  const docs = {
    list: [],
    active: null,
    init,
    openPaths,
    openBytes,
    create,
    activate,
    close,
    closeAll,
    save,
    saveAs,
    saveCopy,
    print,
    confirmCloseAll,
    findByPath,
    /** Registers `fn(doc, path) → boolean | Promise<boolean>`, called before a document is written. → unregister */
    addSaveGuard(fn) {
      saveGuards.push(fn);
      return () => {
        const i = saveGuards.indexOf(fn);
        if (i >= 0) saveGuards.splice(i, 1);
      };
    },
  };

  async function passGuards(doc, path) {
    for (const guard of saveGuards.slice()) {
      try {
        if ((await guard(doc, path)) === false) return false;
      } catch (err) {
        console.warn('[docs] save guard gagal:', err);
      }
    }
    return true;
  }

  function init() {
    // Nothing to wire: commands for these actions are registered by the viewer (viewer/commands.js).
  }

  function findByPath(path) {
    const key = normalizePath(path);
    if (!key) return null;
    return docs.list.find((d) => d.filePath && normalizePath(d.filePath) === key) || null;
  }

  function uniqueName(base) {
    const names = new Set(docs.list.map((d) => d.name));
    if (!names.has(base)) return base;
    for (let n = 2; ; n++) {
      const candidate = `${base} ${n}`;
      if (!names.has(candidate)) return candidate;
    }
  }

  function messageBody(iconName, title, detail) {
    return el(
      'div.dlg-message',
      el('div.dlg-message-icon', ctx.ui.icon(iconName)),
      el('div.dlg-message-text', el('strong', { text: title }), detail ? el('div.dlg-message-detail', { text: detail }) : null)
    );
  }

  // ------------------------------------------------------------------ opening
  function register(doc, { activate: makeActive = true } = {}) {
    docs.list.push(doc);
    bus.emit('doc:opened', { doc });
    if (makeActive) activate(doc);
  }

  async function readMeta(doc, source) {
    try {
      const { info } = await source.pdf.getMetadata();
      if (!info) return;
      doc.initMeta({
        title: typeof info.Title === 'string' ? info.Title : '',
        author: typeof info.Author === 'string' ? info.Author : '',
        subject: typeof info.Subject === 'string' ? info.Subject : '',
        keywords: typeof info.Keywords === 'string' ? info.Keywords : '',
      });
    } catch {
      /* metadata is optional */
    }
  }

  /** Permission flags of an encrypted source (pdf.js) → pdf-lib permission names. Unknown → everything allowed. */
  async function readPermissions(source) {
    let flags = null;
    try {
      flags = await source.pdf.getPermissions();
    } catch {
      flags = null;
    }
    // pdf.js 6 resolves a Set of flags (older versions: an array); null = no /P entry
    if (flags instanceof Set) flags = [...flags];
    if (!Array.isArray(flags)) return {};
    const F = ctx.pdfjs.lib.PermissionFlag;
    const has = (flag) => flags.includes(flag);
    return {
      printing: has(F.PRINT_HIGH_QUALITY) ? 'highResolution' : has(F.PRINT) ? 'lowResolution' : false,
      copying: has(F.COPY),
      modifying: has(F.MODIFY_CONTENTS),
      annotating: has(F.MODIFY_ANNOTATIONS),
      fillingForms: has(F.FILL_INTERACTIVE_FORMS),
      contentAccessibility: has(F.COPY_FOR_ACCESSIBILITY),
      documentAssembly: has(F.ASSEMBLE),
    };
  }

  /** True when the source carries encryption permission flags (pdf.js: non-null only for encrypted files). */
  async function hasPermissionFlags(source) {
    try {
      const flags = await source.pdf.getPermissions();
      return flags instanceof Set || Array.isArray(flags);
    } catch {
      return false;
    }
  }

  /** Builds a DocModel from PDF bytes (password dialog included). Throws on failure / cancellation. */
  async function buildDoc(bytes, name, filePath) {
    const doc = new DocModel(ctx, { name, filePath });
    const started = performance.now();
    let progress = null;
    try {
      const source = await doc.addSource(bytes, name, {
        onProgress(fraction) {
          // Only very long documents take long enough to deserve a progress dialog.
          if (!progress && fraction < 0.5 && performance.now() - started > 700) {
            progress = ctx.ui.progress('Opening document', { text: name, delay: 0 });
          }
          if (progress) progress.update(fraction, `${name} — preparing pages…`);
        },
      });
      const specs = [];
      for (let i = 0; i < source.pageCount; i++) specs.push({ sourceId: source.id, sourceIndex: i });
      doc.insertPages(0, specs);
      await readMeta(doc, source);
      // A file opened with a password stays protected with that password when it is saved (features/tools).
      if (source.password) {
        doc.setSecurity({ mode: 'password', userPassword: source.password, permissions: await readPermissions(source), inherited: true }, { silent: true });
      } else if (await hasPermissionFlags(source)) {
        // Encrypted with an EMPTY open password (opens without a prompt, only restricts printing/copying/…):
        // the restrictions are kept on save. The original owner password is unknown → a random one is written.
        const random = Array.from(crypto.getRandomValues(new Uint8Array(24)), (b) => b.toString(36).padStart(2, '0')).join('');
        doc.setSecurity({ mode: 'password', userPassword: '', ownerPassword: random, permissions: await readPermissions(source), inherited: true }, { silent: true });
      }
      doc.resetHistory({ saved: true });
      return doc;
    } catch (err) {
      doc.dispose();
      throw err;
    } finally {
      if (progress) progress.close();
    }
  }

  async function openPath(path) {
    const existing = findByPath(path);
    if (existing) {
      activate(existing);
      return existing;
    }
    const key = normalizePath(path);
    if (opening.has(key)) return opening.get(key);
    const name = bla.fs.basename(path) || path;
    const job = (async () => {
      if (util.extName(name) !== 'pdf') {
        throw new Error(`“${name}” is not a PDF file. BLA PDF can only open .pdf files.`);
      }
      const bytes = await bla.fs.read(path);
      const doc = await buildDoc(bytes, name, path);
      register(doc);
      bla.recent.add(path).catch(() => {});
      return doc;
    })();
    opening.set(key, job);
    try {
      return await job;
    } finally {
      opening.delete(key);
    }
  }

  /** Opens files one after another; problems are reported per file and never stop the remaining ones. */
  async function openPaths(paths) {
    const list = (Array.isArray(paths) ? paths : [paths]).filter((p) => typeof p === 'string' && p);
    const opened = [];
    for (const path of list) {
      try {
        const doc = await openPath(path);
        if (doc) opened.push(doc);
      } catch (err) {
        if (ctx.pdfjs.isCancelled(err)) continue;
        console.warn('[docs] gagal membuka', path, err);
        ctx.ui.toast(util.errorMessage(err), { type: 'error', timeout: 9000 });
      }
    }
    if (opened.length) ctx.ui.showDocumentView();
    return opened;
  }

  /**
   * Opens a PDF held in memory (e.g. the result of a merge). Without `filePath` the document counts as unsaved
   * (`dirty: false` to override). Returns null when the user cancels the password dialog.
   */
  async function openBytes(bytes, name = 'Document.pdf', opts = {}) {
    try {
      const doc = await buildDoc(bytes, name, opts.filePath || null);
      if (!opts.filePath && opts.dirty !== false) doc.markDirty();
      register(doc, { activate: opts.activate !== false });
      if (opts.activate !== false) ctx.ui.showDocumentView();
      return doc;
    } catch (err) {
      if (ctx.pdfjs.isCancelled(err)) return null;
      throw err;
    }
  }

  /** New document with blank pages (default: one A4 page). */
  function create(name, opts = {}) {
    const doc = new DocModel(ctx, { name: uniqueName(name || 'Untitled'), filePath: null });
    const size = { width: Number(opts.width) > 0 ? Number(opts.width) : A4.width, height: Number(opts.height) > 0 ? Number(opts.height) : A4.height };
    const count = Math.max(1, Math.round(Number(opts.pages) || 1));
    doc.insertPages(0, Array.from({ length: count }, () => ({ blank: size })));
    doc.resetHistory({ saved: true });
    register(doc);
    ctx.ui.showDocumentView();
    return doc;
  }

  // ------------------------------------------------------------------ activation / closing
  function activate(doc) {
    if (!doc || !docs.list.includes(doc)) return false;
    if (docs.active === doc) return true;
    docs.active = doc;
    bus.emit('doc:activated', { doc });
    return true;
  }

  /** → 'save' | 'discard' | null (cancel) */
  async function askSave(doc) {
    activate(doc);
    ctx.ui.showDocumentView();
    return ctx.ui.dialog({
      title: 'Save Changes',
      width: 440,
      className: 'dlg-save-changes',
      body: messageBody('save', `Save changes to “${doc.name}”?`, 'Your changes will be lost if you don\'t save them.'),
      buttons: [
        { id: 'cancel', label: 'Cancel' },
        { id: 'discard', label: 'Don\'t Save' },
        { id: 'save', label: 'Save', primary: true },
      ],
    }).then((id) => (id === 'save' || id === 'discard' ? id : null));
  }

  async function close(doc = docs.active, opts = {}) {
    if (!doc || !docs.list.includes(doc)) return true;
    if (doc.dirty && !opts.force) {
      const choice = await askSave(doc);
      if (!choice) return false;
      if (choice === 'save' && !(await save(doc))) return false;
      if (!docs.list.includes(doc)) return true; // closed meanwhile
    }
    const index = docs.list.indexOf(doc);
    docs.list.splice(index, 1);
    const wasActive = docs.active === doc;
    if (wasActive) docs.active = docs.list[index] || docs.list[index - 1] || null;
    bus.emit('doc:closed', { doc });
    if (wasActive) bus.emit('doc:activated', { doc: docs.active });
    if (typeof doc.dispose === 'function') doc.dispose();
    return true;
  }

  async function closeAll() {
    for (const doc of [...docs.list]) {
      if (!(await close(doc))) return false;
    }
    return true;
  }

  /** Window is closing: every unsaved document gets its own Simpan / Jangan Simpan / Batal question. */
  async function confirmCloseAll() {
    for (const doc of [...docs.list]) {
      if (!doc.dirty) continue;
      const choice = await askSave(doc);
      if (!choice) return false;
      if (choice === 'save' && !(await save(doc))) return false;
    }
    return true;
  }

  // ------------------------------------------------------------------ saving
  async function save(doc = docs.active) {
    if (!doc) return false;
    if (!doc.filePath) return saveAs(doc);
    return writeTo(doc, doc.filePath);
  }

  async function saveAs(doc = docs.active) {
    if (!doc) return false;
    const suggested = doc.filePath || `${util.safeFileName(util.stripExt(doc.name), 'Document')}.pdf`;
    const path = await bla.dialog.saveFile({ title: 'Save As', defaultPath: suggested, filters: PDF_FILTERS });
    if (!path) return false;
    const other = findByPath(path);
    if (other && other !== doc) {
      await ctx.ui.alert(`“${bla.fs.basename(path)}” is open in another tab.`, {
        title: 'Cannot Save',
        detail: 'Choose another name or location, or close that tab first.',
        type: 'error',
      });
      return false;
    }
    return writeTo(doc, path);
  }

  async function writeTo(doc, path) {
    if (busy.has(doc)) return false;
    if (!(await passGuards(doc, path))) return false;
    busy.add(doc);
    const fileName = bla.fs.basename(path);
    const progress = ctx.ui.progress('Saving document', { text: fileName });
    let failure = null;
    try {
      const token = doc.saveToken();
      const bytes = await ctx.exporter.exportPdf(doc, {
        encrypt: doc.encryptOptions(), // doc.security: a protected document is written protected (undefined = none)
        onProgress: (fraction, text) => progress.update(typeof fraction === 'number' ? fraction : null, text),
      });
      if (!(bytes instanceof Uint8Array) || !bytes.length) throw new Error('The exported PDF is empty.');
      progress.update(null, `Writing ${fileName}…`);
      await bla.fs.write(path, bytes);
      doc.filePath = path;
      doc.name = fileName;
      doc.markSaved(token);
    } catch (err) {
      failure = err;
    } finally {
      progress.close();
      busy.delete(doc);
    }
    if (failure) return handleSaveError(doc, path, failure);
    bus.emit('doc:saved', { doc });
    bla.recent.add(path).catch(() => {});
    ctx.ui.toast(`Saved: ${fileName}`, { type: 'success', timeout: 2600 });
    return true;
  }

  async function handleSaveError(doc, path, err) {
    console.warn('[docs] gagal menyimpan', path, err);
    const fileName = bla.fs.basename(path);
    if (LOCKED_CODES.has(bla.errorCode(err))) {
      const choice = await ctx.ui.dialog({
        title: 'File in Use',
        width: 460,
        className: 'dlg-save-locked',
        body: messageBody(
          'lock',
          `“${fileName}” cannot be overwritten.`,
          'This file is open or locked by another program (for example another PDF viewer or cloud sync). Close the file in that program and try again, or save under another name.'
        ),
        buttons: [
          { id: 'cancel', label: 'Cancel' },
          { id: 'saveas', label: 'Save As…' },
          { id: 'retry', label: 'Try Again', primary: true },
        ],
      });
      if (choice === 'retry') return writeTo(doc, path);
      if (choice === 'saveas') return saveAs(doc);
      return false;
    }
    await ctx.ui.alert('The document could not be saved.', { title: 'Save Failed', detail: util.errorMessage(err), type: 'error' });
    return false;
  }

  /**
   * Writes a COPY of the document (the document itself keeps its file, name and unsaved state).
   * opts: { flattenForms?, encrypt?, title?, suffix? } — forwarded to the exporter. Resolves to the path, or null.
   */
  async function saveCopy(doc = docs.active, opts = {}) {
    if (!doc) return null;
    const base = util.safeFileName(util.stripExt(doc.name), 'Document');
    const folder = doc.filePath ? bla.fs.dirname(doc.filePath) : '';
    const suggested = `${base}${opts.suffix || ' (copy)'}.pdf`;
    const path = await bla.dialog.saveFile({ title: opts.title || 'Save a Copy', defaultPath: folder ? bla.fs.join(folder, suggested) : suggested, filters: PDF_FILTERS });
    if (!path) return null;
    if (findByPath(path)) {
      await ctx.ui.alert(`“${bla.fs.basename(path)}” is open in this app.`, {
        title: 'Cannot Save',
        detail: 'The copy must be saved under another name or location.',
        type: 'error',
      });
      return null;
    }
    if (!(await passGuards(doc, path))) return null;
    const fileName = bla.fs.basename(path);
    const progress = ctx.ui.progress('Saving copy', { text: fileName });
    try {
      const bytes = await ctx.exporter.exportPdf(doc, {
        flattenForms: !!opts.flattenForms,
        encrypt: opts.encrypt === undefined ? doc.encryptOptions() : opts.encrypt || undefined, // copies stay protected; `encrypt: null` = none
        onProgress: (fraction, text) => progress.update(typeof fraction === 'number' ? fraction : null, text),
      });
      progress.update(null, `Writing ${fileName}…`);
      await bla.fs.write(path, bytes);
    } catch (err) {
      progress.close();
      console.warn('[docs] failed to save copy', path, err);
      await ctx.ui.alert('The copy could not be saved.', { title: 'Save Failed', detail: util.errorMessage(err), type: 'error' });
      return null;
    }
    progress.close();
    ctx.ui.toast(`Copy saved: ${fileName}`, {
      type: 'success',
      timeout: 5000,
      action: { label: 'Show in Folder', run: () => bla.shell.showItemInFolder(path) },
    });
    return path;
  }

  // ------------------------------------------------------------------ printing
  /** Prints the document as it looks now: pages, objects and filled form values (baked by the exporter). */
  async function print(doc = docs.active) {
    if (!doc || busy.has(doc)) return false;
    busy.add(doc);
    const progress = ctx.ui.progress('Preparing to print', { text: doc.name });
    let bytes;
    try {
      bytes = await ctx.exporter.exportPdf(doc, {
        flattenForms: true,
        onProgress: (fraction, text) => progress.update(typeof fraction === 'number' ? fraction : null, text),
      });
    } catch (err) {
      progress.close();
      busy.delete(doc);
      console.warn('[docs] gagal menyiapkan cetakan', err);
      await ctx.ui.alert('The document could not be prepared for printing.', { title: 'Print Failed', detail: util.errorMessage(err), type: 'error' });
      return false;
    }
    progress.close();
    try {
      const result = await bla.print(bytes, { title: doc.name });
      return !!(result && result.printed);
    } catch (err) {
      console.warn('[docs] gagal mencetak', err);
      await ctx.ui.alert('The document could not be printed.', { title: 'Print Failed', detail: util.errorMessage(err), type: 'error' });
      return false;
    } finally {
      busy.delete(doc);
    }
  }

  return docs;
}
