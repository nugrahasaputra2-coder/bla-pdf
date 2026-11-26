// Left sidebar: icon rail + one visible panel (thumbnails, bookmarks, search…). Collapsible and resizable.
//   ui.sidebar.registerPanel({ id, title, icon, order, render(container, doc), onShow?(doc), onHide?() })
//   ui.sidebar.show(id) · .toggle(force?) · .collapsed · .active · .refresh() · .width
// render() is called when the panel becomes visible and again whenever the active document changes
// (the container is emptied first). Width / collapsed / active panel are remembered in settings.

import { el, clamp } from '../core/util.js';
import { icon } from './icons.js';
import { setTip } from './tooltip.js';

const MIN_WIDTH = 180;
const MAX_WIDTH = 520;
const DEFAULT_WIDTH = 248;

export function createSidebar(ctx, root) {
  const rail = el('nav.sidebar-rail', { 'aria-label': 'Side panel' });
  const title = el('span.sidebar-title');
  const closeBtn = el('button.btn.btn-icon', { type: 'button', onclick: () => toggle(false) }, icon('panel-left-close'));
  setTip(closeBtn, 'Hide panel');
  const body = el('div.sidebar-body');
  const panelEl = el('div.sidebar-panel', el('div.sidebar-header', title, closeBtn), body);
  const resizer = el('div.sidebar-resizer', { role: 'separator', 'aria-orientation': 'vertical' });
  root.append(rail, panelEl, resizer);
  root.classList.add('is-empty');

  const saved = ctx.settings.get('sidebar', {}) || {};
  const panels = [];
  let activeId = typeof saved.active === 'string' ? saved.active : null;
  let collapsed = !!saved.collapsed;
  let width = clamp(Number(saved.width) || DEFAULT_WIDTH, MIN_WIDTH, MAX_WIDTH);
  let shownPanel = null; // panel whose content is currently rendered
  let shownDoc;

  const persist = () => ctx.settings.set('sidebar', { active: activeId, collapsed, width });
  const currentDoc = () => (ctx.docs ? ctx.docs.active : null);
  const activePanel = () => panels.find((p) => p.id === activeId) || panels[0] || null;

  function applyLayout() {
    root.classList.toggle('is-empty', !panels.length);
    root.classList.toggle('is-collapsed', collapsed);
    root.style.setProperty('--sidebar-width', `${width}px`);
    for (const p of panels) {
      const on = !collapsed && activePanel() === p;
      p.button.classList.toggle('is-active', on);
      p.button.setAttribute('aria-pressed', String(on));
    }
  }

  function hideShown() {
    if (shownPanel && typeof shownPanel.onHide === 'function') {
      try {
        shownPanel.onHide();
      } catch (err) {
        console.error(`[sidebar] onHide "${shownPanel.id}" failed:`, err);
      }
    }
    shownPanel = null;
  }

  /** (Re)renders the visible panel when needed. `force` re-renders even if panel and document are unchanged. */
  function renderActive(force = false) {
    applyLayout();
    const panel = activePanel();
    const visible = !!panel && !collapsed && root.offsetParent !== null;
    if (!visible) {
      hideShown();
      return;
    }
    const doc = currentDoc();
    if (!force && shownPanel === panel && shownDoc === doc) return;
    if (shownPanel !== panel) hideShown();
    title.textContent = panel.title;
    body.replaceChildren();
    body.scrollTop = 0;
    shownPanel = panel;
    shownDoc = doc;
    try {
      panel.render(body, doc);
      if (typeof panel.onShow === 'function') panel.onShow(doc);
    } catch (err) {
      console.error(`[sidebar] panel "${panel.id}" failed to render:`, err);
      body.replaceChildren(el('div.empty-state', icon('triangle-alert'), el('span', { text: 'This panel could not be shown.' })));
    }
  }

  function registerPanel(def) {
    if (!def || !def.id || typeof def.render !== 'function') throw new Error('ui.sidebar.registerPanel: needs { id, render }');
    const existing = panels.findIndex((p) => p.id === def.id);
    if (existing >= 0) {
      panels[existing].button.remove();
      panels.splice(existing, 1);
    }
    const panel = { order: 100, title: def.id, icon: 'panel-left', ...def };
    panel.button = el('button.btn.btn-icon', { type: 'button', dataset: { panel: panel.id } }, icon(panel.icon));
    setTip(panel.button, panel.title, null, 'right');
    panel.button.addEventListener('click', () => {
      if (!collapsed && activePanel() === panel) toggle(false);
      else show(panel.id);
    });
    panels.push(panel);
    panels.sort((a, b) => a.order - b.order);
    rail.replaceChildren(...panels.map((p) => p.button));
    renderActive(true);
    return panel.id;
  }

  function show(id) {
    if (!panels.some((p) => p.id === id)) return false;
    activeId = id;
    collapsed = false;
    persist();
    renderActive();
    ctx.commands.refresh();
    return true;
  }

  function toggle(force) {
    const next = typeof force === 'boolean' ? !force : !collapsed;
    if (next === collapsed) return;
    collapsed = next;
    persist();
    renderActive();
    ctx.commands.refresh();
  }

  // ---- resize by dragging the right edge
  resizer.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const startX = e.clientX;
    const startWidth = width;
    resizer.setPointerCapture(e.pointerId);
    resizer.classList.add('is-dragging');
    document.body.classList.add('is-resizing');
    const onMove = (ev) => {
      width = clamp(startWidth + (ev.clientX - startX), MIN_WIDTH, MAX_WIDTH);
      root.style.setProperty('--sidebar-width', `${width}px`);
    };
    const onUp = () => {
      resizer.removeEventListener('pointermove', onMove);
      resizer.removeEventListener('pointerup', onUp);
      resizer.removeEventListener('pointercancel', onUp);
      resizer.classList.remove('is-dragging');
      document.body.classList.remove('is-resizing');
      persist();
    };
    resizer.addEventListener('pointermove', onMove);
    resizer.addEventListener('pointerup', onUp);
    resizer.addEventListener('pointercancel', onUp);
  });
  resizer.addEventListener('dblclick', () => {
    width = DEFAULT_WIDTH;
    applyLayout();
    persist();
  });

  ctx.bus.on('doc:activated', () => renderActive());
  ctx.bus.on('ui:view', () => renderActive());
  applyLayout();

  return {
    registerPanel,
    show,
    toggle,
    refresh: () => renderActive(true),
    get collapsed() {
      return collapsed || !panels.length;
    },
    get active() {
      const p = activePanel();
      return p ? p.id : null;
    },
    get width() {
      return width;
    },
    get body() {
      return body;
    },
    get hasPanels() {
      return panels.length > 0;
    },
    element: root,
  };
}
