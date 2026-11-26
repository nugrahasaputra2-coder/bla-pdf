// Command registry + global keyboard shortcuts (ARCHITECTURE.md §4.1).
//
//   commands.register({ id, title, icon?, shortcut?, menu?, enabled?, checked?, run, allowInInput? })
//   commands.run(id, args) · commands.get(id) · commands.list() · commands.refresh()
//   commands.isEnabled(id) · commands.isChecked(id) · commands.shortcutLabel(id)
//
// Shortcut syntax: "Ctrl+O", "Ctrl+Shift+S", "Delete", "F11", "Ctrl+Plus", "Ctrl+Minus", "Alt+Left" …
// (modifiers Ctrl/Shift/Alt, then one key). `shortcut` may be an array; the first entry is the one displayed.
//
// Rules while typing (focus in input/textarea/select/contenteditable): only shortcuts with Ctrl/Alt or F-keys
// fire, and never the text-editing ones (Ctrl+A/C/V/X/Z/Y, Ctrl+arrows/Backspace/Delete/Home/End). A command can
// override with allowInInput: true|false. While a modal dialog is open, no global shortcut fires.

const MENU_PATHS = ['File', 'Edit', 'View', 'Page', 'Tools', 'Sign', 'Help'];

const KEY_NAMES = {
  ' ': 'Space', spacebar: 'Space', esc: 'Escape', del: 'Delete', ins: 'Insert', return: 'Enter',
  arrowleft: 'Left', arrowright: 'Right', arrowup: 'Up', arrowdown: 'Down',
  left: 'Left', right: 'Right', up: 'Up', down: 'Down',
  '+': 'Plus', '=': 'Plus', add: 'Plus', plus: 'Plus', '-': 'Minus', '_': 'Minus', subtract: 'Minus', minus: 'Minus',
  pageup: 'PageUp', pagedown: 'PageDown', pgup: 'PageUp', pgdn: 'PageDown',
  escape: 'Escape', enter: 'Enter', tab: 'Tab', backspace: 'Backspace', delete: 'Delete', insert: 'Insert',
  home: 'Home', end: 'End', space: 'Space',
};

const TEXT_EDITING_COMBOS = new Set([
  'Ctrl+A', 'Ctrl+C', 'Ctrl+V', 'Ctrl+X', 'Ctrl+Z', 'Ctrl+Y', 'Ctrl+Shift+Z',
  'Ctrl+Left', 'Ctrl+Right', 'Ctrl+Up', 'Ctrl+Down', 'Ctrl+Backspace', 'Ctrl+Delete', 'Ctrl+Home', 'Ctrl+End',
  'Ctrl+Shift+Left', 'Ctrl+Shift+Right', 'Ctrl+Shift+Home', 'Ctrl+Shift+End',
]);

function normalizeKeyName(key) {
  const k = String(key);
  const lower = k.toLowerCase();
  if (KEY_NAMES[lower]) return KEY_NAMES[lower];
  if (/^f\d{1,2}$/i.test(k)) return k.toUpperCase();
  if (k.length === 1) return k.toUpperCase();
  return k.charAt(0).toUpperCase() + k.slice(1);
}

/** "ctrl + shift+s" → "Ctrl+Shift+S" (canonical order Ctrl, Alt, Shift, key). */
export function normalizeShortcut(shortcut) {
  const raw = String(shortcut).trim();
  // A trailing "+" is the plus key itself ("Ctrl++").
  const parts = raw.endsWith('++') || raw === '+' ? [...raw.slice(0, -1).split('+').filter(Boolean), '+'] : raw.split('+').map((s) => s.trim()).filter(Boolean);
  let ctrl = false;
  let alt = false;
  let shift = false;
  let key = '';
  for (const part of parts) {
    const p = part.toLowerCase();
    if (p === 'ctrl' || p === 'control' || p === 'cmd' || p === 'cmdorctrl') ctrl = true;
    else if (p === 'alt') alt = true;
    else if (p === 'shift') shift = true;
    else key = normalizeKeyName(part);
  }
  if (!key) return '';
  return `${ctrl ? 'Ctrl+' : ''}${alt ? 'Alt+' : ''}${shift ? 'Shift+' : ''}${key}`;
}

/** Canonical combo for a KeyboardEvent, or '' for pure modifier presses. */
export function comboFromEvent(e) {
  let key;
  const code = e.code || '';
  if (/^Key[A-Z]$/.test(code)) key = code.slice(3);
  else if (/^Digit\d$/.test(code)) key = code.slice(5);
  else if (/^Numpad\d$/.test(code) && e.key >= '0' && e.key <= '9') key = e.key;
  else if (code === 'NumpadAdd' || code === 'Equal') key = 'Plus';
  else if (code === 'NumpadSubtract' || code === 'Minus') key = 'Minus';
  else if (code === 'BracketLeft') key = '['; // by physical key, so Shift (which types "{") still matches "Ctrl+Shift+["
  else if (code === 'BracketRight') key = ']';
  else if (['Control', 'Shift', 'Alt', 'Meta', 'AltGraph', 'CapsLock', 'NumLock', 'Dead', 'Process', 'Unidentified'].includes(e.key)) return '';
  else key = normalizeKeyName(e.key);
  return `${e.ctrlKey || e.metaKey ? 'Ctrl+' : ''}${e.altKey ? 'Alt+' : ''}${e.shiftKey ? 'Shift+' : ''}${key}`;
}

export function isTextInput(target) {
  if (!target || target.nodeType !== 1) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (tag === 'INPUT') {
    const type = (target.getAttribute('type') || 'text').toLowerCase();
    return !['checkbox', 'radio', 'button', 'submit', 'reset', 'file', 'image', 'range', 'color'].includes(type);
  }
  return false;
}

export function createCommands(ctx) {
  const registry = new Map();
  const byShortcut = new Map();
  let refreshQueued = false;

  function rebuildShortcutIndex() {
    byShortcut.clear();
    for (const cmd of registry.values()) {
      for (const sc of cmd.shortcuts) {
        if (byShortcut.has(sc) && byShortcut.get(sc) !== cmd.id) {
          console.warn(`[commands] shortcut ${sc} dipakai "${byShortcut.get(sc)}" dan "${cmd.id}" — yang terakhir menang.`);
        }
        byShortcut.set(sc, cmd.id);
      }
    }
  }

  function register(def) {
    if (!def || typeof def.id !== 'string' || !/^[\w-]+(\.[\w-]+)+$/.test(def.id)) {
      throw new Error(`commands.register: id tidak valid "${def && def.id}" (bentuk: area.aksi)`);
    }
    if (typeof def.run !== 'function') throw new Error(`commands.register: "${def.id}" tidak punya run()`);
    if (def.menu && !MENU_PATHS.includes(def.menu.path)) {
      throw new Error(`commands.register: menu.path "${def.menu.path}" is unknown (${MENU_PATHS.join(', ')})`);
    }
    if (registry.has(def.id)) console.info(`[commands] "${def.id}" didaftarkan ulang (menggantikan yang lama).`);
    const shortcuts = (Array.isArray(def.shortcut) ? def.shortcut : def.shortcut ? [def.shortcut] : []).map(normalizeShortcut).filter(Boolean);
    const cmd = { ...def, title: def.title || def.id, shortcuts };
    registry.set(def.id, cmd);
    rebuildShortcutIndex();
    refresh();
    return cmd;
  }

  function unregister(id) {
    if (registry.delete(id)) {
      rebuildShortcutIndex();
      refresh();
    }
  }

  const get = (id) => registry.get(id) || null;
  const list = () => [...registry.values()];

  function isEnabled(id) {
    const cmd = registry.get(id);
    if (!cmd) return false;
    if (typeof cmd.enabled !== 'function') return cmd.enabled !== false;
    try {
      return !!cmd.enabled();
    } catch (err) {
      console.error(`[commands] enabled() "${id}" gagal:`, err);
      return false;
    }
  }

  function isChecked(id) {
    const cmd = registry.get(id);
    if (!cmd || typeof cmd.checked !== 'function') return false;
    try {
      return !!cmd.checked();
    } catch (err) {
      console.error(`[commands] checked() "${id}" gagal:`, err);
      return false;
    }
  }

  /** Runs a command. Errors are reported to the user (toast) and rethrown as a rejected promise. */
  async function run(id, args) {
    const cmd = registry.get(id);
    if (!cmd) {
      console.warn(`[commands] unknown command: ${id}`);
      return undefined;
    }
    if (!isEnabled(id)) return undefined;
    try {
      const result = await cmd.run(args);
      refresh();
      return result;
    } catch (err) {
      console.error(`[commands] "${id}" gagal:`, err);
      if (ctx.ui && ctx.ui.toast) ctx.ui.toast(`${cmd.title}: ${ctx.util.errorMessage(err)}`, { type: 'error', timeout: 8000 });
      refresh();
      throw err;
    }
  }

  /** Re-evaluates enabled/checked everywhere (toolbar, tools panel, native menu). Coalesced per frame. */
  function refresh() {
    if (refreshQueued) return;
    refreshQueued = true;
    queueMicrotask(() => {
      refreshQueued = false;
      ctx.bus.emit('commands:refresh');
    });
  }

  /** Display form of the primary shortcut: "Ctrl+Shift+S", "Ctrl++", "Ctrl+−". */
  function shortcutLabel(id) {
    const cmd = registry.get(id);
    if (!cmd || !cmd.shortcuts.length) return '';
    return formatShortcut(cmd.shortcuts[0]);
  }

  function onKeyDown(e) {
    if (e.defaultPrevented || e.isComposing) return;
    const combo = comboFromEvent(e);
    if (!combo) return;
    const id = byShortcut.get(combo);
    if (!id) return;
    const cmd = registry.get(id);
    if (document.querySelector('dialog[open]')) return;
    if (isTextInput(e.target)) {
      const hasCommandModifier = e.ctrlKey || e.metaKey || e.altKey || /^(Shift\+)?F\d{1,2}$/.test(combo);
      const allowed = cmd.allowInInput === true || (cmd.allowInInput !== false && hasCommandModifier && !TEXT_EDITING_COMBOS.has(combo));
      if (!allowed) return;
    }
    // Always swallow the key: it belongs to this command even while the command is disabled
    // (otherwise e.g. Ctrl+P would fall through to Chromium).
    e.preventDefault();
    e.stopPropagation();
    if (e.repeat && cmd.repeat !== true) return;
    run(id, { source: 'shortcut' }).catch(() => {});
  }

  window.addEventListener('keydown', onKeyDown);

  // State that typically changes what is enabled/checked.
  for (const evt of ['doc:opened', 'doc:closed', 'doc:activated', 'doc:changed', 'doc:saved', 'doc:dirty', 'selection:changed', 'tool:changed', 'ui:view']) {
    ctx.bus.on(evt, refresh);
  }

  return { register, unregister, get, list, run, refresh, isEnabled, isChecked, shortcutLabel, menuPaths: MENU_PATHS };
}

export function formatShortcut(shortcut) {
  const parts = shortcut
    .split('+')
    .map((p) => (p === 'Plus' ? '+' : p === 'Minus' ? '−' : p === 'Left' ? '←' : p === 'Right' ? '→' : p === 'Up' ? '↑' : p === 'Down' ? '↓' : p));
  // Web build on Mac / iPad (class set by app/web/bla-web.js): ⌘ ⌥ ⇧ symbols, Mac style
  if (typeof document !== 'undefined' && document.documentElement.classList.contains('is-apple')) {
    // Apple order: ⌥ ⇧ ⌘ then the key ("⇧⌘S")
    const mods = ['Alt', 'Shift', 'Ctrl'].filter((m) => parts.includes(m));
    const sym = { Alt: '⌥', Shift: '⇧', Ctrl: '⌘' };
    return mods.map((m) => sym[m]).join('') + parts.filter((p) => !sym[p]).join('');
  }
  return parts.join('+');
}

export { MENU_PATHS };
