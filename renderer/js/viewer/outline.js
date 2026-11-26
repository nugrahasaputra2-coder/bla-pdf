// "Bookmark" side panel: the outline tree of the document's primary source.
// A bookmark is resolved against the source PDF and then mapped onto the current page order
// (viewer.goToDestination), so it still lands on the right page after pages were reordered or removed.

import { el } from '../core/util.js';
import { isDocModel } from '../core/docmodel.js';

export function createOutline(ctx, viewer) {
  let token = 0;
  let current = null; // { doc, source, entries: [{ node, sourceIndex }] }

  function emptyState(container, text, iconName = 'bookmark') {
    container.replaceChildren(el('div.empty-state', ctx.ui.icon(iconName), el('span', { text })));
  }

  function activateItem(source, item) {
    if (item.dest) {
      viewer.goToDestination(source, item.dest);
    } else if (item.url) {
      ctx.bla.shell.openExternal(item.url).catch((err) => ctx.ui.toast(ctx.util.errorMessage(err), { type: 'error' }));
    }
    viewer.scrollElement.focus({ preventScroll: true });
  }

  function buildTree(items, source, level, entries) {
    const list = el('ul.bla-outline-list', { role: level === 0 ? 'tree' : 'group' });
    for (const item of items) {
      const children = Array.isArray(item.items) ? item.items : [];
      const hasChildren = children.length > 0;
      // pdf.js: count < 0 means "initially collapsed".
      let open = hasChildren && !(typeof item.count === 'number' && item.count < 0);
      const toggle = el('button.bla-outline-toggle', { type: 'button', tabindex: '-1', 'aria-label': 'Expand/collapse' }, hasChildren ? ctx.ui.icon('chevron-right') : null);
      const title = String(item.title || '').trim() || '(untitled)';
      const label = el('button.bla-outline-label', { type: 'button', text: title });
      if (item.bold) label.style.fontWeight = '600';
      if (item.italic) label.style.fontStyle = 'italic';
      ctx.ui.setTip(label, title, null, 'right');
      const row = el('div.bla-outline-row', { style: { paddingLeft: `${6 + level * 14}px` } }, toggle, label);
      const node = el('li.bla-outline-item', { role: 'treeitem' }, row);
      let childList = null;
      const sync = () => {
        node.classList.toggle('is-open', open);
        if (hasChildren) node.setAttribute('aria-expanded', String(open));
        if (childList) childList.hidden = !open;
      };
      if (hasChildren) {
        childList = buildTree(children, source, level + 1, entries);
        node.append(childList);
        toggle.addEventListener('click', () => {
          open = !open;
          sync();
        });
      } else {
        toggle.disabled = true;
      }
      label.addEventListener('click', () => activateItem(source, item));
      label.addEventListener('keydown', (e) => {
        if (!hasChildren) return;
        if ((e.key === 'ArrowRight' && !open) || (e.key === 'ArrowLeft' && open)) {
          e.preventDefault();
          e.stopPropagation();
          open = !open;
          sync();
        }
      });
      sync();
      entries.push({ node, row, item, sourceIndex: null });
      list.append(node);
    }
    return list;
  }

  /** Marks the bookmark whose target is the closest one at or before the page being read. */
  function highlightCurrent() {
    if (!current || current.doc !== viewer.doc) return;
    const page = current.doc.pages[viewer.currentPageIndex];
    let best = null;
    if (page && page.sourceId === current.source.id) {
      for (const entry of current.entries) {
        if (entry.sourceIndex === null || entry.sourceIndex > page.sourceIndex) continue;
        if (!best || entry.sourceIndex >= best.sourceIndex) best = entry;
      }
    }
    for (const entry of current.entries) entry.row.classList.toggle('is-current', entry === best);
  }

  async function resolveTargets(state, myToken) {
    for (const entry of state.entries) {
      if (!entry.item.dest) continue;
      try {
        const target = await viewer.links.resolveDestination(state.source, entry.item.dest);
        if (myToken !== token) return;
        entry.sourceIndex = target ? target.sourceIndex : null;
      } catch {
        entry.sourceIndex = null;
      }
    }
    if (myToken === token) highlightCurrent();
  }

  async function render(container, doc) {
    const myToken = ++token;
    current = null;
    if (!isDocModel(doc)) {
      emptyState(container, 'Open a document to see its bookmarks.');
      return;
    }
    const source = doc.sources.get(doc.primarySourceId);
    if (!source) {
      emptyState(container, 'This document has no bookmarks.');
      return;
    }
    container.replaceChildren(el('div.bla-panel-loading', el('span.spinner'), el('span', { text: 'Loading bookmarks…' })));
    const outline = await source.outline();
    if (myToken !== token || !container.isConnected) return;
    if (!outline || !outline.length) {
      emptyState(container, 'This document has no bookmarks.');
      return;
    }
    const entries = [];
    const tree = buildTree(outline, source, 0, entries);
    container.replaceChildren(el('div.bla-outline', tree));
    current = { doc, source, entries };
    resolveTargets(current, myToken);
  }

  ctx.ui.sidebar.registerPanel({
    id: 'outline',
    title: 'Bookmarks',
    icon: 'bookmark',
    order: 20,
    render(container, doc) {
      render(container, doc).catch((err) => {
        console.warn('[bookmark] failed to load:', err);
        emptyState(container, 'The bookmarks could not be loaded.', 'triangle-alert');
      });
    },
    onHide() {
      token += 1;
      current = null;
    },
  });

  ctx.bus.on('view:changed', highlightCurrent);

  return {
    /** Titles of the visible tree (used by tests). */
    get entries() {
      return current ? current.entries : [];
    },
  };
}
