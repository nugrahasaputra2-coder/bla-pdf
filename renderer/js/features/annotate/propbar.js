// Contextual property bar of the annotate feature (ui.propbar):
//   * while one of the annot.* tools is active → the style of the NEXT object (ctx.overlay.defaults) + "Tetap aktif";
//   * while objects are selected with the Pilih tool → the style of those objects (shared properties for a
//     multi-selection) + Duplikat / Hapus / Ke Depan / Ke Belakang / Kunci.
// Style controls are keyed by property and reused when the context changes (tool → the object just created), so
// a control that has the focus is never torn down under the user's hands.

import { el } from '../../core/util.js';
import { objectLabel, OBJECT_TYPES } from '../../core/objects.js';
import {
  PALETTE_INK, PALETTE_MARKER, PALETTE_LINE, PALETTE_FILL, PALETTE_NOTE, PALETTE_COVER, SHAPE_TOOLS,
  propsOf, defaultsKeyOf, getProp, patchProp, affectsTextLayout, PROP_LABELS, keepTopLeft, activeDoc, isViewing, focusViewer,
} from './common.js';
import { colorControl, rangeControl, numberControl, toggleControl, segmentedControl, selectControl, actionButton, fontControl, closePopover, keepFocus } from './widgets.js';

const TEXT_PROPS = ['fontFamily', 'fontSize', 'color', 'bold', 'italic', 'align', 'lineHeight', 'bg', 'opacity'];

/** Tool id → what its property bar edits. `record` = object-shaped view of the defaults (for getProp / patchProp). */
const TOOL_BARS = {
  'annot.text': { defaults: 'text', base: { type: 'text' }, props: TEXT_PROPS, hint: 'Click on the page, then type.' },
  'annot.editText': { props: [], hint: 'Click a line of text on the page to replace it. The original text is covered, then overwritten with new text.' },
  'annot.highlight': { defaults: 'highlight', base: { type: 'markup', kind: 'highlight' }, props: ['color'], hint: 'Drag over text to highlight it.' },
  'annot.underline': { defaults: 'underline', base: { type: 'markup', kind: 'underline' }, props: ['color'], hint: 'Drag over text to underline it.' },
  'annot.strike': { defaults: 'strike', base: { type: 'markup', kind: 'strike' }, props: ['color'], hint: 'Drag over text to strike it through.' },
  'annot.highlightArea': { defaults: 'highlight', base: { type: 'markup', kind: 'highlight' }, props: ['color'], hint: 'Drag a box over the area to highlight.' },
  'annot.ink': { defaults: 'ink', base: { type: 'ink' }, props: ['color', 'width', 'opacity'], hint: 'Drag to draw.' },
  'annot.eraser': { props: [], hint: 'Click or drag across drawings, highlights and shapes to erase them.' },
  'annot.rect': { defaults: 'shape', base: { type: 'shape', shape: 'rect' }, props: ['color', 'width', 'fill', 'dash', 'opacity'], hint: 'Drag to draw. Shift = square.' },
  'annot.ellipse': { defaults: 'shape', base: { type: 'shape', shape: 'ellipse' }, props: ['color', 'width', 'fill', 'dash', 'opacity'], hint: 'Drag to draw. Shift = circle.' },
  'annot.line': { defaults: 'shape', base: { type: 'shape', shape: 'line' }, props: ['color', 'width', 'dash', 'opacity'], hint: 'Drag to draw. Shift = 45° steps.' },
  'annot.arrow': { defaults: 'shape', base: { type: 'shape', shape: 'arrow' }, props: ['color', 'width', 'dash', 'opacity'], hint: 'Drag from the tail to the tip of the arrow. Shift = 45° steps.' },
  'annot.note': { defaults: 'note', base: { type: 'note' }, props: ['color'], hint: 'Click on the page to add a note.' },
  'annot.redact': { props: [], hint: 'Drag a box over what must be removed. Nothing is removed until you apply redactions.' },
  'annot.redactText': { props: [], hint: 'Drag over text to mark it. Nothing is removed until you apply redactions.' },
  'annot.whiteout': { defaults: 'whiteout', base: { type: 'whiteout' }, props: ['color', 'opacity'], hint: 'Drag to cover page content.' },
};

const LINE_HEIGHTS = [1, 1.15, 1.25, 1.5, 2];
const fmtLineHeight = (v) => String(Math.round(Number(v) * 100) / 100).replace('.', ',');

function paletteFor(base, prop) {
  if (prop === 'fill' || prop === 'bg') return PALETTE_FILL;
  if (base.type === 'markup') return base.kind === 'highlight' ? PALETTE_MARKER : PALETTE_LINE;
  if (base.type === 'note') return PALETTE_NOTE;
  if (base.type === 'whiteout') return PALETTE_COVER;
  return PALETTE_INK;
}

function colorTip(base) {
  if (base.type === 'text') return 'Text color';
  if (base.type === 'shape') return 'Line color';
  if (base.type === 'whiteout') return 'Whiteout color';
  if (base.type === 'markup') return base.kind === 'highlight' ? 'Highlight color' : 'Line color';
  if (base.type === 'note') return 'Note color';
  return 'Color';
}

export function createPropbar(ctx, shared) {
  const { tools, live } = shared;
  const head = el('div.propbar-group.annot-bar-head');
  const styleBox = el('div.propbar-group.annot-bar-style');
  const tailBox = el('div.propbar-group.annot-bar-tail');
  const root = el('div.annot-bar', { role: 'group', 'aria-label': 'Comment properties' }, head, styleBox, tailBox);
  let controls = new Map();
  let styleKey = null;
  let tailKey = null;
  let current = null;
  let queued = false;

  // ------------------------------------------------------------------ context
  function toolRecord(bar) {
    return { ...bar.base, ...(bar.defaults ? ctx.overlay.defaults.get(bar.defaults) : {}) };
  }

  function computeContext() {
    if (!isViewing(ctx)) return null;
    const tool = ctx.tools.active;
    const bar = TOOL_BARS[tool];
    if (bar) {
      const def = ctx.tools.get(tool);
      return { kind: 'tool', tool, bar, base: bar.base || { type: 'none' }, props: bar.props, title: def ? def.title : '', icon: def ? def.icon : 'pen', record: () => toolRecord(bar) };
    }
    if (tool === 'overlay.place' && shared.placement()) {
      const p = shared.placement();
      return { kind: 'place', tool, props: [], base: { type: 'none' }, title: p.title, icon: p.icon, hint: p.hint };
    }
    if (tool !== 'select') return null;
    if (ctx.overlay.editing && !ctx.overlay.editingId) return null; // a draft owned by another flow (Edit Teks)
    const entries = ctx.selection.objects();
    if (!entries.length) return null;
    const known = entries.filter((f) => OBJECT_TYPES.includes(f.obj.type));
    if (!known.length) return undefined; // objects of another feature: not ours to describe
    let props = propsOf(known[0].obj);
    for (const f of known.slice(1)) {
      const own = propsOf(f.obj);
      props = props.filter((p) => own.includes(p));
    }
    const first = known[0].obj;
    const sameType = known.every((f) => f.obj.type === first.type && (first.type !== 'markup' || f.obj.kind === first.kind));
    const base = sameType ? { type: first.type, kind: first.kind, shape: first.shape } : { type: 'mixed' };
    const allLocked = entries.every((f) => f.obj.locked);
    return {
      kind: 'objects',
      entries,
      props,
      base,
      allLocked,
      single: entries.length === 1 ? first : null,
      title: entries.length === 1 ? objectLabel(first) : `${entries.length} object${entries.length === 1 ? '' : 's'}`,
      icon: entries.length === 1 ? iconOf(first) : 'layers',
      record: () => {
        const now = ctx.selection.objects().find((f) => OBJECT_TYPES.includes(f.obj.type));
        return now ? now.obj : first;
      },
    };
  }

  function iconOf(obj) {
    switch (obj.type) {
      case 'text':
        return 'type';
      case 'image':
        return obj.kind === 'stamp' ? 'stamp' : obj.kind === 'signature' || obj.kind === 'initials' ? 'signature' : 'image';
      case 'ink':
        return 'pen-line';
      case 'shape':
        return obj.shape === 'line' ? 'minus' : obj.shape === 'arrow' ? 'move-up-right' : obj.shape === 'ellipse' ? 'circle' : 'square';
      case 'markup':
        return obj.kind === 'underline' ? 'underline' : obj.kind === 'strike' ? 'strikethrough' : 'highlighter';
      case 'note':
        return 'sticky-note';
      case 'whiteout':
        return 'rectangle-horizontal';
      case 'redact':
        return 'eye-off';
      default:
        return 'square-dashed';
    }
  }

  // ------------------------------------------------------------------ applying a change
  function rememberDefault(obj, patch) {
    const key = defaultsKeyOf(obj);
    if (!key) return;
    const { x, y, w, h, ...style } = patch;
    if (Object.keys(style).length) ctx.overlay.defaults.set(key, style);
  }

  async function patchObjects(doc, entries, prop, value) {
    const patches = [];
    for (const { obj } of entries) {
      let patch = patchProp(obj, prop, value);
      rememberDefault(obj, patch);
      if (obj.type === 'text' && affectsTextLayout(prop)) {
        const next = { ...obj, ...patch };
        const size = await ctx.textlayout.fit(next);
        patch = { ...patch, ...keepTopLeft({ x: obj.x, y: obj.y, w: obj.w, h: obj.h }, Number(obj.rotation) || 0, next.autoWidth ? size.w : obj.w, size.h) };
      }
      patches.push([obj.id, patch]);
    }
    if (doc.disposed) return;
    doc.transact(PROP_LABELS[prop] || 'Edit object', () => {
      for (const [id, patch] of patches) doc.updateObject(id, patch);
    });
  }

  const targets = (prop) => ctx.selection.objects().filter((f) => !f.obj.locked && propsOf(f.obj).includes(prop));

  async function apply(prop, raw, mode) {
    const c = current;
    const doc = activeDoc(ctx);
    if (!c || !doc) return;
    const value = prop === 'opacity' ? raw / 100 : raw;
    try {
      if (c.kind === 'tool') {
        if (!c.bar.defaults) return;
        ctx.overlay.defaults.set(c.bar.defaults, patchProp(c.record(), prop, value));
        if (mode === 'commit' && c.tool === 'annot.text' && ctx.overlay.editing && !ctx.overlay.editingId) {
          // the text being typed takes the new style too
          const stored = await ctx.overlay.endTextEdit(true);
          if (stored && stored.id && doc.findObject(stored.id)) {
            await patchObjects(doc, [{ obj: doc.findObject(stored.id).obj }], prop, value);
            await ctx.overlay.beginTextEdit(stored.id);
          } else await tools.restartDraft();
        }
        return;
      }
      if (c.kind !== 'objects') return;
      if (mode === 'live') {
        live.apply(
          doc,
          PROP_LABELS[prop] || 'Edit object',
          () => {
            for (const { obj } of targets(prop)) doc.updateObject(obj.id, patchProp(obj, prop, value));
          },
          prop === 'color' || prop === 'fill' || prop === 'bg' ? 2500 : 0
        );
        return;
      }
      let resume = null;
      if (ctx.overlay.editing) {
        resume = ctx.overlay.editingId;
        await ctx.overlay.endTextEdit(true);
        if (resume && !doc.findObject(resume)) resume = null;
      }
      await patchObjects(doc, targets(prop), prop, value);
      live.end();
      if (resume) await ctx.overlay.beginTextEdit(resume);
    } catch (err) {
      live.end();
      ctx.ui.toast(`Properties could not be changed. ${ctx.util.errorMessage(err)}`, { type: 'error' });
    }
  }

  // ------------------------------------------------------------------ style controls
  function buildControl(prop, base, value) {
    const common = { ctx, name: prop };
    switch (prop) {
      case 'fontFamily':
        return fontControl({ ctx, value, onChange: (v) => apply(prop, v, 'commit') });
      case 'fontSize':
        return numberControl({ ...common, tip: 'Font size (pt)', min: 4, max: 400, step: 1, value, onCommit: (v) => apply(prop, v, 'commit') });
      case 'color':
        return colorControl({ ...common, tip: colorTip(base), icon: base.type === 'text' ? 'baseline' : base.type === 'shape' || base.type === 'ink' ? 'pen' : null, palette: paletteFor(base, prop), value, onLive: (v) => apply(prop, v, 'live'), onCommit: (v) => apply(prop, v, 'commit') });
      case 'bg':
        return colorControl({ ...common, tip: 'Text background color', icon: 'paint-bucket', palette: PALETTE_FILL, allowNone: true, noneLabel: 'No background', value, onLive: (v) => apply(prop, v, 'live'), onCommit: (v) => apply(prop, v, 'commit') });
      case 'fill':
        return colorControl({ ...common, tip: 'Fill color', icon: 'paint-bucket', palette: PALETTE_FILL, allowNone: true, noneLabel: 'No fill', value, onLive: (v) => apply(prop, v, 'live'), onCommit: (v) => apply(prop, v, 'commit') });
      case 'bold':
        return toggleControl({ ...common, tip: 'Bold', icon: 'bold', value, onChange: (v) => apply(prop, v, 'commit') });
      case 'italic':
        return toggleControl({ ...common, tip: 'Italic', icon: 'italic', value, onChange: (v) => apply(prop, v, 'commit') });
      case 'align':
        return segmentedControl({
          ...common,
          value,
          options: [
            { value: 'left', icon: 'align-left', tip: 'Align left' },
            { value: 'center', icon: 'align-center', tip: 'Align center' },
            { value: 'right', icon: 'align-right', tip: 'Align right' },
          ],
          onChange: (v) => apply(prop, v, 'commit'),
        });
      case 'lineHeight':
        return selectControl({ ...common, tip: 'Line height', value, options: LINE_HEIGHTS.map((v) => ({ value: v, label: `↕ ${fmtLineHeight(v)}` })), formatOther: (v) => `↕ ${fmtLineHeight(v)}`, onChange: (v) => apply(prop, Number(v), 'commit') });
      case 'width':
        return rangeControl({ ...common, tip: 'Line width', label: 'Bold', min: 0.5, max: 20, step: 0.5, value, format: (v) => `${String(v)} pt`, onLive: (v) => apply(prop, v, 'live'), onCommit: (v) => apply(prop, v, 'commit') });
      case 'dash':
        return selectControl({
          ...common,
          tip: 'Line style',
          value,
          options: [
            { value: 'solid', label: 'Solid' },
            { value: 'dashed', label: 'Dashed' },
            { value: 'dotted', label: 'Dotted' },
          ],
          onChange: (v) => apply(prop, v, 'commit'),
        });
      case 'opacity':
        return rangeControl({ ...common, tip: 'Opacity', label: 'Opacity', min: 10, max: 100, step: 5, value, format: (v) => `${v}%`, onLive: (v) => apply(prop, v, 'live'), onCommit: (v) => apply(prop, v, 'commit') });
      default:
        return null;
    }
  }

  const uiValue = (record, prop) => {
    const v = getProp(record, prop);
    if (prop === 'opacity') return Math.round(v * 100);
    if (prop === 'width') return Math.min(20, Math.max(0.5, Math.round(v * 2) / 2));
    return v;
  };

  function renderStyle(c) {
    const key = `${c.props.join(',')}|${c.base.type}|${c.base.kind || ''}`;
    const record = c.props.length ? c.record() : null;
    if (key !== styleKey) {
      closePopover();
      styleKey = key;
      controls = new Map();
      styleBox.replaceChildren();
      let previous = null;
      for (const prop of c.props) {
        const control = buildControl(prop, c.base, uiValue(record, prop));
        if (!control) continue;
        const group = prop === 'fontFamily' || prop === 'fontSize' ? 'font' : prop === 'bold' || prop === 'italic' ? 'style' : prop;
        if (previous && group !== previous && (prop === 'color' || prop === 'bold' || prop === 'align' || prop === 'width' || prop === 'opacity' || prop === 'dash')) styleBox.append(el('span.propbar-sep'));
        previous = group;
        controls.set(prop, control);
        styleBox.append(control.el);
      }
      styleBox.classList.toggle('hidden', !controls.size);
    } else if (record) {
      for (const [prop, control] of controls) control.set(uiValue(record, prop));
    }
    const disabled = c.kind === 'objects' && c.allLocked;
    for (const control of controls.values()) if (control.setDisabled) control.setDisabled(disabled);
  }

  // ------------------------------------------------------------------ head & tail
  function renderHead(c) {
    head.replaceChildren(ctx.ui.icon(c.icon, { size: 16 }), el('span.propbar-label.annot-bar-title', { text: c.title }));
  }

  function toolTail(c) {
    const nodes = [];
    if (c.tool === 'annot.whiteout') {
      const pick = actionButton({
        ctx,
        name: 'pipette',
        icon: 'pipette',
        tip: 'Pick the page background color: click this button, then click a point on the page',
        onClick: () => {
          tools.setPipette(!tools.pipette);
          focusViewer(ctx);
        },
      });
      pick.set(tools.pipette);
      nodes.push(pick.el, el('span.propbar-sep'));
      nodes.push(el('span.annot-hint.annot-warn', ctx.ui.icon('triangle-alert', { size: 14 }), el('span', { text: tools.pipette ? 'Click a point on the page to pick its color.' : 'Only covers what you see — not redaction. The original text is still in the file.' })));
    } else if (c.bar.hint) {
      nodes.push(el('span.annot-hint', { text: c.bar.hint }));
    }
    if (c.tool === 'annot.redact' || c.tool === 'annot.redactText') {
      const apply = el('button.btn.btn-sm.btn-primary', { type: 'button', dataset: { action: 'applyRedactions' }, text: 'Apply Redactions…' });
      ctx.ui.setTip(apply, 'Permanently remove the content under every redaction mark (result opens in a new tab)');
      apply.addEventListener('click', () => ctx.commands.run('doc.applyRedactions'));
      nodes.push(el('span.propbar-sep'), keepFocus(apply));
    }
    const keep = toggleControl({
      ctx,
      name: 'keepActive',
      icon: 'repeat',
      label: 'Keep tool selected',
      tip: 'Keep tool selected: the tool does not switch back to Select after use',
      value: tools.isSticky(c.tool),
      onChange: (v) => tools.setSticky(c.tool, v),
    });
    const done = el('button.btn.btn-sm.annot-done', { type: 'button', dataset: { action: 'done' }, text: 'Done' });
    ctx.ui.setTip(done, 'Back to the Select tool', 'Esc');
    done.addEventListener('click', () => {
      ctx.tools.reset();
      focusViewer(ctx);
    });
    nodes.push(el('span.annot-spacer'), keep.el, keepFocus(done));
    return nodes;
  }

  function objectsTail(c) {
    const nodes = [];
    const run = (fn) => () => {
      fn();
      focusViewer(ctx);
    };
    if (c.single && !c.single.locked && c.single.type === 'text') {
      nodes.push(actionButton({ ctx, name: 'editText', icon: 'text-cursor-input', tip: 'Edit text', kbd: 'Enter', onClick: () => ctx.overlay.beginTextEdit(c.single.id) }).el);
    }
    if (c.single && !c.single.locked && c.single.type === 'note') {
      nodes.push(actionButton({ ctx, name: 'editNote', icon: 'square-pen', tip: 'Edit note', kbd: 'Enter', onClick: () => ctx.overlay.editNote(c.single.id) }).el);
    }
    if (nodes.length) nodes.push(el('span.propbar-sep'));
    nodes.push(
      actionButton({ ctx, name: 'duplicate', icon: 'copy-plus', tip: 'Duplicate', kbd: 'Ctrl+D', onClick: run(() => ctx.overlay.duplicate()) }).el,
      actionButton({ ctx, name: 'front', icon: 'bring-to-front', tip: 'Bring to front', onClick: run(() => ctx.overlay.bringToFront()) }).el,
      actionButton({ ctx, name: 'back', icon: 'send-to-back', tip: 'Send to back', onClick: run(() => ctx.overlay.sendToBack()) }).el
    );
    const lock = actionButton({ ctx, name: 'lock', icon: c.allLocked ? 'lock' : 'lock-open', tip: c.allLocked ? 'Unlock' : 'Lock (cannot be moved, changed or deleted)', onClick: run(() => ctx.overlay.toggleLock()) });
    lock.set(c.allLocked);
    const remove = actionButton({ ctx, name: 'delete', icon: 'trash-2', tip: 'Delete', kbd: 'Del', danger: true, onClick: run(() => ctx.overlay.deleteSelection()) });
    remove.setDisabled(c.allLocked);
    nodes.push(lock.el, el('span.propbar-sep'), remove.el);
    return nodes;
  }

  function renderTail(c) {
    let key;
    if (c.kind === 'tool') key = `tool|${c.tool}|${tools.isSticky(c.tool)}|${tools.pipette}`;
    else if (c.kind === 'place') key = `place|${c.title}`;
    else key = `obj|${c.entries.length}|${c.allLocked}|${c.single ? `${c.single.id}|${c.single.type}|${!!c.single.locked}` : ''}`;
    if (key === tailKey) return;
    tailKey = key;
    if (c.kind === 'tool') tailBox.replaceChildren(...toolTail(c));
    else if (c.kind === 'place') {
      const cancel = el('button.btn.btn-sm', { type: 'button', dataset: { action: 'cancel' }, text: 'Cancel' });
      ctx.ui.setTip(cancel, 'Cancel', 'Esc');
      cancel.addEventListener('click', () => ctx.tools.reset());
      tailBox.replaceChildren(el('span.annot-hint', { text: c.hint }), el('span.annot-spacer'), cancel);
    } else tailBox.replaceChildren(...objectsTail(c));
  }

  // ------------------------------------------------------------------ update loop
  function update() {
    queued = false;
    const c = computeContext();
    const mine = ctx.ui.propbar.get() === root;
    if (!c) {
      // nothing of ours to show; a bar that another feature put there is left alone
      current = null;
      if (mine) {
        closePopover();
        live.end();
        ctx.ui.propbar.clear();
      }
      return;
    }
    if (!mine && c.kind === 'objects' && ctx.ui.propbar.get() && c.entries.every((f) => f.obj.type === 'image' && (f.obj.kind === 'signature' || f.obj.kind === 'initials'))) {
      current = null; // a signature with its own bar (features/sign)
      return;
    }
    const before = current;
    current = c;
    if (before && (before.kind !== c.kind || (c.kind === 'objects' && before.entries.map((f) => f.obj.id).join() !== c.entries.map((f) => f.obj.id).join()))) live.end();
    root.dataset.kind = c.kind;
    renderHead(c);
    renderStyle(c);
    renderTail(c);
    if (!mine) ctx.ui.propbar.set(root);
  }

  function schedule() {
    if (queued) return;
    queued = true;
    queueMicrotask(update);
  }

  for (const evt of ['tool:changed', 'selection:changed', 'doc:activated', 'doc:closed', 'ui:view', 'overlay:textedit', 'annot:pipette', 'annot:defaults', 'annot:placement']) ctx.bus.on(evt, schedule);
  ctx.bus.on('doc:changed', (e) => {
    if (e && e.doc === ctx.viewer.doc && e.kind === 'objects') schedule();
  });
  window.addEventListener('blur', () => live.end());

  return { update: schedule, element: root };
}

export { SHAPE_TOOLS };
