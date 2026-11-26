// "Gabungkan File" (file.merge): a large dialog with the list of files to combine.
//
// Every file added to the list becomes a page source of a private, never-registered DocModel ("work document"):
// that gives page counts, thumbnails and the core loader's password dialog for free, and at the end the pages are
// put in list order and written by the ordinary exporter — exactly the code path "Simpan" uses.
//
//   * PDFs and images (an image becomes a one-page PDF first); documents that are open in the app can be added
//     in their current state (objects and form values included: they are exported first).
//   * Damaged / locked files are skipped with a clear note; the rest continues.
//   * Optional bookmark per file: written with pdf-lib after the export (the exporter has no outline support);
//     bookmarks of the first file are kept below its entry.

import { DocModel } from '../../core/docmodel.js';
import { disposeSource } from '../../core/sources.js';
import { PDFLib } from '../../core/pdflib.js';
import { parsePageRanges, pagesLabel } from './ranges.js';
import { FILTERS, loadAsSource, describeFailure } from './files.js';

const THUMB_W = 44;
const THUMB_H = 58;

/**
 * Adds one top-level bookmark per entry to a finished PDF. An existing outline (the first merged file keeps
 * its own) is moved below the entry `nestUnder`, collapsed.
 * @param {Uint8Array} bytes
 * @param {{ title: string, pageIndex: number }[]} entries
 */
export async function addBookmarks(bytes, entries, { nestUnder = 0 } = {}) {
  const { PDFDocument, PDFName, PDFHexString, PDFDict, PDFNumber, PDFRef } = PDFLib;
  if (!entries.length) return bytes;
  const pdf = await PDFDocument.load(bytes, { updateMetadata: false });
  const context = pdf.context;
  const pages = pdf.getPages();
  const N = (name) => PDFName.of(name);
  const catalog = pdf.catalog;
  const oldRef = catalog.get(N('Outlines'));
  const old = oldRef ? context.lookupMaybe(oldRef, PDFDict) : null;

  const rootRef = context.nextRef();
  const refs = entries.map(() => context.nextRef());
  const dicts = entries.map((entry, i) => {
    const page = pages[Math.max(0, Math.min(pages.length - 1, entry.pageIndex))];
    const dict = context.obj({ Title: PDFHexString.fromText(String(entry.title || `File ${i + 1}`)), Parent: rootRef, Dest: [page.ref, N('Fit')] });
    if (i > 0) dict.set(N('Prev'), refs[i - 1]);
    if (i < entries.length - 1) dict.set(N('Next'), refs[i + 1]);
    context.assign(refs[i], dict);
    return dict;
  });

  if (old && dicts[nestUnder]) {
    const first = old.get(N('First'));
    const last = old.get(N('Last'));
    if (first instanceof PDFRef && last instanceof PDFRef) {
      let children = 0;
      const seen = new Set();
      for (let current = first; current instanceof PDFRef && !seen.has(current); ) {
        seen.add(current);
        const item = context.lookupMaybe(current, PDFDict);
        if (!item) break;
        item.set(N('Parent'), refs[nestUnder]);
        children += 1;
        current = item.get(N('Next'));
      }
      if (children) {
        const count = context.lookupMaybe(old.get(N('Count')), PDFNumber);
        const visible = count && count.asNumber() > 0 ? count.asNumber() : children;
        dicts[nestUnder].set(N('First'), first);
        dicts[nestUnder].set(N('Last'), last);
        dicts[nestUnder].set(N('Count'), PDFNumber.of(-visible)); // negative = collapsed
      }
    }
    if (oldRef instanceof PDFRef) context.delete(oldRef);
  }

  context.assign(rootRef, context.obj({ Type: 'Outlines', First: refs[0], Last: refs[refs.length - 1], Count: entries.length }));
  catalog.set(N('Outlines'), rootRef);
  catalog.set(N('PageMode'), N('UseOutlines'));
  return pdf.save({ useObjectStreams: true, updateFieldAppearances: false });
}

export function createMerge(ctx) {
  const { ui, util, bla } = ctx;
  const { el } = util;
  let dialogOpen = false;
  let activeAdd = null; // addInputs of the open dialog

  /**
   * Opens the dialog. opts.inputs: files to start with ([{ path } | { file } | { bytes, name }]).
   * Resolves to { doc } | { path } | null (cancelled).
   */
  async function open(opts = {}) {
    if (dialogOpen) {
      // Already open (e.g. a second "Combine" from Explorer): append the new files to it.
      if (activeAdd && Array.isArray(opts.inputs) && opts.inputs.length) activeAdd(opts.inputs);
      return null;
    }
    dialogOpen = true;
    const work = new DocModel(ctx, { name: 'Combined.pdf' });
    const items = []; // { id, name, size, kind, source, pageCount, range, row, note }
    const skipped = [];
    let busy = 0;
    let closed = false;
    let api = null;
    let outcome = null;
    let dragRow = null;
    const saved = ctx.settings.get('organize.merge', {}) || {};

    // ---------------------------------------------------------------- DOM
    const addBtn = el('button.btn', { type: 'button', dataset: { action: 'add-files' } }, ui.icon('plus'), el('span', { text: 'Add Files…' }));
    const addOpenBtn = el('button.btn', { type: 'button', dataset: { action: 'add-open' } }, ui.icon('files'), el('span', { text: 'Add Open Documents' }), ui.icon('chevron-down', { class: 'org-caret' }));
    const summary = el('div.org-merge-summary', { 'aria-live': 'polite' });
    const list = el('div.org-merge-list', { role: 'list' });
    const empty = el(
      'div.org-merge-empty',
      el('span.org-merge-empty-icon', ui.icon('file-up')),
      el('strong', { text: 'Drop PDF or image files here' }),
      el('span', { text: 'or click “Add Files…”. List order = page order in the result.' })
    );
    const dropLine = el('div.org-merge-dropline', { hidden: true });
    const listBox = el('div.org-merge-listbox', list, empty, dropLine);
    const notice = el('div.form-info.is-warning.org-merge-notice', { hidden: true });
    const targetTab = el('input', { type: 'radio', name: 'org-merge-target', value: 'tab' });
    const targetFile = el('input', { type: 'radio', name: 'org-merge-target', value: 'file' });
    (saved.target === 'file' ? targetFile : targetTab).checked = true;
    const bookmarks = el('input', { type: 'checkbox' });
    bookmarks.checked = saved.bookmarks !== false;
    const options = el(
      'div.org-merge-options',
      el(
        'div.org-merge-option',
        el('div.field-label', { text: 'Combined result' }),
        el('div.radio-group', el('label.radio', targetTab, el('span', { text: 'Open as a new tab (unsaved)' })), el('label.radio', targetFile, el('span', { text: 'Save directly to a file…' })))
      ),
      el('div.org-merge-option', el('div.field-label', { text: 'Bookmark' }), el('label.checkbox', bookmarks, el('span', { text: 'Create a bookmark for each file' })), el('div.field-hint', { text: 'Each file name becomes a bookmark pointing to its first page.' }))
    );
    const body = el('div.org-merge', el('div.org-merge-top', addBtn, addOpenBtn, el('span.org-grow'), summary), listBox, notice, options);

    // ---------------------------------------------------------------- items
    const readRange = (item) => {
      const text = item.range.value.trim();
      if (!text) return { ok: true, indices: Array.from({ length: item.pageCount }, (_, i) => i) };
      return parsePageRanges(text, item.pageCount);
    };

    function paintSummary() {
      let pages = 0;
      let invalid = 0;
      for (const item of items) {
        const r = readRange(item);
        if (r.ok) pages += r.indices.length;
        else invalid += 1;
      }
      const parts = [];
      if (busy) parts.push('Reading files…');
      parts.push(items.length ? `${items.length.toLocaleString('en-US')} file${items.length === 1 ? '' : 's'} · ${pagesLabel(pages)}${invalid ? ' (some ranges are invalid)' : ''}` : 'No files yet');
      summary.textContent = parts.join('  ·  ');
      empty.hidden = items.length > 0;
      list.hidden = items.length === 0;
      if (api) {
        api.setButtonEnabled('merge', items.length > 0 && !busy);
        const btn = api.button('merge');
        if (btn) btn.textContent = items.length ? `Combine ${pagesLabel(pages)}` : 'Combine';
      }
      addOpenBtn.hidden = !ctx.docs.list.length;
    }

    function paintNotice() {
      notice.hidden = !skipped.length;
      if (!skipped.length) return;
      const clear = el('button.btn-link', { type: 'button', text: 'Close', onclick: () => {
        skipped.length = 0;
        paintNotice();
      } });
      notice.replaceChildren(
        ui.icon('triangle-alert'),
        el('div.org-merge-notice-text', el('strong', { text: skipped.length === 1 ? '1 file skipped' : `${skipped.length} files skipped` }), el('div.org-prewrap', { text: skipped.map((s) => `• ${s.name} — ${s.reason}`).join('\n') })),
        clear
      );
    }

    function renumber() {
      items.forEach((item, i) => {
        item.no.textContent = String(i + 1);
        if (item.row.parentNode !== list || list.children[i] !== item.row) list.insertBefore(item.row, list.children[i] || null);
      });
      paintSummary();
    }

    function removeItem(item) {
      const index = items.indexOf(item);
      if (index < 0) return;
      items.splice(index, 1);
      item.row.remove();
      work.sources.delete(item.source.id);
      if (work.primarySourceId === item.source.id) work.primarySourceId = null;
      disposeSource(item.source);
      renumber();
    }

    function moveItem(item, toIndex) {
      const from = items.indexOf(item);
      const to = util.clamp(toIndex, 0, items.length - 1);
      if (from < 0 || from === to) return;
      items.splice(from, 1);
      items.splice(to, 0, item);
      renumber();
    }

    async function renderThumb(item) {
      try {
        const page = await item.source.getPage(0);
        const base = page.getViewport({ scale: 1 });
        const dpr = Math.max(1, window.devicePixelRatio || 1);
        const fit = Math.min(THUMB_W / base.width, THUMB_H / base.height);
        const viewport = page.getViewport({ scale: fit * dpr });
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(viewport.width));
        canvas.height = Math.max(1, Math.round(viewport.height));
        canvas.style.width = `${Math.round(base.width * fit)}px`;
        canvas.style.height = `${Math.round(base.height * fit)}px`;
        await page.render({ canvas, viewport, background: '#ffffff' }).promise;
        if (!closed && items.includes(item)) item.thumb.replaceChildren(canvas);
      } catch (err) {
        if (!closed) console.warn('[organize] combine list thumbnail failed:', err);
      }
    }

    function buildRow(item) {
      item.no = el('span.org-merge-no');
      item.thumb = el('div.org-merge-thumb', ui.icon(item.kind === 'image' ? 'image' : 'file-text'));
      item.range = el('input.input.input-sm', { type: 'text', placeholder: 'All', spellcheck: false, autocomplete: 'off', 'aria-label': `Page range for ${item.name}`, disabled: item.pageCount === 1 });
      item.error = el('div.field-error', { hidden: true, role: 'alert' });
      const grip = el('button.org-merge-grip', { type: 'button', 'aria-label': `Reorder ${item.name}: drag, or press the up/down arrows` }, ui.icon('grip-vertical'));
      ui.setTip(grip, 'Drag to reorder', '↑ ↓');
      const remove = el('button.btn.btn-icon.btn-sm', { type: 'button', dataset: { action: 'remove' }, 'aria-label': `Remove ${item.name} from the list` }, ui.icon('x'));
      ui.setTip(remove, 'Remove from list');
      const sub = [pagesLabel(item.pageCount), util.formatBytes(item.size)];
      if (item.kind === 'image') sub.push('image');
      if (item.fromOpen) sub.push('open document');
      if (item.source.password) sub.push('opened with password');
      const name = el('div.org-file-name.truncate', { text: item.name });
      ui.setTip(name, item.path || item.name);
      item.row = el(
        'div.org-merge-row',
        { role: 'listitem', dataset: { id: item.id } },
        grip,
        item.no,
        item.thumb,
        el('div.org-file-text', name, el('div.org-file-sub', { text: sub.join(' · ') })),
        el('label.org-file-range', el('span', { text: 'Pages' }), item.range),
        remove,
        item.error
      );
      item.range.addEventListener('input', () => {
        item.range.classList.remove('is-invalid');
        item.error.hidden = true;
        paintSummary();
      });
      remove.addEventListener('click', () => removeItem(item));
      grip.addEventListener('keydown', (e) => {
        if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
        e.preventDefault();
        moveItem(item, items.indexOf(item) + (e.key === 'ArrowDown' ? 1 : -1));
        grip.focus();
      });
      list.append(item.row);
      renderThumb(item);
    }

    /** Loads inputs one by one; failures are noted and never stop the rest. */
    async function addInputs(inputs, extra = {}) {
      if (!inputs.length || closed) return;
      busy += 1;
      paintSummary();
      try {
        for (const input of inputs) {
          if (closed) return;
          const name = (input && (input.name || (input.file && input.file.name) || (input.path && bla.fs.basename(input.path)))) || 'File';
          try {
            const loaded = await loadAsSource(ctx, work, input);
            if (closed) return;
            const item = { id: util.uid('merge'), ...loaded, ...extra };
            items.push(item);
            buildRow(item);
            renumber();
          } catch (err) {
            if (closed) return;
            if (ctx.pdfjs.isCancelled(err)) skipped.push({ name, reason: 'locked — no password entered' });
            else skipped.push({ name, reason: describeFailure(ctx, err, name) });
            paintNotice();
          }
        }
      } finally {
        busy -= 1;
        if (!closed) paintSummary();
      }
    }

    async function addOpenDocs(docs) {
      if (closed) return;
      busy += 1;
      paintSummary();
      try {
        for (const doc of docs) {
          if (closed || doc.disposed) continue;
          try {
            // The document as it is right now (objects, form values, page order) — baked by the exporter.
            const bytes = await ctx.exporter.exportPdf(doc);
            await addInputs([{ bytes, name: doc.name || 'Document.pdf' }], { fromOpen: true, path: doc.filePath || null });
          } catch (err) {
            skipped.push({ name: doc.name, reason: describeFailure(ctx, err, doc.name) });
            paintNotice();
          }
        }
      } finally {
        busy -= 1;
        if (!closed) paintSummary();
      }
    }

    addBtn.addEventListener('click', async () => {
      try {
        const files = await bla.dialog.openFiles({ title: 'Add Files to Combine', filters: FILTERS.any, multi: true });
        await addInputs(files);
      } catch (err) {
        ui.toast(util.errorMessage(err), { type: 'error' });
      }
    });
    addOpenBtn.addEventListener('click', () => {
      const docs = ctx.docs.list.filter((d) => d.isDocModel && !d.disposed);
      const menu = docs.map((doc) => ({ label: `${doc.name}${doc.dirty ? ' •' : ''}`, icon: 'file-text', run: () => addOpenDocs([doc]) }));
      if (docs.length > 1) menu.push({ separator: true }, { label: `All open documents (${docs.length})`, icon: 'files', run: () => addOpenDocs(docs) });
      ui.popupMenu(addOpenBtn, menu, { align: 'start' });
    });

    // ---------------------------------------------------------------- reorder by dragging a row
    function rowIndexAt(clientY) {
      const rows = items.map((item) => item.row.getBoundingClientRect());
      for (let i = 0; i < rows.length; i++) if (clientY < rows[i].top + rows[i].height / 2) return i;
      return rows.length;
    }
    function paintDropLine(gap) {
      const host = listBox.getBoundingClientRect();
      const rows = items.map((item) => item.row.getBoundingClientRect());
      const y = !rows.length ? host.top : gap >= rows.length ? rows[rows.length - 1].bottom : rows[gap].top;
      dropLine.hidden = false;
      dropLine.style.top = `${y - host.top + listBox.scrollTop - 1}px`;
    }
    list.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || e.target.closest('input, .btn')) return;
      const row = e.target.closest('.org-merge-row');
      const item = row && items.find((it) => it.row === row);
      if (!item) return;
      dragRow = { item, y: e.clientY, pointerId: e.pointerId, started: false, gap: -1 };
    });
    list.addEventListener('pointermove', (e) => {
      if (!dragRow) return;
      if (!(e.buttons & 1)) {
        endRowDrag(false);
        return;
      }
      if (!dragRow.started) {
        if (Math.abs(e.clientY - dragRow.y) < 5 || items.length < 2) return;
        dragRow.started = true;
        list.setPointerCapture(dragRow.pointerId);
        dragRow.item.row.classList.add('is-dragging');
        listBox.classList.add('is-reordering');
      }
      dragRow.gap = rowIndexAt(e.clientY);
      paintDropLine(dragRow.gap);
      const box = listBox.getBoundingClientRect();
      if (e.clientY < box.top + 24) listBox.scrollTop -= 12;
      else if (e.clientY > box.bottom - 24) listBox.scrollTop += 12;
    });
    function endRowDrag(commit) {
      if (!dragRow) return;
      const d = dragRow;
      dragRow = null;
      if (d.started) {
        try {
          list.releasePointerCapture(d.pointerId);
        } catch {
          /* already released */
        }
        d.item.row.classList.remove('is-dragging');
        listBox.classList.remove('is-reordering');
        dropLine.hidden = true;
        if (commit && d.gap >= 0) {
          const from = items.indexOf(d.item);
          moveItem(d.item, d.gap > from ? d.gap - 1 : d.gap);
        }
      }
    }
    list.addEventListener('pointerup', () => endRowDrag(true));
    list.addEventListener('pointercancel', () => endRowDrag(false));

    // ---------------------------------------------------------------- files dropped from Explorer
    const hasFiles = (e) => !!e.dataTransfer && [...e.dataTransfer.types].includes('Files');
    listBox.addEventListener('dragover', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
      listBox.classList.add('is-file-drag');
    });
    listBox.addEventListener('dragleave', (e) => {
      if (!listBox.contains(e.relatedTarget)) listBox.classList.remove('is-file-drag');
    });
    listBox.addEventListener('drop', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      listBox.classList.remove('is-file-drag');
      addInputs([...e.dataTransfer.files].map((file) => ({ file })));
    });

    // ---------------------------------------------------------------- merge
    function uniqueTabName() {
      const names = new Set(ctx.docs.list.map((d) => d.name));
      if (!names.has('Combined.pdf')) return 'Combined.pdf';
      for (let n = 2; ; n++) if (!names.has(`Combined ${n}.pdf`)) return `Combined ${n}.pdf`;
    }

    async function run() {
      if (busy || !items.length) return false;
      // 1. ranges
      const specs = [];
      const entries = [];
      let firstBad = null;
      for (const item of items) {
        const parsed = readRange(item);
        item.range.classList.toggle('is-invalid', !parsed.ok);
        item.error.hidden = parsed.ok;
        item.error.textContent = parsed.ok ? '' : parsed.error;
        if (!parsed.ok) {
          firstBad = firstBad || item;
          continue;
        }
        entries.push({ title: util.stripExt(item.name), pageIndex: specs.length });
        for (const index of parsed.indices) specs.push({ sourceId: item.source.id, sourceIndex: index });
      }
      if (firstBad) {
        firstBad.row.scrollIntoView({ block: 'nearest' });
        firstBad.range.focus();
        return false;
      }
      const toFile = targetFile.checked;
      const withBookmarks = bookmarks.checked;
      ctx.settings.set('organize.merge', { target: toFile ? 'file' : 'tab', bookmarks: withBookmarks });

      // 2. where to
      let path = null;
      if (toFile) {
        path = await bla.dialog.saveFile({ title: 'Save Combined File', defaultPath: 'Combined.pdf', filters: FILTERS.pdf });
        if (!path || closed) return false;
        if (ctx.docs.findByPath(path)) {
          await ui.alert(`“${bla.fs.basename(path)}” is open in this app.`, { title: 'Cannot Save', detail: 'Save the combined file under another name or location.', type: 'error' });
          return false;
        }
      }

      // 3. pages in list order → exporter (→ bookmarks) → tab / file
      const progress = ui.progress('Combining files', { cancellable: true, text: `${items.length} file(s), ${pagesLabel(specs.length)}…` });
      busy += 1;
      paintSummary();
      try {
        const previous = work.pages.map((p) => p.id);
        work.insertPages(0, specs);
        if (previous.length) work.removePages(previous);
        work.primarySourceId = items[0].source.id; // the first file is edited in place: its form stays fillable
        let bytes = await ctx.exporter.exportPdf(work, { onProgress: (fraction, text) => progress.update(typeof fraction === 'number' ? fraction * (withBookmarks ? 0.85 : 0.95) : null, text) });
        if (progress.cancelled || closed) return cancelled();
        if (withBookmarks) {
          progress.update(0.9, 'Creating bookmarks…');
          bytes = await addBookmarks(bytes, entries, { nestUnder: 0 });
          if (progress.cancelled || closed) return cancelled();
        }
        if (path) {
          progress.update(0.97, `Writing ${bla.fs.basename(path)}…`);
          await bla.fs.write(path, bytes);
          outcome = { path, pages: specs.length, files: items.length };
          progress.close();
          ui.toast(`${items.length} file(s) combined into “${bla.fs.basename(path)}” (${pagesLabel(specs.length)}).`, {
            type: 'success',
            timeout: 9000,
            action: { label: 'Open', run: () => ctx.docs.openPaths([path]) },
          });
        } else {
          progress.update(0.97, 'Opening result…');
          const doc = await ctx.docs.openBytes(bytes, uniqueTabName());
          outcome = { doc, pages: specs.length, files: items.length };
          progress.close();
          ui.toast(`${items.length} file(s) combined (${pagesLabel(specs.length)}). The result is not saved yet.`, { type: 'success', timeout: 6000 });
        }
        return true;
      } catch (err) {
        progress.close();
        console.warn('[organize] combine failed:', err);
        await ui.alert('The files could not be combined.', { title: 'Combine Failed', detail: util.errorMessage(err), type: 'error' });
        return false;
      } finally {
        progress.close();
        busy -= 1;
        if (!closed) paintSummary();
      }

      function cancelled() {
        progress.close();
        ui.toast('Combine cancelled.', { type: 'info', timeout: 3000 });
        return false;
      }
    }

    // ---------------------------------------------------------------- dialog
    const promise = ui.dialog({
      title: 'Combine Files',
      width: 780,
      className: 'org-dlg-merge',
      body,
      footerNote: 'Drag rows to change the order.',
      buttons: [
        { id: 'cancel', label: 'Cancel' },
        { id: 'merge', label: 'Combine', primary: true, disabled: true, onClick: () => run() },
      ],
      onOpen: (a) => {
        api = a;
      },
      onClose: () => {
        closed = true;
        dialogOpen = false;
        activeAdd = null;
        endRowDrag(false);
        // let pending loads notice `closed` before the sources go away
        setTimeout(() => work.dispose(), 0);
      },
    });
    paintSummary();
    activeAdd = (inputs) => addInputs(inputs);
    if (Array.isArray(opts.inputs) && opts.inputs.length) addInputs(opts.inputs);
    const result = await promise;
    return result === 'merge' ? outcome : null;
  }

  return { open, addBookmarks };
}
