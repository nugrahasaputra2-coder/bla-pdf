// BLA PDF — renderer bootstrap.
//
// 1. builds `ctx` (ARCHITECTURE.md §4.1): bla, bus, util, settings, commands, ui, then the core modules
//    (geometry, pdfjs, selection, tools, docs, viewer, exporter) through their `create…(ctx)` factories;
// 2. calls the optional `init()` of every core module once ctx is complete;
// 3. registers the shell's own commands and wiring (drag-drop, open-files, before-close);
// 4. calls `init(ctx)` of every feature (each isolated in try/catch);
// 5. installs the native menu, shows Beranda, exposes window.__bla = ctx and sets window.__blaReady.
//
// Core modules are swapped by replacing the module file only — app.js never needs to change.

import { createBus } from './core/bus.js';
import { util, el } from './core/util.js';
import { loadSettings } from './core/settings.js';
import { createCommands, formatShortcut } from './core/commands.js';
import { PDFLib, fontkit } from './core/pdflib.js';
import { createGeometry } from './core/geometry.js';
import { createPdfjs } from './core/pdfjs.js';
import { createSelection } from './core/selection.js';
import { createTools } from './core/tools.js';
import { createDocs } from './core/docs.js';
import { createExporter } from './core/exporter.js';
import { createViewer } from './viewer/viewer.js';
import { createTextLayout } from './core/textlayout.js';
import { createOverlay } from './viewer/overlay.js';
import { createUi } from './ui/shell.js';
import { icon } from './ui/icons.js';
import { setTip } from './ui/tooltip.js';

import { init as initAnnotate } from './features/annotate/index.js';
import { init as initSign } from './features/sign/index.js';
import { init as initOrganize } from './features/organize/index.js';
import { init as initTools } from './features/tools/index.js';

// Order matters only for construction; modules must not call each other before init().
const CORE_MODULES = [
  ['geometry', createGeometry],
  ['pdfjs', createPdfjs],
  ['selection', createSelection],
  ['tools', createTools],
  ['docs', createDocs],
  ['textlayout', createTextLayout],
  ['viewer', createViewer],
  ['exporter', createExporter],
  ['overlay', createOverlay], // object layer: needs the viewer's init() to have run
];

const FEATURES = [
  ['annotate', initAnnotate],
  ['sign', initSign],
  ['organize', initOrganize],
  ['tools', initTools],
];

const LIBRARIES = [
  { name: 'pdf.js (pdfjs-dist)', version: (ctx) => (ctx.pdfjs && ctx.pdfjs.version) || '6.5.438', license: 'Apache-2.0', role: 'PDF rendering' },
  { name: 'pdf-lib (@cantoo/pdf-lib)', version: () => '2.11.1', license: 'MIT', role: 'PDF writing & editing' },
  { name: 'fontkit (@pdf-lib/fontkit)', version: () => '1.1.1', license: 'MIT', role: 'Font embedding' },
  { name: 'Lucide Icons', version: () => '1.76', license: 'ISC', role: 'Interface icons' },
];

function registerShellCommands(ctx, appInfo) {
  const { commands, ui, bla } = ctx;
  let fullScreen = false;
  const hasDocumentChrome = () => ui.elements.app.dataset.chrome === 'full';

  commands.register({
    id: 'app.quit',
    title: 'Exit',
    shortcut: 'Alt+F4',
    menu: { path: 'File', order: 1000, separatorBefore: true },
    run: () => window.close(),
  });

  commands.register({
    id: 'view.toggleSidebar',
    title: 'Navigation Pane',
    icon: 'panel-left',
    shortcut: 'F4',
    menu: { path: 'View', order: 100 },
    enabled: () => hasDocumentChrome() && ui.sidebar.hasPanels,
    checked: () => hasDocumentChrome() && !ui.sidebar.collapsed,
    run: () => ui.sidebar.toggle(),
  });

  commands.register({
    id: 'view.toggleToolsPanel',
    title: 'All Tools Pane',
    icon: 'panel-right',
    shortcut: 'Shift+F4',
    menu: { path: 'View', order: 110 },
    enabled: hasDocumentChrome,
    checked: () => hasDocumentChrome() && !ui.toolsPanel.collapsed,
    run: () => ui.toolsPanel.toggle(),
  });

  commands.register({
    id: 'view.fullscreen',
    title: 'Full Screen',
    icon: 'fullscreen',
    shortcut: 'F11',
    menu: { path: 'View', order: 800, separatorBefore: true },
    checked: () => fullScreen,
    run: async () => {
      fullScreen = !!(await bla.window.toggleFullScreen());
    },
  });

  commands.register({
    id: 'app.toggleTheme',
    title: 'Dark Theme',
    icon: 'moon',
    menu: { path: 'View', order: 900, separatorBefore: true },
    checked: () => ui.theme.resolved === 'dark',
    run: () => ui.theme.toggle(),
  });

  commands.register({
    id: 'app.themeSystem',
    title: 'Use System Theme',
    icon: 'monitor',
    menu: { path: 'View', order: 910 },
    checked: () => ui.theme.mode === 'system',
    run: () => ui.theme.set(ui.theme.mode === 'system' ? ui.theme.resolved : 'system'),
  });

  commands.register({
    id: 'help.shortcuts',
    title: 'Keyboard Shortcuts',
    icon: 'keyboard',
    shortcut: 'F1',
    menu: { path: 'Help', order: 100 },
    run: () => showShortcuts(ctx),
  });

  commands.register({
    id: 'help.about',
    title: 'About BLA PDF',
    icon: 'info',
    menu: { path: 'Help', order: 900, separatorBefore: true },
    run: () => showAbout(ctx, appInfo),
  });

  commands.register({
    id: 'app.devtools',
    title: 'Developer Tools',
    icon: 'wrench',
    shortcut: 'Ctrl+Shift+I',
    menu: { path: 'Help', order: 990, separatorBefore: true },
    run: () => bla.window.toggleDevTools(),
  });

  // Layout toggles live at the right end of the toolbar.
  ui.toolbar.add({ command: 'view.toggleSidebar', section: 'right', order: 900 });
  ui.toolbar.add({ command: 'view.toggleToolsPanel', section: 'right', order: 910 });

  // Theme switch is always reachable (the Home view has no toolbar).
  const themeBtn = el('button.btn.btn-icon', { type: 'button', dataset: { command: 'app.toggleTheme' } });
  const paintThemeBtn = () => {
    const dark = ui.theme.resolved === 'dark';
    themeBtn.replaceChildren(icon(dark ? 'sun' : 'moon'));
    setTip(themeBtn, dark ? 'Switch to light theme' : 'Switch to dark theme');
    themeBtn.setAttribute('aria-label', dark ? 'Switch to light theme' : 'Switch to dark theme');
  };
  themeBtn.addEventListener('click', () => commands.run('app.toggleTheme').catch(() => {}));
  ctx.bus.on('ui:theme', paintThemeBtn);
  paintThemeBtn();
  ui.tabs.right.append(themeBtn);
}

function showAbout(ctx, appInfo) {
  const versions = appInfo.versions || {};
  const rows = [
    ...LIBRARIES.map((lib) => ({ name: lib.name, version: lib.version(ctx), license: lib.license, role: lib.role })),
    { name: 'Electron', version: versions.electron || '—', license: 'MIT', role: 'Application framework' },
    { name: 'Chromium', version: versions.chrome || '—', license: 'BSD-3-Clause', role: 'Rendering engine' },
  ];
  const table = el(
    'table.about-table',
    el('thead', el('tr', el('th', { text: 'Component' }), el('th', { text: 'Version' }), el('th', { text: 'License' }))),
    el('tbody', rows.map((r) => el('tr', el('td', el('div', { text: r.name }), el('div.subtle', { text: r.role })), el('td', { text: r.version }), el('td', { text: r.license }))))
  );
  const body = el(
    'div.about.selectable',
    el(
      'div.about-head',
      el('img', { src: '../assets/logo.svg', alt: 'Logo BLA PDF', draggable: false }),
      el('div', el('div.about-name', { text: appInfo.name || 'BLA PDF' }), el('div.about-version', { text: `Version ${appInfo.version || '—'}` }))
    ),
    el('p.about-desc', {
      text: 'A PDF tool for reading, annotating, signing, organizing, combining and protecting documents — everything is processed on your computer, with no internet connection.',
    }),
    table,
    el('p.about-foot', { text: `© ${new Date().getFullYear()} BLA. Third-party components are used under their respective licenses.` })
  );
  return ctx.ui.dialog({ title: 'About', width: 520, body, buttons: [{ id: 'ok', label: 'Close', primary: true }] });
}

function showShortcuts(ctx) {
  const groups = new Map();
  const groupName = (cmd) => (cmd.menu && cmd.menu.path) || 'More';
  for (const cmd of ctx.commands.list()) {
    if (!cmd.shortcuts.length) continue;
    const name = groupName(cmd);
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name).push(cmd);
  }
  const order = [...ctx.commands.menuPaths, 'More'];
  const body = el('div.shortcuts');
  for (const name of order) {
    const list = groups.get(name);
    if (!list) continue;
    list.sort((a, b) => ((a.menu && a.menu.order) ?? 1e6) - ((b.menu && b.menu.order) ?? 1e6) || a.title.localeCompare(b.title, 'id'));
    body.append(el('div.shortcuts-group', { text: name }));
    for (const cmd of list) {
      const keys = el('span.shortcuts-keys');
      formatShortcut(cmd.shortcuts[0])
        .split(/\+(?!$)/)
        .forEach((part, i) => {
          if (i) keys.append(el('span.plus', { text: '+' }));
          keys.append(el('span.kbd', { text: part }));
        });
      body.append(el('div.shortcuts-row', el('span', { text: cmd.title }), keys));
    }
  }
  if (!body.childElementCount) body.append(el('div.empty-state', el('span', { text: 'No keyboard shortcuts yet.' })));
  return ctx.ui.dialog({ title: 'Keyboard Shortcuts', width: 460, body, buttons: [{ id: 'ok', label: 'Close', primary: true }] });
}

function wireMainProcessEvents(ctx) {
  const { bla, ui } = ctx;

  // Window is about to close: let the document manager ask about unsaved work.
  bla.on('before-close', async () => {
    let ok = true;
    try {
      if (typeof ctx.docs.confirmCloseAll === 'function') {
        ok = (await ctx.docs.confirmCloseAll()) !== false;
      } else if (Array.isArray(ctx.docs.list) && ctx.docs.list.some((d) => d.dirty)) {
        ok = await ui.confirm('There are unsaved changes.', {
          title: 'Close BLA PDF',
          detail: 'If you close the app now, those changes will be lost.',
          okLabel: 'Close Without Saving',
          danger: true,
        });
      }
    } catch (err) {
      console.error('[app] close confirmation failed:', err);
      ok = true;
    }
    if (ok) await ctx.settings.flush();
    bla.window.confirmClose(ok).catch(() => {});
  });

  // Files from the command line / "Open with" / a second instance. Subscribing also releases queued files.
  bla.on('open-files', (paths) => {
    if (!Array.isArray(paths) || !paths.length) return;
    Promise.resolve(ctx.docs.openPaths(paths)).catch((err) => ui.toast(util.errorMessage(err), { type: 'error' }));
  });

  // Explorer context menu "Combine files in BLA PDF…": the selected PDFs/images go straight into the merge dialog
  // (appended to it when it is already open).
  bla.on('combine-files', (paths) => {
    if (!Array.isArray(paths) || !paths.length) return;
    ctx.commands.run('file.merge', { source: 'shell', inputs: paths.map((p) => ({ path: p })) }).catch((err) => ui.toast(util.errorMessage(err), { type: 'error' }));
  });
}

function showFatal(err) {
  console.error('[app] failed to start:', err);
  const box = document.createElement('div');
  box.style.cssText = 'position:fixed;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;padding:32px;text-align:center;font:14px "Segoe UI",sans-serif;user-select:text;';
  const title = document.createElement('strong');
  title.textContent = 'BLA PDF could not start';
  title.style.fontSize = '18px';
  const detail = document.createElement('div');
  detail.textContent = (err && err.message) || String(err);
  box.append(title, detail);
  document.body.append(box);
}

async function boot() {
  const bla = window.bla;
  if (!bla) throw new Error('The system bridge (preload) is not available.');

  const [appInfo, settings] = await Promise.all([bla.app.info(), loadSettings(bla)]);
  const bus = createBus();
  const ctx = { bla, bus, util, settings, PDFLib, fontkit, appInfo };
  ctx.commands = createCommands(ctx);
  ctx.ui = createUi(ctx);

  for (const [name, create] of CORE_MODULES) ctx[name] = create(ctx);
  for (const [name] of CORE_MODULES) {
    if (ctx[name] && typeof ctx[name].init === 'function') await ctx[name].init();
  }

  registerShellCommands(ctx, appInfo);

  // Test hook: a store entry "testFeatures" (array of feature names) limits which features load; absent = all.
  const onlyFeatures = await Promise.resolve(ctx.bla.store.get('testFeatures', null)).catch(() => null);
  for (const [name, init] of FEATURES) {
    if (Array.isArray(onlyFeatures) && !onlyFeatures.includes(name)) continue;
    try {
      await init(ctx);
    } catch (err) {
      console.error(`[app] feature "${name}" failed to load:`, err);
      ctx.ui.toast(`Feature “${name}” could not be loaded: ${util.errorMessage(err)}`, { type: 'error', timeout: 10000 });
    }
  }

  ctx.ui.showView('home');
  await ctx.ui.menu.start();
  ctx.commands.refresh();

  window.__bla = ctx;
  wireMainProcessEvents(ctx);
  window.__blaReady = true;
  bus.emit('app:ready');
}

boot().catch(showFatal);
