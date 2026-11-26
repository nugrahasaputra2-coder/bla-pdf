// Preferensi (app.preferences). Everything is stored in the foundation's settings store:
//   theme (ui.theme) · viewer.zoom · viewer.layout · tools.prefs.unit · tools.prefs.defaultTool ('select' | 'hand')
//   · tools.prefs.author (default author of new documents) · tools.prefs.reopen (reopen last documents at start)
//   · tools.session.files (paths of the documents open when the app was last used; only with tools.prefs.reopen)
//   · update.auto · update.folder (read by update.js and app/main/ipc/update.js)

import { UNITS } from './common.js';
import { isDocModel } from '../../core/docmodel.js';

const ZOOM_MODES = ['fit-width', 'fit-page', 'actual'];

export function createPrefs(ctx, common) {
  const { ui, settings, util } = ctx;

  const get = () => ({
    theme: ui.theme.mode || 'system',
    unit: common.units.key,
    layout: ctx.viewer.layout === 'double' ? 'double' : 'single',
    zoom: settings.get('viewer.zoom', 'fit-width'),
    defaultTool: settings.get('tools.prefs.defaultTool') === 'hand' ? 'hand' : 'select',
    author: String(settings.get('tools.prefs.author', '') || ''),
    reopen: !!settings.get('tools.prefs.reopen', false),
    updateAuto: settings.get('update.auto', true) !== false,
    updateFolder: String(settings.get('update.folder', '') || ''),
  });

  /** Applies a (partial) set of preferences. */
  function set(values) {
    const v = values || {};
    if (['light', 'dark', 'system'].includes(v.theme) && v.theme !== ui.theme.mode) ui.theme.set(v.theme);
    if (UNITS[v.unit]) settings.set('tools.prefs.unit', v.unit);
    if ((v.layout === 'single' || v.layout === 'double') && v.layout !== ctx.viewer.layout) ctx.viewer.setLayout(v.layout);
    if (ZOOM_MODES.includes(v.zoom)) {
      settings.set('viewer.zoom', v.zoom);
      if (ctx.viewer.doc) ctx.viewer.setZoom(v.zoom);
    }
    if (v.defaultTool === 'select' || v.defaultTool === 'hand') {
      const before = settings.get('tools.prefs.defaultTool') === 'hand' ? 'hand' : 'select';
      settings.set('tools.prefs.defaultTool', v.defaultTool);
      // switch right away when the user is on the other "neutral" tool
      if (before !== v.defaultTool && (ctx.tools.active === 'select' || ctx.tools.active === 'hand') && ctx.viewer.doc) ctx.tools.activate(v.defaultTool);
    }
    if (typeof v.author === 'string') settings.set('tools.prefs.author', v.author.trim().slice(0, 200));
    if (typeof v.reopen === 'boolean') {
      settings.set('tools.prefs.reopen', v.reopen);
      rememberSession();
    }
    if (typeof v.updateAuto === 'boolean') settings.set('update.auto', v.updateAuto);
    if (typeof v.updateFolder === 'string') settings.set('update.folder', v.updateFolder.trim().replace(/^"(.*)"$/, '$1').slice(0, 500));
    ctx.commands.refresh();
  }

  async function open() {
    const now = get();
    const customZoom = !ZOOM_MODES.includes(now.zoom);
    const values = await ui.form({
      title: 'Preferences',
      width: 520,
      submitLabel: 'Save',
      values: { ...now, zoom: customZoom ? 'custom' : now.zoom },
      fields: [
        { type: 'heading', label: 'Appearance' },
        {
          name: 'theme', label: 'Theme', type: 'segmented',
          options: [{ value: 'system', label: 'Use System Setting', icon: 'monitor' }, { value: 'light', label: 'Light', icon: 'sun' }, { value: 'dark', label: 'Dark', icon: 'moon' }],
        },
        {
          name: 'zoom', label: 'Zoom when opening documents', type: 'select', half: true,
          options: [
            { value: 'fit-width', label: 'Fit width' },
            { value: 'fit-page', label: 'Fit page' },
            { value: 'actual', label: 'Actual size (100%)' },
            customZoom ? { value: 'custom', label: `Last used (${Math.round(Number(now.zoom) * 100) || 100}%)` } : null,
          ].filter(Boolean),
        },
        {
          name: 'layout', label: 'Page layout', type: 'select', half: true,
          options: [{ value: 'single', label: 'Single page' }, { value: 'double', label: 'Two pages side by side' }],
        },
        {
          name: 'defaultTool', label: 'Default tool', type: 'select', half: true,
          options: [{ value: 'select', label: 'Select (text and objects)' }, { value: 'hand', label: 'Hand tool' }],
          hint: 'Active when a document opens.',
        },
        {
          name: 'unit', label: 'Units', type: 'select', half: true,
          options: Object.entries(UNITS).map(([value, unit]) => ({ value, label: unit.name })),
          hint: 'For margins, page cropping and properties.',
        },
        { type: 'heading', label: 'Documents' },
        { name: 'author', label: 'Default author name', type: 'text', maxLength: 200, placeholder: 'e.g. your name or company name', hint: 'Used as the Author of new documents (blank PDF, PDF from images, merged files).' },
        { name: 'reopen', label: 'Reopen last documents when the app starts', type: 'checkbox' },
        { type: 'heading', label: 'Updates' },
        { name: 'updateAuto', label: 'Check for updates automatically and notify me about new versions', type: 'checkbox' },
        {
          name: 'updateFolder', label: 'Update folder', type: 'text', maxLength: 500,
          placeholder: 'Leave empty: look for the BLA PDF Installer folder in Google Drive',
          hint: 'Fill in only if the shared folder is elsewhere, e.g. G:\\Shared drives\\Office\\BLA PDF Update.',
        },
      ],
      onOpen: (api) => api.dialog.el.classList.add('tl-dlg-prefs'),
    });
    if (!values) return null;
    set(values);
    ui.toast('Preferences saved.', { type: 'success', timeout: 2500 });
    return values;
  }

  // ------------------------------------------------------------------ behaviour behind the preferences
  /** Default tool + default author for a freshly opened document. */
  function onOpened({ doc }) {
    if (!isDocModel(doc)) return;
    const author = String(settings.get('tools.prefs.author', '') || '').trim();
    // only documents born in this app (no file yet, no author of their own)
    if (author && !doc.filePath && !doc.meta.author) doc.initMeta({ author });
    if (settings.get('tools.prefs.defaultTool') === 'hand' && ctx.tools.active === 'select') ctx.tools.activate('hand');
    rememberSession();
  }

  function rememberSession() {
    if (!settings.get('tools.prefs.reopen', false)) {
      if (settings.get('tools.session.files')) settings.set('tools.session.files', null);
      return;
    }
    settings.set('tools.session.files', ctx.docs.list.filter((d) => isDocModel(d) && d.filePath).map((d) => d.filePath).slice(0, 12));
  }

  /** Reopens the documents of the previous session (only files that are still in the "recent" list → allowed). */
  async function restoreSession() {
    if (!settings.get('tools.prefs.reopen', false)) return [];
    const wanted = settings.get('tools.session.files', null);
    if (!Array.isArray(wanted) || !wanted.length) return [];
    let recent = [];
    try {
      recent = await ctx.bla.recent.list();
    } catch {
      recent = [];
    }
    const known = new Set(recent.map((r) => String(r.path).toLowerCase()));
    const paths = wanted.filter((p) => typeof p === 'string' && known.has(p.toLowerCase()));
    if (!paths.length) return [];
    restoring = true;
    try {
      const fromShell = ctx.docs.list.slice(); // files given on the command line keep the focus
      const opened = await ctx.docs.openPaths(paths);
      const front = fromShell.length ? fromShell[fromShell.length - 1] : ctx.docs.list.find((d) => !opened.includes(d) && isDocModel(d));
      if (front && ctx.docs.list.includes(front)) ctx.docs.activate(front);
      return opened;
    } catch (err) {
      console.warn('[tools] last document could not be reopened:', util.errorMessage(err));
      return [];
    } finally {
      restoring = false;
      rememberSession();
    }
  }
  let restoring = false;

  function register() {
    ctx.commands.register({
      id: 'app.preferences',
      title: 'Preferences',
      icon: 'settings',
      shortcut: 'Ctrl+K',
      menu: { path: 'Edit', order: 900, label: 'Pre&ferences…', separatorBefore: true },
      run: () => open(),
    });
    ui.toolsPanel.add({ command: 'app.preferences', category: 'More', description: 'Theme, initial zoom, default tool, units, author name', keywords: 'preferences settings options theme units author preferensi pengaturan tema satuan penulis', home: false, order: 90 });
    ctx.bus.on('doc:opened', onOpened);
    ctx.bus.on('doc:closed', () => {
      if (!restoring) rememberSession();
    });
    ctx.bus.on('doc:saved', rememberSession);
    ctx.bus.once('app:ready', () => {
      restoreSession();
    });
  }

  return { register, open, get, set, restoreSession };
}
