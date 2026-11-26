// Delegated tooltips: any element with data-tip="Text" (optional data-tip-kbd="Ctrl+O",
// data-tip-side="top|bottom|left|right") gets a styled tooltip after a short hover delay or on keyboard focus.

import { el } from '../core/util.js';

const SHOW_DELAY = 450;
const GAP = 8;

export function installTooltips() {
  const tip = el('div.tooltip', { role: 'tooltip' });
  let current = null;
  let timer = null;
  let warm = false;
  let coolTimer = null;

  function place(target) {
    const side = target.dataset.tipSide || 'bottom';
    const r = target.getBoundingClientRect();
    const t = tip.getBoundingClientRect();
    let x;
    let y;
    if (side === 'left' || side === 'right') {
      y = r.top + r.height / 2 - t.height / 2;
      x = side === 'left' ? r.left - t.width - GAP : r.right + GAP;
      if (x < 4 || x + t.width > innerWidth - 4) x = side === 'left' ? r.right + GAP : r.left - t.width - GAP;
    } else {
      x = r.left + r.width / 2 - t.width / 2;
      y = side === 'top' ? r.top - t.height - GAP : r.bottom + GAP;
      if (y + t.height > innerHeight - 4) y = r.top - t.height - GAP;
      if (y < 4) y = r.bottom + GAP;
    }
    x = Math.max(6, Math.min(x, innerWidth - t.width - 6));
    y = Math.max(6, Math.min(y, innerHeight - t.height - 6));
    tip.style.left = `${Math.round(x)}px`;
    tip.style.top = `${Math.round(y)}px`;
  }

  function show(target) {
    const text = target.dataset.tip;
    if (!text || !target.isConnected) return;
    tip.replaceChildren(el('span', { text }));
    if (target.dataset.tipKbd) tip.append(el('span.tooltip-kbd', { text: target.dataset.tipKbd }));
    // Inside a modal <dialog> the tooltip must live in the dialog (top layer) to be visible.
    const host = target.closest('dialog[open]') || document.body;
    if (tip.parentNode !== host) host.append(tip);
    place(target);
    tip.classList.add('is-visible');
    warm = true;
    clearTimeout(coolTimer);
  }

  function hide() {
    clearTimeout(timer);
    timer = null;
    current = null;
    tip.classList.remove('is-visible');
    clearTimeout(coolTimer);
    coolTimer = setTimeout(() => {
      warm = false;
    }, 600);
  }

  function schedule(target, immediate) {
    if (target === current) return;
    hide();
    current = target;
    // Moving between neighbouring buttons shows the next tooltip immediately.
    timer = setTimeout(() => show(target), immediate || warm ? 60 : SHOW_DELAY);
  }

  document.addEventListener('pointerover', (e) => {
    if (e.pointerType === 'touch') return;
    const target = e.target.closest && e.target.closest('[data-tip]');
    if (target) schedule(target, false);
    else if (current) hide();
  });
  document.addEventListener('pointerdown', hide, true);
  document.addEventListener('keydown', hide, true);
  document.addEventListener('wheel', hide, { capture: true, passive: true });
  document.addEventListener('focusin', (e) => {
    const target = e.target.closest && e.target.closest('[data-tip]');
    if (target && target.matches(':focus-visible')) schedule(target, true);
  });
  document.addEventListener('focusout', hide);
  window.addEventListener('blur', hide);

  return { hide };
}

/** Sets/updates tooltip attributes on an element. */
export function setTip(node, text, kbd, side) {
  if (text) node.dataset.tip = text;
  else delete node.dataset.tip;
  if (kbd) node.dataset.tipKbd = kbd;
  else delete node.dataset.tipKbd;
  if (side) node.dataset.tipSide = side;
  if (text && !node.getAttribute('aria-label')) node.setAttribute('aria-label', text);
  return node;
}
