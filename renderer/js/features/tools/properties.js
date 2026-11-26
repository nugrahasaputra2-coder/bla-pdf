// Properti Dokumen (doc.properties): tabbed dialog — Deskripsi (file facts + editable title / author / subject /
// keywords → doc.setMeta, one undo step), Keamanan (protection that will be written on save + permissions),
// Font (fonts used by the pages, read from the source file with pdf-lib; loaded when the tab is first shown).

import { pageVisualSize } from '../../core/geometry.js';
import { PDFLib } from '../../core/pdflib.js';
import { paperName } from './common.js';

const { PDFDocument, PDFName, PDFDict, PDFArray, PDFStream, PDFRef } = PDFLib;
const N = (name) => PDFName.of(name);
const META_KEYS = ['title', 'author', 'subject', 'keywords'];
const MAX_FONT_PAGES = 400;

const TYPE_LABELS = { Type1: 'Type 1', MMType1: 'Type 1 (Multiple Master)', TrueType: 'TrueType', Type3: 'Type 3', CIDFontType0: 'Type 1 (CID)', CIDFontType2: 'TrueType (CID)' };

const nameText = (value) => {
  if (!(value instanceof PDFName)) return '';
  try {
    return value.decodeText();
  } catch {
    return value.asString().replace(/^\//, '');
  }
};

/** Facts about one font dictionary: { name, type, embedded, subset, encoding } */
function describeFont(context, dict) {
  const subtype = nameText(context.lookup(dict.get(N('Subtype'))));
  let base = nameText(context.lookup(dict.get(N('BaseFont')))) || nameText(context.lookup(dict.get(N('Name')))) || '(unnamed)';
  let type = subtype;
  let descriptorHost = dict;
  let encoding = context.lookup(dict.get(N('Encoding')));
  if (subtype === 'Type0') {
    const descendants = context.lookupMaybe(dict.get(N('DescendantFonts')), PDFArray);
    const first = descendants && descendants.size() ? context.lookup(descendants.get(0)) : null;
    if (first instanceof PDFDict) {
      descriptorHost = first;
      type = nameText(context.lookup(first.get(N('Subtype')))) || 'Type0';
    }
  }
  const descriptor = context.lookupMaybe(descriptorHost.get(N('FontDescriptor')), PDFDict);
  const embedded = subtype === 'Type3' || !!(descriptor && (descriptor.has(N('FontFile')) || descriptor.has(N('FontFile2')) || descriptor.has(N('FontFile3'))));
  const subset = /^[A-Z]{6}\+/.test(base);
  if (subset) base = base.slice(7);
  const encodingText = encoding instanceof PDFName ? nameText(encoding).replace(/Encoding$/, '') : encoding instanceof PDFDict ? 'Custom' : subtype === 'Type3' ? 'Custom' : 'Built-in';
  return { name: base.replace(/,/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/-/g, ' '), rawName: base, type: TYPE_LABELS[type] || type || '—', embedded, subset, encoding: encodingText };
}

/** Fonts referenced by a resource dictionary (form XObjects included). */
function collectFonts(context, resources, add, visited, depth = 0) {
  if (!(resources instanceof PDFDict) || visited.has(resources)) return;
  visited.add(resources);
  const fonts = context.lookupMaybe(resources.get(N('Font')), PDFDict);
  if (fonts) {
    for (const [, value] of fonts.entries()) {
      const dict = context.lookup(value);
      if (dict instanceof PDFDict) {
        try {
          add(value instanceof PDFRef ? value.toString() : null, describeFont(context, dict));
        } catch {
          /* a malformed font dictionary is simply not listed */
        }
      }
    }
  }
  if (depth >= 4) return;
  const xobjects = context.lookupMaybe(resources.get(N('XObject')), PDFDict);
  if (!xobjects) return;
  for (const [, value] of xobjects.entries()) {
    const stream = context.lookup(value);
    if (!(stream instanceof PDFStream) || stream.dict.get(N('Subtype')) !== N('Form')) continue;
    collectFonts(context, context.lookupMaybe(stream.dict.get(N('Resources')), PDFDict), add, visited, depth + 1);
  }
}

export function createProperties(ctx, common, protect) {
  const { util, ui } = ctx;
  const { el } = util;

  /**
   * Fonts used by the document's pages: { fonts: [{ name, type, embedded, subset, encoding, pages, added? }], partial }.
   * Read from the source files; text objects added in this session are listed too (`added: true`).
   */
  async function listFonts(doc) {
    const found = new Map();
    const bySource = new Map(); // sourceId → Map<sourceIndex, page number>
    doc.pages.forEach((page, i) => {
      if (!page.sourceId) return;
      if (!bySource.has(page.sourceId)) bySource.set(page.sourceId, new Map());
      if (!bySource.get(page.sourceId).has(page.sourceIndex)) bySource.get(page.sourceId).set(page.sourceIndex, i + 1);
    });
    let partial = false;
    let scanned = 0;
    for (const [sourceId, used] of bySource) {
      const source = doc.sources.get(sourceId);
      if (!source || !source.bytes) continue;
      let pdfDoc;
      try {
        pdfDoc = await PDFDocument.load(source.bytes, { updateMetadata: false, throwOnInvalidObject: false, ...(source.password ? { password: source.password } : {}) });
      } catch (err) {
        if (source.password) throw err;
        pdfDoc = await PDFDocument.load(source.bytes, { updateMetadata: false, throwOnInvalidObject: false, password: '' }); // permission-only encryption
      }
      const pages = pdfDoc.getPages();
      const visited = new Set();
      for (const [index, number] of used) {
        if (scanned >= MAX_FONT_PAGES) {
          partial = true;
          break;
        }
        scanned += 1;
        const page = pages[index];
        if (!page) continue;
        collectFonts(
          pdfDoc.context,
          page.node.Resources(),
          (ref, info) => {
            const key = `${sourceId}:${ref || `${info.rawName}|${info.type}`}`;
            const merged = `${info.rawName}|${info.type}|${info.embedded}|${info.subset}`;
            if (found.has(key)) return;
            found.set(key, { ...info, merged, page: number });
          },
          visited
        );
        if (scanned % 25 === 0) await common.tick();
      }
    }
    // several subsets of the same font are one row
    const rows = new Map();
    for (const f of found.values()) {
      const row = rows.get(f.merged);
      if (row) row.page = Math.min(row.page, f.page);
      else rows.set(f.merged, { name: f.name, type: f.type, embedded: f.embedded, subset: f.subset, encoding: f.encoding, page: f.page });
    }
    const added = new Set();
    for (const page of doc.pages) for (const obj of page.objects) if (obj.type === 'text' && String(obj.text || '').trim()) added.add(obj.fontFamily || 'Helvetica');
    const fonts = [...rows.values()].sort((a, b) => a.name.localeCompare(b.name, 'id'));
    for (const family of [...added].sort((a, b) => a.localeCompare(b, 'id'))) {
      const standard = ctx.textlayout.isStandardFamily(family);
      fonts.push({ name: family, type: standard ? 'PDF standard' : 'System font', embedded: !standard, subset: !standard, encoding: standard ? 'WinAnsi' : 'Identity-H', page: 0, added: true });
    }
    return { fonts, partial };
  }

  const pdfDate = (s) => {
    const m = /^D:(\d{4})(\d{2})?(\d{2})?(\d{2})?(\d{2})?/.exec(String(s || ''));
    if (!m) return '';
    const d = new Date(Number(m[1]), Number(m[2] || 1) - 1, Number(m[3] || 1), Number(m[4] || 0), Number(m[5] || 0));
    return Number.isNaN(d.getTime()) ? '' : d.toLocaleString('en-US', { dateStyle: 'long', timeStyle: 'short' });
  };

  /** Read-only facts shown on the Deskripsi tab: [[label, value, key]] */
  async function describe(doc) {
    const source = doc.sources && doc.primarySourceId ? doc.sources.get(doc.primarySourceId) : null;
    let info = {};
    if (source && source.pdf) {
      try {
        info = (await source.pdf.getMetadata()).info || {};
      } catch {
        info = {};
      }
    }
    let size = 0;
    let sizeNote = '';
    if (doc.filePath) {
      const st = await ctx.bla.fs.stat(doc.filePath).catch(() => null);
      if (st && st.exists) size = st.size;
    }
    if (!size && source && source.bytes) {
      size = source.bytes.length;
      sizeNote = ' (unsaved)';
    }
    const u = common.units;
    const sizes = new Map();
    for (const p of doc.pages) {
      const v = pageVisualSize(p);
      const key = `${Math.round(v.w)}x${Math.round(v.h)}`;
      if (!sizes.has(key)) sizes.set(key, v);
    }
    const first = doc.pages[0] ? pageVisualSize(doc.pages[0]) : null;
    const paper = first ? paperName(first.w, first.h) : '';
    const pageSize = first ? `${u.size(first.w, first.h)}${paper ? ` (${paper})` : ''}${sizes.size > 1 ? ` — ${sizes.size} different sizes` : ''}` : '—';
    const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : '—');
    return {
      rows: [
        ['File name', doc.name || '—', 'name'],
        ['Location', doc.filePath ? ctx.bla.fs.dirname(doc.filePath) : 'Not saved to a file yet', 'location'],
        ['File size', size ? `${util.formatBytes(size)}${sizeNote}` : '—', 'size'],
        ['Number of pages', String(doc.pageCount), 'pages'],
        ['Page size', pageSize, 'pageSize'],
        ['PDF version', info.PDFFormatVersion ? `PDF ${info.PDFFormatVersion}` : '—', 'version'],
        ['Application', str(info.Creator), 'creator'],
        ['PDF producer', str(info.Producer), 'producer'],
        ['Created', pdfDate(info.CreationDate) || '—', 'created'],
        ['Modified', pdfDate(info.ModDate) || '—', 'modified'],
      ],
      wasEncrypted: !!(source && source.password),
    };
  }

  // ------------------------------------------------------------------ tab panels
  function descriptionPanel(doc, facts, inputs) {
    const field = (key, label, opts = {}) => {
      const input = el('input.input', { type: 'text', value: doc.meta[key] || '', maxLength: 500, placeholder: opts.placeholder || '', spellcheck: false, dataset: { field: key } });
      inputs[key] = input;
      return el('div.field', { class: opts.half ? 'half' : '', dataset: { name: key } }, el('label.field-label', { text: label }), input);
    };
    const rows = facts.rows.flatMap(([label, value, key]) => {
      const dd = el('dd.selectable', { dataset: { key } }, el('span.truncate', { text: value }));
      ui.setTip(dd.firstChild, value);
      if (key === 'location' && doc.filePath) {
        const open = el('button.btn.btn-sm.tl-props-folder', { type: 'button', dataset: { action: 'open-folder' } }, ui.icon('folder-open'), el('span', { text: 'Open Folder' }));
        open.addEventListener('click', () => ctx.bla.shell.showItemInFolder(doc.filePath).catch((err) => ui.toast(util.errorMessage(err), { type: 'error' })));
        dd.append(open);
      }
      return [el('dt', { text: label }), dd];
    });
    return el(
      'div.tl-props-panel',
      el('div.form-grid', field('title', 'Title'), field('author', 'Author', { half: true }), field('subject', 'Subject', { half: true }), field('keywords', 'Keywords', { placeholder: 'separate with commas' })),
      el('div.tl-props-section', el('div.tl-props-heading', { text: 'File information' }), el('dl.tl-props-info', rows))
    );
  }

  function securityPanel(doc, facts, closeAndRun) {
    const locked = protect.isProtected(doc);
    const sec = doc.security || { mode: 'none' };
    const status = el(
      'div.tl-sec-status',
      { class: locked ? 'is-locked' : '', dataset: { protected: locked ? '1' : '0' } },
      el('span.tl-sec-icon', ui.icon(locked ? 'lock' : 'lock-open')),
      el(
        'div',
        el('strong', { text: locked ? (sec.userPassword ? 'Password protected' : 'Reader permissions restricted') : 'Not protected' }),
        el('div.muted', {
          text: locked
            ? !sec.userPassword
              ? 'This file opens without a password but restricts what readers can do. These restrictions are kept when saving.'
              : sec.inherited
              ? 'This file was opened with a password and keeps the same password when saved.'
              : 'The password is applied when the document is saved.'
            : facts.wasEncrypted
              ? 'The password has been removed: once saved, anyone can open this file.'
              : 'Anyone who has this file can open it.',
        })
      )
    );
    const rows = [
      ['Security method', locked ? 'Password (standard PDF encryption)' : 'None'],
      ['Document open password', locked ? (sec.userPassword ? 'Required' : 'Not required') : 'None'],
      ['Permissions password', locked ? (sec.ownerGenerated || (sec.inherited && !sec.userPassword) ? (sec.inherited ? 'Replaced by a random password when saved (the original is unknown)' : 'Generated automatically (restrictions cannot be lifted)') : sec.ownerPassword && sec.ownerPassword !== sec.userPassword ? 'Set' : 'Same as open password') : 'None'],
    ];
    const perms = (locked ? protect.permissionSummary(doc) : protect.permissionSummary({ security: { permissions: {} } })).map((p) =>
      el('li', { class: p.allowed ? 'is-allowed' : 'is-denied' }, ui.icon(p.allowed ? 'check' : 'x'), el('span', { text: p.label }), el('em', { text: p.allowed ? (p.note ? `Allowed (${p.note})` : 'Allowed') : 'Not allowed' }))
    );
    const protectBtn = el('button.btn', { type: 'button', dataset: { action: 'protect' } }, ui.icon('lock'), el('span', { text: locked ? 'Change Password…' : 'Protect with Password…' }));
    protectBtn.addEventListener('click', () => closeAndRun('doc.protect'));
    const actions = el('div.tl-sec-actions', protectBtn);
    if (locked) {
      const removeBtn = el('button.btn', { type: 'button', dataset: { action: 'unprotect' } }, ui.icon('lock-open'), el('span', { text: 'Remove Password…' }));
      removeBtn.addEventListener('click', () => closeAndRun('doc.removeProtection'));
      actions.append(removeBtn);
    }
    return el(
      'div.tl-props-panel',
      status,
      el('dl.tl-props-info', rows.flatMap(([k, v]) => [el('dt', { text: k }), el('dd', el('span.truncate', { text: v }))])),
      el('div.tl-props-section', el('div.tl-props-heading', { text: 'Reader permissions' }), el('ul.tl-sec-perms', perms)),
      actions
    );
  }

  function fontsPanel(doc) {
    const body = el('div.tl-fonts-body', el('div.tl-fonts-loading', el('span.spinner'), el('span', { text: 'Reading document fonts…' })));
    const panel = el('div.tl-props-panel.tl-fonts', body);
    let started = false;
    panel.load = async () => {
      if (started) return;
      started = true;
      try {
        const { fonts, partial } = await listFonts(doc);
        panel.dataset.count = String(fonts.length);
        if (!fonts.length) {
          body.replaceChildren(el('div.empty-state', ui.icon('type'), el('strong', { text: 'No fonts' }), el('span', { text: 'This document contains no text — for example a scan or a set of images.' })));
          return;
        }
        const table = el(
          'table.tl-fonts-table',
          el('thead', el('tr', el('th', { text: 'Font' }), el('th', { text: 'Type' }), el('th', { text: 'Encoding' }), el('th', { text: 'Status' }))),
          el(
            'tbody',
            fonts.map((f) =>
              el(
                'tr',
                { dataset: { font: f.name } },
                el('td', el('div.truncate', { text: f.name }), el('div.subtle', { text: f.added ? 'Text added in this session' : `First used on page ${f.page}` })),
                el('td', { text: f.type }),
                el('td', { text: f.encoding }),
                el('td', el('span.badge', { class: f.embedded ? 'badge-success' : '', text: f.embedded ? (f.subset ? 'Embedded (subset)' : 'Embedded') : 'Not embedded' }))
              )
            )
          )
        );
        body.replaceChildren(table);
        if (partial) body.append(el('div.field-hint', { text: `Only the first ${MAX_FONT_PAGES} pages were checked.` }));
      } catch (err) {
        console.warn('[tools] font list could not be read:', err);
        panel.dataset.count = '-1';
        body.replaceChildren(el('div.empty-state', ui.icon('triangle-alert'), el('strong', { text: 'The font list could not be read' }), el('span', { text: util.errorMessage(err) })));
      }
    };
    return panel;
  }

  // ------------------------------------------------------------------ dialog
  async function open(doc = common.activeDoc(), opts = {}) {
    if (!doc) return null;
    const facts = await describe(doc);
    if (doc.disposed) return null;
    const inputs = {};
    let followUp = null;
    let dialogApi = null;
    const closeAndRun = (command) => {
      followUp = command;
      if (dialogApi) dialogApi.close('follow');
    };
    const panels = {
      description: descriptionPanel(doc, facts, inputs),
      security: securityPanel(doc, facts, closeAndRun),
      fonts: fontsPanel(doc),
    };
    const TABS = [
      ['description', 'Description', 'info'],
      ['security', 'Security', 'lock'],
      ['fonts', 'Font', 'type'],
    ];
    const tabs = el('div.tabs.tl-props-tabs', { role: 'tablist' });
    const stage = el('div.tl-props-stage');
    const select = (id) => {
      for (const node of tabs.children) {
        const on = node.dataset.tab === id;
        node.setAttribute('aria-selected', on ? 'true' : 'false');
        node.tabIndex = on ? 0 : -1;
      }
      for (const [key, panel] of Object.entries(panels)) panel.hidden = key !== id;
      if (id === 'fonts') panels.fonts.load();
    };
    for (const [id, label, icon] of TABS) {
      const tab = el('button.tab', { type: 'button', role: 'tab', dataset: { tab: id } }, ui.icon(icon), el('span', { text: label }));
      tab.addEventListener('click', () => select(id));
      tabs.append(tab);
      panels[id].setAttribute('role', 'tabpanel');
      stage.append(panels[id]);
    }
    tabs.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      const list = [...tabs.children];
      const at = list.findIndex((n) => n.getAttribute('aria-selected') === 'true');
      const next = list[(at + (e.key === 'ArrowRight' ? 1 : list.length - 1)) % list.length];
      select(next.dataset.tab);
      next.focus();
      e.preventDefault();
    });
    select(TABS.some((t) => t[0] === opts.tab) ? opts.tab : 'description');

    const result = await ui.dialog({
      title: 'Document Properties',
      width: 600,
      className: 'tl-dlg-props',
      body: el('div.tl-props', tabs, stage),
      buttons: [
        { id: 'cancel', label: 'Cancel' },
        { id: 'ok', label: 'Save', primary: true },
      ],
      onOpen: (api) => {
        dialogApi = api;
        if (!opts.tab || opts.tab === 'description') queueMicrotask(() => inputs.title && inputs.title.focus());
      },
    });
    if (doc.disposed) return null;
    if (result === 'follow' && followUp) {
      ctx.commands.run(followUp).catch(() => {});
      return null;
    }
    if (result !== 'ok') return null;
    const patch = {};
    for (const key of META_KEYS) {
      const value = String(inputs[key].value || '').trim();
      if (value !== (doc.meta[key] || '')) patch[key] = value;
    }
    if (!Object.keys(patch).length) return {};
    doc.transact('Change document properties', () => doc.setMeta(patch));
    ui.toast('Document properties updated. Save the document to write them to the file.', { type: 'success', action: { label: 'Undo', run: () => doc.undo() } });
    return patch;
  }

  function register() {
    ctx.commands.register({
      id: 'doc.properties',
      title: 'Document Properties',
      icon: 'properties',
      shortcut: 'Ctrl+Shift+D',
      menu: { path: 'File', order: 48, label: 'Document P&roperties…', separatorBefore: true },
      enabled: common.hasDoc,
      run: (args) => open(undefined, args || {}),
    });
    ui.toolsPanel.add({ command: 'doc.properties', category: 'More', description: 'File info, title, author, security and fonts', keywords: 'properties metadata title author info fonts security properti judul penulis keamanan', home: false, order: 20 });
  }

  return { register, open, listFonts, describe };
}
