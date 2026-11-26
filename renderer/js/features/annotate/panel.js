// Left side panel "Anotasi": every object of the document, grouped by page. Click = scroll to it and select it;
// the trash button deletes it; the filter narrows the list to one kind.

import { el } from '../../core/util.js';
import { objectLabel } from '../../core/objects.js';
import { focusViewer } from './common.js';

const FILTERS = [
  { value: 'all', label: 'All types' },
  { value: 'text', label: 'Text' },
  { value: 'markup', label: 'Highlights & markup' },
  { value: 'note', label: 'Notes' },
  { value: 'ink', label: 'Drawings' },
  { value: 'shape', label: 'Shapes' },
  { value: 'image', label: 'Images' },
  { value: 'stamp', label: 'Stamps' },
  { value: 'signature', label: 'Signatures' },
  { value: 'whiteout', label: 'Whiteout' },
  { value: 'redact', label: 'Redaction marks' },
];

function categoryOf(obj) {
  if (obj.type === 'image') return obj.kind === 'stamp' ? 'stamp' : obj.kind === 'signature' || obj.kind === 'initials' ? 'signature' : 'image';
  return obj.type;
}

function iconOf(obj) {
  switch (categoryOf(obj)) {
    case 'text':
      return 'type';
    case 'markup':
      return obj.kind === 'underline' ? 'underline' : obj.kind === 'strike' ? 'strikethrough' : 'highlighter';
    case 'note':
      return 'sticky-note';
    case 'ink':
      return 'pen-line';
    case 'shape':
      return obj.shape === 'line' ? 'minus' : obj.shape === 'arrow' ? 'move-up-right' : obj.shape === 'ellipse' ? 'circle' : 'square';
    case 'image':
      return 'image';
    case 'stamp':
      return 'stamp';
    case 'signature':
      return 'signature';
    case 'whiteout':
      return 'rectangle-horizontal';
    case 'redact':
      return 'eye-off';
    default:
      return 'square-dashed';
  }
}

function snippetOf(obj) {
  const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
  if (obj.type === 'text') return clean(obj.text);
  if (obj.type === 'note') return clean(obj.text) || '(empty note)';
  if (obj.type === 'markup') return obj.meta && obj.meta.text ? `“${clean(obj.meta.text)}”` : obj.meta && obj.meta.area ? 'Area' : '';
  if (obj.type === 'image' && obj.meta && obj.meta.label) return clean(obj.meta.label);
  if (obj.type === 'whiteout' && obj.meta && obj.meta.cover) return 'Covers original text';
  if (obj.type === 'redact') return obj.meta && obj.meta.text ? `“${clean(obj.meta.text)}” (not applied)` : 'Not applied yet';
  return '';
}

function colorOf(obj) {
  switch (obj.type) {
    case 'text':
    case 'ink':
    case 'markup':
    case 'note':
      return obj.color || null;
    case 'shape':
      return obj.stroke || obj.fill || null;
    default:
      return null;
  }
}

export function createPanel(ctx) {
  let view = null; // { container, doc, list, count, filter, empty }
  let filter = 'all';
  let queued = false;

  const alive = () => !!view && view.container.isConnected;

  function metaLine(obj) {
    const meta = obj.meta || {};
    const parts = [];
    if (meta.author) parts.push(String(meta.author));
    const when = meta.createdAt ? Date.parse(meta.createdAt) : NaN;
    if (Number.isFinite(when)) parts.push(ctx.util.formatRelativeTime(when));
    return parts.join(' · ');
  }

  function goTo(doc, id) {
    if (ctx.docs.active !== doc || !doc.findObject(id)) return;
    if (ctx.ui.currentView !== 'viewer') ctx.ui.showView('viewer');
    if (ctx.tools.active !== 'select') ctx.tools.reset();
    ctx.viewer.scrollToObject(id);
    ctx.selection.set([id]);
    focusViewer(ctx);
  }

  function remove(doc, obj) {
    if (obj.locked) {
      ctx.ui.toast('Locked objects cannot be deleted. Unlock them first.', { type: 'info' });
      return;
    }
    doc.transact('Delete object', () => doc.removeObjects([obj.id]));
  }

  function renderList() {
    queued = false;
    if (!alive()) return;
    const { doc, list, count, select, empty } = view;
    const selected = new Set(ctx.selection.get());
    let total = 0;
    let shown = 0;
    const present = new Set();
    const nodes = [];
    doc.pages.forEach((page, index) => {
      total += page.objects.length;
      const items = [];
      for (const obj of page.objects) {
        present.add(categoryOf(obj));
        if (filter !== 'all' && categoryOf(obj) !== filter) continue;
        items.push(obj);
      }
      if (!items.length) return;
      shown += items.length;
      nodes.push(el('div.annot-panel-page', el('span', { text: `Page ${index + 1}` }), el('span.annot-panel-page-count', { text: String(items.length) })));
      for (const obj of items) {
        const snippet = snippetOf(obj);
        const meta = metaLine(obj);
        const color = colorOf(obj);
        const icon = el('span.annot-panel-icon', ctx.ui.icon(iconOf(obj), { size: 16 }));
        if (color) icon.style.setProperty('--dot', color);
        else icon.classList.add('no-dot');
        const del = el('button.btn.btn-icon.btn-sm.annot-panel-del', { type: 'button', dataset: { action: 'delete' }, 'aria-label': 'Delete' }, ctx.ui.icon('trash-2', { size: 14 }));
        ctx.ui.setTip(del, 'Delete', null, 'right');
        del.addEventListener('click', (e) => {
          e.stopPropagation();
          remove(doc, obj);
        });
        const row = el(
          'div.annot-panel-item',
          { role: 'option', tabindex: '0', dataset: { objectId: obj.id, type: categoryOf(obj) }, 'aria-selected': String(selected.has(obj.id)), class: selected.has(obj.id) ? 'is-selected' : '' },
          icon,
          el(
            'div.annot-panel-text',
            el('div.annot-panel-title', el('span', { text: objectLabel(obj) }), obj.locked ? ctx.ui.icon('lock', { size: 12, class: 'annot-panel-lock', title: 'Locked' }) : null),
            snippet ? el('div.annot-panel-snippet', { text: snippet }) : null,
            meta ? el('div.annot-panel-meta', { text: meta }) : null
          ),
          del
        );
        row.addEventListener('click', () => goTo(doc, obj.id));
        row.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            goTo(doc, obj.id);
          } else if (e.key === 'Delete') {
            e.preventDefault();
            remove(doc, obj);
          } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault();
            const rows = [...list.querySelectorAll('.annot-panel-item')];
            const next = rows[rows.indexOf(row) + (e.key === 'ArrowDown' ? 1 : -1)];
            if (next) next.focus();
          }
        });
        nodes.push(row);
      }
    });
    const focusedId = list.contains(document.activeElement) && document.activeElement.dataset ? document.activeElement.dataset.objectId : null;
    list.replaceChildren(...nodes);
    if (focusedId) {
      const again = list.querySelector(`[data-object-id="${CSS.escape(focusedId)}"]`);
      if (again) again.focus({ preventScroll: true });
    }
    count.textContent = total === 0 ? 'No comments yet' : filter === 'all' ? `${total} comment${total === 1 ? '' : 's'}` : `${shown} of ${total} comments`;
    for (const option of select.options) option.disabled = option.value !== 'all' && option.value !== filter && !present.has(option.value);
    view.toolbar.classList.toggle('hidden', total === 0);
    empty.classList.toggle('hidden', shown > 0);
    list.classList.toggle('hidden', shown === 0);
    if (shown === 0) {
      empty.replaceChildren(
        ctx.ui.icon(total === 0 ? 'message-square' : 'filter'),
        el('strong', { text: total === 0 ? 'No comments yet' : 'No matches' }),
        el('span', { text: total === 0 ? 'Text, highlights, drawings, shapes, notes, images and stamps you add will be listed here.' : 'There are no comments of this type in the document. Choose “All types” to see everything.' })
      );
    }
  }

  function schedule() {
    if (queued || !alive()) return;
    queued = true;
    requestAnimationFrame(renderList);
  }

  function render(container, doc) {
    view = null;
    if (!doc || !doc.isDocModel) {
      container.append(el('div.empty-state', ctx.ui.icon('message-square'), el('strong', { text: 'No document' }), el('span', { text: 'Open a PDF to see its comments.' })));
      return;
    }
    const select = el('select.select.select-sm.annot-panel-filter', { 'aria-label': 'Filter comment type' });
    for (const f of FILTERS) select.append(el('option', { value: f.value, text: f.label }));
    select.value = filter;
    select.addEventListener('change', () => {
      filter = select.value;
      renderList();
    });
    const count = el('div.annot-panel-count');
    const toolbar = el('div.annot-panel-toolbar', select);
    const list = el('div.annot-panel-list', { role: 'listbox', 'aria-label': 'Comment list' });
    const empty = el('div.empty-state.annot-panel-empty');
    container.append(el('div.annot-panel', el('div.annot-panel-head', count, toolbar), list, empty));
    view = { container, doc, list, count, select, toolbar, empty };
    renderList();
  }

  ctx.bus.on('doc:changed', (e) => {
    if (view && e && e.doc === view.doc && (e.kind === 'objects' || e.kind === 'pages')) schedule();
  });
  ctx.bus.on('selection:changed', () => {
    if (!alive()) return;
    const selected = new Set(ctx.selection.get());
    let first = null;
    for (const row of view.list.querySelectorAll('.annot-panel-item')) {
      const on = selected.has(row.dataset.objectId);
      row.classList.toggle('is-selected', on);
      row.setAttribute('aria-selected', String(on));
      if (on && !first) first = row;
    }
    if (first && !view.list.contains(document.activeElement)) first.scrollIntoView({ block: 'nearest' });
  });

  ctx.ui.sidebar.registerPanel({ id: 'annotations', title: 'Comments', icon: 'message-square', order: 40, render });

  return {
    show: () => ctx.ui.sidebar.show('annotations'),
    refresh: schedule,
    setFilter(value) {
      filter = FILTERS.some((f) => f.value === value) ? value : 'all';
      if (alive()) {
        view.select.value = filter;
        renderList();
      }
    },
  };
}
