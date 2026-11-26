// Home view ("Beranda"): greeting, big "Buka File" button, drop zone, quick-tool tiles (from ui.toolsPanel)
// and the list of recent files (bla.recent). Registered as view 'home' with no document chrome.

import { el, formatBytes, formatRelativeTime } from '../core/util.js';
import { icon } from './icons.js';
import { setTip } from './tooltip.js';

const MAX_TILES = 8;

function greeting(date = new Date()) {
  const h = date.getHours();
  if (h >= 4 && h < 11) return 'Good morning';
  if (h >= 11 && h < 18) return 'Good afternoon';
  return 'Good evening';
}

export function createHome(ctx) {
  let root = null;
  let greetingEl = null;
  let toolsGrid = null;
  let toolsSection = null;
  let recentBox = null;
  let clearBtn = null;
  let loadToken = 0;

  const showError = (err) => ctx.ui.toast(ctx.util.errorMessage(err), { type: 'error' });

  async function openRecent(entry) {
    try {
      await ctx.docs.openPaths([entry.path]);
    } catch (err) {
      showError(err);
    }
  }

  async function removeRecent(entry) {
    try {
      await ctx.bla.recent.remove(entry.path);
    } catch (err) {
      showError(err);
    }
    refreshRecent();
  }

  function recentMenu(entry, x, y) {
    ctx.ui.contextMenu(
      [
        { label: 'Open', icon: 'folder-open', run: () => openRecent(entry) },
        { label: 'Show in Folder', icon: 'folder', run: () => ctx.bla.shell.showItemInFolder(entry.path).catch(showError) },
        { separator: true },
        { label: 'Remove from List', icon: 'x', run: () => removeRecent(entry) },
      ],
      x,
      y
    );
  }

  function renderRecent(entries) {
    recentBox.replaceChildren();
    clearBtn.hidden = !entries.length;
    if (!entries.length) {
      recentBox.append(
        el(
          'div.empty-state.recent-empty',
          icon('clock'),
          el('strong', { text: 'No recent files' }),
          el('span', { text: 'Files you open will appear here so you can get back to them quickly.' })
        )
      );
      return;
    }
    recentBox.append(
      el('div.recent-head', el('span', { text: 'Name' }), el('span', { text: 'Location' }), el('span', { style: { textAlign: 'right' }, text: 'Size' }), el('span', { text: 'Opened' }), el('span'))
    );
    const now = Date.now();
    for (const entry of entries) {
      const remove = el('span.btn.btn-icon.btn-sm.recent-remove', { role: 'button', tabindex: '0', 'aria-label': `Remove ${entry.name} from list` }, icon('x'));
      setTip(remove, 'Remove from list');
      const row = el(
        'button.recent-row',
        { type: 'button', dataset: { path: entry.path } },
        el('span.recent-name', el('span.recent-icon', icon('file-text')), el('span', { text: entry.name })),
        el('span.recent-dir', { text: entry.dir }),
        el('span.recent-size', { text: formatBytes(entry.size) }),
        el('span.recent-time', { text: formatRelativeTime(entry.openedAt || entry.mtimeMs, now) }),
        remove
      );
      setTip(row.querySelector('.recent-dir'), entry.path);
      row.addEventListener('click', (e) => {
        if (e.target.closest('.recent-remove')) {
          e.stopPropagation();
          removeRecent(entry);
        } else {
          openRecent(entry);
        }
      });
      remove.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          e.stopPropagation();
          removeRecent(entry);
        }
      });
      row.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        recentMenu(entry, e.clientX, e.clientY);
      });
      recentBox.append(row);
    }
  }

  async function refreshRecent() {
    if (!root) return;
    const token = ++loadToken;
    let entries = [];
    try {
      entries = await ctx.bla.recent.list();
    } catch (err) {
      console.warn('[home] failed to load recent files:', err);
    }
    if (token === loadToken) renderRecent(entries);
  }

  /** Dialog listing every tool by category (the Home view has no tools rail). */
  function showAllTools() {
    const list = el('div');
    let category = null;
    let api = null;
    for (const tool of ctx.ui.toolsPanel.items()) {
      if (tool.category !== category) {
        category = tool.category;
        list.append(el('div.toolspanel-category', { text: category }));
      }
      list.append(
        el(
          'button.tool-item',
          {
            type: 'button',
            dataset: { command: tool.command, category: tool.category },
            onclick: () => {
              api.close(null);
              ctx.ui.toolsPanel.runTool(tool.command);
            },
          },
          el('span.tool-item-icon', icon(tool.icon)),
          el('span.tool-item-text', el('span.tool-item-title', { text: tool.title }), tool.description ? el('span.tool-item-desc', { text: tool.description }) : null)
        )
      );
    }
    ctx.ui.dialog({ title: 'All tools', width: 440, body: list, buttons: [{ id: 'close', label: 'Close' }], onOpen: (a) => (api = a) });
  }

  let toolsSignature = null;

  function renderTools() {
    if (!root) return;
    const tiles = ctx.ui.toolsPanel.items().filter((t) => t.home !== false).slice(0, MAX_TILES);
    const signature = JSON.stringify(tiles.map((t) => [t.command, t.title, t.icon, t.description]));
    if (signature === toolsSignature) return;
    toolsSignature = signature;
    toolsGrid.replaceChildren();
    toolsSection.hidden = !tiles.length;
    for (const tool of tiles) {
      toolsGrid.append(
        el(
          'button.home-tool',
          { type: 'button', dataset: { command: tool.command, category: tool.category }, onclick: () => ctx.ui.toolsPanel.runTool(tool.command) },
          el('span.home-tool-icon', icon(tool.icon)),
          el('span.home-tool-text', el('span.home-tool-title', { text: tool.title }), el('span.home-tool-desc', { text: tool.description || '' }))
        )
      );
    }
  }

  function render(container) {
    greetingEl = el('h1.home-greeting', { text: greeting() });
    const openBtn = el('button.btn.btn-primary.btn-lg', { type: 'button', dataset: { action: 'open' }, onclick: () => ctx.ui.openFileDialog() }, icon('folder-open'), el('span', { text: 'Open File' }));
    setTip(openBtn, 'Open a PDF file', ctx.commands.shortcutLabel('file.open') || 'Ctrl+O');
    const actions = el('div.home-actions', openBtn);
    if (ctx.commands.get('file.new')) {
      actions.append(
        el('button.btn.btn-lg', { type: 'button', onclick: () => ctx.commands.run('file.new').catch(() => {}) }, icon('file-plus'), el('span', { text: 'Blank PDF' }))
      );
    }

    const drop = el(
      'button.home-drop',
      { type: 'button', onclick: () => ctx.ui.openFileDialog() },
      el('span.home-drop-icon', icon('file-up')),
      el('strong', { text: 'Drop a PDF here' }),
      el('span', { text: 'or click to choose a file from your computer' })
    );

    toolsGrid = el('div.home-tools');
    const allToolsBtn = el('button.btn-link', {
      type: 'button',
      text: 'See all tools',
      onclick: () => showAllTools(),
    });
    toolsSection = el('section.home-section', el('div.home-section-head', el('h2.home-section-title', { text: 'Recommended tools' }), allToolsBtn), toolsGrid);

    recentBox = el('div.home-recent');
    clearBtn = el('button.btn-link', {
      type: 'button',
      text: 'Clear list',
      hidden: true,
      onclick: async () => {
        const ok = await ctx.ui.confirm('Clear the recent files list?', {
          title: 'Recent Files',
          detail: 'Only this list is cleared. Your files are not deleted.',
          okLabel: 'Clear',
        });
        if (!ok) return;
        await ctx.bla.recent.clear().catch(showError);
        refreshRecent();
      },
    });
    const recentSection = el('section.home-section', el('div.home-section-head', el('h2.home-section-title', { text: 'Recent' }), clearBtn), recentBox);

    root = el(
      'div.home',
      el(
        'div.home-inner',
        el(
          'div.home-hero',
          el(
            'div.home-hero-text',
            el('div.home-brand', el('img', { src: '../assets/logo.svg', alt: '', draggable: false }), el('span', { text: 'BLA PDF' })),
            greetingEl,
            el('p.home-sub', { text: 'Read, comment, sign and organize your PDF documents in one place.' }),
            actions
          ),
          drop
        ),
        toolsSection,
        recentSection
      )
    );
    container.append(root);
    renderTools();
    renderRecent([]);
  }

  ctx.ui.registerView({
    id: 'home',
    title: 'Home',
    chrome: 'none',
    render,
    onShow() {
      if (greetingEl) greetingEl.textContent = greeting();
      renderTools();
      refreshRecent();
    },
  });

  ctx.bus.on('toolspanel:changed', () => renderTools());
  ctx.bus.on('commands:refresh', () => {
    if (ctx.ui.currentView === 'home') renderTools();
  });
  ctx.bus.on('doc:opened', () => refreshRecent());
  ctx.bus.on('doc:saved', () => refreshRecent());

  return { refresh: refreshRecent, refreshTools: renderTools };
}
