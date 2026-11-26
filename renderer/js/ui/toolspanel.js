// Right rail "Semua Alat": searchable, categorised list of tools; collapses to an icon rail.
//   ui.toolsPanel.add({ command, category, description, order?, keywords?, home? })
//   ui.toolsPanel.items() → [{ command, category, description, order, title, icon }] (sorted; used by Home tiles)
//   ui.toolsPanel.toggle(force?) · .collapsed · .runTool(commandId)
// Categories (fixed order): Edit · Tanda Tangan · Halaman · Konversi · Proteksi · Lainnya.

import { el } from '../core/util.js';
import { icon } from './icons.js';
import { setTip } from './tooltip.js';

export const TOOL_CATEGORIES = ['Edit', 'Sign', 'Organize', 'Convert', 'Protect', 'More'];

const fold = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');

export function createToolsPanel(ctx, root) {
  const collapseBtn = el('button.btn.btn-icon', { type: 'button', onclick: () => toggle() });
  const header = el('div.toolspanel-header', el('h2.toolspanel-title', { text: 'All tools' }), collapseBtn);
  const search = el('input.input', { type: 'search', placeholder: 'Search tools…', spellcheck: false, autocomplete: 'off', 'aria-label': 'Search tools' });
  const searchWrap = el('div.toolspanel-search', el('div.input-affix', icon('search'), search));
  const body = el('div.toolspanel-body');
  root.append(header, searchWrap, body);

  const entries = [];
  let seq = 0;
  let collapsed = !!ctx.settings.get('toolsPanelCollapsed', false);
  let queued = false;
  let lastSignature = null;

  function add(def) {
    if (!def || !def.command) throw new Error('ui.toolsPanel.add: needs `command`');
    const category = TOOL_CATEGORIES.includes(def.category) ? def.category : 'More';
    if (def.category && category !== def.category) console.warn(`[toolsPanel] unknown category "${def.category}" → "More"`);
    const entry = { order: 100, description: '', home: true, ...def, category, seq: ++seq };
    const existing = entries.findIndex((e) => e.command === def.command);
    if (existing >= 0) entries.splice(existing, 1);
    entries.push(entry);
    queueRender();
    ctx.bus.emit('toolspanel:changed');
  }

  function sortedEntries() {
    return [...entries].sort(
      (a, b) => TOOL_CATEGORIES.indexOf(a.category) - TOOL_CATEGORIES.indexOf(b.category) || a.order - b.order || a.seq - b.seq
    );
  }

  /** Tools whose command is registered, in display order. */
  function items() {
    const out = [];
    for (const e of sortedEntries()) {
      const cmd = ctx.commands.get(e.command);
      if (cmd) out.push({ ...e, title: cmd.title, icon: cmd.icon || 'wrench' });
    }
    return out;
  }

  /**
   * Runs a tool. When the tool needs a document and none is open, the user is asked to open one first
   * and the tool continues afterwards.
   */
  async function runTool(commandId) {
    const cmd = ctx.commands.get(commandId);
    if (!cmd) return;
    if (!ctx.commands.isEnabled(commandId)) {
      if (ctx.docs && !ctx.docs.active) {
        ctx.ui.toast(`Open a PDF first to use “${cmd.title}”.`, { type: 'info' });
        await ctx.ui.openFileDialog();
        if (!ctx.docs.active || !ctx.commands.isEnabled(commandId)) return;
      } else {
        ctx.ui.toast(`“${cmd.title}” is not available right now.`, { type: 'info' });
        return;
      }
    }
    await ctx.commands.run(commandId, { source: 'toolsPanel' }).catch(() => {});
  }

  function queueRender() {
    if (queued) return;
    queued = true;
    queueMicrotask(render);
  }

  function render() {
    queued = false;
    root.classList.toggle('is-collapsed', collapsed);
    collapseBtn.replaceChildren(icon(collapsed ? 'panel-right-open' : 'panel-right-close'));
    setTip(collapseBtn, collapsed ? 'Show All Tools' : 'Collapse panel', ctx.commands.shortcutLabel('view.toggleToolsPanel'), 'left');

    const query = fold(search.value.trim());
    const list = items().filter((e) => !query || fold(`${e.title} ${e.description} ${e.category} ${e.keywords || ''}`).includes(query));
    // Skip the DOM rebuild when nothing visible changed (refresh fires often).
    const signature = JSON.stringify([
      collapsed,
      query,
      list.map((e) => [e.command, e.title, e.icon, e.description, ctx.commands.isEnabled(e.command), ctx.commands.isChecked(e.command)]),
    ]);
    if (signature === lastSignature) return;
    lastSignature = signature;
    body.replaceChildren();
    if (!list.length) {
      body.append(
        el('div.toolspanel-empty', { text: query ? `No tools match “${search.value.trim()}”.` : 'No tools available yet.' })
      );
      return;
    }
    let category = null;
    for (const e of list) {
      if (e.category !== category) {
        category = e.category;
        body.append(el('div.toolspanel-category', { text: category }));
      }
      const enabled = ctx.commands.isEnabled(e.command);
      const active = ctx.commands.isChecked(e.command);
      const btn = el(
        'button.tool-item',
        { type: 'button', dataset: { command: e.command, category: e.category }, class: `${enabled ? '' : 'is-disabled'} ${active ? 'is-active' : ''}` },
        el('span.tool-item-icon', icon(e.icon)),
        el('span.tool-item-text', el('span.tool-item-title', { text: e.title }), e.description ? el('span.tool-item-desc', { text: e.description }) : null)
      );
      if (collapsed) setTip(btn, e.title, null, 'left');
      else if (e.description) setTip(btn, e.description, null, 'left');
      btn.addEventListener('click', () => runTool(e.command));
      body.append(btn);
    }
  }

  function toggle(force) {
    const next = typeof force === 'boolean' ? !force : !collapsed;
    if (next === collapsed) return;
    collapsed = next;
    ctx.settings.set('toolsPanelCollapsed', collapsed);
    render();
    ctx.commands.refresh();
  }

  search.addEventListener('input', render);
  search.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && search.value) {
      search.value = '';
      render();
      e.stopPropagation();
    } else if (e.key === 'Enter') {
      const first = body.querySelector('.tool-item');
      if (first) first.click();
    }
  });
  ctx.bus.on('commands:refresh', queueRender);
  render();

  return {
    add,
    items,
    toggle,
    runTool,
    categories: TOOL_CATEGORIES,
    focusSearch() {
      toggle(true);
      search.focus();
      search.select();
    },
    get collapsed() {
      return collapsed;
    },
    element: root,
  };
}
