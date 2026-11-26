// ui.toast(msg, {type:'info'|'success'|'error', timeout, action?: {label, run}}) → { close() }
// Stack at the bottom centre; hovering pauses the timer; identical consecutive messages are merged.

import { el } from '../core/util.js';
import { icon } from './icons.js';

const ICONS = { info: 'info', success: 'circle-check', error: 'circle-alert' };
const DEFAULT_TIMEOUT = { info: 4000, success: 3500, error: 7000 };
const MAX_VISIBLE = 4;

export function createToaster() {
  const stack = el('div.toast-stack', { 'aria-live': 'polite' });
  const active = [];

  function ensureMounted() {
    if (!stack.isConnected) document.body.append(stack);
    // A modal <dialog> lives in the top layer; keep toasts visible above it.
    const modal = [...document.querySelectorAll('dialog[open]')].pop();
    const parent = modal || document.body;
    if (stack.parentNode !== parent) parent.append(stack);
  }

  function toast(message, opts = {}) {
    const type = ICONS[opts.type] ? opts.type : 'info';
    const text = String(message ?? '');
    const last = active[active.length - 1];
    if (last && last.text === text && last.type === type && !opts.action) {
      last.restart();
      return last.handle;
    }

    const node = el(`div.toast.toast-${type}`, { role: type === 'error' ? 'alert' : 'status' });
    const entry = { text, type, node, timer: null, handle: null, restart: null };
    let closed = false;

    const close = () => {
      if (closed) return;
      closed = true;
      clearTimeout(entry.timer);
      const idx = active.indexOf(entry);
      if (idx >= 0) active.splice(idx, 1);
      node.classList.add('is-leaving');
      setTimeout(() => node.remove(), 200);
    };
    const timeout = opts.timeout === undefined ? DEFAULT_TIMEOUT[type] : opts.timeout;
    const arm = () => {
      clearTimeout(entry.timer);
      if (timeout > 0) entry.timer = setTimeout(close, timeout);
    };
    entry.restart = arm;
    entry.handle = { close, element: node };

    node.append(el('span.toast-icon', icon(ICONS[type])), el('span.toast-text', { text }));
    if (opts.action && opts.action.label) {
      node.append(
        el('button.toast-action', {
          type: 'button',
          text: opts.action.label,
          onclick: () => {
            close();
            try {
              const r = opts.action.run && opts.action.run();
              if (r && typeof r.catch === 'function') r.catch((err) => console.error('[toast] action failed:', err));
            } catch (err) {
              console.error('[toast] action failed:', err);
            }
          },
        })
      );
    }
    node.append(el('button.toast-close', { type: 'button', 'aria-label': 'Dismiss notification', onclick: close }, icon('x')));
    node.addEventListener('pointerenter', () => clearTimeout(entry.timer));
    node.addEventListener('pointerleave', arm);

    ensureMounted();
    stack.append(node);
    active.push(entry);
    while (active.length > MAX_VISIBLE) active[0].handle.close();
    arm();
    return entry.handle;
  }

  toast.clear = () => {
    for (const entry of [...active]) entry.handle.close();
  };
  toast.remount = ensureMounted;
  return toast;
}
