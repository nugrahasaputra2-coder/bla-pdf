// Popup menus.
//   ui.contextMenu(items, x, y)            → Promise<item|null> (resolves when the menu closes)
//   ui.popupMenu(anchorElement, items, {align:'start'|'end', side:'bottom'|'top'}) → same, anchored to an element
//
// item = { label, icon?, shortcut?, command?, run?, disabled?, checked?, danger?, value? }
//      | { separator: true } | { heading: 'Text' }
// `command` (a command id) fills in label/icon/shortcut/disabled/checked from the registry and runs it on click.

import { el } from '../core/util.js';
import { icon } from './icons.js';

export function createMenus(ctx) {
  let open = null;

  function closeOpen(result = null) {
    if (open) open.close(result);
  }

  function resolveItem(item) {
    if (!item || item.separator || item.heading) return item;
    if (!item.command) return item;
    const cmd = ctx.commands.get(item.command);
    if (!cmd) return null;
    return {
      label: cmd.title,
      icon: cmd.icon,
      shortcut: ctx.commands.shortcutLabel(cmd.id),
      disabled: !ctx.commands.isEnabled(cmd.id),
      checked: typeof cmd.checked === 'function' ? ctx.commands.isChecked(cmd.id) : undefined,
      run: () => ctx.commands.run(cmd.id, item.args),
      ...item,
    };
  }

  function show(items, position) {
    closeOpen();
    const resolved = items.map(resolveItem).filter(Boolean);
    // Drop leading/trailing/double separators.
    const clean = [];
    for (const item of resolved) {
      if (item.separator && (!clean.length || clean[clean.length - 1].separator)) continue;
      clean.push(item);
    }
    while (clean.length && clean[clean.length - 1].separator) clean.pop();
    if (!clean.length) return Promise.resolve(null);

    const hasIconColumn = clean.some((i) => i.icon || i.checked !== undefined);
    const menu = el('div.menu', { role: 'menu', tabindex: '-1' });
    const buttons = [];
    for (const item of clean) {
      if (item.separator) {
        menu.append(el('div.menu-separator', { role: 'separator' }));
        continue;
      }
      if (item.heading) {
        menu.append(el('div.menu-heading', { text: item.heading }));
        continue;
      }
      const btn = el('button.menu-item', {
        type: 'button',
        role: item.checked !== undefined ? 'menuitemcheckbox' : 'menuitem',
        disabled: !!item.disabled,
        class: `${item.danger ? 'is-danger' : ''} ${item.checked ? 'is-checked' : ''}`,
        'aria-checked': item.checked !== undefined ? String(!!item.checked) : null,
      });
      if (hasIconColumn) {
        const slot = el('span.menu-icon-slot');
        if (item.checked) slot.append(icon('check'));
        else if (item.icon) slot.append(icon(item.icon));
        btn.append(slot);
      }
      btn.append(el('span.menu-label', { text: item.label || '' }));
      if (item.shortcut) btn.append(el('span.menu-shortcut', { text: item.shortcut }));
      btn.addEventListener('click', () => finish(item));
      btn.addEventListener('pointerenter', () => focusButton(btn));
      menu.append(btn);
      if (!item.disabled) buttons.push(btn);
    }

    const previousFocus = document.activeElement;
    let resolvePromise;
    const promise = new Promise((r) => (resolvePromise = r));
    let done = false;

    function focusButton(btn) {
      for (const b of buttons) b.classList.toggle('is-focused', b === btn);
      if (btn) btn.focus({ preventScroll: true });
    }

    function close(result = null) {
      if (done) return;
      done = true;
      open = null;
      menu.remove();
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('resize', onBlur);
      document.removeEventListener('wheel', onWheel, true);
      if (previousFocus && previousFocus.isConnected && typeof previousFocus.focus === 'function') {
        previousFocus.focus({ preventScroll: true });
      }
      resolvePromise(result);
    }

    function finish(item) {
      close(item);
      if (typeof item.run === 'function') {
        try {
          const r = item.run(item);
          if (r && typeof r.catch === 'function') r.catch(() => {});
        } catch (err) {
          console.error('[menu] action failed:', err);
        }
      }
    }

    function onPointerDown(e) {
      if (!menu.contains(e.target)) close(null);
    }
    function onBlur() {
      close(null);
    }
    function onWheel(e) {
      if (!menu.contains(e.target)) close(null);
    }
    function onKeyDown(e) {
      const idx = buttons.indexOf(document.activeElement);
      if (e.key === 'Escape') close(null);
      else if (e.key === 'ArrowDown') focusButton(buttons[(idx + 1) % buttons.length]);
      else if (e.key === 'ArrowUp') focusButton(buttons[(idx - 1 + buttons.length) % buttons.length]);
      else if (e.key === 'Home') focusButton(buttons[0]);
      else if (e.key === 'End') focusButton(buttons[buttons.length - 1]);
      else if (e.key === 'Tab') close(null);
      else if (e.key === 'Enter' || e.key === ' ') {
        if (idx >= 0) buttons[idx].click();
      } else if (e.key.length === 1) {
        // Type-ahead: jump to the next item starting with the typed letter.
        const ch = e.key.toLowerCase();
        const order = [...buttons.slice(idx + 1), ...buttons.slice(0, idx + 1)];
        const hit = order.find((b) => b.querySelector('.menu-label').textContent.trim().toLowerCase().startsWith(ch));
        if (hit) focusButton(hit);
      } else return;
      e.preventDefault();
      e.stopPropagation();
    }

    // Menus opened from inside a modal dialog must live in the dialog (top layer).
    const host = [...document.querySelectorAll('dialog[open]')].pop() || document.body;
    host.append(menu);
    const rect = menu.getBoundingClientRect();
    let x;
    let y;
    if (position.anchor) {
      const a = position.anchor.getBoundingClientRect();
      x = position.align === 'end' ? a.right - rect.width : a.left;
      y = position.side === 'top' ? a.top - rect.height - 4 : a.bottom + 4;
      if (y + rect.height > innerHeight - 8 && a.top - rect.height - 4 > 8) y = a.top - rect.height - 4;
      menu.style.minWidth = `${Math.max(190, Math.round(position.matchWidth ? a.width : 0))}px`;
    } else {
      x = position.x;
      y = position.y;
      if (y + rect.height > innerHeight - 8) y = Math.max(8, y - rect.height);
    }
    x = Math.max(8, Math.min(x, innerWidth - rect.width - 8));
    y = Math.max(8, Math.min(y, innerHeight - rect.height - 8));
    menu.style.left = `${Math.round(x)}px`;
    menu.style.top = `${Math.round(y)}px`;

    open = { close, element: menu };
    menu.focus({ preventScroll: true });
    // Defer so the pointer event that opened the menu does not close it again.
    setTimeout(() => {
      if (done) return;
      document.addEventListener('pointerdown', onPointerDown, true);
      document.addEventListener('wheel', onWheel, { capture: true, passive: true });
    }, 0);
    document.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('blur', onBlur);
    window.addEventListener('resize', onBlur);
    return promise;
  }

  return {
    contextMenu: (items, x, y) => show(items, { x, y }),
    popupMenu: (anchor, items, opts = {}) => show(items, { anchor, ...opts }),
    closeMenus: () => closeOpen(null),
    isMenuOpen: () => !!open,
  };
}
