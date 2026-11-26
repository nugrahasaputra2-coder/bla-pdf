// Native application menu, generated from the command registry and sent to the main process (bla.menu.set).
// Clicking a native item comes back as 'menu-command' (command id) and runs through commands.run().
//
// Menu order: File · Edit · View · Page · Tools · Sign · Help. Inside a menu, commands are
// sorted by menu.order; menu.separatorBefore inserts a separator. The Edit menu additionally gets the native
// clipboard roles (Cut/Copy/Paste/Select All) unless a command with id edit.cut / edit.copy / edit.paste /
// edit.selectAll is registered, in which case the command takes that slot.

import { MENU_PATHS } from '../core/commands.js';

const MNEMONICS = {
  File: '&File',
  Edit: '&Edit',
  View: '&View',
  Page: '&Page',
  Tools: '&Tools',
  Sign: '&Sign',
  Help: '&Help',
};

const EDIT_ROLES = [
  { role: 'cut', id: 'edit.cut', label: 'Cu&t', accelerator: 'Ctrl+X', order: 200, separatorBefore: true },
  { role: 'copy', id: 'edit.copy', label: '&Copy', accelerator: 'Ctrl+C', order: 210 },
  { role: 'paste', id: 'edit.paste', label: '&Paste', accelerator: 'Ctrl+V', order: 220 },
  { role: 'selectAll', id: 'edit.selectAll', label: 'Select &All', accelerator: 'Ctrl+A', order: 240, separatorBefore: true },
];

const ACCELERATOR_KEYS = { Minus: '-', Escape: 'Esc', Enter: 'Return' };

/** "Ctrl+Shift+Minus" → Electron accelerator "Ctrl+Shift+-". */
function toAccelerator(shortcut) {
  if (!shortcut) return undefined;
  const parts = shortcut.split('+');
  const key = parts.pop();
  return [...parts, ACCELERATOR_KEYS[key] || key].join('+');
}

const escapeLabel = (text) => String(text).replace(/&/g, '&&');

export function createMenu(ctx) {
  let lastJson = '';
  let timer = null;

  function buildTemplate() {
    const commands = ctx.commands.list();
    const template = [];
    for (const path of MENU_PATHS) {
      const entries = commands
        .filter((c) => c.menu && c.menu.path === path)
        .map((c) => ({
          order: c.menu.order ?? 100,
          separatorBefore: !!c.menu.separatorBefore,
          group: typeof c.menu.submenu === 'string' && c.menu.submenu ? c.menu.submenu : null, // nested submenu label (one level)
          item: {
            id: c.id,
            label: c.menu.label || escapeLabel(c.title),
            accelerator: toAccelerator(c.shortcuts[0]),
            enabled: ctx.commands.isEnabled(c.id),
            ...(typeof c.checked === 'function' ? { type: 'checkbox', checked: ctx.commands.isChecked(c.id) } : {}),
          },
        }));
      if (path === 'Edit') {
        for (const r of EDIT_ROLES) {
          if (ctx.commands.get(r.id)) continue; // a real command owns this slot
          entries.push({ order: r.order, separatorBefore: !!r.separatorBefore, item: { role: r.role, label: r.label, accelerator: r.accelerator } });
        }
      }
      if (!entries.length) continue;
      entries.sort((a, b) => a.order - b.order);
      const submenu = [];
      const groups = new Map(); // menu.submenu label → nested item (placed where its first command sorts)
      for (const e of entries) {
        if (e.group) {
          let group = groups.get(e.group);
          if (!group) {
            group = { label: e.group, submenu: [] };
            groups.set(e.group, group);
            if (e.separatorBefore && submenu.length) submenu.push({ type: 'separator' });
            submenu.push(group);
          } else if (e.separatorBefore && group.submenu.length) group.submenu.push({ type: 'separator' });
          group.submenu.push(e.item);
          continue;
        }
        if (e.separatorBefore && submenu.length) submenu.push({ type: 'separator' });
        submenu.push(e.item);
      }
      template.push({ label: MNEMONICS[path] || path, submenu });
    }
    return template;
  }

  async function send() {
    timer = null;
    const template = buildTemplate();
    const json = JSON.stringify(template);
    if (json === lastJson) return;
    lastJson = json;
    try {
      await ctx.bla.menu.set(template);
    } catch (err) {
      lastJson = '';
      console.error('[menu] failed to install menu:', err);
    }
  }

  /** Rebuilds the native menu soon (coalesced). */
  function rebuild() {
    if (timer) return;
    timer = setTimeout(send, 40);
  }

  ctx.bla.on('menu-command', (id) => {
    if (typeof id !== 'string') return;
    // Native menus stay clickable while a modal dialog is open — ignore them then.
    if (document.querySelector('dialog[open]')) return;
    ctx.commands.run(id, { source: 'menu' }).catch(() => {});
  });

  return {
    rebuild,
    buildTemplate,
    /** Sends immediately and resolves once the native menu is installed. */
    async flush() {
      clearTimeout(timer);
      await send();
    },
    /** Call once all features are registered: from now on the menu follows commands.refresh(). */
    start() {
      ctx.bus.on('commands:refresh', rebuild);
      return this.flush();
    },
  };
}
