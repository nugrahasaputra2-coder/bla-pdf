// Application shell: builds the window layout and returns `ctx.ui` (ARCHITECTURE.md §4.8 + §8).
//
//   ┌ tab strip (Beranda + documents) ───────────────────────────────┐
//   ├ toolbar: file | nav | zoom | tools …                    right ─┤
//   ├ property bar (contextual, ui.propbar) ─────────────────────────┤
//   │ sidebar │            view host (viewer/organize/…)  │ Semua    │
//   │ (panels)│                                           │ Alat     │
//   ├ status bar ────────────────────────────────────────────────────┤
//
// Views decide how much chrome surrounds them: chrome 'full' (default), 'toolbar' (no side panels), 'none' (Home).

import { el } from '../core/util.js';
import { icon, hasIcon, iconNames } from './icons.js';
import { installTooltips, setTip } from './tooltip.js';
import { createToaster } from './toast.js';
import { createMenus } from './contextmenu.js';
import { createDialogs } from './dialogs.js';
import { createTabs } from './tabs.js';
import { createToolbar } from './toolbar.js';
import { createSidebar } from './sidebar.js';
import { createToolsPanel } from './toolspanel.js';
import { createHome } from './home.js';
import { createMenu } from './menu.js';

const CHROME_MODES = ['full', 'toolbar', 'none'];

export function createUi(ctx) {
  const ui = {};
  ctx.ui = ui;

  // ------------------------------------------------------------------ DOM skeleton
  const tabstripEl = el('header.tabstrip');
  const toolbarEl = el('div.toolbar', { role: 'toolbar', 'aria-label': 'Toolbar' });
  const propbarEl = el('div.propbar', { 'aria-label': 'Tool properties' });
  const sidebarEl = el('aside.sidebar');
  const viewhostEl = el('main.viewhost');
  const toolsPanelEl = el('aside.toolspanel', { 'aria-label': 'All tools' });
  const statusLeft = el('div.statusbar-section', { dataset: { section: 'left' } });
  const statusRight = el('div.statusbar-section', { dataset: { section: 'right' } });
  const statusText = el('span.statusbar-text');
  statusLeft.append(statusText);
  const statusbarEl = el('footer.statusbar', statusLeft, statusRight);
  const appEl = el(
    'div.app',
    { id: 'app', dataset: { chrome: 'none', view: '' } },
    tabstripEl,
    toolbarEl,
    propbarEl,
    el('div.workspace', sidebarEl, viewhostEl, toolsPanelEl),
    statusbarEl
  );
  document.body.append(appEl);

  // ------------------------------------------------------------------ basic services
  ui.icon = icon;
  ui.hasIcon = hasIcon;
  ui.iconNames = iconNames;
  ui.setTip = setTip;
  ui.tooltips = installTooltips();
  ui.toast = createToaster();
  Object.assign(ui, createMenus(ctx));
  const dialogs = createDialogs(ctx);
  ui.dialog = dialogs.dialog;
  ui.form = dialogs.form;
  ui.confirm = dialogs.confirm;
  ui.alert = dialogs.alert;
  ui.prompt = dialogs.prompt;
  ui.progress = dialogs.progress;

  // ------------------------------------------------------------------ theme
  const systemDark = window.matchMedia('(prefers-color-scheme: dark)');
  let themeMode = ['light', 'dark', 'system'].includes(ctx.settings.get('theme')) ? ctx.settings.get('theme') : 'system';
  const resolvedTheme = () => (themeMode === 'system' ? (systemDark.matches ? 'dark' : 'light') : themeMode);
  function applyTheme() {
    const resolved = resolvedTheme();
    if (document.documentElement.dataset.theme !== resolved) {
      document.documentElement.dataset.theme = resolved;
      ctx.bus.emit('ui:theme', { mode: themeMode, resolved });
    }
  }
  systemDark.addEventListener('change', applyTheme);
  ui.theme = {
    get mode() {
      return themeMode;
    },
    get resolved() {
      return resolvedTheme();
    },
    /** mode: 'light' | 'dark' | 'system' */
    set(mode) {
      if (!['light', 'dark', 'system'].includes(mode)) return;
      themeMode = mode;
      ctx.settings.set('theme', mode);
      applyTheme();
      ctx.commands.refresh();
    },
    toggle() {
      this.set(resolvedTheme() === 'dark' ? 'light' : 'dark');
    },
  };
  applyTheme();

  // ------------------------------------------------------------------ views
  const views = new Map();
  let currentView = null;
  let lastDocumentView = 'viewer';

  function callHook(view, name, arg) {
    if (typeof view.def[name] !== 'function') return;
    try {
      view.def[name](arg);
    } catch (err) {
      console.error(`[ui] view "${view.def.id}" ${name} failed:`, err);
    }
  }

  function renderView(view) {
    view.rendered = true;
    view.container.replaceChildren();
    try {
      view.def.render(view.container);
    } catch (err) {
      console.error(`[ui] view "${view.def.id}" failed to render:`, err);
      view.container.replaceChildren(
        el('div.view-placeholder', icon('triangle-alert'), el('strong', { text: 'This view could not be loaded' }), el('span', { text: ctx.util.errorMessage(err) }))
      );
    }
  }

  /**
   * registerView({ id, title, render(container), onShow?(doc), onHide?(), chrome?: 'full'|'toolbar'|'none' })
   * Registering an id again replaces the previous view (used to swap stubs for real implementations).
   */
  ui.registerView = (def) => {
    if (!def || !def.id || typeof def.render !== 'function') throw new Error('ui.registerView: needs { id, render }');
    if (def.chrome && !CHROME_MODES.includes(def.chrome)) throw new Error(`ui.registerView: chrome must be ${CHROME_MODES.join(' | ')}`);
    const previous = views.get(def.id);
    const container = previous ? previous.container : el('section.view', { dataset: { viewId: def.id } });
    if (!previous) viewhostEl.append(container);
    const view = { def, container, rendered: false };
    views.set(def.id, view);
    if (previous && currentView === previous) {
      callHook(previous, 'onHide');
      currentView = view;
      renderView(view);
      appEl.dataset.chrome = def.chrome || 'full';
      callHook(view, 'onShow', ctx.docs ? ctx.docs.active : null);
    }
    return def.id;
  };

  ui.showView = (id) => {
    const view = views.get(id);
    if (!view) {
      console.warn(`[ui] view "${id}" is not registered`);
      return false;
    }
    if (currentView === view) return true;
    if (currentView) {
      currentView.container.classList.remove('is-active');
      callHook(currentView, 'onHide');
    }
    currentView = view;
    if (!view.rendered) renderView(view);
    view.container.classList.add('is-active');
    appEl.dataset.view = id;
    appEl.dataset.chrome = view.def.chrome || 'full';
    if (id !== 'home') lastDocumentView = id;
    callHook(view, 'onShow', ctx.docs ? ctx.docs.active : null);
    ctx.bus.emit('ui:view', { id });
    return true;
  };
  ui.hasView = (id) => views.has(id);
  Object.defineProperty(ui, 'currentView', { get: () => (currentView ? currentView.def.id : null), enumerable: true });

  /** Shows the last used document view (viewer/organize/…) if a document is active. */
  function showDocumentView() {
    if (!ctx.docs || !ctx.docs.active) return false;
    if (currentView && currentView.def.id !== 'home') return true;
    const target = views.has(lastDocumentView) ? lastDocumentView : views.has('viewer') ? 'viewer' : null;
    return target ? ui.showView(target) : false;
  }

  /** Opens the "Buka File" flow: the file.open command when registered, otherwise dialog → docs.openPaths. */
  async function openFileDialog() {
    try {
      if (ctx.commands.get('file.open')) {
        await ctx.commands.run('file.open', { source: 'ui' });
        return;
      }
      const files = await ctx.bla.dialog.openFiles({
        title: 'Open PDF',
        multi: true,
        filters: [{ name: 'PDF Document', extensions: ['pdf'] }],
      });
      if (files.length) await ctx.docs.openPaths(files.map((f) => f.path));
    } catch (err) {
      if (!ctx.commands.get('file.open')) ui.toast(ctx.util.errorMessage(err), { type: 'error' });
    }
  }
  ui.openFileDialog = openFileDialog;
  ui.showDocumentView = showDocumentView;

  const shellApi = {
    get currentView() {
      return ui.currentView;
    },
    showDocumentView,
    openFileDialog,
  };

  // ------------------------------------------------------------------ components
  ui.tabs = createTabs(ctx, tabstripEl, shellApi);
  ui.toolbar = createToolbar(ctx, toolbarEl);
  ui.sidebar = createSidebar(ctx, sidebarEl);
  ui.toolsPanel = createToolsPanel(ctx, toolsPanelEl);
  ui.menu = createMenu(ctx);

  // property bar
  let propbarNode = null;
  ui.propbar = {
    /** Replaces the contextual property bar content; null hides the bar. */
    set(node) {
      propbarNode = node || null;
      propbarEl.replaceChildren(...(propbarNode ? [propbarNode] : []));
    },
    get: () => propbarNode,
    clear() {
      this.set(null);
    },
    element: propbarEl,
  };

  // status bar
  const statusItems = [];
  ui.statusbar = {
    /** add({ id, section: 'left'|'right', element, order }) — custom status widgets (page indicator, zoom…). */
    add(def) {
      if (!def || !(def.element instanceof Node)) throw new Error('ui.statusbar.add: needs { element }');
      const item = { order: 100, section: 'right', ...def };
      const existing = statusItems.findIndex((i) => i.id && i.id === item.id);
      if (existing >= 0) {
        statusItems[existing].element.remove();
        statusItems.splice(existing, 1);
      }
      statusItems.push(item);
      statusItems.sort((a, b) => a.order - b.order);
      for (const i of statusItems) (i.section === 'left' ? statusLeft : statusRight).append(i.element);
      return item.id;
    },
    remove(id) {
      const idx = statusItems.findIndex((i) => i.id === id);
      if (idx >= 0) {
        statusItems[idx].element.remove();
        statusItems.splice(idx, 1);
      }
    },
    /** Short message on the left side of the status bar ('' clears it). */
    setText(text) {
      statusText.textContent = text || '';
    },
    element: statusbarEl,
  };

  ui.elements = { app: appEl, tabstrip: tabstripEl, toolbar: toolbarEl, propbar: propbarEl, sidebar: sidebarEl, viewhost: viewhostEl, toolsPanel: toolsPanelEl, statusbar: statusbarEl };

  // ------------------------------------------------------------------ window title / dirty flag
  let lastTitle = '';
  let lastDirty = null;
  function syncWindow() {
    const doc = ctx.docs ? ctx.docs.active : null;
    const showDoc = doc && ui.currentView !== 'home';
    const title = showDoc ? `${doc.name || 'Untitled'}${doc.dirty ? '*' : ''} — BLA PDF` : 'BLA PDF';
    if (title !== lastTitle) {
      lastTitle = title;
      document.title = title;
      ctx.bla.window.setTitle(title).catch(() => {});
    }
    const anyDirty = !!(ctx.docs && Array.isArray(ctx.docs.list) && ctx.docs.list.some((d) => d.dirty));
    if (anyDirty !== lastDirty) {
      lastDirty = anyDirty;
      ctx.bla.window.setDirty(anyDirty).catch(() => {});
    }
  }
  for (const evt of ['doc:opened', 'doc:closed', 'doc:activated', 'doc:dirty', 'doc:saved', 'doc:changed', 'ui:view']) {
    ctx.bus.on(evt, syncWindow);
  }

  // Document activation drives which view is visible.
  ctx.bus.on('doc:activated', (payload) => {
    const doc = payload && payload.doc !== undefined ? payload.doc : ctx.docs ? ctx.docs.active : null;
    if (!doc) ui.showView('home');
    else showDocumentView();
  });
  ctx.bus.on('doc:closed', () => {
    if (ctx.docs && Array.isArray(ctx.docs.list) && !ctx.docs.list.length) ui.showView('home');
  });

  // ------------------------------------------------------------------ dropping files onto the window
  const dropOverlay = el(
    'div.drop-overlay',
    el('div.drop-overlay-card', icon('file-up'), el('span', { text: 'Drop files to open them' }), el('small', { text: 'PDFs open in new tabs' }))
  );
  document.body.append(dropOverlay);
  let dragDepth = 0;
  const hasFiles = (e) => !!e.dataTransfer && [...e.dataTransfer.types].includes('Files');
  const hideOverlay = () => {
    dragDepth = 0;
    dropOverlay.classList.remove('is-visible');
  };
  window.addEventListener('dragenter', (e) => {
    if (!hasFiles(e) || document.querySelector('dialog[open]')) return;
    dragDepth += 1;
    dropOverlay.classList.add('is-visible');
  });
  window.addEventListener('dragleave', (e) => {
    if (!hasFiles(e)) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) hideOverlay();
  });
  window.addEventListener('dragover', (e) => {
    if (!hasFiles(e)) return;
    const handledByFeature = e.defaultPrevented;
    e.preventDefault(); // required so the drop does not navigate away
    if (!handledByFeature) e.dataTransfer.dropEffect = document.querySelector('dialog[open]') ? 'none' : 'copy';
  });
  window.addEventListener('drop', async (e) => {
    if (!hasFiles(e)) return;
    const handledByFeature = e.defaultPrevented; // a feature (e.g. organize grid) took the drop itself
    e.preventDefault();
    hideOverlay();
    if (handledByFeature || document.querySelector('dialog[open]')) return;
    try {
      const paths = [];
      for (const file of e.dataTransfer.files) {
        const p = await ctx.bla.fs.pathForFile(file);
        if (p) paths.push(p);
      }
      if (paths.length) await ctx.docs.openPaths(paths);
    } catch (err) {
      ui.toast(ctx.util.errorMessage(err), { type: 'error' });
    }
  });
  window.addEventListener('blur', hideOverlay);

  // Electron shows no context menu by default. Text fields get a small edit menu; elsewhere features decide
  // (they call preventDefault + ui.contextMenu themselves).
  window.addEventListener('contextmenu', (e) => {
    if (e.defaultPrevented) return;
    e.preventDefault();
    const target = e.target;
    const tag = target && target.tagName;
    const editable = (tag === 'INPUT' && /^(text|search|number|password|url|email|tel)$/.test(target.type)) || tag === 'TEXTAREA';
    if (!editable || target.disabled) return;
    const hasSelection = target.selectionStart !== target.selectionEnd;
    const canCopy = hasSelection && target.type !== 'password';
    const writable = !target.readOnly;
    target.focus();
    ui.contextMenu(
      [
        { label: 'Cut', icon: 'scissors', shortcut: 'Ctrl+X', disabled: !canCopy || !writable, run: () => document.execCommand('cut') },
        { label: 'Copy', icon: 'copy', shortcut: 'Ctrl+C', disabled: !canCopy, run: () => document.execCommand('copy') },
        {
          label: 'Paste',
          icon: 'clipboard-paste',
          shortcut: 'Ctrl+V',
          disabled: !writable,
          run: async () => {
            try {
              const text = await navigator.clipboard.readText();
              target.focus();
              if (text) document.execCommand('insertText', false, text);
            } catch {
              ui.toast('The clipboard contents cannot be pasted here.', { type: 'error' });
            }
          },
        },
        { separator: true },
        { label: 'Select All', shortcut: 'Ctrl+A', disabled: !target.value, run: () => target.select() },
      ],
      e.clientX,
      e.clientY
    );
  });

  // ------------------------------------------------------------------ built-in view: Home
  ui.home = createHome(ctx);

  return ui;
}
