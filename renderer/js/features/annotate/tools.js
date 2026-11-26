// Interactive tools of the annotate feature (registered with ctx.tools, ids = command ids):
//   annot.text · annot.editText · annot.highlight / underline / strike · annot.highlightArea · annot.ink ·
//   annot.eraser · annot.rect / ellipse / line / arrow · annot.note · annot.whiteout · annot.redact / redactText
// Every gesture is ONE undo step (doc.transact). Styles come from ctx.overlay.defaults.

import { el } from '../../core/util.js';
import { rectFromPoints, unionRects, angleOf } from '../../core/geometry.js';
import { hitTestObject, objectBox, NOTE_SIZE } from '../../core/objects.js';
import { buildObjectNode, svgEl } from '../../viewer/objrender.js';
import { MARKUP_TOOLS, smoothStroke, round2, newMeta, focusViewer, activeDoc, dashFor } from './common.js';

const CLICK_PX = 3; // below this a press is a click, not a drag
const ERASER_PX = 7; // radius of the eraser on screen
const ERASABLE = new Set(['ink', 'markup', 'shape']);

const ERASER_CURSOR = (() => {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><circle cx="10" cy="10" r="7" fill="rgba(255,255,255,0.75)" stroke="#333" stroke-width="1.25"/></svg>';
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}") 10 10, crosshair`;
})();

/** Tools that stay active after one use unless the user turns "Tetap aktif" off. */
const STICKY_BY_DEFAULT = new Set(['annot.highlight', 'annot.underline', 'annot.strike', 'annot.highlightArea', 'annot.ink', 'annot.eraser']);

export function createTools(ctx, shared) {
  const { sampler } = shared;
  const defs = new Map();

  // ------------------------------------------------------------------ sticky ("Tetap aktif")
  const stickyMap = () => ctx.settings.get('annotate.keepActive', {}) || {};
  const isSticky = (id) => {
    const saved = stickyMap()[id];
    return typeof saved === 'boolean' ? saved : STICKY_BY_DEFAULT.has(id);
  };
  function setSticky(id, value) {
    ctx.settings.set('annotate.keepActive', { ...stickyMap(), [id]: !!value });
    const def = defs.get(id);
    if (def) def.sticky = !!value;
  }

  function register(def) {
    def.sticky = isSticky(def.id);
    defs.set(def.id, def);
    ctx.tools.register(def);
    return def;
  }

  // ------------------------------------------------------------------ preview (drawn in the page's object layer)
  let previewNode = null;
  const renderEnv = () => ({
    textlayout: ctx.textlayout,
    assetUrl(id) {
      const doc = activeDoc(ctx);
      const asset = doc ? doc.assets.get(id) : null;
      return asset ? asset.url : null;
    },
  });

  function previewGroup(pageView) {
    const layer = ctx.overlay.layerOf(pageView);
    if (!layer) return null;
    if (!previewNode || previewNode.parentNode !== layer.svg) {
      clearPreview();
      previewNode = svgEl('g', { class: 'annot-preview' });
      layer.svg.append(previewNode);
    }
    return previewNode;
  }

  function showPreview(pageView, obj) {
    const group = previewGroup(pageView);
    if (!group) return;
    const node = buildObjectNode({ ...obj, id: 'annot-preview' }, renderEnv());
    node.removeAttribute('data-object-id');
    group.replaceChildren(node);
  }

  function showPreviewRect(pageView, rect, className) {
    const group = previewGroup(pageView);
    if (!group) return;
    group.replaceChildren(svgEl('rect', { class: className, x: rect.x, y: rect.y, width: rect.w, height: rect.h }));
  }

  function clearPreview() {
    if (previewNode) previewNode.remove();
    previewNode = null;
  }

  // ------------------------------------------------------------------ helpers
  const pxToPt = (pageView) => 1 / (pageView.scale || 1);
  const insidePage = (page, x, y) => x >= 0 && y >= 0 && x <= page.width && y <= page.height;
  const clampToPage = (page, p) => ({ x: Math.min(page.width, Math.max(0, p.x)), y: Math.min(page.height, Math.max(0, p.y)) });
  const inEditor = (e) => !!(e.target && e.target.closest && e.target.closest('.bla-text-editor, .bla-note-editor'));

  function claim(e) {
    e.preventDefault();
    const sel = window.getSelection();
    if (sel && sel.rangeCount) sel.removeAllRanges();
    focusViewer(ctx);
  }

  /** Adds one object as one undo step, selects it and leaves the tool unless it is sticky. */
  function commitObject(pageId, obj, label, { select = true } = {}) {
    const doc = activeDoc(ctx);
    if (!doc || doc.indexOfPage(pageId) < 0) return null;
    const stored = doc.transact(label, () => doc.addObject(pageId, { ...obj, meta: newMeta(ctx, obj.meta) }));
    if (select) ctx.selection.set([stored.id]);
    ctx.tools.finish();
    return stored;
  }

  // ================================================================== Tambah Teks
  let lastNewText = null; // { pageId, x, y } of the draft being typed (to restart it when its style changes)
  let draftArea = null; // textarea of the draft (its value is still readable after the editor closed)

  function textLineHeight() {
    const style = ctx.overlay.defaults.get('text');
    try {
      return ctx.textlayout.measure({ type: 'text', text: '', autoWidth: true, ...style, x: 0, y: 0, w: 0 }).h || 16;
    } catch {
      return (Number(style.fontSize) || 12) * 1.25;
    }
  }

  async function startTextAt(spot) {
    const doc = activeDoc(ctx);
    if (!doc || doc.indexOfPage(spot.pageId) < 0) return false;
    await ctx.textlayout.ensureFonts({ type: 'text', text: 'Ag', ...ctx.overlay.defaults.get('text') }).catch(() => {});
    const ok = await ctx.overlay.startNewText({ pageId: spot.pageId, x: spot.x, y: spot.y - textLineHeight() / 2, meta: newMeta(ctx) });
    if (ok) {
      lastNewText = spot;
      draftArea = document.querySelector('.bla-objects .bla-text-editor');
    }
    return ok;
  }

  let textPress = null;
  register({
    id: 'annot.text',
    title: 'Add Text',
    icon: 'type',
    cursor: 'text',
    onPointerDown(e, hit) {
      textPress = null;
      if (inEditor(e) || !hit.pageView) return;
      textPress = { wasEditing: ctx.overlay.editing, view: hit.pageView, x: hit.x, y: hit.y, objectId: hit.objectId };
      e.preventDefault();
    },
    async onPointerUp(e, hit) {
      const press = textPress;
      textPress = null;
      if (!press) return;
      const doc = activeDoc(ctx);
      if (!doc) return;
      if (press.wasEditing) {
        // the click ends what was being typed; a one-shot tool then stops (the commit handler below finishes it)
        if (ctx.overlay.editing) await ctx.overlay.endTextEdit(true);
        if (!defs.get('annot.text').sticky) return;
      }
      const target = press.objectId ? doc.findObject(press.objectId) : null;
      if (target && target.obj.type === 'text' && !target.obj.locked) {
        await ctx.overlay.beginTextEdit(target.obj.id);
        ctx.tools.finish();
        return;
      }
      const p = clampToPage(press.view.page, { x: press.x, y: press.y });
      await startTextAt({ pageId: press.view.pageId, x: p.x, y: p.y });
    },
    onDeactivate() {
      textPress = null;
    },
  });

  ctx.bus.on('overlay:textedit', (e) => {
    if (!e || e.editing) return;
    // a one-shot text tool is done once some text was really typed
    if (ctx.tools.active === 'annot.text' && e.id === null && draftArea && draftArea.value.trim() && !defs.get('annot.text').sticky) ctx.tools.finish();
  });

  /** Restarts the (still empty) draft so it picks up changed defaults. */
  function restartDraft() {
    const spot = lastNewText;
    return spot ? startTextAt(spot) : Promise.resolve(false);
  }

  // ================================================================== markup on selected text
  const MARKUP = {
    'annot.highlight': { kind: 'highlight', label: 'Highlight text', done: 'Text highlighted.' },
    'annot.underline': { kind: 'underline', label: 'Underline text', done: 'Text underlined.' },
    'annot.strike': { kind: 'strike', label: 'Strike through text', done: 'Text struck through.' },
    'annot.redactText': { redact: true, label: 'Mark text for redaction', done: 'Text marked for redaction.' },
  };

  /** Turns the current text selection into markup objects (one per page, one undo step). → number of objects */
  function applyMarkup(toolId) {
    const spec = MARKUP[toolId];
    const doc = activeDoc(ctx);
    if (!spec || !doc) return 0;
    const selected = ctx.viewer.getSelectedText();
    if (!selected.quadsByPage.size) return 0;
    const style = spec.redact ? {} : ctx.overlay.defaults.get(spec.kind);
    const snippet = String(selected.text || '').replace(/\s+/g, ' ').trim().slice(0, 160);
    const created = doc.transact(spec.label, () => {
      const out = [];
      for (const [pageId, quads] of selected.quadsByPage) {
        const clean = quads.filter((q) => q.w > 0.5 && q.h > 0.5).map((q) => ({ x: round2(q.x), y: round2(q.y), w: round2(q.w), h: round2(q.h) }));
        if (!clean.length || doc.indexOfPage(pageId) < 0) continue;
        const meta = newMeta(ctx, snippet ? { text: snippet } : null);
        out.push(doc.addObject(pageId, spec.redact
          ? { type: 'redact', quads: clean, ...unionRects(clean), meta }
          : { type: 'markup', kind: spec.kind, quads: clean, color: style.color, ...unionRects(clean), meta }));
      }
      return out;
    });
    const sel = window.getSelection();
    if (sel) sel.removeAllRanges();
    return created.length;
  }

  for (const id of [...MARKUP_TOOLS, 'annot.redactText']) {
    register({
      id,
      title: id === 'annot.highlight' ? 'Highlight Text' : id === 'annot.underline' ? 'Underline' : id === 'annot.redactText' ? 'Redact Text' : 'Strikethrough',
      icon: id === 'annot.highlight' ? 'highlighter' : id === 'annot.underline' ? 'underline' : id === 'annot.redactText' ? 'text-select' : 'strikethrough',
      cursor: 'text',
      textSelect: true,
      onPointerUp() {
        // the selection is final once the mouse-up has been processed
        setTimeout(() => {
          if (ctx.tools.active !== id) return;
          if (applyMarkup(id)) ctx.tools.finish();
        }, 0);
      },
    });
  }

  // ================================================================== rectangle-drag tools (area highlight, whiteout)
  function rectDragTool(def) {
    let drag = null;
    return {
      ...def,
      cursor: def.cursor || 'crosshair',
      onPointerDown(e, hit) {
        drag = null;
        if (!hit.pageView) return;
        claim(e);
        if (def.onPress && def.onPress(e, hit) === true) return;
        drag = { view: hit.pageView, start: clampToPage(hit.page, { x: hit.x, y: hit.y }), client: { x: e.clientX, y: e.clientY }, rect: null };
      },
      onPointerMove(e, hit) {
        if (!drag || !hit.dragging) {
          if (def.onHover) def.onHover(e, hit);
          return;
        }
        if (!drag.rect && Math.hypot(e.clientX - drag.client.x, e.clientY - drag.client.y) < CLICK_PX) return;
        drag.rect = rectFromPoints(drag.start, clampToPage(drag.view.page, { x: hit.x, y: hit.y }));
        showPreview(drag.view, def.make(drag.rect, drag.view));
      },
      async onPointerUp() {
        const state = drag;
        drag = null;
        clearPreview();
        if (!state || !state.rect) return;
        const min = 2;
        if (state.rect.w < min || state.rect.h < min) return;
        const rect = { x: round2(state.rect.x), y: round2(state.rect.y), w: round2(state.rect.w), h: round2(state.rect.h) };
        try {
          const obj = await def.finish(rect, state.view);
          if (obj) commitObject(state.view.pageId, obj, def.label);
        } catch (err) {
          ctx.ui.toast(ctx.util.errorMessage(err), { type: 'error' });
        }
      },
      onKeyDown(e) {
        if (e.key === 'Escape' && drag) {
          drag = null;
          clearPreview();
          return true;
        }
        return def.onKey ? def.onKey(e) : false;
      },
      onDeactivate() {
        drag = null;
        clearPreview();
        if (def.onLeave) def.onLeave();
      },
    };
  }

  register(
    rectDragTool({
      id: 'annot.highlightArea',
      title: 'Highlight Area',
      icon: 'square-dashed-mouse-pointer',
      label: 'Highlight area',
      make: (rect) => ({ type: 'markup', kind: 'highlight', quads: [rect], color: ctx.overlay.defaults.get('highlight').color, ...rect }),
      finish: (rect) => ({ type: 'markup', kind: 'highlight', quads: [rect], color: ctx.overlay.defaults.get('highlight').color, ...rect, meta: { area: true } }),
    })
  );

  // ---- redaction mark (box). Applied later by features/tools/redact.js (doc.applyRedactions).
  register(
    rectDragTool({
      id: 'annot.redact',
      title: 'Redact Area',
      icon: 'eye-off',
      label: 'Mark area for redaction',
      make: (rect) => ({ type: 'redact', quads: [rect], ...rect }),
      finish: (rect) => ({ type: 'redact', quads: [rect], ...rect, meta: { area: true } }),
    })
  );

  // ---- whiteout (with the "pick the page colour" pipette)
  let pipette = false;
  const whiteoutStyle = () => {
    const style = ctx.overlay.defaults.get('whiteout');
    return { fill: style.fill || '#ffffff', ...(style.opacity !== undefined && style.opacity < 1 ? { opacity: style.opacity } : {}) };
  };
  function setPipette(on) {
    pipette = !!on;
    const def = defs.get('annot.whiteout');
    if (def) {
      def.cursor = pipette ? 'copy' : 'crosshair';
      if (ctx.tools.active === 'annot.whiteout') ctx.tools.register(def); // re-applies the cursor
    }
    ctx.bus.emit('annot:pipette', { active: pipette });
  }

  register(
    rectDragTool({
      id: 'annot.whiteout',
      title: 'Whiteout',
      icon: 'rectangle-horizontal',
      label: 'Add whiteout',
      onPress(e, hit) {
        if (!pipette) return false;
        const doc = activeDoc(ctx);
        const page = hit.page;
        const p = clampToPage(page, { x: hit.x, y: hit.y });
        sampler
          .at(doc, page, p.x, p.y)
          .then((color) => {
            ctx.overlay.defaults.set('whiteout', { fill: color });
            setPipette(false);
            ctx.bus.emit('annot:defaults', { type: 'whiteout' });
            ctx.ui.toast(`Whiteout color picked from the page: ${color.toUpperCase()}`, { type: 'success', timeout: 2500 });
          })
          .catch((err) => {
            setPipette(false);
            ctx.ui.toast(`The page color could not be picked. ${ctx.util.errorMessage(err)}`, { type: 'error' });
          });
        return true;
      },
      onKey(e) {
        if (e.key === 'Escape' && pipette) {
          setPipette(false);
          return true;
        }
        return false;
      },
      onLeave() {
        if (pipette) setPipette(false);
      },
      make: (rect) => ({ type: 'whiteout', ...rect, ...whiteoutStyle() }),
      finish: (rect) => ({ type: 'whiteout', ...rect, ...whiteoutStyle() }),
    })
  );

  // ================================================================== Pena
  let stroke = null;
  const inkStyle = () => {
    const style = ctx.overlay.defaults.get('ink');
    return { color: style.color || '#1d4ed8', width: Number(style.width) || 2, ...(style.opacity !== undefined && style.opacity < 1 ? { opacity: style.opacity } : {}) };
  };

  function addStrokePoints(e) {
    const events = typeof e.getCoalescedEvents === 'function' ? e.getCoalescedEvents() : [];
    const list = events.length ? events : [e];
    const min = 0.6 * pxToPt(stroke.view);
    for (const ev of list) {
      const p = stroke.view.clientToPage(ev.clientX, ev.clientY);
      const last = stroke.points[stroke.points.length - 1];
      if (Math.hypot(p.x - last.x, p.y - last.y) >= min) stroke.points.push(p);
    }
  }

  register({
    id: 'annot.ink',
    title: 'Draw',
    icon: 'pen-line',
    cursor: 'crosshair',
    onPointerDown(e, hit) {
      stroke = null;
      if (!hit.pageView) return;
      claim(e);
      stroke = { view: hit.pageView, points: [{ x: hit.x, y: hit.y }], style: inkStyle() };
      showPreview(stroke.view, { type: 'ink', paths: [stroke.points], ...stroke.style });
    },
    onPointerMove(e, hit) {
      if (!stroke || !hit.dragging) return;
      addStrokePoints(e);
      showPreview(stroke.view, { type: 'ink', paths: [stroke.points], ...stroke.style });
    },
    onPointerUp() {
      const state = stroke;
      stroke = null;
      clearPreview();
      if (!state) return;
      const points = smoothStroke(state.points, 0.45 * pxToPt(state.view));
      const box = objectBox({ type: 'ink', paths: [points] });
      commitObject(state.view.pageId, { type: 'ink', paths: [points], ...state.style, ...box }, 'Draw', { select: false });
    },
    onKeyDown(e) {
      if (e.key === 'Escape' && stroke) {
        stroke = null;
        clearPreview();
        return true;
      }
      return false;
    },
    onDeactivate() {
      stroke = null;
      clearPreview();
    },
  });

  // ================================================================== Penghapus
  let erase = null;

  function eraseAt(view, x, y) {
    if (!view || !view.page) return;
    const tolerance = ERASER_PX * pxToPt(view);
    for (const obj of view.page.objects) {
      if (!ERASABLE.has(obj.type) || obj.locked || erase.ids.has(obj.id)) continue;
      if (!hitTestObject(obj, x, y, tolerance)) continue;
      erase.ids.add(obj.id);
      const node = view.objectsEl ? view.objectsEl.querySelector(`[data-object-id="${CSS.escape(obj.id)}"]`) : null;
      if (node) {
        node.classList.add('annot-erasing');
        erase.nodes.push(node);
      }
    }
  }

  function eraseAlong(e, hit) {
    const view = hit.overPageView;
    const from = erase.last;
    erase.last = { x: e.clientX, y: e.clientY };
    if (!view) return;
    const steps = Math.max(1, Math.ceil(Math.hypot(e.clientX - from.x, e.clientY - from.y) / 4));
    for (let i = 1; i <= steps; i++) {
      const p = view.clientToPage(from.x + ((e.clientX - from.x) * i) / steps, from.y + ((e.clientY - from.y) * i) / steps);
      eraseAt(view, p.x, p.y);
    }
  }

  function cancelErase() {
    if (!erase) return;
    for (const node of erase.nodes) node.classList.remove('annot-erasing');
    erase = null;
  }

  register({
    id: 'annot.eraser',
    title: 'Eraser',
    icon: 'eraser',
    cursor: ERASER_CURSOR,
    onPointerDown(e, hit) {
      cancelErase();
      if (!hit.pageView) return;
      claim(e);
      erase = { ids: new Set(), nodes: [], last: { x: e.clientX, y: e.clientY } };
      eraseAt(hit.pageView, hit.x, hit.y);
    },
    onPointerMove(e, hit) {
      if (!erase || !hit.dragging) return;
      eraseAlong(e, hit);
    },
    onPointerUp() {
      const state = erase;
      erase = null;
      if (!state) return;
      const doc = activeDoc(ctx);
      const ids = [...state.ids].filter((id) => doc && doc.findObject(id));
      if (!doc || !ids.length) {
        for (const node of state.nodes) node.classList.remove('annot-erasing');
        return;
      }
      doc.transact('Erase', () => doc.removeObjects(ids));
      ctx.tools.finish();
    },
    onKeyDown(e) {
      if (e.key === 'Escape' && erase) {
        cancelErase();
        return true;
      }
      return false;
    },
    onDeactivate: cancelErase,
  });

  // ================================================================== Bentuk
  const SHAPES = {
    'annot.rect': { shape: 'rect', title: 'Rectangle', icon: 'square', label: 'Draw rectangle' },
    'annot.ellipse': { shape: 'ellipse', title: 'Ellipse', icon: 'circle', label: 'Draw ellipse' },
    'annot.line': { shape: 'line', title: 'Line', icon: 'minus', label: 'Draw line' },
    'annot.arrow': { shape: 'arrow', title: 'Arrow', icon: 'move-up-right', label: 'Draw arrow' },
  };

  function shapeStyle(shape) {
    const style = ctx.overlay.defaults.get('shape');
    const strokeWidth = Number(style.strokeWidth) > 0 ? Number(style.strokeWidth) : 1.5;
    const out = { stroke: style.stroke || '#dc2626', strokeWidth };
    const dashStyle = style.dashStyle === 'dashed' || style.dashStyle === 'dotted' ? style.dashStyle : null;
    if (dashStyle) {
      out.dash = dashFor(dashStyle, strokeWidth);
      out.dashStyle = dashStyle;
    }
    if (shape === 'rect' || shape === 'ellipse') out.fill = style.fill || null;
    if (style.opacity !== undefined && style.opacity < 1) out.opacity = style.opacity;
    return out;
  }

  function buildShape(shape, a, b, constrain) {
    const style = shapeStyle(shape);
    if (shape === 'line' || shape === 'arrow') {
      let end = b;
      if (constrain) {
        const len = Math.hypot(b.x - a.x, b.y - a.y);
        const step = (Math.round(angleOf(a, b) / 45) * 45 * Math.PI) / 180;
        end = { x: a.x + Math.cos(step) * len, y: a.y + Math.sin(step) * len };
      }
      const x1 = round2(a.x);
      const y1 = round2(a.y);
      const x2 = round2(end.x);
      const y2 = round2(end.y);
      return { type: 'shape', shape, ...style, x1, y1, x2, y2, x: Math.min(x1, x2), y: Math.min(y1, y2), w: Math.abs(x2 - x1), h: Math.abs(y2 - y1) };
    }
    let dx = b.x - a.x;
    let dy = b.y - a.y;
    if (constrain) {
      const side = Math.max(Math.abs(dx), Math.abs(dy));
      dx = Math.sign(dx || 1) * side;
      dy = Math.sign(dy || 1) * side;
    }
    const rect = rectFromPoints(a, { x: a.x + dx, y: a.y + dy });
    return { type: 'shape', shape, ...style, x: round2(rect.x), y: round2(rect.y), w: round2(rect.w), h: round2(rect.h) };
  }

  /** A shape of a sensible size centred on a plain click. */
  function defaultShape(shape, view, client) {
    const at = (dx, dy) => view.clientToPage(client.x + dx * view.scale, client.y + dy * view.scale);
    if (shape === 'line' || shape === 'arrow') return buildShape(shape, at(-50, 0), at(50, 0), false);
    return buildShape(shape, at(-60, -40), at(60, 40), false);
  }

  for (const [id, spec] of Object.entries(SHAPES)) {
    let draw = null;
    register({
      id,
      title: spec.title,
      icon: spec.icon,
      cursor: 'crosshair',
      onPointerDown(e, hit) {
        draw = null;
        if (!hit.pageView) return;
        claim(e);
        draw = { view: hit.pageView, start: { x: hit.x, y: hit.y }, client: { x: e.clientX, y: e.clientY }, obj: null };
      },
      onPointerMove(e, hit) {
        if (!draw || !hit.dragging) return;
        if (!draw.obj && Math.hypot(e.clientX - draw.client.x, e.clientY - draw.client.y) < CLICK_PX) return;
        draw.obj = buildShape(spec.shape, draw.start, { x: hit.x, y: hit.y }, e.shiftKey);
        showPreview(draw.view, draw.obj);
      },
      onPointerUp() {
        const state = draw;
        draw = null;
        clearPreview();
        if (!state) return;
        let obj = state.obj;
        const tiny = !obj || (spec.shape === 'line' || spec.shape === 'arrow' ? Math.hypot(obj.x2 - obj.x1, obj.y2 - obj.y1) < 3 : obj.w < 3 || obj.h < 3);
        if (tiny) obj = defaultShape(spec.shape, state.view, state.client);
        ctx.settings.set('annotate.lastShape', id);
        commitObject(state.view.pageId, obj, spec.label);
      },
      onKeyDown(e) {
        if (e.key === 'Escape' && draw) {
          draw = null;
          clearPreview();
          return true;
        }
        return false;
      },
      onDeactivate() {
        draw = null;
        clearPreview();
      },
    });
  }

  // ================================================================== Catatan Tempel
  // Adding a note and typing its first text is one user action → merged into ONE undo step.
  let freshNote = null; // { doc, id, pageId, changes }

  register({
    id: 'annot.note',
    title: 'Sticky Note',
    icon: 'sticky-note',
    cursor: 'copy',
    onPointerDown(e, hit) {
      if (!hit.pageView || inEditor(e)) return;
      claim(e);
    },
    onPointerUp(e, hit) {
      const view = hit.overPageView;
      const doc = activeDoc(ctx);
      if (!view || !doc || inEditor(e)) return;
      const p = view.clientToPage(e.clientX, e.clientY);
      const page = view.page;
      const size = NOTE_SIZE;
      const x = Math.min(Math.max(0, page.width - size), Math.max(0, p.x - size / 2));
      const y = Math.min(Math.max(0, page.height - size), Math.max(0, p.y - size / 2));
      const color = ctx.overlay.defaults.get('note').color || '#ffd54a';
      const stored = commitObject(page.id, { type: 'note', text: '', color, x: round2(x), y: round2(y), w: size, h: size }, 'Add note');
      if (!stored) return;
      freshNote = { doc, id: stored.id, pageId: page.id };
      ctx.overlay.editNote(stored.id);
    },
  });

  ctx.bus.on('doc:changed', (e) => {
    const fresh = freshNote;
    if (!fresh || !e || e.doc !== fresh.doc) return;
    // whatever changes the document next ends the chance to merge; only the note's first edit is merged
    freshNote = null;
    if (e.origin !== 'do' || e.label !== 'Edit note' || e.kind !== 'objects') return;
    const found = fresh.doc.findObject(fresh.id);
    if (!found || fresh.doc.undoLabel !== 'Edit note') return;
    const final = JSON.parse(JSON.stringify(found.obj));
    const doc = fresh.doc;
    // replace the two steps (add, edit) by one
    doc.undo();
    doc.undo();
    doc.transact('Add note', () => doc.addObject(fresh.pageId, final));
    if (doc === activeDoc(ctx)) ctx.selection.set([final.id]);
  });

  // ================================================================== Edit Teks (ganti dengan menimpa)
  const lineCache = new Map(); // `${docId}:${pageId}` → Promise<lines>
  let hoverLine = null;
  let replaceJob = null; // the line being typed over right now
  const pendingReplace = []; // typing finished, waiting for the object layer to add the new text

  ctx.bus.on('doc:changed', (e) => {
    if (e && e.kind === 'pages') lineCache.clear();
  });
  ctx.bus.on('doc:closed', () => lineCache.clear());

  const normFont = (s) => String(s || '').replace(/^[A-Z]{6}\+/, '').toLowerCase().replace(/[^a-z0-9]/g, '');

  /** Groups the text runs of a page into visual lines: [{ x, y, w, h, text, fontSize, baseline, fontName, fontFamily, angle }] */
  function linesOf(doc, page) {
    const key = `${doc.id}:${page.id}`;
    let promise = lineCache.get(key);
    if (!promise) {
      promise = ctx.viewer.textItemsAt(page.id, doc).then((items) => {
        const runs = items.filter((it) => it.str && it.str.trim() && it.w > 0 && it.h > 0);
        runs.sort((a, b) => a.y + a.h / 2 - (b.y + b.h / 2) || a.x - b.x);
        const lines = [];
        for (const it of runs) {
          const cy = it.y + it.h / 2;
          let line = null;
          for (let i = lines.length - 1; i >= 0 && i >= lines.length - 8; i--) {
            const c = lines[i];
            const size = Math.max(c.fontSize, it.fontSize);
            if (c.angle !== it.angle || Math.abs(c.cy - cy) > size * 0.35) continue;
            // horizontal distance between the run and the line so far (negative = they overlap)
            const gap = Math.max(it.x - (c.x + c.w), c.x - (it.x + it.w));
            if (gap > size * 1.6) continue;
            line = c;
            break;
          }
          if (!line) {
            lines.push({ x: it.x, y: it.y, w: it.w, h: it.h, cy, fontSize: it.fontSize, fontName: it.fontName, fontFamily: it.fontFamily, angle: it.angle, runs: [it] });
            continue;
          }
          line.runs.push(it);
          const right = Math.max(line.x + line.w, it.x + it.w);
          const bottom = Math.max(line.y + line.h, it.y + it.h);
          line.x = Math.min(line.x, it.x);
          line.y = Math.min(line.y, it.y);
          line.w = right - line.x;
          line.h = bottom - line.y;
        }
        for (const line of lines) {
          line.runs.sort((a, b) => a.x - b.x);
          let text = '';
          let prev = null;
          const sizes = new Map();
          for (const run of line.runs) {
            if (prev) {
              const gap = run.x - (prev.x + prev.w);
              if (gap > run.fontSize * 0.18 && !/\s$/.test(text) && !/^\s/.test(run.str)) text += ' ';
            }
            text += run.str;
            prev = run;
            const k = Math.round(run.fontSize * 10) / 10;
            sizes.set(k, (sizes.get(k) || 0) + run.str.length);
          }
          line.text = text.replace(/\s+/g, ' ').trim();
          // the dominant run decides size and font
          let best = line.runs[0];
          let bestCount = -1;
          for (const run of line.runs) {
            const n = sizes.get(Math.round(run.fontSize * 10) / 10);
            if (n > bestCount) {
              best = run;
              bestCount = n;
            }
          }
          line.fontSize = best.fontSize;
          line.fontName = best.fontName;
          line.fontFamily = best.fontFamily;
          line.baseline = best.y + best.h * 0.78; // textItemsAt puts 22 % of the run's height below the baseline
        }
        return lines;
      });
      promise.catch(() => lineCache.delete(key));
      lineCache.set(key, promise);
    }
    return promise;
  }

  const lineAt = (lines, x, y, tolerance) => lines.find((l) => x >= l.x - tolerance && x <= l.x + l.w + tolerance && y >= l.y - tolerance && y <= l.y + l.h + tolerance) || null;

  /** Closest font family + weight / slant for a text run of the source PDF. */
  async function fontOfLine(doc, page, line) {
    // pdf.js font object: embedded fonts carry `name` (BaseFont, e.g. "ABCDEF+Calibri-Bold"); fonts that are not
    // embedded (the 14 standard ones, system fonts) only carry `loadedName` (CSS family) + bold / black / italic flags.
    let name = '';
    let flags = { bold: false, italic: false, fallback: '' };
    try {
      const pdfPage = await doc.pdfPageOf(page);
      if (pdfPage && pdfPage.commonObjs && pdfPage.commonObjs.has(line.fontName)) {
        const font = pdfPage.commonObjs.get(line.fontName) || {};
        const sys = (font.systemFontInfo && font.systemFontInfo.style) || {};
        name = String(font.name || (/^g_/.test(font.loadedName || '') ? '' : font.loadedName) || '');
        flags = {
          bold: !!font.bold || !!font.black || /bold|[6-9]00/.test(String(sys.weight || '')),
          italic: !!font.italic || /italic|oblique/.test(String(sys.style || '')),
          fallback: String(font.fallbackName || ''),
        };
      }
    } catch {
      name = '';
    }
    const plain = normFont(name);
    const generic = String(flags.fallback || line.fontFamily || '').toLowerCase();
    const bold = flags.bold || /bold|black|heavy|semibold|demi/i.test(name);
    const italic = flags.italic || /italic|oblique/i.test(name);
    let family = 'Helvetica';
    if (/courier|mono|consol/.test(plain) || generic.includes('mono')) family = 'Courier';
    else if (/times|georgia|garamond|roman|serif|minion|cambria|palatino|book/.test(plain) && !/sans/.test(plain)) family = 'Times';
    else if (generic === 'serif') family = 'Times';
    if (plain && !/^(helvetica|arial|times|courier)/.test(plain)) {
      // an installed font of the same name is closer than any of the three standard families
      try {
        const families = await ctx.textlayout.families();
        const base = plain.replace(/(bold|italic|oblique|regular|medium|light|black|heavy|semibold|demi|mt|ps)+$/g, '');
        const match = families.find((f) => !f.standard && normFont(f.family) === base);
        if (match) family = match.family;
      } catch {
        /* keep the standard family */
      }
    }
    return { fontFamily: family, bold, italic };
  }

  async function startReplace(view, line) {
    const doc = activeDoc(ctx);
    const page = view.page;
    if (!doc) return;
    if (Math.abs(line.angle) > 1) {
      ctx.ui.toast('Rotated or vertical text cannot be edited in place yet. Cover it with Whiteout, then add new text.', { type: 'info', timeout: 6000 });
      return;
    }
    const pad = Math.max(0.8, line.fontSize * 0.08);
    const coverRect = { x: round2(line.x - pad), y: round2(line.y - pad), w: round2(line.w + 2 * pad), h: round2(line.h + 2 * pad) };
    let bg = '#ffffff';
    let color = '#000000';
    let font = { fontFamily: 'Helvetica', bold: false, italic: false };
    try {
      [bg, font] = await Promise.all([sampler.background(doc, page, coverRect), fontOfLine(doc, page, line)]);
      color = (await sampler.ink(doc, page, { x: line.x, y: line.y, w: line.w, h: line.h }, bg)) || '#000000';
    } catch (err) {
      console.warn('[annotate] gaya teks asli tidak dapat diperkirakan:', err);
    }
    if (doc !== activeDoc(ctx) || doc.indexOfPage(page.id) < 0) return;
    const layer = ctx.overlay.layerOf(view);
    if (!layer) return;
    const style = { fontFamily: font.fontFamily, fontSize: round2(line.fontSize), color, bold: font.bold, italic: font.italic, align: 'left', lineHeight: 1.2, autoWidth: true, rotation: 0 };
    await ctx.textlayout.ensureFonts({ type: 'text', text: line.text, ...style }).catch(() => {});
    let firstBaseline = line.fontSize;
    try {
      const layout = ctx.textlayout.layout({ type: 'text', text: line.text, ...style, x: 0, y: 0, w: 0 });
      if (layout.lines.length) firstBaseline = layout.lines[0].y;
    } catch {
      /* keep the estimate */
    }
    if (ctx.overlay.editing) await ctx.overlay.endTextEdit(true);
    // while typing, a temporary cover hides the original line (the real cover is added with the new text)
    const cover = el('div.annot-line-cover', {
      style: { left: `${(coverRect.x / page.width) * 100}%`, top: `${(coverRect.y / page.height) * 100}%`, width: `${(coverRect.w / page.width) * 100}%`, height: `${(coverRect.h / page.height) * 100}%`, background: bg },
    });
    layer.html.prepend(cover);
    const job = { doc, pageId: page.id, coverRect, bg, original: line.text, cover, area: null };
    replaceJob = job;
    const ok = await ctx.overlay.startNewText({ pageId: page.id, x: round2(line.x), y: round2(line.baseline - firstBaseline), text: line.text, ...style, meta: newMeta(ctx, { replaces: line.text.slice(0, 160) }) });
    if (!ok) {
      releaseJob(job);
      if (replaceJob === job) replaceJob = null;
      return;
    }
    job.area = document.querySelector('.bla-objects .bla-text-editor');
    if (job.area) {
      job.area.select();
      // Leaving the editor without having changed anything must not touch the document: the draft is discarded
      // (capture phase, i.e. just before the object layer would commit it) — no text is added and no cover either.
      const veto = () => {
        if (replaceJob !== job || job.area.value.replace(/\r\n?/g, '\n') !== job.original) return;
        job.cancelled = true;
        ctx.overlay.endTextEdit(false);
      };
      job.onKey = (e) => {
        if (e.target === job.area && (e.key === 'Escape' || (e.key === 'Enter' && (e.ctrlKey || e.metaKey)))) veto();
      };
      job.onBlur = (e) => {
        if (e.target === job.area && document.hasFocus()) veto();
      };
      job.onDown = (e) => {
        const scroller = ctx.viewer.scrollElement;
        if (e.target !== job.area && scroller && scroller.contains(e.target)) veto();
      };
      job.host = layer.html;
      layer.html.addEventListener('keydown', job.onKey, true);
      layer.html.addEventListener('blur', job.onBlur, true);
      document.addEventListener('pointerdown', job.onDown, true);
    }
    ctx.tools.finish();
  }

  function releaseJob(job) {
    job.cover.remove();
    if (job.host) {
      job.host.removeEventListener('keydown', job.onKey, true);
      job.host.removeEventListener('blur', job.onBlur, true);
      document.removeEventListener('pointerdown', job.onDown, true);
      job.host = null;
    }
  }

  function addCover(job) {
    return job.doc.addObject(job.pageId, { type: 'whiteout', ...job.coverRect, fill: job.bg, meta: newMeta(ctx, { cover: true }) });
  }

  ctx.bus.on('overlay:textedit', (e) => {
    const job = replaceJob;
    if (!job || !e || e.editing || e.id !== null) return;
    replaceJob = null;
    releaseJob(job);
    const text = job.area ? job.area.value.replace(/\r\n?/g, '\n') : job.original;
    if (job.cancelled || job.doc.disposed || job.doc.indexOfPage(job.pageId) < 0) return;
    if (!text.trim()) {
      // everything deleted: the line is simply covered
      const cover = job.doc.transact('Remove page text', () => addCover(job));
      if (job.doc === activeDoc(ctx)) ctx.selection.set([cover.id]);
      return;
    }
    // the object layer now adds the typed text ("Tambah teks"); the handler below folds the cover into that step
    job.text = text;
    job.expires = Date.now() + 10000;
    pendingReplace.push(job);
  });

  ctx.bus.on('doc:changed', (e) => {
    if (!pendingReplace.length || !e || e.origin !== 'do' || e.label !== 'Add text' || e.kind !== 'objects') return;
    const now = Date.now();
    for (let i = pendingReplace.length - 1; i >= 0; i--) if (pendingReplace[i].expires < now || pendingReplace[i].doc.disposed) pendingReplace.splice(i, 1);
    const index = pendingReplace.findIndex((job) => {
      if (job.doc !== e.doc) return false;
      const page = job.doc.pageById(job.pageId);
      const top = page ? page.objects[page.objects.length - 1] : null;
      return !!top && top.type === 'text' && top.text === job.text;
    });
    if (index < 0) return;
    const [job] = pendingReplace.splice(index, 1);
    const doc = job.doc;
    const page = doc.pageById(job.pageId);
    const text = JSON.parse(JSON.stringify(page.objects[page.objects.length - 1]));
    // one undo step for the whole replacement: cover first (below), then the new text with the same id
    doc.undo();
    doc.transact('Replace text', () => {
      addCover(job);
      doc.addObject(job.pageId, text);
    });
  });

  let hoverToken = 0;
  register({
    id: 'annot.editText',
    title: 'Edit Text',
    icon: 'text-cursor-input',
    cursor: 'text',
    onPointerDown(e, hit) {
      if (inEditor(e) || !hit.pageView) return;
      e.preventDefault();
    },
    onPointerMove(e, hit) {
      if (hit.dragging) return;
      const view = hit.pageView;
      const doc = activeDoc(ctx);
      const token = ++hoverToken;
      if (!view || !doc || !view.page.sourceId || inEditor(e)) {
        hoverLine = null;
        clearPreview();
        return;
      }
      const { x, y } = hit;
      linesOf(doc, view.page)
        .then((lines) => {
          if (token !== hoverToken || ctx.tools.active !== 'annot.editText') return;
          const line = lineAt(lines, x, y, 1.5);
          if (line === hoverLine) return;
          hoverLine = line;
          if (line) showPreviewRect(view, { x: line.x - 1.5, y: line.y - 1.5, w: line.w + 3, h: line.h + 3 }, 'annot-line-hover');
          else clearPreview();
        })
        .catch(() => {});
    },
    async onPointerUp(e, hit) {
      const view = hit.overPageView;
      const doc = activeDoc(ctx);
      if (!view || !doc || inEditor(e)) return;
      const p = view.clientToPage(e.clientX, e.clientY);
      // an existing text object under the pointer is edited directly
      const objectId = ctx.overlay.hitTest(view, p.x, p.y);
      const found = objectId ? doc.findObject(objectId) : null;
      if (found && found.obj.type === 'text' && !found.obj.locked) {
        clearPreview();
        await ctx.overlay.beginTextEdit(objectId);
        ctx.tools.finish();
        return;
      }
      if (!view.page.sourceId) {
        ctx.ui.toast('This page has no editable text. Use “Add Text” to write.', { type: 'info' });
        return;
      }
      try {
        const lines = await linesOf(doc, view.page);
        const line = lineAt(lines, p.x, p.y, 2.5);
        if (!line) {
          if (!lines.length) ctx.ui.toast('This page has no text layer (e.g. a scan). Cover it with Whiteout, then use “Add Text”.', { type: 'info', timeout: 7000 });
          return;
        }
        hoverLine = null;
        clearPreview();
        await startReplace(view, line);
      } catch (err) {
        ctx.ui.toast(`The text could not be edited. ${ctx.util.errorMessage(err)}`, { type: 'error' });
      }
    },
    onDeactivate() {
      hoverLine = null;
      hoverToken += 1;
      clearPreview();
    },
  });

  ctx.bus.on('doc:activated', () => {
    clearPreview();
    if (replaceJob) releaseJob(replaceJob);
    replaceJob = null;
    freshNote = null;
    lastNewText = null;
  });

  return {
    isSticky: (id) => (defs.has(id) ? !!defs.get(id).sticky : false),
    setSticky,
    has: (id) => defs.has(id),
    ids: () => [...defs.keys()],
    applyMarkup,
    restartDraft,
    setPipette,
    get pipette() {
      return pipette;
    },
    get draftSpot() {
      return lastNewText;
    },
    linesOf,
  };
}
