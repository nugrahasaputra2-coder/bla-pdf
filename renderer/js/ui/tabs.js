// Tab strip: "Beranda" + one tab per open document. Purely event-driven:
// it mirrors ctx.docs.list / ctx.docs.active and reacts to doc:* and ui:view events.
// Clicking a tab calls ctx.docs.activate(doc); the close button calls ctx.docs.close(doc).

import { el } from '../core/util.js';
import { icon } from './icons.js';
import { setTip } from './tooltip.js';

export function createTabs(ctx, strip, shell) {
  const homeBtn = el('button.tabstrip-home', { type: 'button', role: 'tab', 'aria-selected': 'true' }, icon('house'), el('span', { text: 'Home' }));
  const docTabs = el('div.doc-tabs', { role: 'tablist', 'aria-label': 'Open documents' });
  const listBtn = el('button.tabstrip-add.tabstrip-list', { type: 'button', hidden: true }, icon('chevron-down'));
  const addBtn = el('button.tabstrip-add', { type: 'button' }, icon('plus'));
  const right = el('div.tabstrip-right');
  setTip(listBtn, 'Open documents list');
  setTip(addBtn, 'Open file', 'Ctrl+O');
  strip.append(homeBtn, docTabs, listBtn, addBtn, el('div.tabstrip-spacer'), right);

  const nodes = new Map(); // doc.id → tab element
  let queued = false;

  const docs = () => (ctx.docs && Array.isArray(ctx.docs.list) ? ctx.docs.list : []);
  const displayName = (doc) => doc.name || 'Untitled';

  function activate(doc) {
    Promise.resolve(ctx.docs.activate(doc))
      .then(() => shell.showDocumentView())
      .catch((err) => ctx.ui.toast(ctx.util.errorMessage(err), { type: 'error' }));
  }

  function closeDoc(doc) {
    Promise.resolve(ctx.docs.close(doc)).catch((err) => ctx.ui.toast(ctx.util.errorMessage(err), { type: 'error' }));
  }

  function tabMenu(doc, x, y) {
    const others = docs().filter((d) => d !== doc);
    ctx.ui.contextMenu(
      [
        { label: 'Close', icon: 'x', shortcut: ctx.commands.shortcutLabel('file.close'), run: () => closeDoc(doc) },
        {
          label: 'Close Other Tabs',
          disabled: !others.length,
          run: async () => {
            for (const d of others) await ctx.docs.close(d);
          },
        },
        { separator: true },
        {
          label: 'Show in Folder',
          icon: 'folder-open',
          disabled: !doc.filePath,
          run: () => ctx.bla.shell.showItemInFolder(doc.filePath).catch((err) => ctx.ui.toast(ctx.util.errorMessage(err), { type: 'error' })),
        },
      ],
      x,
      y
    );
  }

  function buildTab(doc) {
    const title = el('span.doc-tab-title');
    const close = el('span.doc-tab-close', { role: 'button', 'aria-label': 'Close document' }, icon('x'));
    const tab = el('button.doc-tab', { type: 'button', role: 'tab', dataset: { docId: doc.id } }, icon('file-text'), title, el('span.doc-tab-dirty', { 'aria-label': 'Unsaved' }), close);
    tab.addEventListener('click', (e) => {
      if (e.target.closest('.doc-tab-close')) closeDoc(doc);
      else activate(doc);
    });
    tab.addEventListener('auxclick', (e) => {
      if (e.button === 1) {
        e.preventDefault();
        closeDoc(doc);
      }
    });
    tab.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      tabMenu(doc, e.clientX, e.clientY);
    });
    return tab;
  }

  function render() {
    queued = false;
    const list = docs();
    const active = ctx.docs ? ctx.docs.active : null;
    const onHome = shell.currentView === 'home' || !active;

    const alive = new Set(list.map((d) => d.id));
    for (const [id, node] of nodes) {
      if (!alive.has(id)) {
        node.remove();
        nodes.delete(id);
      }
    }
    let previous = null;
    for (const doc of list) {
      let node = nodes.get(doc.id);
      if (!node) {
        node = buildTab(doc);
        nodes.set(doc.id, node);
      }
      // Keep DOM order equal to list order.
      const expectedNext = previous ? previous.nextSibling : docTabs.firstChild;
      if (node !== expectedNext) docTabs.insertBefore(node, expectedNext);
      previous = node;

      const selected = !onHome && doc === active;
      node.querySelector('.doc-tab-title').textContent = displayName(doc);
      node.classList.toggle('is-dirty', !!doc.dirty);
      node.setAttribute('aria-selected', String(selected));
      node.tabIndex = selected ? 0 : -1;
      setTip(node, doc.filePath || displayName(doc));
      if (selected) node.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
    homeBtn.setAttribute('aria-selected', String(onHome));
    listBtn.hidden = docTabs.scrollWidth <= docTabs.clientWidth + 1;
  }

  function refresh() {
    if (queued) return;
    queued = true;
    queueMicrotask(render);
  }

  homeBtn.addEventListener('click', () => ctx.ui.showView('home'));
  addBtn.addEventListener('click', () => shell.openFileDialog());
  listBtn.addEventListener('click', () => {
    const active = ctx.docs.active;
    ctx.ui.popupMenu(
      listBtn,
      docs().map((doc) => ({ label: `${displayName(doc)}${doc.dirty ? ' •' : ''}`, checked: doc === active && shell.currentView !== 'home', run: () => activate(doc) })),
      { align: 'end' }
    );
  });
  docTabs.addEventListener('wheel', (e) => {
    if (docTabs.scrollWidth > docTabs.clientWidth) docTabs.scrollLeft += e.deltaY || e.deltaX;
  }, { passive: true });

  for (const evt of ['doc:opened', 'doc:closed', 'doc:activated', 'doc:dirty', 'doc:saved', 'doc:changed', 'ui:view']) {
    ctx.bus.on(evt, refresh);
  }
  new ResizeObserver(refresh).observe(docTabs);

  return { refresh, right, element: strip };
}
