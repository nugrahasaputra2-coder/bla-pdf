// Main toolbar.
//   ui.toolbar.add({ command, section, label?, order?, separatorBefore?, id? })   → button bound to a command
//   ui.toolbar.add({ element | render(), section, order?, id?, separatorBefore? }) → custom widget (page box, zoom…)
//   ui.toolbar.remove(id) · ui.toolbar.refresh()
// Sections, left → right: 'file' | 'nav' | 'zoom' | 'tools' … 'right'. Items of the 'tools' section that do not
// fit collapse into a "»" overflow menu. Button state follows commands.refresh().

import { el } from '../core/util.js';
import { icon } from './icons.js';
import { setTip } from './tooltip.js';

const SECTIONS = ['file', 'nav', 'zoom', 'tools', 'right'];

export function createToolbar(ctx, root) {
  const sections = {};
  for (const name of SECTIONS) {
    sections[name] = el('div.toolbar-section', { dataset: { section: name } });
    root.append(sections[name]);
  }
  const overflowBtn = el('button.btn.btn-icon.tb-overflow', { type: 'button', hidden: true }, icon('chevrons-right'));
  setTip(overflowBtn, 'More tools');

  const items = [];
  let seq = 0;
  let structureQueued = false;

  function add(def) {
    if (!def || !SECTIONS.includes(def.section)) {
      throw new Error(`ui.toolbar.add: section must be one of ${SECTIONS.join(', ')}`);
    }
    if (!def.command && !def.element && typeof def.render !== 'function') {
      throw new Error('ui.toolbar.add: needs `command`, `element` or `render`');
    }
    const item = { ...def, id: def.id || def.command || `tb-${++seq}`, order: def.order ?? 100, seq: ++seq, node: null, sep: null };
    const existing = items.findIndex((i) => i.id === item.id);
    if (existing >= 0) items.splice(existing, 1);
    items.push(item);
    queueStructure();
    return item.id;
  }

  function remove(id) {
    const idx = items.findIndex((i) => i.id === id);
    if (idx >= 0) {
      items.splice(idx, 1);
      queueStructure();
    }
  }

  function queueStructure() {
    if (structureQueued) return;
    structureQueued = true;
    queueMicrotask(buildStructure);
  }

  function buildCommandButton(item, cmd) {
    const btn = el('button.btn.btn-icon.tb-btn', { type: 'button', dataset: { command: cmd.id } });
    btn.append(icon(cmd.icon || 'square-dashed'));
    if (item.label) {
      btn.classList.add('has-label');
      btn.append(el('span', { text: typeof item.label === 'string' ? item.label : cmd.title }));
    }
    btn.addEventListener('click', () => ctx.commands.run(cmd.id, { source: 'toolbar' }).catch(() => {}));
    return btn;
  }

  function buildStructure() {
    structureQueued = false;
    for (const name of SECTIONS) sections[name].replaceChildren();
    const sorted = [...items].sort((a, b) => a.order - b.order || a.seq - b.seq);
    for (const item of sorted) {
      let node = null;
      if (item.command) {
        const cmd = ctx.commands.get(item.command);
        if (!cmd) {
          item.node = null; // command not registered (yet) — retried on the next refresh
          continue;
        }
        if (!item.node || item.node.dataset.command !== cmd.id || item.builtFor !== cmd) {
          item.node = buildCommandButton(item, cmd);
          item.builtFor = cmd;
        }
        node = item.node;
      } else {
        if (!item.node) item.node = item.element || item.render();
        node = item.node;
      }
      if (!node) continue;
      const section = sections[item.section];
      if (item.separatorBefore && section.childElementCount) {
        item.sep = item.sep || el('span.tb-sep');
        section.append(item.sep);
      }
      section.append(node);
    }
    sections.tools.append(overflowBtn);
    updateStates();
    layoutOverflow();
  }

  function updateStates() {
    let missing = false;
    for (const item of items) {
      if (!item.command) continue;
      const cmd = ctx.commands.get(item.command);
      if (!cmd || !item.node || item.builtFor !== cmd) {
        if (cmd) missing = true;
        continue;
      }
      const enabled = ctx.commands.isEnabled(cmd.id);
      const checked = typeof cmd.checked === 'function' ? ctx.commands.isChecked(cmd.id) : false;
      item.node.disabled = !enabled;
      item.node.classList.toggle('is-active', checked);
      if (typeof cmd.checked === 'function') item.node.setAttribute('aria-pressed', String(checked));
      setTip(item.node, cmd.title, ctx.commands.shortcutLabel(cmd.id));
    }
    if (missing) queueStructure();
  }

  /** Hides trailing items of the 'tools' section that do not fit and exposes them via the overflow menu. */
  function layoutOverflow() {
    const section = sections.tools;
    const children = [...section.children].filter((n) => n !== overflowBtn);
    for (const n of children) n.classList.remove('tb-hidden');
    overflowBtn.hidden = true;
    if (!children.length || !section.clientWidth) return;
    const limit = section.getBoundingClientRect().right;
    const fits = (n) => n.getBoundingClientRect().right <= limit + 0.5;
    if (children.every(fits)) return;
    overflowBtn.hidden = false;
    const reserve = overflowBtn.getBoundingClientRect().width + 4;
    let hiding = false;
    for (const n of children) {
      if (!hiding && n.getBoundingClientRect().right > limit - reserve) hiding = true;
      if (hiding) n.classList.add('tb-hidden');
    }
  }

  overflowBtn.addEventListener('click', () => {
    const hidden = items
      .filter((i) => i.section === 'tools' && i.command && i.node && i.node.classList.contains('tb-hidden'))
      .sort((a, b) => a.order - b.order || a.seq - b.seq)
      .map((i) => ({ command: i.command }));
    if (hidden.length) ctx.ui.popupMenu(overflowBtn, hidden, { align: 'end' });
  });

  ctx.bus.on('commands:refresh', updateStates);
  new ResizeObserver(() => layoutOverflow()).observe(root);

  return { add, remove, refresh: queueStructure, element: root, sections };
}
