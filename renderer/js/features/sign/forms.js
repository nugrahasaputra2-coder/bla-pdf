// Interactive forms (AcroForm): the "Forms" side panel, field highlighting, reset, flatten-and-save, and the
// warning shown before a digitally signed document is overwritten.
//
// Field values live in pdf.js' annotationStorage (see ARCHITECTURE.md §8 "F2"): they are not part of undo, which
// is why "Clear Form" asks first.

import { el } from '../../core/util.js';

const TYPE_INFO = {
  text: { label: 'Text', icon: 'text-cursor-input' },
  checkbox: { label: 'Checkbox', icon: 'square-check-big' },
  radio: { label: 'Choice', icon: 'circle-dot' },
  combobox: { label: 'Dropdown', icon: 'list' },
  listbox: { label: 'List', icon: 'list' },
  signature: { label: 'Digital signature', icon: 'file-badge' },
};
const HIGHLIGHT_CLASS = 'sign-form-highlight';
const BYTE_RANGE = [0x2f, 0x42, 0x79, 0x74, 0x65, 0x52, 0x61, 0x6e, 0x67, 0x65]; // "/ByteRange"

function bytesContain(bytes, pattern) {
  const first = pattern[0];
  const end = bytes.length - pattern.length;
  for (let i = 0; i <= end; i++) {
    if (bytes[i] !== first) continue;
    let j = 1;
    while (j < pattern.length && bytes[i + j] === pattern[j]) j += 1;
    if (j === pattern.length) return true;
  }
  return false;
}

export function createForms(ctx, hooks = {}) {
  const { ui, bus, util, settings } = ctx;
  const pending = new WeakMap(); // DocModel → { sources, promise }
  const known = new WeakMap(); // DocModel → analysis
  const acknowledged = new WeakSet(); // signed documents the user already agreed to overwrite
  const skipOnce = new WeakSet();
  let highlight = settings.get('sign.formHighlight', false) === true;
  let panel = null; // { container, doc, rows: Map<key, {...}> } while the panel is visible

  const activeDoc = () => (ctx.docs.active && ctx.docs.active.isDocModel ? ctx.docs.active : null);
  const viewing = () => !!activeDoc() && ui.currentView === 'viewer';

  // ------------------------------------------------------------------ analysis (per document, cached)
  async function build(doc) {
    const fields = [];
    let signed = false;
    for (const source of doc.sources.values()) {
      let map = null;
      try {
        map = await source.fieldObjects();
      } catch (err) {
        console.warn('[sign] form fields could not be read:', err);
      }
      let signatureFields = 0;
      const entries = map instanceof Map ? [...map.entries()] : map && typeof map === 'object' ? Object.entries(map) : [];
      for (const [name, list] of entries) {
        const widgets = (Array.isArray(list) ? list : []).filter((w) => w && w.type && w.id);
        if (!widgets.length) continue;
        const raw = widgets[0].type;
        const type = raw === 'radiobutton' ? 'radio' : raw;
        if (!TYPE_INFO[type]) continue; // push buttons and unknown kinds
        if (widgets.every((w) => w.hidden)) continue;
        if (type === 'signature') signatureFields += 1;
        fields.push({
          key: `${source.id}:${name}`,
          name: String(name),
          type,
          source,
          widgets: widgets.map((w) => ({ id: w.id, sourcePage: Number(w.page) || 0, value: w.value, defaultValue: w.defaultValue, exportValue: w.exportValues, items: w.items, rect: Array.isArray(w.rect) ? w.rect : null, editable: w.editable !== false })),
        });
      }
      try {
        const meta = await source.pdf.getMetadata();
        if (meta && meta.info && meta.info.IsSignaturesPresent) signed = true;
      } catch {
        /* metadata is optional */
      }
      if (!signed && signatureFields && bytesContain(source.bytes, BYTE_RANGE)) signed = true;
    }
    const top = (f) => (f.widgets[0].rect ? -f.widgets[0].rect[3] : 0);
    const left = (f) => (f.widgets[0].rect ? f.widgets[0].rect[0] : 0);
    fields.sort((a, b) => a.widgets[0].sourcePage - b.widgets[0].sourcePage || top(a) - top(b) || left(a) - left(b));
    return { fields, signed, sources: doc.sources.size };
  }

  /** → Promise<{ fields, signed }>; re-read when sources were added to the document. */
  function analyse(doc) {
    const entry = pending.get(doc);
    if (entry && entry.sources === doc.sources.size) return entry.promise;
    const promise = build(doc).then((analysis) => {
      if (!doc.disposed) known.set(doc, analysis);
      ctx.commands.refresh();
      return analysis;
    });
    pending.set(doc, { sources: doc.sources.size, promise });
    return promise;
  }

  const pageIndexOf = (doc, field, widget) => doc.pages.findIndex((p) => p.sourceId === field.source.id && p.sourceIndex === widget.sourcePage);
  /** Fields that still have a widget on a page of the document. */
  const liveFields = (doc, analysis) => analysis.fields.filter((f) => f.widgets.some((w) => pageIndexOf(doc, f, w) >= 0));
  const fillable = (fields) => fields.filter((f) => f.type !== 'signature');

  function hasForm(doc = activeDoc()) {
    const analysis = doc ? known.get(doc) : null;
    return !!analysis && fillable(liveFields(doc, analysis)).length > 0;
  }
  const isSigned = (doc = activeDoc()) => !!(doc && known.get(doc) && known.get(doc).signed);

  // ------------------------------------------------------------------ current values
  function rawValue(field, widget) {
    try {
      const raw = field.source.pdf.annotationStorage.getRawValue(widget.id);
      return raw && Object.prototype.hasOwnProperty.call(raw, 'value') ? raw.value : undefined;
    } catch {
      return undefined;
    }
  }

  /** → { text, filled } as the user sees the field right now. */
  function fieldValue(field) {
    const first = field.widgets[0];
    switch (field.type) {
      case 'text': {
        let value = '';
        for (const w of field.widgets) {
          const raw = rawValue(field, w);
          if (raw !== undefined) {
            value = raw;
            break;
          }
          value = w.value;
        }
        const text = String(value ?? '');
        return { text: text.replace(/\s*\n\s*/g, ' ⏎ '), filled: text.trim() !== '' };
      }
      case 'checkbox': {
        const on = field.widgets.some((w) => {
          const raw = rawValue(field, w);
          return raw !== undefined ? raw === true || (typeof raw === 'string' && raw !== 'Off' && raw !== '') : !!w.value && w.value !== 'Off';
        });
        return { text: on ? 'Checked' : 'Unchecked', filled: on };
      }
      case 'radio': {
        const chosen = field.widgets.find((w) => {
          const raw = rawValue(field, w);
          return raw !== undefined ? raw === true : !!w.value && w.value !== 'Off' && w.value === w.exportValue;
        });
        return { text: chosen ? String(chosen.exportValue ?? 'Selected') : '', filled: !!chosen };
      }
      case 'combobox':
      case 'listbox': {
        const raw = rawValue(field, first);
        const value = raw !== undefined ? raw : first.value;
        const list = (Array.isArray(value) ? value : [value]).filter((v) => v !== null && v !== undefined && v !== '');
        const display = list.map((v) => {
          const item = (first.items || []).find((i) => i && i.exportValue === v);
          return item ? item.displayValue : String(v);
        });
        return { text: display.join(', '), filled: display.length > 0 };
      }
      default:
        return { text: '', filled: false };
    }
  }

  // ------------------------------------------------------------------ highlight
  function applyHighlight() {
    ctx.viewer.scrollElement.classList.toggle(HIGHLIGHT_CLASS, highlight);
  }
  function setHighlight(on) {
    const next = !!on;
    if (next === highlight) return;
    highlight = next;
    settings.set('sign.formHighlight', highlight);
    applyHighlight();
    syncPanelHeader();
    ctx.commands.refresh();
  }

  // ------------------------------------------------------------------ jump to a field
  async function waitForNode(find, timeout = 4000) {
    const started = performance.now();
    for (;;) {
      const node = find();
      if (node) return node;
      if (performance.now() - started > timeout) return null;
      await util.sleep(40);
    }
  }

  function flash(node) {
    if (!node) return;
    node.classList.remove('sign-field-flash');
    void node.offsetWidth; // restart the animation
    node.classList.add('sign-field-flash');
    setTimeout(() => node.classList.remove('sign-field-flash'), 1400);
  }

  async function focusField(doc, field) {
    if (!doc || doc !== activeDoc()) return false;
    const live = field.widgets.filter((w) => pageIndexOf(doc, field, w) >= 0);
    if (!live.length) {
      ui.toast('The page containing this field is no longer in the document.', { type: 'info' });
      return false;
    }
    // radio groups: go to the chosen option, otherwise the first one
    const widget = (field.type === 'radio' && live.find((w) => rawValue(field, w) === true)) || live[0];
    const pageIndex = pageIndexOf(doc, field, widget);
    if (ui.currentView !== 'viewer') ui.showView('viewer');
    if (ctx.tools.active !== 'select') ctx.tools.activate('select');
    const target = { align: 'center' };
    if (widget.rect) {
      try {
        const pdfPage = await field.source.getPage(widget.sourcePage);
        const vp = pdfPage.getViewport({ scale: 1 });
        const [x1, y1] = vp.convertToViewportPoint(widget.rect[0], widget.rect[1]);
        const [x2, y2] = vp.convertToViewportPoint(widget.rect[2], widget.rect[3]);
        target.x = (x1 + x2) / 2;
        target.y = (y1 + y2) / 2;
      } catch {
        /* fall back to the top of the page */
      }
    }
    if (doc !== activeDoc()) return false;
    ctx.viewer.scrollToPage(pageIndex, target);
    const pageId = doc.pages[pageIndex].id;
    const selector = field.type === 'signature' ? `[data-annotation-id="${CSS.escape(widget.id)}"]` : `[data-element-id="${CSS.escape(widget.id)}"]`;
    const node = await waitForNode(() => {
      const view = ctx.viewer.getPageView(pageId);
      return view && view.annotationLayerEl ? view.annotationLayerEl.querySelector(selector) : null;
    });
    if (!node || doc !== activeDoc()) return false;
    if (field.type !== 'signature' && typeof node.focus === 'function') node.focus({ preventScroll: true });
    flash(node.closest('section') || node);
    return true;
  }

  // ------------------------------------------------------------------ reset
  /** Puts every field back to its default (normally: empty). → number of fields touched. */
  async function resetValues(doc) {
    const analysis = await analyse(doc);
    let count = 0;
    for (const field of analysis.fields) {
      if (field.type === 'signature') continue;
      const storage = field.source.pdf.annotationStorage;
      for (const w of field.widgets) {
        let value;
        if (field.type === 'text') value = w.defaultValue || '';
        else if (field.type === 'checkbox' || field.type === 'radio') value = !!w.defaultValue && w.defaultValue !== 'Off' && w.defaultValue === w.exportValue;
        else value = w.defaultValue || '';
        storage.setValue(w.id, { value });
        const node = document.querySelector(`.annotationLayer [data-element-id="${CSS.escape(w.id)}"]`);
        if (node) {
          node.dispatchEvent(new Event('resetform'));
          // pdf.js leaves a <select> without default on its first option; show it as empty instead
          if (node.tagName === 'SELECT' && !value) node.selectedIndex = -1;
        }
      }
      count += 1;
    }
    return count;
  }

  async function resetForm() {
    const doc = activeDoc();
    if (!doc) return false;
    const analysis = await analyse(doc);
    const fields = fillable(liveFields(doc, analysis));
    if (!fields.length) {
      ui.toast('This document has no form fields.', { type: 'info' });
      return false;
    }
    const filled = fields.filter((f) => fieldValue(f).filled).length;
    const ok = await ui.confirm('Clear all form fields?', {
      title: 'Clear Form',
      detail: `${filled ? `${filled} filled field(s)` : 'All fields'} will be cleared (fields with a default value return to it). This cannot be undone with Ctrl+Z.`,
      okLabel: 'Clear',
      danger: true,
    });
    if (!ok || doc !== activeDoc()) return false;
    await resetValues(doc);
    updatePanelValues();
    ui.toast('Form cleared.', { type: 'success' });
    return true;
  }

  // ------------------------------------------------------------------ side panel
  const typeText = (field) => TYPE_INFO[field.type].label;

  function syncPanelHeader() {
    if (!panel || !panel.highlightBtn) return;
    panel.highlightBtn.classList.toggle('is-active', highlight);
    panel.highlightBtn.setAttribute('aria-pressed', String(highlight));
  }

  function updatePanelValues() {
    if (!panel || !panel.rows) return;
    let filled = 0;
    let total = 0;
    for (const row of panel.rows.values()) {
      const field = row.field;
      if (field.type === 'signature') continue;
      const value = fieldValue(field);
      total += 1;
      if (value.filled) filled += 1;
      row.node.classList.toggle('is-filled', value.filled);
      row.value.textContent = value.filled ? value.text : field.type === 'checkbox' ? value.text : 'Not filled';
      row.value.classList.toggle('is-empty', !value.filled);
    }
    if (panel.count) panel.count.textContent = `${filled} of ${total} fields filled`;
    if (panel.bar) panel.bar.style.setProperty('--progress', `${total ? Math.round((filled / total) * 100) : 0}%`);
    if (panel.resetBtn) panel.resetBtn.disabled = total === 0;
  }
  const queueValues = util.debounce(updatePanelValues, 90);

  function emptyPanel(container, signedNote) {
    const openFill = el('button.btn.btn-sm.sign-forms-openfill', { type: 'button' }, ui.icon('pen-line'), el('span', { text: 'Open Fill Tools' }));
    openFill.addEventListener('click', () => typeof hooks.openFillMode === 'function' && hooks.openFillMode());
    container.replaceChildren(
      el(
        'div.sign-forms',
        signedNote,
        el(
          'div.empty-state.sign-forms-empty',
          ui.icon('form-input'),
          el('strong', { text: 'No form fields' }),
          el('span', { text: 'This document has no interactive fields. You can still fill it: type text, add check marks, or sign anywhere.' }),
          openFill
        )
      )
    );
  }

  async function renderPanel(container, doc) {
    panel = { container, doc, rows: null };
    const mine = panel;
    if (!doc || !doc.isDocModel) {
      container.replaceChildren(el('div.sign-forms', el('div.empty-state.sign-forms-empty', ui.icon('form-input'), el('span', { text: 'Open a document to see its form fields.' }))));
      return;
    }
    container.replaceChildren(el('div.sign-forms', el('div.sign-forms-loading.muted', { text: 'Reading form fields…' })));
    let analysis;
    try {
      analysis = await analyse(doc);
    } catch (err) {
      if (panel === mine) container.replaceChildren(el('div.sign-forms', el('div.empty-state.sign-forms-empty', ui.icon('triangle-alert'), el('span', { text: `The form fields could not be read. ${util.errorMessage(err)}` }))));
      return;
    }
    if (panel !== mine) return;
    const fields = liveFields(doc, analysis);
    const signedNote = analysis.signed
      ? el('div.form-info.is-warning.sign-forms-signed', ui.icon('triangle-alert'), el('span', { text: 'This document contains a digital signature. Changing and saving it will invalidate that signature.' }))
      : null;
    if (!fields.length) {
      emptyPanel(container, signedNote);
      return;
    }

    const count = el('div.sign-forms-count');
    const bar = el('div.progress', el('i'));
    const highlightBtn = el('button.btn.btn-sm', { type: 'button', dataset: { action: 'highlight' }, 'aria-pressed': 'false' }, ui.icon('highlighter'), el('span', { text: 'Highlight fields' }));
    ui.setTip(highlightBtn, 'Mark all form fields on the page');
    highlightBtn.addEventListener('click', () => setHighlight(!highlight));
    const resetBtn = el('button.btn.btn-sm', { type: 'button', dataset: { action: 'reset' } }, ui.icon('eraser'), el('span', { text: 'Clear' }));
    ui.setTip(resetBtn, 'Clear all form fields');
    resetBtn.addEventListener('click', () => resetForm().catch((err) => ui.toast(util.errorMessage(err), { type: 'error' })));
    const moreBtn = el('button.btn.btn-icon.btn-sm', { type: 'button', dataset: { action: 'more' }, 'aria-label': 'More actions' }, ui.icon('ellipsis'));
    ui.setTip(moreBtn, 'More actions');
    moreBtn.addEventListener('click', () => ui.popupMenu(moreBtn, [{ command: 'form.flattenSave' }, { separator: true }, { command: 'sign.fillMode' }, { command: 'sign.place' }], { align: 'end' }));

    const list = el('div.sign-forms-list', { role: 'list' });
    const rows = new Map();
    for (const field of fields) {
      const widget = field.widgets.find((w) => pageIndexOf(doc, field, w) >= 0);
      const pageNo = pageIndexOf(doc, field, widget) + 1;
      const value = el('span.sign-field-value.truncate');
      const node = el(
        'button.sign-field',
        { type: 'button', role: 'listitem', dataset: { field: field.name, type: field.type } },
        el('span.sign-field-icon', ui.icon(TYPE_INFO[field.type].icon)),
        el('span.sign-field-main', el('span.sign-field-name.truncate', { text: field.name }), value, el('span.sign-field-meta', { text: `${typeText(field)} · p. ${pageNo}` })),
        el('span.sign-field-state', ui.icon('check'))
      );
      if (field.type === 'signature') {
        value.textContent = analysis.signed ? 'Signed' : 'Digital signature field';
        value.classList.add('is-empty');
        ui.setTip(node, 'BLA PDF does not create certificate-based digital signatures. To place an image signature, use “Sign”.', null, 'right');
      }
      node.addEventListener('click', () => {
        for (const other of rows.values()) other.node.classList.toggle('is-current', other.node === node);
        focusField(doc, field).catch((err) => console.warn('[sign] cannot go to field:', err));
      });
      rows.set(field.key, { field, node, value });
      list.append(node);
    }
    panel.rows = rows;
    panel.count = count;
    panel.bar = bar;
    panel.highlightBtn = highlightBtn;
    panel.resetBtn = resetBtn;
    container.replaceChildren(
      el('div.sign-forms', el('div.sign-forms-head', el('div.sign-forms-top', count, moreBtn), bar, el('div.sign-forms-actions', highlightBtn, resetBtn)), signedNote, list)
    );
    syncPanelHeader();
    updatePanelValues();
  }

  ui.sidebar.registerPanel({
    id: 'forms',
    title: 'Forms',
    icon: 'form-input',
    order: 40,
    render: (container, doc) => {
      renderPanel(container, doc).catch((err) => console.error('[sign] forms panel failed:', err));
    },
    onHide: () => {
      panel = null;
    },
  });

  bus.on('doc:changed', (e) => {
    if (!e || !panel || e.doc !== panel.doc) return;
    if (e.kind === 'form') queueValues();
    else if (e.kind === 'pages') ui.sidebar.active === 'forms' && ui.sidebar.refresh();
  });
  bus.on('doc:opened', ({ doc }) => {
    if (!doc || !doc.isDocModel) return;
    analyse(doc)
      .then((analysis) => {
        if (analysis.signed && !doc.disposed) {
          ui.toast('This document is digitally signed. Changing and saving it will invalidate the signature.', { type: 'info', timeout: 9000 });
        }
      })
      .catch(() => {});
  });
  bus.on('doc:activated', ({ doc }) => {
    if (doc && doc.isDocModel) analyse(doc).catch(() => {});
  });
  applyHighlight();

  // ------------------------------------------------------------------ "Fill Form"
  async function fillForm() {
    const doc = activeDoc();
    if (!doc) return;
    const analysis = await analyse(doc);
    const fields = fillable(liveFields(doc, analysis));
    if (!fields.length) {
      const choice = await ui.dialog({
        title: 'Fill Form',
        width: 460,
        className: 'dlg-sign-noform',
        body: el(
          'div.dlg-message',
          el('div.dlg-message-icon', ui.icon('form-input')),
          el(
            'div.dlg-message-text',
            el('strong', { text: 'This document has no interactive form fields.' }),
            el('div.dlg-message-detail', { text: 'You can still fill it with the Fill & Sign tools: type text anywhere, add dates, check or cross marks, then sign.' })
          )
        ),
        buttons: [
          { id: 'cancel', label: 'Cancel' },
          { id: 'fill', label: 'Open Fill Tools', primary: true },
        ],
      });
      if (choice === 'fill' && typeof hooks.openFillMode === 'function') hooks.openFillMode();
      return;
    }
    ui.sidebar.show('forms');
    setHighlight(true);
    const firstEmpty = fields.find((f) => !fieldValue(f).filled && f.widgets.some((w) => w.editable)) || fields[0];
    await focusField(doc, firstEmpty);
  }

  // ------------------------------------------------------------------ digitally signed documents
  /**
   * Save guard (ctx.docs.addSaveGuard): a document that carries digital signatures is about to be written.
   * Resolves false to cancel the save.
   */
  async function guardSave(doc, path) {
    let analysis = null;
    try {
      analysis = await analyse(doc);
    } catch {
      return true;
    }
    if (!analysis.signed || acknowledged.has(doc)) return true;
    if (skipOnce.has(doc)) {
      skipOnce.delete(doc);
      acknowledged.add(doc);
      return true;
    }
    const overwriting = !!doc.filePath && String(doc.filePath).toLowerCase() === String(path).toLowerCase();
    const choice = await ui.dialog({
      title: 'Digital Signature Will Be Invalidated',
      width: 500,
      className: 'dlg-sign-digital',
      body: el(
        'div.dlg-message',
        el('div.dlg-message-icon.is-danger', ui.icon('triangle-alert')),
        el(
          'div.dlg-message-text',
          el('strong', { text: `“${doc.name}” contains a digital signature.` }),
          el('div.dlg-message-detail', {
            text: overwriting
              ? 'A digital signature is valid only while the file is unchanged. If you save these changes to the same file, the signature becomes invalid and cannot be restored. Save under another name to keep the signed original intact.'
              : 'A digital signature is valid only while the file is unchanged. This saved copy contains your changes, so its digital signature is no longer valid. The original file is not changed.',
          })
        )
      ),
      buttons: [
        { id: 'cancel', label: 'Cancel' },
        ...(overwriting ? [{ id: 'saveas', label: 'Save As…' }] : []),
        { id: 'save', label: overwriting ? 'Save Anyway' : 'Save', primary: true, danger: overwriting },
      ],
    });
    if (choice === 'save') {
      acknowledged.add(doc);
      return true;
    }
    if (choice === 'saveas') {
      skipOnce.add(doc);
      // after this guard has returned (the save in flight must unwind first)
      setTimeout(() => {
        Promise.resolve(ctx.docs.saveAs(doc))
          .then((saved) => {
            if (!saved) skipOnce.delete(doc);
          })
          .catch(() => skipOnce.delete(doc));
      }, 0);
    }
    return false;
  }
  if (typeof ctx.docs.addSaveGuard === 'function') ctx.docs.addSaveGuard(guardSave);

  return {
    analyse,
    hasForm,
    isSigned,
    viewing,
    fillForm,
    resetForm,
    resetValues,
    focusField,
    fieldValue,
    setHighlight,
    get highlight() {
      return highlight;
    },
    flattenSave: () => ctx.docs.saveCopy(activeDoc(), { flattenForms: true, title: 'Save Flattened Copy', suffix: ' (flattened)' }),
    guardSave,
  };
}
