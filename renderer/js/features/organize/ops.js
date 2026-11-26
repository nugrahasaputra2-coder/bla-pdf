// Page operations of the organize feature: rotate, delete, duplicate, reverse, insert (blank / from PDF / from
// image), replace, extract. Every operation is ONE undo step on the DocModel (doc.transact) and goes through the
// DocModel API only. Dialogs and messages live here so that commands, the organize view, the gap "+" button and
// file drops all behave the same.

import { pageVisualSize } from '../../core/geometry.js';
import { parsePageRanges, formatPageRanges, pagesLabel } from './ranges.js';
import { FILTERS, mm, pt, loadManyAsSources, releaseSources, skippedText } from './files.js';

const SIZE_LABELS = { A4: 'A4 (210 × 297 mm)', A3: 'A3 (297 × 420 mm)', A5: 'A5 (148 × 210 mm)', Letter: 'Letter (216 × 279 mm)', Legal: 'Legal (216 × 356 mm)' };

/**
 * @param ctx
 * @param {{ reveal(doc, pageIds): void }} env  `reveal` selects pages and brings them into view in whichever
 *        document view is on screen.
 */
export function createOps(ctx, env) {
  const { ui, util, bla } = ctx;
  const { el } = util;

  const undoAction = () => ({ label: 'Undo', run: () => ctx.commands.run('edit.undo', { source: 'ui' }).catch(() => {}) });
  const indicesOf = (doc, ids) => ids.map((id) => doc.indexOfPage(id)).filter((i) => i >= 0).sort((a, b) => a - b);
  const idsAt = (doc, indices) => indices.map((i) => doc.pages[i].id);
  const baseName = (doc) => util.safeFileName(util.stripExt(doc.name), 'Document');

  // ------------------------------------------------------------------ small controls shared by the dialogs
  /** Text box for a page range with validation. `allowEmpty`: an empty box means "all pages". */
  function rangeControl({ value = '', count, placeholder = '', allowEmpty = false, label = 'Page range' }) {
    const input = el('input.input', { type: 'text', value, placeholder, spellcheck: false, autocomplete: 'off', 'aria-label': label });
    const error = el('div.field-error', { hidden: true, role: 'alert' });
    const read = () => {
      const text = input.value.trim();
      if (!text && allowEmpty) return { ok: true, indices: Array.from({ length: count }, (_, i) => i), groups: [], error: null, all: true };
      return parsePageRanges(text, count);
    };
    const validate = () => {
      const result = read();
      input.classList.toggle('is-invalid', !result.ok);
      error.hidden = result.ok;
      error.textContent = result.ok ? '' : result.error;
      return result;
    };
    input.addEventListener('input', () => {
      input.classList.remove('is-invalid');
      error.hidden = true;
    });
    return { input, error, read, validate };
  }

  /** "Posisi" row: before / after page N, at the start, at the end. */
  function positionControl(doc, refIndex, where = 'after') {
    const count = doc.pages.length;
    const options = [
      ['after', 'After page'],
      ['before', 'Before page'],
      ['start', 'At the beginning'],
      ['end', 'At the end'],
    ];
    const select = el('select.select', { 'aria-label': 'Insert position' }, options.map(([value, text]) => el('option', { value, text })));
    select.value = where;
    const number = el('input.input', { type: 'number', min: 1, max: count, step: 1, value: String(util.clamp(refIndex + 1, 1, count)), 'aria-label': 'Reference page number' });
    const total = el('span.org-pos-total', { text: `of ${count}` });
    const numberBox = el('div.org-pos-number', number, total);
    const error = el('div.field-error', { hidden: true, role: 'alert' });
    const sync = () => {
      numberBox.hidden = select.value === 'start' || select.value === 'end';
      error.hidden = true;
      number.classList.remove('is-invalid');
    };
    select.addEventListener('change', sync);
    number.addEventListener('input', sync);
    sync();
    const node = el('div.field.org-pos', el('label.field-label', { text: 'Position' }), el('div.org-pos-row', select, numberBox), error);
    return {
      node,
      select,
      number,
      resolve() {
        if (select.value === 'start') return { ok: true, at: 0 };
        if (select.value === 'end') return { ok: true, at: count };
        const n = Number(number.value);
        if (!Number.isInteger(n) || n < 1 || n > count) {
          number.classList.add('is-invalid');
          error.hidden = false;
          error.textContent = `Enter a page number from 1 to ${count}.`;
          number.focus();
          return { ok: false };
        }
        return { ok: true, at: select.value === 'before' ? n - 1 : n };
      },
    };
  }

  /** "di awal dokumen" / "di antara halaman 3 dan 4" / "di akhir dokumen" */
  function describeGap(doc, at) {
    const count = doc.pages.length;
    if (at <= 0) return 'at the beginning of the document';
    if (at >= count) return 'at the end of the document';
    return `between pages ${at} and ${at + 1}`;
  }

  /** Default insertion point: right after the last target page (end of the document without one). */
  function defaultRefIndex(doc, ids) {
    const indices = indicesOf(doc, ids || []);
    return indices.length ? indices[indices.length - 1] : doc.pages.length - 1;
  }

  async function reportSkipped(skipped, title = 'Some Files Skipped') {
    if (!skipped.length) return;
    await ui.alert(skipped.length === 1 ? '1 file could not be used and was skipped.' : `${skipped.length} files could not be used and were skipped.`, {
      title,
      detail: skippedText(skipped),
      type: 'error',
    });
  }

  // ------------------------------------------------------------------ rotate / delete / duplicate / reverse
  function rotate(doc, ids, delta) {
    if (!doc || !ids.length) return;
    doc.rotatePages(ids, delta);
  }

  /**
   * Removes pages. confirm: 'always' | 'many' (ask only for more than one page) | 'never'.
   * Removing every page is refused with an explanation.
   */
  async function remove(doc, pageIds, { confirm = 'many' } = {}) {
    if (!doc) return false;
    const ids = pageIds.filter((id) => doc.indexOfPage(id) >= 0);
    if (!ids.length) return false;
    if (ids.length >= doc.pages.length) {
      await ui.alert('Not all pages can be deleted.', {
        title: 'Delete Pages',
        detail: 'A document must have at least one page. Select fewer pages, or close the document if you no longer need it.',
      });
      return false;
    }
    const first = doc.indexOfPage(ids[0]) + 1;
    if (confirm === 'always' || (confirm === 'many' && ids.length > 1)) {
      const ok = await ui.confirm(ids.length === 1 ? `Delete page ${first}?` : `Delete ${pagesLabel(ids.length)}?`, {
        title: 'Delete Pages',
        detail: ids.length === 1 ? 'You can still undo this with Undo (Ctrl+Z).' : `Pages ${formatPageRanges(indicesOf(doc, ids))} will be deleted. You can still undo this with Undo (Ctrl+Z).`,
        okLabel: 'Delete',
        danger: true,
      });
      if (!ok) return false;
      if (doc.disposed) return false;
    }
    const alive = ids.filter((id) => doc.indexOfPage(id) >= 0);
    if (!alive.length || alive.length >= doc.pages.length) return false;
    doc.removePages(alive);
    ui.toast(alive.length === 1 ? `Page ${first} deleted.` : `${pagesLabel(alive.length)} deleted.`, { type: 'success', timeout: 4500, action: undoAction() });
    return true;
  }

  function duplicate(doc, ids) {
    if (!doc || !ids.length) return [];
    const copies = doc.duplicatePages(ids);
    if (copies.length) {
      env.reveal(doc, copies.map((p) => p.id));
      ui.toast(`${pagesLabel(copies.length)} duplicated.`, { type: 'success', timeout: 2400 });
    }
    return copies;
  }

  /** Makes the page order equal to `targetIds` using doc.movePages only (call inside a transaction). */
  function applyOrder(doc, targetIds) {
    for (let i = 0; i < targetIds.length; i++) {
      if (doc.pages[i].id !== targetIds[i]) doc.movePages([targetIds[i]], i);
    }
  }

  /** Reverses the order of the given pages among their own positions (fewer than two ids: the whole document). */
  function reverse(doc, ids) {
    if (!doc || doc.pages.length < 2) return false;
    const set = ids && ids.length >= 2 ? new Set(ids) : null;
    const order = doc.pages.map((p) => p.id);
    const positions = [];
    order.forEach((id, i) => {
      if (!set || set.has(id)) positions.push(i);
    });
    if (positions.length < 2) return false;
    const target = order.slice();
    positions.forEach((position, i) => {
      target[position] = order[positions[positions.length - 1 - i]];
    });
    doc.transact('Reverse page order', () => applyOrder(doc, target));
    ui.toast(set && positions.length < order.length ? `Order of ${pagesLabel(positions.length)} selected reversed.` : `Order of all ${pagesLabel(positions.length)} reversed.`, { type: 'success', timeout: 4000, action: undoAction() });
    return true;
  }

  /** "Putar Halaman…": a range, a direction and an optional filter (even / odd / portrait / landscape). */
  async function rotateDialog(doc, ids) {
    if (!doc) return false;
    const count = doc.pages.length;
    const preset = indicesOf(doc, ids || []);
    const values = await ui.form({
      title: 'Rotate Pages',
      width: 440,
      submitLabel: 'Rotate',
      fields: [
        {
          name: 'direction',
          label: 'Direction',
          type: 'segmented',
          value: 90,
          options: [
            { value: 270, label: '90° counterclockwise', icon: 'rotate-ccw' },
            { value: 90, label: '90° clockwise', icon: 'rotate-cw' },
            { value: 180, label: '180°' },
          ],
        },
        {
          name: 'range',
          label: 'Pages',
          type: 'text',
          value: preset.length ? formatPageRanges(preset) : `1-${count}`,
          hint: `Example: 1-5, 8, 12-  ·  this document has ${pagesLabel(count)}`,
          required: true,
          autofocus: true,
          validate: (v) => {
            const r = parsePageRanges(v, count);
            return r.ok ? null : r.error;
          },
        },
        {
          name: 'filter',
          label: 'Apply to',
          type: 'select',
          value: 'all',
          options: [
            { value: 'all', label: 'All pages in range' },
            { value: 'even', label: 'Even pages only' },
            { value: 'odd', label: 'Odd pages only' },
            { value: 'portrait', label: 'Portrait pages only' },
            { value: 'landscape', label: 'Landscape pages only' },
          ],
        },
      ],
      validate: (v) => {
        const r = parsePageRanges(v.range, count);
        if (!r.ok) return null;
        return filterIndices(doc, r.indices, v.filter).length ? null : 'No pages in that range match the “Apply to” choice.';
      },
    });
    if (!values || doc.disposed) return false;
    const parsed = parsePageRanges(values.range, doc.pages.length);
    if (!parsed.ok) return false;
    const targets = idsAt(doc, filterIndices(doc, parsed.indices, values.filter));
    if (!targets.length) return false;
    doc.rotatePages(targets, values.direction);
    env.reveal(doc, targets);
    ui.toast(`${pagesLabel(targets.length)} rotated.`, { type: 'success', timeout: 4000, action: undoAction() });
    return true;
  }

  function filterIndices(doc, indices, filter) {
    return indices.filter((i) => {
      if (filter === 'even') return i % 2 === 1;
      if (filter === 'odd') return i % 2 === 0;
      if (filter === 'portrait' || filter === 'landscape') {
        const vis = pageVisualSize(doc.pages[i]);
        return filter === 'landscape' ? vis.w > vis.h : vis.w <= vis.h;
      }
      return true;
    });
  }

  // ------------------------------------------------------------------ insert: blank pages
  function insertSpecs(doc, at, specs, label) {
    const pages = doc.transact(label, () => doc.insertPages(at, specs));
    env.reveal(doc, pages.map((p) => p.id));
    return pages;
  }

  /** One blank page with the displayed size of the reference page, without asking anything. */
  function insertBlankQuick(doc, at, refPageId) {
    if (!doc) return null;
    const ref = doc.pageById(refPageId) || doc.pages[util.clamp(at - 1, 0, doc.pages.length - 1)];
    const size = ref ? pageVisualSize(ref) : { w: 595.28, h: 841.89 };
    const [page] = insertSpecs(doc, at, [{ blank: { width: size.w, height: size.h } }], 'Insert blank page');
    return page || null;
  }

  /**
   * "Sisipkan Halaman Kosong…": size (same as the reference page / A4 / A3 / A5 / Letter / Legal / custom mm),
   * orientation, how many, and where (unless `at` is fixed, e.g. from the "+" button between two pages).
   */
  async function insertBlankDialog(doc, { at = null, refPageId = null, targetIds = [] } = {}) {
    if (!doc) return null;
    const count = doc.pages.length;
    const refIndex = refPageId && doc.indexOfPage(refPageId) >= 0 ? doc.indexOfPage(refPageId) : at !== null ? util.clamp(at - 1, 0, count - 1) : defaultRefIndex(doc, targetIds);
    const ref = doc.pages[refIndex];
    const vis = pageVisualSize(ref);
    const saved = ctx.settings.get('organize.blank', {}) || {};
    const sizes = ctx.exporter.PAGE_SIZES;
    const fixed = at !== null;
    const values = await ui.form({
      title: 'Insert Blank Pages',
      width: 460,
      submitLabel: 'Insert',
      fields: [
        {
          name: 'size',
          label: 'Page size',
          type: 'select',
          value: saved.size && (saved.size === 'same' || saved.size === 'custom' || sizes[saved.size]) ? saved.size : 'same',
          options: [
            { value: 'same', label: `Same as page ${refIndex + 1} (${mm(vis.w)} × ${mm(vis.h)} mm)` },
            ...Object.keys(sizes).map((key) => ({ value: key, label: SIZE_LABELS[key] || key })),
            { value: 'custom', label: 'Custom size…' },
          ],
        },
        { name: 'width', label: 'Width', type: 'number', unit: 'mm', min: 10, max: 5000, step: 1, half: true, required: true, value: saved.width || mm(vis.w), visibleIf: { size: 'custom' } },
        { name: 'height', label: 'Height', type: 'number', unit: 'mm', min: 10, max: 5000, step: 1, half: true, required: true, value: saved.height || mm(vis.h), visibleIf: { size: 'custom' } },
        {
          name: 'orientation',
          label: 'Orientation',
          type: 'segmented',
          value: saved.orientation === 'landscape' ? 'landscape' : 'portrait',
          options: [
            { value: 'portrait', label: 'Portrait' },
            { value: 'landscape', label: 'Landscape' },
          ],
          visibleIf: (v) => v.size !== 'same' && v.size !== 'custom',
        },
        { name: 'count', label: 'Number of pages', type: 'number', integer: true, min: 1, max: 500, step: 1, value: 1, required: true, half: !fixed },
        ...(fixed
          ? [{ type: 'info', text: `New pages are inserted ${describeGap(doc, at)}.` }]
          : [
              {
                name: 'where',
                label: 'Position',
                type: 'select',
                half: true,
                value: 'after',
                options: [
                  { value: 'after', label: 'After page…' },
                  { value: 'before', label: 'Before page…' },
                  { value: 'start', label: 'At the beginning' },
                  { value: 'end', label: 'At the end' },
                ],
              },
              {
                name: 'pageNo',
                label: `Reference page (1–${count})`,
                type: 'number',
                integer: true,
                min: 1,
                max: count,
                step: 1,
                value: refIndex + 1,
                required: true,
                visibleIf: (v) => v.where === 'after' || v.where === 'before',
              },
            ]),
      ],
    });
    if (!values || doc.disposed) return null;
    ctx.settings.set('organize.blank', { size: values.size, orientation: values.orientation, width: values.width, height: values.height });
    let width;
    let height;
    if (values.size === 'same') {
      width = vis.w;
      height = vis.h;
    } else if (values.size === 'custom') {
      width = pt(values.width);
      height = pt(values.height);
    } else {
      const [a, b] = sizes[values.size] || sizes.A4;
      const short = Math.min(a, b);
      const long = Math.max(a, b);
      width = values.orientation === 'landscape' ? long : short;
      height = values.orientation === 'landscape' ? short : long;
    }
    let index = at;
    if (!fixed) {
      const n = util.clamp(Number(values.pageNo) || 1, 1, doc.pages.length);
      index = values.where === 'start' ? 0 : values.where === 'end' ? doc.pages.length : values.where === 'before' ? n - 1 : n;
    }
    const total = util.clamp(Math.round(values.count) || 1, 1, 500);
    const specs = Array.from({ length: total }, () => ({ blank: { width, height } }));
    const pages = insertSpecs(doc, util.clamp(index, 0, doc.pages.length), specs, total > 1 ? 'Insert blank pages' : 'Insert blank page');
    ui.toast(`Inserted ${pagesLabel(pages.length)} (blank).`, { type: 'success', timeout: 4000, action: undoAction() });
    return pages;
  }

  // ------------------------------------------------------------------ insert: from PDF files / images
  /** Dialog listing the loaded files with a page range each, plus the insertion point. → { at, specs } | null */
  async function insertFilesDialog(doc, loaded, { at = null, refIndex = 0, skipped = [], title = 'Insert from File' } = {}) {
    const rows = loaded.map((item) => {
      const range = rangeControl({ count: item.pageCount, allowEmpty: true, placeholder: 'All', label: `Page range for ${item.name}` });
      if (item.pageCount === 1) range.input.disabled = true;
      const sub = `${pagesLabel(item.pageCount)}${item.kind === 'image' ? ' · image' : ''}${item.source.password ? ' · opened with password' : ''}`;
      const node = el(
        'div.org-file-row',
        el('span.org-file-icon', ui.icon(item.kind === 'image' ? 'image' : 'file-text')),
        el('div.org-file-text', el('div.org-file-name.truncate', { text: item.name }), el('div.org-file-sub', { text: sub })),
        el('label.org-file-range', el('span', { text: 'Pages' }), range.input),
        range.error
      );
      ui.setTip(node.querySelector('.org-file-name'), item.name);
      return { item, range, node };
    });
    const position = at === null ? positionControl(doc, refIndex) : null;
    const body = el(
      'div.org-insert',
      el('div.org-file-list', rows.map((r) => r.node)),
      el('div.field-hint', { text: 'Leave “Pages” empty to take all pages. Example range: 1-3, 5, 8-' }),
      position ? position.node : el('div.form-info', ui.icon('info'), el('span', { text: `Pages are inserted ${describeGap(doc, at)}.` })),
      skipped.length ? el('div.form-info.is-warning', ui.icon('triangle-alert'), el('span.org-prewrap', { text: `Skipped:\n${skippedText(skipped)}` })) : null
    );
    let plan = null;
    const result = await ui.dialog({
      title,
      width: 560,
      className: 'org-dlg-insert',
      body,
      buttons: [
        { id: 'cancel', label: 'Cancel' },
        {
          id: 'ok',
          label: 'Insert',
          primary: true,
          onClick: () => {
            const specs = [];
            let firstBad = null;
            for (const row of rows) {
              const parsed = row.range.validate();
              if (!parsed.ok) {
                firstBad = firstBad || row.range.input;
                continue;
              }
              for (const index of parsed.indices) specs.push({ sourceId: row.item.source.id, sourceIndex: index });
            }
            if (firstBad) {
              firstBad.focus();
              return false;
            }
            let index = at;
            if (position) {
              const resolved = position.resolve();
              if (!resolved.ok) return false;
              index = resolved.at;
            }
            plan = { at: index, specs };
            return true;
          },
        },
      ],
    });
    return result === 'ok' ? plan : null;
  }

  /**
   * Inserts pages of PDF files and/or images.
   * opts: kind 'any' | 'pdf' | 'image' · inputs (skip the open dialog; [{ path } | { file } | { bytes, name }]) ·
   *       at (fixed gap) · targetIds (default position: after the last of them) · dialog: false = all pages at `at`.
   */
  async function insertFromFiles(doc, opts = {}) {
    if (!doc) return null;
    const kind = opts.kind || 'any';
    let inputs = opts.inputs;
    if (!inputs) {
      const titles = { pdf: 'Insert Pages from PDF', image: 'Insert Images as Pages', any: 'Insert from File' };
      inputs = await bla.dialog.openFiles({ title: titles[kind], filters: FILTERS[kind], multi: true });
    }
    if (!inputs || !inputs.length || doc.disposed) return null;

    const previousPrimary = doc.primarySourceId;
    // Not a modal progress dialog: reading may open the password dialog of the core loader, which a second
    // modal on top would block. A plain note is enough (and only when reading takes a while).
    let note = null;
    const noteTimer = setTimeout(() => {
      note = ui.toast(inputs.length > 1 ? `Reading ${inputs.length} file(s)…` : 'Reading file…', { type: 'info', timeout: 0 });
    }, 700);
    let result;
    try {
      result = await loadManyAsSources(ctx, doc, inputs, { accept: kind === 'any' ? undefined : [kind] });
    } finally {
      clearTimeout(noteTimer);
      if (note) note.close();
    }
    const { loaded, skipped } = result;
    const sources = loaded.map((item) => item.source);
    if (doc.disposed) return null;
    if (!loaded.length) {
      await reportSkipped(skipped, 'Nothing Inserted');
      return null;
    }

    let plan;
    try {
      if (opts.dialog === false) {
        const specs = [];
        for (const item of loaded) for (let i = 0; i < item.pageCount; i++) specs.push({ sourceId: item.source.id, sourceIndex: i });
        plan = { at: opts.at === null || opts.at === undefined ? doc.pages.length : opts.at, specs };
      } else {
        plan = await insertFilesDialog(doc, loaded, {
          at: opts.at === undefined ? null : opts.at,
          refIndex: defaultRefIndex(doc, opts.targetIds),
          skipped,
          title: kind === 'image' ? 'Insert Images as Pages' : 'Insert from File',
        });
      }
    } catch (err) {
      releaseSources(doc, sources, previousPrimary);
      throw err;
    }
    if (!plan || !plan.specs.length || doc.disposed) {
      if (!doc.disposed) releaseSources(doc, sources, previousPrimary);
      return null;
    }
    const pages = insertSpecs(doc, util.clamp(plan.at, 0, doc.pages.length), plan.specs, loaded.every((i) => i.kind === 'image') ? 'Insert images as pages' : 'Insert pages from file');
    releaseSources(doc, sources, previousPrimary); // files of which no page was taken
    const from = loaded.length === 1 ? `from “${loaded[0].name}”` : `from ${loaded.length} files`;
    ui.toast(`${pagesLabel(pages.length)} inserted ${from}.`, { type: 'success', timeout: 5000, action: undoAction() });
    if (opts.dialog === false && skipped.length) await reportSkipped(skipped);
    return pages;
  }

  /** "Sisipkan Halaman": asks what to insert, then runs the matching flow. */
  async function insertChooser(doc, opts = {}) {
    if (!doc) return null;
    const choices = [
      { id: 'blank', icon: 'file-plus', title: 'Blank page', desc: 'Same size as other pages, A4, A3, A5, Letter, Legal, or custom.' },
      { id: 'pdf', icon: 'file-input', title: 'Pages from a PDF file', desc: 'Choose a file, then pick which pages to take.' },
      { id: 'image', icon: 'image-plus', title: 'Images as pages', desc: 'PNG, JPEG, WebP, BMP or GIF — each image becomes one page.' },
    ];
    let api = null;
    const body = el(
      'div.org-choices',
      choices.map((c) =>
        el(
          'button.org-choice',
          { type: 'button', dataset: { choice: c.id }, onclick: () => api.close(c.id) },
          el('span.org-choice-icon', ui.icon(c.icon)),
          el('span.org-choice-text', el('span.org-choice-title', { text: c.title }), el('span.org-choice-desc', { text: c.desc }))
        )
      )
    );
    const choice = await ui.dialog({ title: 'Insert Pages', width: 460, body, buttons: [{ id: 'cancel', label: 'Cancel' }], onOpen: (a) => (api = a) });
    if (choice === 'blank') return insertBlankDialog(doc, opts);
    if (choice === 'pdf' || choice === 'image') return insertFromFiles(doc, { ...opts, kind: choice });
    return null;
  }

  // ------------------------------------------------------------------ replace
  /** Replaces pages with pages of another file (PDF or image). One undo step. */
  async function replace(doc, ids) {
    if (!doc) return null;
    const count = doc.pages.length;
    const preset = indicesOf(doc, ids || []);
    const [input] = await bla.dialog.openFiles({ title: 'Choose Replacement File', filters: FILTERS.any, multi: false });
    if (!input || doc.disposed) return null;
    const previousPrimary = doc.primarySourceId;
    const { loaded, skipped } = await loadManyAsSources(ctx, doc, [input]);
    if (doc.disposed) return null;
    if (!loaded.length) {
      await reportSkipped(skipped, 'File Cannot Be Used');
      return null;
    }
    const item = loaded[0];
    const target = rangeControl({ count, value: preset.length ? formatPageRanges(preset) : '', placeholder: 'e.g. 3-5', label: 'Pages to replace' });
    const source = rangeControl({ count: item.pageCount, value: item.pageCount === 1 ? '1' : `1-${Math.min(item.pageCount, Math.max(1, preset.length))}`, placeholder: 'e.g. 1-3', label: 'Replacement pages' });
    if (item.pageCount === 1) source.input.disabled = true;
    const summary = el('div.field-hint');
    const paintSummary = () => {
      const a = target.read();
      const b = source.read();
      summary.textContent = a.ok && b.ok ? `${pagesLabel(a.indices.length)} will be replaced with ${pagesLabel(b.indices.length)}. The counts may differ.` : 'The number of replacement pages may differ from the number of pages replaced.';
    };
    target.input.addEventListener('input', paintSummary);
    source.input.addEventListener('input', paintSummary);
    paintSummary();
    const body = el(
      'div.org-replace',
      el('div.field', el('label.field-label', { text: `Pages to replace (this document: ${pagesLabel(count)})` }), target.input, target.error),
      el('div.org-replace-arrow', ui.icon('arrow-down')),
      el('div.field', el('label.field-label', { text: `Replace with pages from “${item.name}” (${pagesLabel(item.pageCount)})` }), source.input, source.error),
      summary
    );
    let plan = null;
    const answer = await ui.dialog({
      title: 'Replace Pages',
      width: 480,
      className: 'org-dlg-replace',
      body,
      buttons: [
        { id: 'cancel', label: 'Cancel' },
        {
          id: 'ok',
          label: 'Replace',
          primary: true,
          onClick: () => {
            const a = target.validate();
            const b = source.validate();
            if (!a.ok) {
              target.input.focus();
              return false;
            }
            if (!b.ok) {
              source.input.focus();
              return false;
            }
            plan = { targetIndices: a.indices, sourceIndices: b.indices };
            return true;
          },
        },
      ],
    });
    if (answer !== 'ok' || !plan || doc.disposed) {
      if (!doc.disposed) releaseSources(doc, [item.source], previousPrimary);
      return null;
    }
    const targetIds = idsAt(doc, plan.targetIndices.filter((i) => i < doc.pages.length));
    const specs = plan.sourceIndices.map((index) => ({ sourceId: item.source.id, sourceIndex: index }));
    const created = doc.transact('Replace pages', () => {
      const pages = doc.insertPages(doc.indexOfPage(targetIds[0]), specs);
      doc.removePages(targetIds);
      return pages;
    });
    env.reveal(doc, created.map((p) => p.id));
    ui.toast(`${pagesLabel(targetIds.length)} replaced with ${pagesLabel(created.length)} from “${item.name}”.`, { type: 'success', timeout: 5000, action: undoAction() });
    return created;
  }

  // ------------------------------------------------------------------ extract
  /**
   * "Ekstrak Halaman…": the chosen pages become a new PDF (objects and annotations included) — saved to a file
   * or opened as a new unsaved tab; optionally the pages are removed from this document afterwards.
   */
  async function extract(doc, ids) {
    if (!doc) return null;
    const count = doc.pages.length;
    const preset = indicesOf(doc, ids || []);
    const saved = ctx.settings.get('organize.extract', {}) || {};
    const values = await ui.form({
      title: 'Extract Pages',
      width: 470,
      submitLabel: 'Extract',
      fields: [
        {
          name: 'range',
          label: 'Pages to extract',
          type: 'text',
          value: preset.length ? formatPageRanges(preset) : '',
          placeholder: 'e.g. 1-5, 8, 12-',
          hint: `This document has ${pagesLabel(count)}. Text, images and comments you added are included.`,
          required: true,
          requiredMessage: 'Specify the pages to extract.',
          autofocus: true,
          validate: (v) => {
            const r = parsePageRanges(v, count);
            return r.ok ? null : r.error;
          },
        },
        {
          name: 'target',
          label: 'Output',
          type: 'radio',
          value: saved.target === 'tab' ? 'tab' : 'file',
          options: [
            { value: 'file', label: 'Save as a new PDF file' },
            { value: 'tab', label: 'Open in a new tab (unsaved)' },
          ],
        },
        { name: 'remove', type: 'checkbox', label: 'Delete pages from this document after extracting', value: false },
      ],
      validate: (v) => {
        const r = parsePageRanges(v.range, count);
        if (r.ok && v.remove && r.indices.length >= count) {
          return { remove: 'Not all pages can be deleted — the document must keep at least one page.' };
        }
        return null;
      },
    });
    if (!values || doc.disposed) return null;
    ctx.settings.set('organize.extract', { target: values.target });
    const parsed = parsePageRanges(values.range, doc.pages.length);
    if (!parsed.ok) return null;
    const pageIds = idsAt(doc, parsed.indices);
    const label = formatPageRanges(parsed.indices).replace(/, /g, '_');
    const shortLabel = label.length > 40 ? `${label.slice(0, 40).replace(/[_-]+$/, '')}_etc` : label;
    const suggested = `${baseName(doc)}_hal_${shortLabel}.pdf`;

    let path = null;
    if (values.target === 'file') {
      const folder = doc.filePath ? bla.fs.dirname(doc.filePath) : '';
      path = await bla.dialog.saveFile({ title: 'Save Extracted Pages', defaultPath: folder ? bla.fs.join(folder, suggested) : suggested, filters: FILTERS.pdf });
      if (!path || doc.disposed) return null;
      if (ctx.docs.findByPath(path)) {
        await ui.alert(`“${bla.fs.basename(path)}” is open in this app.`, {
          title: 'Cannot Save',
          detail: 'Save the extracted pages under another name or location.',
          type: 'error',
        });
        return null;
      }
    }

    const progress = ui.progress('Extracting pages', { text: `${pagesLabel(pageIds.length)}…` });
    let bytes;
    try {
      bytes = await ctx.exporter.exportPages(doc, pageIds, { onProgress: (fraction, text) => progress.update(typeof fraction === 'number' ? fraction : null, text) });
      if (path) {
        progress.update(null, `Writing ${bla.fs.basename(path)}…`);
        await bla.fs.write(path, bytes);
      }
    } catch (err) {
      progress.close();
      console.warn('[organize] extract failed:', err);
      await ui.alert('The pages could not be extracted.', { title: 'Extract Failed', detail: util.errorMessage(err), type: 'error' });
      return null;
    }
    progress.close();

    let removed = 0;
    if (values.remove && !doc.disposed) {
      const alive = pageIds.filter((id) => doc.indexOfPage(id) >= 0);
      if (alive.length && alive.length < doc.pages.length) {
        doc.transact('Delete extracted pages', () => doc.removePages(alive));
        removed = alive.length;
      }
    }
    const tail = removed ? ` ${pagesLabel(removed)} deleted from this document.` : '';
    if (path) {
      ui.toast(`${pagesLabel(pageIds.length)} extracted to “${bla.fs.basename(path)}”.${tail}`, {
        type: 'success',
        timeout: 7000,
        action: { label: 'Show in Folder', run: () => bla.shell.showItemInFolder(path).catch(() => {}) },
      });
      return { path, pages: pageIds.length, removed };
    }
    const name = `${baseName(doc)} (p. ${formatPageRanges(parsed.indices).length > 24 ? `${pageIds.length} pages` : formatPageRanges(parsed.indices)}).pdf`;
    const opened = await ctx.docs.openBytes(bytes, name);
    ui.toast(`${pagesLabel(pageIds.length)} opened in a new tab.${tail}`, { type: 'success', timeout: 5000 });
    return { doc: opened, pages: pageIds.length, removed };
  }

  return {
    rotate,
    rotateDialog,
    remove,
    duplicate,
    reverse,
    applyOrder,
    insertBlankQuick,
    insertBlankDialog,
    insertFromFiles,
    insertChooser,
    replace,
    extract,
    describeGap,
    rangeControl,
    reportSkipped,
    undoAction,
  };
}
