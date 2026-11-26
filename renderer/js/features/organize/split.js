// "Split PDF…" (page.split): cuts a document into several PDF files.
//   mode 'count'     — every N pages one file
//   mode 'ranges'    — one file per typed part: "1-3, 4-8, 9-" → 3 files
//   mode 'each'      — every page its own file
//   mode 'bookmarks' — one file per top-level bookmark (only offered when the document has an outline)
//   mode 'oddeven'   — two files: odd pages / even pages
// The dialog shows the resulting files (name + pages) live. Each part is written by the ordinary exporter (objects,
// annotations, form values and rotation included) into a folder the user picks. An existing file is never replaced
// silently: by default the new file gets a suffix "(2)"; "replace" and "skip" have to be chosen explicitly.

import { parsePageRanges, formatPageRanges, pagesLabel } from './ranges.js';

export const SPLIT_MODES = ['count', 'ranges', 'each', 'bookmarks', 'oddeven'];
export const NAME_PRESETS = ['{name}_{no}', '{name}_p{first}-{last}', '{name}_{no}_{title}'];
const DEFAULT_PATTERN = { count: '{name}_p{first}-{last}', ranges: '{name}_p{first}-{last}', each: '{name}_p{first}', bookmarks: '{name}_{no}_{title}', oddeven: '{name}_{title}' };
const MAX_PREVIEW = 200;

const seq = (from, to) => Array.from({ length: to - from + 1 }, (_, k) => from + k);

/**
 * Pure planning step (tests use it too).
 * @param {number} count  pages in the document
 * @param {{ mode: string, n?: number, ranges?: string, sections?: { title: string, index: number }[] }} opts
 * @returns {{ ok: boolean, groups: { indices: number[], title: string }[], error: string|null, clamped?: boolean }}
 */
export function planSplit(count, { mode, n, ranges, sections } = {}) {
  const fail = (error) => ({ ok: false, groups: [], error });
  if (!(count >= 2)) return fail('A single-page document cannot be split.');
  if (mode === 'count') {
    const size = Number(n);
    if (!Number.isFinite(size) || size < 1 || Math.floor(size) !== size) return fail('Enter the pages per file as a whole number of 1 or more.');
    if (size >= count) return fail(`This document has only ${pagesLabel(count)} — choose a number smaller than ${count}.`);
    const groups = [];
    for (let i = 0; i < count; i += size) groups.push({ indices: seq(i, Math.min(count, i + size) - 1), title: '' });
    return { ok: true, groups, error: null };
  }
  if (mode === 'each') return { ok: true, groups: seq(0, count - 1).map((i) => ({ indices: [i], title: '' })), error: null };
  if (mode === 'oddeven') {
    return {
      ok: true,
      groups: [
        { indices: seq(0, count - 1).filter((i) => i % 2 === 0), title: 'odd' },
        { indices: seq(0, count - 1).filter((i) => i % 2 === 1), title: 'even' },
      ],
      error: null,
    };
  }
  if (mode === 'bookmarks') {
    const starts = new Map();
    for (const s of sections || []) {
      if (!s || !Number.isInteger(s.index) || s.index < 0 || s.index >= count) continue;
      if (!starts.has(s.index)) starts.set(s.index, String(s.title || '').trim());
    }
    const sorted = [...starts.entries()].sort((a, b) => a[0] - b[0]);
    if (!sorted.length) return fail('This document has no bookmarks that point to pages.');
    if (sorted[0][0] > 0) sorted.unshift([0, 'Start']);
    if (sorted.length < 2) return fail('All top-level bookmarks point to the same part — nothing to split.');
    const groups = sorted.map(([start, title], i) => ({ indices: seq(start, (i + 1 < sorted.length ? sorted[i + 1][0] : count) - 1), title }));
    return { ok: true, groups, error: null };
  }
  if (mode === 'ranges') {
    const parsed = parsePageRanges(ranges, count);
    if (!parsed.ok) return fail(parsed.error);
    return { ok: true, groups: parsed.groups.map((indices) => ({ indices, title: '' })), error: null, clamped: parsed.clamped };
  }
  return fail('Unknown split method.');
}

/** Characters Windows does not allow in a file name → "_"; no trailing dots / spaces. */
function cleanName(text) {
  return String(text)
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_')
    .replace(/\s+/g, ' ')
    .replace(/[. ]+$/g, '')
    .replace(/^ +/, '')
    .slice(0, 150);
}

/**
 * File names for the planned groups. Tokens: {name} {no} {first} {last} {count} {title} (Indonesian aliases {nama} {awal} {akhir} {jumlah} {judul} still work); "{first}-{last}" collapses
 * to one number for a single page. Names that come out equal are numbered "(2)", "(3)", … so every part has its own.
 * @returns {string[]} names with ".pdf"
 */
export function buildNames(groups, pattern, base) {
  const digits = Math.max(String(groups.length).length, 1);
  const taken = new Set();
  let template = String(pattern || '').trim().replace(/\.pdf$/i, '');
  if (!template) template = '{name}_{no}';
  return groups.map((group, i) => {
    const first = group.indices[0] + 1;
    const last = group.indices[group.indices.length - 1] + 1;
    const title = group.title || (first === last ? `p${first}` : `p${first}-${last}`);
    let text = template;
    if (first === last) text = text.replace(/\{(awal|first)\}\s*([-–_]|s\.?d\.?|to)\s*\{(akhir|last)\}/gi, '{first}');
    text = text.replace(/\{(\w+)\}/g, (whole, key) => {
      const k = key.toLowerCase();
      if (k === 'nama' || k === 'name') return base;
      if (k === 'no') return String(i + 1).padStart(digits, '0');
      if (k === 'awal' || k === 'first') return String(first);
      if (k === 'akhir' || k === 'last') return String(last);
      if (k === 'jumlah' || k === 'count') return String(group.indices.length);
      if (k === 'judul' || k === 'title') return title;
      return whole;
    });
    let name = cleanName(text) || `${cleanName(base) || 'Document'}_${String(i + 1).padStart(digits, '0')}`;
    let candidate = name;
    for (let k = 2; taken.has(candidate.toLowerCase()); k++) candidate = `${name} (${k})`;
    taken.add(candidate.toLowerCase());
    return `${candidate}.pdf`;
  });
}

/** "nama.pdf" → "nama (2).pdf" … not in `taken` (lower-case set). */
function suffixed(name, taken) {
  const stem = name.replace(/\.pdf$/i, '');
  for (let k = 2; ; k++) {
    const candidate = `${stem} (${k}).pdf`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
}

export function createSplit(ctx) {
  const { ui, util, bla } = ctx;
  const { el } = util;
  let lastFolder = null; // picked in this session (so it is on the main process' allow-list)

  /** Top-level bookmarks of the primary source → [{ title, index }] (index = current page index). */
  async function outlineSections(doc) {
    try {
      const source = doc.sources.get(doc.primarySourceId);
      if (!source) return [];
      const outline = await source.outline();
      if (!outline || !outline.length) return [];
      const sections = [];
      for (const item of outline) {
        if (!item || !item.dest) continue;
        const target = await ctx.viewer.links.resolveDestination(source, item.dest).catch(() => null);
        if (!target || !Number.isInteger(target.sourceIndex)) continue;
        const index = doc.pages.findIndex((p) => p.sourceId === source.id && p.sourceIndex === target.sourceIndex);
        if (index >= 0) sections.push({ title: String(item.title || '').trim() || `Part ${sections.length + 1}`, index });
      }
      return sections;
    } catch (err) {
      console.warn('[organize] bookmarks could not be read:', err);
      return [];
    }
  }

  async function open(doc, preset = {}) {
    if (!doc || doc.disposed) return null;
    const count = doc.pages.length;
    if (count < 2) {
      await ui.alert('A single-page document cannot be split.', { title: 'Split PDF' });
      return null;
    }
    const saved = ctx.settings.get('organize.split', {}) || {};
    const base = util.safeFileName(util.stripExt(doc.name), 'Document');
    const sections = await outlineSections(doc);
    if (doc.disposed) return null;
    const bookmarkPlan = planSplit(count, { mode: 'bookmarks', sections });

    const state = {
      mode: SPLIT_MODES.includes(preset.mode || saved.mode) ? preset.mode || saved.mode : 'count',
      folder: preset.folder || lastFolder,
      existing: new Set(), // lower-case names already present in the folder
      plan: null,
      names: [],
      patternTouched: false,
    };
    if (state.mode === 'bookmarks' && !bookmarkPlan.ok) state.mode = 'count';

    // ---------------------------------------------------------------- controls
    const nInput = el('input.input.input-sm.org-split-n', { type: 'number', min: 1, max: count - 1, step: 1, value: String(util.clamp(Math.round(Number(saved.n)) || 1, 1, count - 1)), 'aria-label': 'Pages per file' });
    const rangesInput = el('input.input.input-sm.org-split-ranges', { type: 'text', placeholder: 'e.g. 1-3, 4-10, 11-', spellcheck: false, autocomplete: 'off', 'aria-label': 'Page ranges, one per file' });
    const modes = [
      { id: 'count', label: 'Every', extra: [nInput, el('span', { text: 'pages' })] },
      { id: 'ranges', label: 'By page ranges', extra: [rangesInput], hint: 'Each comma-separated range becomes one file.' },
      { id: 'each', label: 'Each page as its own file' },
      { id: 'bookmarks', label: 'By top-level bookmarks', disabled: !bookmarkPlan.ok, hint: bookmarkPlan.ok ? `${bookmarkPlan.groups.length} part(s) found.` : 'This document has no usable bookmarks.' },
      { id: 'oddeven', label: 'Odd and even pages (two files)' },
    ];
    const radios = new Map();
    const modeRows = modes.map((m) => {
      const radio = el('input', { type: 'radio', name: 'org-split-mode', value: m.id, disabled: !!m.disabled });
      radio.checked = state.mode === m.id;
      radios.set(m.id, radio);
      radio.addEventListener('change', () => {
        if (radio.checked) setMode(m.id);
      });
      const row = el('div.org-split-mode', { dataset: { mode: m.id }, class: m.disabled ? 'is-disabled' : '' }, el('label.radio', radio, el('span', { text: m.label })), m.extra ? el('span.org-split-extra', m.extra) : null, m.hint ? el('div.field-hint', { text: m.hint }) : null);
      for (const node of m.extra || []) {
        if (node.tagName === 'INPUT') {
          node.addEventListener('focus', () => {
            if (!radio.checked) {
              radio.checked = true;
              setMode(m.id);
            }
          });
          node.addEventListener('input', refresh);
        }
      }
      return row;
    });
    const modeError = el('div.field-error', { hidden: true, role: 'alert' });

    const patternInput = el('input.input.org-split-pattern', { type: 'text', spellcheck: false, autocomplete: 'off', 'aria-label': 'File name pattern' });
    patternInput.value = typeof saved.pattern === 'string' && saved.patternMode === state.mode && saved.pattern.trim() ? saved.pattern : DEFAULT_PATTERN[state.mode];
    state.patternTouched = patternInput.value !== DEFAULT_PATTERN[state.mode];
    patternInput.addEventListener('input', () => {
      state.patternTouched = true;
      refresh();
    });
    const presetChips = NAME_PRESETS.map((p) =>
      el('button.btn.btn-sm.org-chip', {
        type: 'button',
        text: p,
        dataset: { pattern: p },
        onclick: () => {
          patternInput.value = p;
          state.patternTouched = true;
          refresh();
        },
      })
    );
    const folderText = el('div.org-split-folder-path.truncate');
    const folderBtn = el('button.btn.btn-sm', { type: 'button', dataset: { action: 'pick-folder' } }, ui.icon('folder-open'), el('span', { text: 'Choose Folder…' }));
    folderBtn.addEventListener('click', () => pickFolder());
    const clashSelect = el(
      'select.select.input-sm',
      { 'aria-label': 'If the file name exists' },
      el('option', { value: 'suffix', text: 'Add (2), (3), … to the new file' }),
      el('option', { value: 'overwrite', text: 'Overwrite the old file' }),
      el('option', { value: 'skip', text: 'Skip (keep the old file)' })
    );
    clashSelect.value = 'suffix';
    clashSelect.addEventListener('change', refresh);
    const clashField = el('div.field.org-split-clash', { hidden: true }, el('label.field-label', { text: 'If the file name exists' }), clashSelect);

    const previewHead = el('div.org-split-preview-head');
    const previewList = el('div.org-split-preview-list', { role: 'list' });
    const body = el(
      'div.org-split',
      el(
        'div.org-split-form',
        el('div.field', el('div.field-label', { text: 'Split method' }), el('div.org-split-modes', modeRows), modeError),
        el(
          'div.field',
          el('label.field-label', { text: 'File name pattern' }),
          patternInput,
          el('div.org-split-presets', presetChips),
          el('div.field-hint', { text: '{name} document name · {no} sequence number · {first} {last} first/last page · {title} part title' })
        ),
        el('div.field', el('div.field-label', { text: 'Output folder' }), el('div.org-split-folder', folderText, folderBtn)),
        clashField
      ),
      el('div.org-split-preview', previewHead, previewList)
    );

    let api = null;

    function currentPlan() {
      if (state.mode === 'bookmarks') return bookmarkPlan;
      return planSplit(count, { mode: state.mode, n: nInput.value.trim() === '' ? NaN : Number(nInput.value), ranges: rangesInput.value });
    }

    function setMode(mode) {
      state.mode = mode;
      if (!state.patternTouched) patternInput.value = DEFAULT_PATTERN[mode];
      refresh();
    }

    /** Final target names after the clash policy: [{ name, clash: null | 'suffix' | 'overwrite' | 'skip', original }] */
    function resolveTargets() {
      const policy = clashSelect.value;
      const taken = new Set([...state.existing, ...state.names.map((n) => n.toLowerCase())]);
      return state.names.map((name) => {
        if (!state.existing.has(name.toLowerCase())) return { name, clash: null, original: name };
        if (policy === 'suffix') {
          const fresh = suffixed(name, taken);
          taken.add(fresh.toLowerCase());
          return { name: fresh, clash: 'suffix', original: name };
        }
        return { name, clash: policy, original: name };
      });
    }

    function refresh() {
      const plan = currentPlan();
      state.plan = plan;
      const emptyRanges = state.mode === 'ranges' && !rangesInput.value.trim();
      modeError.hidden = plan.ok || emptyRanges;
      modeError.textContent = plan.ok ? '' : plan.error;
      for (const row of modeRows) row.classList.toggle('is-current', row.dataset.mode === state.mode);
      folderText.textContent = state.folder || 'Not chosen yet — you will be asked when you click “Split”.';
      folderText.classList.toggle('is-empty', !state.folder);
      folderText.dataset.tip = state.folder || '';
      state.names = plan.ok ? buildNames(plan.groups, patternInput.value, base) : [];
      const targets = plan.ok ? resolveTargets() : [];
      const clashes = targets.filter((x) => x.clash).length;
      clashField.hidden = !clashes && clashSelect.value === 'suffix';
      previewList.replaceChildren();
      if (!plan.ok) {
        previewHead.textContent = 'Output files';
        previewList.append(el('div.org-split-empty', ui.icon('scissors'), el('span', { text: emptyRanges ? 'Enter page ranges to preview the files to be created.' : 'Fix the options on the left to preview the files to be created.' })));
      } else {
        previewHead.replaceChildren(el('span', { text: `Output files (${plan.groups.length.toLocaleString('en-US')})` }));
        if (clashes) previewHead.append(el('span.badge.badge-warning', { text: `${clashes} name(s) already exist` }));
        plan.groups.slice(0, MAX_PREVIEW).forEach((group, i) => {
          const target = targets[i];
          const note = target.clash === 'suffix' ? 'suffixed' : target.clash === 'overwrite' ? 'overwrites old file' : target.clash === 'skip' ? 'skipped' : '';
          const name = el('div.org-split-name.truncate', { text: target.name });
          name.dataset.tip = target.name;
          previewList.append(
            el(
              'div.org-split-row',
              { role: 'listitem', class: target.clash ? `is-clash is-${target.clash}` : '' },
              el('span.org-split-no', { text: String(i + 1) }),
              el('span.org-split-icon', ui.icon('file-text')),
              el('div.org-split-text', name, el('div.org-file-sub', { text: `p. ${formatPageRanges(group.indices)} · ${pagesLabel(group.indices.length)}` })),
              note ? el('span.badge', { class: target.clash === 'overwrite' ? 'badge-danger' : 'badge-warning', text: note }) : null
            )
          );
        });
        if (plan.groups.length > MAX_PREVIEW) previewList.append(el('div.org-split-more', { text: `… and ${(plan.groups.length - MAX_PREVIEW).toLocaleString('en-US')} more files` }));
      }
      if (api) {
        api.setButtonEnabled('split', plan.ok);
        const btn = api.button('split');
        if (btn) btn.textContent = plan.ok ? `Split into ${plan.groups.length.toLocaleString('en-US')} Files` : 'Split';
      }
    }

    async function scanFolder() {
      state.existing = new Set();
      if (!state.folder) return;
      const names = currentPlan().ok ? buildNames(currentPlan().groups, patternInput.value, base) : [];
      // only the names this split would write are of interest; stat them (bounded)
      const found = new Set();
      for (const name of names.slice(0, 2000)) {
        const st = await bla.fs.stat(bla.fs.join(state.folder, name)).catch(() => null);
        if (st && st.exists) found.add(name.toLowerCase());
      }
      state.existing = found;
    }
    const rescan = util.debounce(async () => {
      if (api && api.closed) return;
      await scanFolder();
      if (!api || !api.closed) refreshQuiet();
    }, 250);
    function refreshQuiet() {
      const active = document.activeElement;
      refresh();
      if (active && active.isConnected && active !== document.activeElement) active.focus();
    }
    nInput.addEventListener('input', rescan);
    rangesInput.addEventListener('input', rescan);
    patternInput.addEventListener('input', rescan);
    for (const chip of presetChips) chip.addEventListener('click', rescan);
    for (const radio of radios.values()) radio.addEventListener('change', rescan);

    async function pickFolder() {
      const folder = await bla.dialog.pickFolder({ title: 'Choose a Folder for the Split Files' });
      if (!folder || (api && api.closed)) return false;
      state.folder = folder;
      lastFolder = folder;
      await scanFolder();
      refresh();
      return true;
    }

    // ---------------------------------------------------------------- run
    let outcome = null;
    async function run() {
      const plan = currentPlan();
      if (!plan.ok) {
        refresh();
        return false;
      }
      if (!state.folder && !(await pickFolder())) return false;
      await scanFolder();
      state.names = buildNames(plan.groups, patternInput.value, base);
      const targets = resolveTargets();
      const folder = state.folder;
      const parts = plan.groups.map((group, i) => ({ ...targets[i], indices: group.indices, ids: group.indices.map((x) => doc.pages[x].id), path: bla.fs.join(folder, targets[i].name) }));

      const busy = parts.filter((p) => p.clash !== 'skip' && ctx.docs.findByPath(p.path));
      if (busy.length) {
        await ui.alert(`“${busy[0].name}” is open in this app.`, { title: 'Cannot Split', detail: 'Close that file, or choose another folder / name pattern.', type: 'error' });
        return false;
      }
      const overwrite = parts.filter((p) => p.clash === 'overwrite');
      if (overwrite.length) {
        const ok = await ui.confirm(overwrite.length === 1 ? `Overwrite “${overwrite[0].name}”?` : `Overwrite ${overwrite.length} existing files?`, {
          title: 'File Already Exists',
          detail: 'The old file contents will be lost and cannot be recovered.',
          okLabel: 'Overwrite',
          danger: true,
        });
        if (!ok) return false;
      }
      ctx.settings.set('organize.split', { mode: state.mode, n: Number(nInput.value) || 1, pattern: patternInput.value, patternMode: state.mode });

      const todo = parts.filter((p) => p.clash !== 'skip');
      const progress = ui.progress('Splitting document', { cancellable: true, text: `0 of ${todo.length} files` });
      const written = [];
      let failure = null;
      let cancelled = false;
      try {
        for (let i = 0; i < todo.length; i++) {
          if (progress.cancelled || doc.disposed) {
            cancelled = true;
            break;
          }
          const p = todo[i];
          progress.update(i / todo.length, `${p.name} (${i + 1} of ${todo.length})`);
          const bytes = await ctx.exporter.exportPages(doc, p.ids);
          if (progress.cancelled) {
            cancelled = true;
            break;
          }
          await bla.fs.write(p.path, bytes);
          written.push({ path: p.path, name: p.name, pages: p.ids.length, size: bytes.length });
        }
      } catch (err) {
        console.warn('[organize] split failed:', err);
        failure = util.errorMessage(err);
      }
      progress.close();
      outcome = { folder, files: written.map((w) => w.path), written, skipped: parts.filter((p) => p.clash === 'skip').map((p) => p.name), cancelled, failed: !!failure, error: failure, total: todo.length };
      return true;
    }

    const answer = await ui.dialog({
      title: 'Split PDF',
      width: 820,
      className: 'org-dlg-split',
      body,
      footerNote: `${doc.name} · ${pagesLabel(count)}`,
      buttons: [
        { id: 'cancel', label: 'Cancel' },
        { id: 'split', label: 'Split', primary: true, onClick: () => run() },
      ],
      onOpen: (a) => {
        api = a;
        refresh();
        if (state.folder) scanFolder().then(() => !a.closed && refresh());
        requestAnimationFrame(() => (state.mode === 'ranges' ? rangesInput : state.mode === 'count' ? nInput : patternInput).focus());
      },
    });
    if (answer !== 'split' || !outcome) return null;
    await showSummary(outcome);
    return outcome;
  }

  async function showSummary(o) {
    const done = o.written.length;
    const head = o.failed
      ? `Split stopped: ${done} of ${o.total} files were created.`
      : o.cancelled
        ? `Split cancelled: ${done} of ${o.total} files were created.`
        : `${done.toLocaleString('en-US')} file(s) created.`;
    const rows = o.written.slice(0, 100).map((w) =>
      el('div.org-split-row', { role: 'listitem' }, el('span.org-split-icon', ui.icon('file-check')), el('div.org-split-text', el('div.org-split-name.truncate', { text: w.name }), el('div.org-file-sub', { text: `${pagesLabel(w.pages)} · ${util.formatBytes(w.size)}` })))
    );
    const body = el(
      'div.org-split-summary',
      el('div.org-split-summary-head', { class: o.failed ? 'is-error' : '' }, ui.icon(o.failed ? 'triangle-alert' : o.cancelled ? 'info' : 'circle-check'), el('div', el('strong', { text: head }), el('div.org-split-summary-folder.selectable', { text: o.folder }))),
      o.failed ? el('div.form-info.is-warning', ui.icon('triangle-alert'), el('span.org-prewrap', { text: o.error })) : null,
      o.skipped.length ? el('div.form-info', ui.icon('info'), el('span.org-prewrap', { text: `${o.skipped.length} file(s) skipped because the name already exists:\n${o.skipped.slice(0, 20).map((n) => `• ${n}`).join('\n')}${o.skipped.length > 20 ? '\n…' : ''}` })) : null,
      rows.length ? el('div.org-split-preview-list.org-split-summary-list', { role: 'list' }, rows, o.written.length > 100 ? el('div.org-split-more', { text: `… and ${o.written.length - 100} more files` }) : null) : null
    );
    await ui.dialog({
      title: o.failed ? 'Split Failed' : o.cancelled ? 'Split Cancelled' : 'Split Complete',
      width: 520,
      className: 'org-dlg-split-summary',
      body,
      buttons: [
        {
          id: 'open',
          label: 'Open Folder',
          onClick: () => {
            const first = o.written[0];
            (first ? bla.shell.showItemInFolder(first.path) : bla.shell.openPath(o.folder)).catch((err) => ui.toast(util.errorMessage(err), { type: 'error' }));
            return false;
          },
        },
        { id: 'close', label: 'Close', primary: true },
      ],
    });
  }

  return { open, planSplit, buildNames, outlineSections };
}
