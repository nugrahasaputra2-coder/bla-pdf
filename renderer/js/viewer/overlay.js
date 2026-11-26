// ctx.overlay — the object layer (ARCHITECTURE.md §4.6, real API in §8 "F3").
//
// For every mounted PageView it keeps an <svg viewBox="0 0 page.width page.height"> inside `pageView.objectsEl`
// (page space → zoom, user rotation and crop follow by themselves) and renders `page.objects` from their display
// list (core/objects.js). It owns everything the user does to existing objects with the Pilih tool:
//
//   click = select · Shift/Ctrl+click = add/remove · drag on empty area = marquee (only when the drag does not
//   start on text, or with Alt) · drag = move (also to another page) · handles = resize / rotate / line ends ·
//   Del = delete · Ctrl+C/X/V = clipboard (objects, or an image copied elsewhere) · Ctrl+D = duplicate ·
//   Ctrl+A = all objects of the current page · arrows = nudge 1 pt (Shift 10) · double click / Enter = edit text
//   in place · right click = object menu (order, lock, …).
//
// Every interaction is ONE undo step: while dragging only a preview is drawn, the model is changed once on release.
//
// API for features:
//   overlay.placeObject(obj, { pageId?, center?, select?, upright? }) → stored object (centred in the visible part of the page)
//   overlay.startPlacement({ obj | makeObj, preview?, sticky? }) → Promise<stored object | null>   ("click to place")
//   overlay.beginTextEdit(objId) → Promise<bool> · overlay.startNewText({ pageId, x, y, …style }) · overlay.endTextEdit(commit?)
//   overlay.editNote(objId) · overlay.hitTest(pageView, x, y) → objectId | null
//   overlay.renderObjectsToCanvas(ctx2d, page, scale, { doc? }) → Promise   (the painter of viewer.renderPageToCanvas)
//   overlay.defaults.get(type) / .set(type, patch)      last used style per object type (persisted)
//   overlay.copy() / cut() / paste() / duplicate() / deleteSelection() / selectAll() / nudge(dx, dy)
//   overlay.bringToFront() / sendToBack() / toggleLock() · overlay.editing · overlay.refresh()

import { el, clamp, nextFrame } from '../core/util.js';
import { isTextInput } from '../core/commands.js';
import { isDocModel } from '../core/docmodel.js';
import {
  rotate, applyToPoint, rotatePoint, rectFromPoints, rectsIntersect, unionRects, angleOf, normalizeAngle, toRectFrame,
  pageToVisualMatrix, invert,
} from '../core/geometry.js';
import {
  objectBox, objectBounds, objectCenter, capabilities, translatePatch, resizePatch, endpointsPatch, cloneObject, hitTestObject,
  lineEnds, MIN_OBJECT_SIZE, NOTE_SIZE,
} from '../core/objects.js';
import { TEXT_DEFAULTS } from '../core/textlayout.js';
import { svgEl, buildObjectNode, paintObjects } from './objrender.js';

const CLIP_MIME = 'application/x-bla-pdf-objects';
const MOVE_THRESHOLD = 3; // CSS px before a press becomes a drag
const PASTE_OFFSET = 12; // pt
const HANDLE_PX = 9;
const ROTATE_ARM_PX = 24;
const HIT_TOLERANCE_PX = 5;

const HANDLES = {
  nw: [0, 0], n: [0.5, 0], ne: [1, 0], e: [1, 0.5], se: [1, 1], s: [0.5, 1], sw: [0, 1], w: [0, 0.5],
};
const HANDLE_ANGLE = { e: 0, se: 45, s: 90, sw: 135, w: 180, nw: 225, n: 270, ne: 315 };
const RESIZE_CURSORS = ['ew-resize', 'nwse-resize', 'ns-resize', 'nesw-resize'];

const DEFAULT_STYLES = {
  text: { fontFamily: TEXT_DEFAULTS.fontFamily, fontSize: 12, color: '#111111', bold: false, italic: false, align: 'left', lineHeight: TEXT_DEFAULTS.lineHeight },
  ink: { color: '#1d4ed8', width: 2 },
  shape: { stroke: '#dc2626', strokeWidth: 1.5, fill: null },
  highlight: { color: '#ffe14d' },
  underline: { color: '#16a34a' },
  strike: { color: '#dc2626' },
  note: { color: '#ffd54a' },
  whiteout: { fill: '#ffffff' },
};

export function createOverlay(ctx) {
  const { bus, util } = ctx;
  const layers = new Map(); // PageView → layer
  const preview = new Map(); // object id → working copy shown instead of the stored object (null = hidden)
  const bitmaps = new WeakMap(); // asset → Promise<ImageBitmap>
  const clips = new Map(); // clip id → { assets: Map<assetId, { bytes, mime }>, counts: Map<pageId, n> }
  let lastClip = null; // payload of the latest copy (for overlay.paste())
  let drag = null;
  let editor = null; // in-place text editor state
  let noteUi = null; // { kind: 'bubble' | 'editor', el, id }
  let placement = null;
  let ghost = null; // { pageView, objects } preview of objects that are not (yet) on that page
  let styles = null;

  const viewer = () => ctx.viewer;
  const activeDoc = () => {
    const doc = viewer().doc;
    return isDocModel(doc) && !doc.disposed ? doc : null;
  };
  const env = () => ({
    textlayout: ctx.textlayout,
    assetUrl(id) {
      const doc = activeDoc();
      const asset = doc ? doc.assets.get(id) : null;
      return asset ? asset.url : null;
    },
  });

  // ================================================================== layers
  function createLayer(pageView) {
    if (!pageView.objectsEl) return null;
    const gObjects = svgEl('g', { class: 'bla-ov-objects' });
    const gGhost = svgEl('g', { class: 'bla-ov-ghost' });
    const gSel = svgEl('g', { class: 'bla-ov-sel' });
    const svg = svgEl('svg', { class: 'bla-ov', width: '100%', height: '100%', preserveAspectRatio: 'none' }, gObjects, gGhost, gSel);
    const html = el('div.bla-ov-html');
    pageView.objectsEl.replaceChildren(svg, html);
    const layer = { pageView, svg, gObjects, gGhost, gSel, html, nodes: new Map() };
    layers.set(pageView, layer);
    syncLayer(layer);
    return layer;
  }

  function dropLayer(pageView) {
    const layer = layers.get(pageView);
    if (!layer) return;
    if (editor && editor.layer === layer) endTextEdit(true);
    layers.delete(pageView);
  }

  /** Objects of a page as they should be shown right now (drag previews applied). */
  function shownObjects(page) {
    if (!preview.size) return page.objects;
    const out = [];
    for (const obj of page.objects) {
      if (!preview.has(obj.id)) out.push(obj);
      else if (preview.get(obj.id)) out.push(preview.get(obj.id));
    }
    return out;
  }

  const shownObject = (obj) => (preview.has(obj.id) ? preview.get(obj.id) : obj);

  /** Brings the SVG of a layer in line with the model. Nodes of unchanged objects are reused. */
  function syncLayer(layer) {
    const page = layer.pageView.page;
    layer.svg.setAttribute('viewBox', `0 0 ${page.width} ${page.height}`);
    const objects = shownObjects(page);
    const renderEnv = env();
    const alive = new Set();
    let previous = null;
    for (const obj of objects) {
      alive.add(obj.id);
      let entry = layer.nodes.get(obj.id);
      if (!entry || entry.obj !== obj) {
        const node = buildObjectNode(obj, renderEnv);
        if (entry) entry.node.replaceWith(node);
        entry = { obj, node };
        layer.nodes.set(obj.id, entry);
      }
      const node = entry.node;
      node.classList.toggle('is-editing', !!editor && editor.id === obj.id);
      const expected = previous ? previous.nextSibling : layer.gObjects.firstChild;
      if (node !== expected) layer.gObjects.insertBefore(node, expected);
      previous = node;
    }
    for (const [id, entry] of layer.nodes) {
      if (alive.has(id)) continue;
      entry.node.remove();
      layer.nodes.delete(id);
    }
    renderGhost(layer);
    renderSelection(layer);
  }

  function syncAll() {
    for (const layer of layers.values()) syncLayer(layer);
  }

  function syncPages(pageIds) {
    if (!pageIds) return syncAll();
    const ids = new Set(pageIds);
    for (const layer of layers.values()) if (ids.has(layer.pageView.pageId)) syncLayer(layer);
  }

  function renderGhost(layer) {
    if (!ghost || ghost.pageView !== layer.pageView) {
      if (layer.gGhost.childElementCount) layer.gGhost.replaceChildren();
      return;
    }
    const renderEnv = env();
    layer.gGhost.replaceChildren(...ghost.objects.map((obj) => buildObjectNode({ ...obj, id: obj.id || 'ghost' }, renderEnv)));
    // the ghost must never catch the pointer
    for (const node of layer.gGhost.querySelectorAll('[data-object-id]')) node.removeAttribute('data-object-id');
  }

  function setGhost(next) {
    const before = ghost ? ghost.pageView : null;
    ghost = next;
    for (const pv of new Set([before, next ? next.pageView : null])) {
      const layer = pv ? layers.get(pv) : null;
      if (layer) renderGhost(layer);
    }
  }

  // ================================================================== selection chrome
  const pxOf = (pageView) => 1 / (pageView.scale || 1); // page units per CSS px

  function resizeCursor(handle, obj, page) {
    const angle = (((HANDLE_ANGLE[handle] + (Number(obj.rotation) || 0) + (page.rotation || 0)) % 180) + 180) % 180;
    return RESIZE_CURSORS[Math.round(angle / 45) % 4];
  }

  function handlesFor(obj) {
    const caps = capabilities(obj);
    switch (caps.resize) {
      case 'box':
        return ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];
      case 'corners':
        return ['nw', 'ne', 'se', 'sw'];
      case 'text':
        return ['nw', 'ne', 'se', 'sw', 'e', 'w'];
      default:
        return [];
    }
  }

  function renderSelection(layer) {
    const g = layer.gSel;
    const doc = activeDoc();
    const ids = doc ? ctx.selection.get() : [];
    const page = layer.pageView.page;
    const selected = [];
    if (ids.length) {
      const wanted = new Set(ids);
      for (const obj of shownObjects(page)) if (wanted.has(obj.id)) selected.push(obj);
    }
    const nodes = [];
    const px = pxOf(layer.pageView);
    const single = ids.length === 1 && selected.length === 1 && !(editor && editor.id === selected[0].id);
    const busy = !!drag && drag.started && drag.kind === 'move';
    for (const obj of selected) {
      if (editor && editor.id === obj.id) continue;
      const box = objectBox(obj);
      const rotation = Number(obj.rotation) || 0;
      const cx = box.x + box.w / 2;
      const cy = box.y + box.h / 2;
      const caps = capabilities(obj);
      const group = svgEl('g', { class: `bla-sel-item${caps.locked ? ' is-locked' : ''}`, transform: rotation ? `rotate(${rotation} ${cx} ${cy})` : null });
      const pad = obj.type === 'shape' || obj.type === 'ink' ? Math.max(1, (Number(obj.strokeWidth || obj.width) || 1) / 2) + 1.5 * px : 1.5 * px;
      const isLine = caps.resize === 'ends';
      if (!isLine) {
        group.append(svgEl('rect', { class: 'bla-sel-box', x: box.x - pad, y: box.y - pad, width: box.w + 2 * pad, height: box.h + 2 * pad }));
      }
      if (single && !busy) {
        const half = (HANDLE_PX * px) / 2;
        if (isLine) {
          const { a, b } = lineEnds(obj);
          const ends = { p1: a, p2: b };
          for (const [name, p] of Object.entries(ends)) {
            group.append(svgEl('circle', { class: 'bla-handle', dataset: { handle: name, target: obj.id }, cx: p.x, cy: p.y, r: half * 1.1, style: { cursor: 'crosshair' } }));
          }
        } else {
          if (caps.rotate) {
            const arm = ROTATE_ARM_PX * px;
            group.append(svgEl('line', { class: 'bla-sel-arm', x1: cx, y1: box.y - pad, x2: cx, y2: box.y - pad - arm }));
            group.append(svgEl('circle', { class: 'bla-handle bla-handle-rotate', dataset: { handle: 'rotate', target: obj.id }, cx, cy: box.y - pad - arm, r: half * 1.15 }));
          }
          for (const name of handlesFor(obj)) {
            const [u, v] = HANDLES[name];
            const hx = box.x - pad + u * (box.w + 2 * pad);
            const hy = box.y - pad + v * (box.h + 2 * pad);
            group.append(
              svgEl('rect', {
                class: 'bla-handle',
                dataset: { handle: name, target: obj.id },
                x: hx - half,
                y: hy - half,
                width: 2 * half,
                height: 2 * half,
                rx: half * 0.3,
                style: { cursor: resizeCursor(name, obj, page) },
              })
            );
          }
        }
      }
      nodes.push(group);
    }
    if (drag && drag.kind === 'marquee' && drag.pageView === layer.pageView && drag.rect) {
      const r = drag.rect;
      nodes.push(svgEl('rect', { class: 'bla-marquee', x: r.x, y: r.y, width: r.w, height: r.h }));
    }
    g.replaceChildren(...nodes);
  }

  function renderAllSelections() {
    for (const layer of layers.values()) renderSelection(layer);
  }

  // ================================================================== helpers
  const currentPage = () => {
    const doc = activeDoc();
    return doc ? doc.pages[clamp(viewer().currentPageIndex, 0, doc.pages.length - 1)] || null : null;
  };

  function selectedEntries() {
    const doc = activeDoc();
    if (!doc) return [];
    return ctx.selection.get().map((id) => doc.findObject(id)).filter(Boolean);
  }

  function focusViewer() {
    const scroller = viewer().scrollElement;
    if (document.activeElement !== scroller) scroller.focus({ preventScroll: true });
  }

  function clearTextSelection() {
    const sel = window.getSelection();
    if (sel && sel.rangeCount) sel.removeAllRanges();
  }

  /** Marks the press as ours: no text selection, keyboard focus in the viewer. */
  function claim(e) {
    e.preventDefault();
    viewer().scrollElement.classList.add('is-object-drag');
    clearTextSelection();
    focusViewer();
  }

  function release() {
    viewer().scrollElement.classList.remove('is-object-drag');
  }

  /** Screen delta (CSS px) → page-space delta of a page view (handles the user rotation). */
  function clientDeltaToPage(pageView, dxClient, dyClient) {
    const a = pageView.clientToPage(0, 0);
    const b = pageView.clientToPage(dxClient, dyClient);
    return { x: b.x - a.x, y: b.y - a.y };
  }

  /** A delta given in displayed (screen-oriented) points → page-space delta of a page the user may have rotated. */
  function visualDeltaToPage(page, dx, dy) {
    const m = invert(pageToVisualMatrix({ rotation: page.rotation || 0, width: page.width, height: page.height }));
    return { x: m[0] * dx + m[2] * dy, y: m[1] * dx + m[3] * dy };
  }

  /** New box of size (w, h) whose top-left corner stays where the rotated top-left of `box` is. */
  function keepTopLeft(box, rotation, w, h) {
    if (!rotation) return { x: box.x, y: box.y, w, h };
    const tl = rotatePoint(box.x, box.y, rotation, box.x + box.w / 2, box.y + box.h / 2);
    const m = rotate(rotation, 0, 0);
    const half = applyToPoint(m, w / 2, h / 2);
    const cx = tl.x + half.x;
    const cy = tl.y + half.y;
    return { x: cx - w / 2, y: cy - h / 2, w, h };
  }

  /** Rotation that makes an object look upright on a page the user has rotated. */
  const uprightRotation = (page) => normalizeAngle(-(page.rotation || 0));

  /** Geometry patch that moves an object from one page view to another so that it stays put on screen. */
  function transferPatch(obj, fromView, toView) {
    const c = objectCenter(obj);
    const client = fromView.pageToClient(c.x, c.y);
    const c2 = toView.clientToPage(client.x, client.y);
    const patch = translatePatch(obj, c2.x - c.x, c2.y - c.y);
    const turn = normalizeAngle((fromView.page.rotation || 0) - (toView.page.rotation || 0));
    if (turn) {
      const moved = { ...obj, ...patch };
      const pivot = objectCenter(moved);
      const spin = (p) => rotatePoint(p.x, p.y, turn, pivot.x, pivot.y);
      if (obj.type === 'ink' && Array.isArray(moved.paths)) {
        patch.paths = moved.paths.map((path) => path.map(spin));
        Object.assign(patch, objectBox({ ...moved, paths: patch.paths }));
      } else if (obj.type === 'shape' && (obj.shape === 'line' || obj.shape === 'arrow')) {
        const ends = lineEnds(moved);
        Object.assign(patch, endpointsPatch(spin(ends.a), spin(ends.b)));
      } else if (obj.type === 'markup' && Array.isArray(moved.quads)) {
        // axis-aligned quads cannot be turned by 90° steps other than by swapping their sides
        patch.quads = moved.quads.map((q) => {
          const a = spin({ x: q.x, y: q.y });
          const b = spin({ x: q.x + q.w, y: q.y + q.h });
          return rectFromPoints(a, b);
        });
        Object.assign(patch, unionRects(patch.quads));
      } else if (obj.type !== 'note') {
        patch.rotation = normalizeAngle((Number(obj.rotation) || 0) + turn);
      }
    }
    return patch;
  }

  function hitTest(pageView, x, y) {
    if (!pageView || !pageView.page) return null;
    const tolerance = HIT_TOLERANCE_PX * pxOf(pageView);
    const objects = pageView.page.objects;
    for (let i = objects.length - 1; i >= 0; i--) {
      if (hitTestObject(objects[i], x, y, tolerance)) return objects[i].id;
    }
    return null;
  }

  // ================================================================== defaults (last used style per type)
  function loadStyles() {
    if (!styles) {
      const saved = ctx.settings.get('overlay.defaults', null);
      styles = {};
      for (const [type, base] of Object.entries(DEFAULT_STYLES)) styles[type] = { ...base, ...((saved && saved[type]) || {}) };
    }
    return styles;
  }

  const defaults = {
    /** Style of new objects of `type` ('text' | 'ink' | 'shape' | 'highlight' | 'underline' | 'strike' | 'note' | 'whiteout'). */
    get(type) {
      return { ...(loadStyles()[type] || {}) };
    },
    /** Remembers style values for the next object of that type. */
    set(type, patch) {
      const all = loadStyles();
      all[type] = { ...(all[type] || {}), ...(patch || {}) };
      ctx.settings.set('overlay.defaults', all);
      return { ...all[type] };
    },
    reset() {
      styles = null;
      ctx.settings.set('overlay.defaults', null);
    },
  };

  // ================================================================== pointer: select / move / resize / rotate
  function movableSelection() {
    return selectedEntries().filter((f) => capabilities(f.obj).move);
  }

  function startMove(e, hit) {
    const items = movableSelection().map((f) => ({ id: f.obj.id, obj: f.obj, pageId: f.page.id }));
    drag = {
      kind: 'move',
      started: false,
      startClient: { x: e.clientX, y: e.clientY },
      startView: hit.pageView,
      items,
      clickedId: hit.objectId,
      wasSelected: true,
      target: null,
      patches: new Map(),
    };
  }

  function updateMove(e, hit) {
    let dx = e.clientX - drag.startClient.x;
    let dy = e.clientY - drag.startClient.y;
    if (!drag.started) {
      if (Math.hypot(dx, dy) < MOVE_THRESHOLD || !drag.items.length) return;
      drag.started = true;
      hideNoteBubble();
    }
    if (e.shiftKey) {
      if (Math.abs(dx) > Math.abs(dy)) dy = 0;
      else dx = 0;
    }
    const pages = new Set();
    drag.patches.clear();
    for (const item of drag.items) {
      const view = viewer().getPageView(item.pageId);
      if (!view) continue;
      const d = clientDeltaToPage(view, dx, dy);
      const patch = translatePatch(item.obj, d.x, d.y);
      drag.patches.set(item.id, patch);
      preview.set(item.id, { ...item.obj, ...patch });
      pages.add(item.pageId);
    }
    // dropping on another page moves the objects of the start page there
    const over = hit.overPageView;
    const target = over && over !== drag.startView && over.page ? over : null;
    drag.target = target;
    if (target) {
      const moving = drag.items.filter((item) => item.pageId === drag.startView.pageId);
      setGhost({ pageView: target, objects: moving.map((item) => ({ ...preview.get(item.id), ...transferPatch(preview.get(item.id), drag.startView, target), opacity: 0.6 })) });
    } else if (ghost) {
      setGhost(null);
    }
    syncPages([...pages]);
  }

  function finishMove(e) {
    const state = drag;
    drag = null;
    if (!state.started) {
      if (state.modifier) {
        if (state.toggleOff) ctx.selection.toggle(state.toggleOff);
      } else if (state.clickedId && ctx.selection.size > 1) {
        // plain click on an object of a multi-selection → that object alone
        ctx.selection.set([state.clickedId]);
      }
      renderAllSelections();
      return;
    }
    const doc = activeDoc();
    const target = state.target;
    const patches = state.patches;
    const transfers = [];
    if (doc) {
      for (const item of state.items) {
        const patch = patches.get(item.id);
        if (!patch) continue;
        if (target && item.pageId === state.startView.pageId) {
          const moved = { ...item.obj, ...patch };
          patches.set(item.id, { ...patch, ...transferPatch(moved, state.startView, target) });
          transfers.push(item.id);
        }
      }
    }
    preview.clear();
    setGhost(null);
    if (doc && patches.size) {
      doc.transact('Move object', () => {
        for (const [id, patch] of patches) doc.updateObject(id, patch);
        if (transfers.length) doc.moveObjectsToPage(transfers, target.pageId);
      });
    }
    syncAll();
  }

  function startHandle(e, hit, handle, id) {
    const doc = activeDoc();
    const found = doc ? doc.findObject(id) : null;
    if (!found) return false;
    const view = viewer().getPageView(found.page.id);
    if (!view) return false;
    const box = objectBox(found.obj);
    const rotation = Number(found.obj.rotation) || 0;
    const kind = handle === 'rotate' ? 'rotate' : handle === 'p1' || handle === 'p2' ? 'ends' : 'resize';
    // where the handle was grabbed relative to the point it controls (handles sit slightly outside the box)
    const p0 = view.clientToPage(e.clientX, e.clientY);
    const local0 = toRectFrame(box, rotation, p0.x, p0.y);
    let anchor = local0;
    if (kind === 'resize' && HANDLES[handle]) anchor = { x: box.x + HANDLES[handle][0] * box.w, y: box.y + HANDLES[handle][1] * box.h };
    else if (kind === 'ends') anchor = lineEnds(found.obj)[handle === 'p1' ? 'a' : 'b'];
    drag = {
      kind,
      started: false,
      handle,
      id,
      obj: found.obj,
      view,
      box,
      rotation,
      grab: { x: local0.x - anchor.x, y: local0.y - anchor.y },
      startClient: { x: e.clientX, y: e.clientY },
      patch: null,
    };
    return true;
  }

  /** Pointer position in the un-rotated frame of the dragged object, corrected by the grab offset. */
  function handlePoint(state, p) {
    const local = toRectFrame(state.box, state.rotation, p.x, p.y);
    return { x: local.x - state.grab.x, y: local.y - state.grab.y };
  }

  /** Box after dragging `handle` to the local (un-rotated) point p. keepRatio → uniform scale. */
  function resizedBox(box, handle, p, keepRatio) {
    let left = box.x;
    let top = box.y;
    let right = box.x + box.w;
    let bottom = box.y + box.h;
    const min = Math.min(MIN_OBJECT_SIZE, box.w || MIN_OBJECT_SIZE, box.h || MIN_OBJECT_SIZE);
    if (handle.includes('w')) left = Math.min(p.x, right - min);
    if (handle.includes('e')) right = Math.max(p.x, left + min);
    if (handle.includes('n')) top = Math.min(p.y, bottom - min);
    if (handle.includes('s')) bottom = Math.max(p.y, top + min);
    let w = right - left;
    let h = bottom - top;
    if (keepRatio && box.w > 0 && box.h > 0) {
      const corner = handle.length === 2;
      let s;
      if (corner) s = Math.max(w / box.w, h / box.h);
      else s = handle === 'e' || handle === 'w' ? w / box.w : h / box.h;
      s = Math.max(s, min / Math.min(box.w, box.h));
      w = box.w * s;
      h = box.h * s;
      if (corner) {
        left = handle.includes('w') ? box.x + box.w - w : box.x;
        top = handle.includes('n') ? box.y + box.h - h : box.y;
      } else if (handle === 'e' || handle === 'w') {
        left = handle === 'w' ? box.x + box.w - w : box.x;
        top = box.y + box.h / 2 - h / 2;
      } else {
        top = handle === 'n' ? box.y + box.h - h : box.y;
        left = box.x + box.w / 2 - w / 2;
      }
    }
    return { x: left, y: top, w, h };
  }

  /** A box computed in the un-rotated frame of the ORIGINAL box → the box that looks the same after rotation. */
  function settleBox(local, original, rotation) {
    if (!rotation) return local;
    const c0 = { x: original.x + original.w / 2, y: original.y + original.h / 2 };
    const c = rotatePoint(local.x + local.w / 2, local.y + local.h / 2, rotation, c0.x, c0.y);
    return { x: c.x - local.w / 2, y: c.y - local.h / 2, w: local.w, h: local.h };
  }

  function updateHandle(e, hit) {
    const state = drag;
    if (!state.started) {
      if (Math.hypot(e.clientX - state.startClient.x, e.clientY - state.startClient.y) < 1) return;
      state.started = true;
    }
    const obj = state.obj;
    const p = state.view.clientToPage(e.clientX, e.clientY);
    let patch = null;
    if (state.kind === 'rotate') {
      const c = { x: state.box.x + state.box.w / 2, y: state.box.y + state.box.h / 2 };
      let angle = normalizeAngle(angleOf(c, p) + 90);
      if (e.shiftKey) angle = normalizeAngle(Math.round(angle / 15) * 15);
      else {
        const near = Math.round(angle / 90) * 90;
        if (Math.abs(angle - near) < 3) angle = normalizeAngle(near);
      }
      patch = { rotation: Math.round(angle * 100) / 100 };
    } else if (state.kind === 'ends') {
      const local = handlePoint(state, p);
      let { a, b } = lineEnds(obj);
      const moving = state.handle === 'p1' ? a : b;
      const fixed = state.handle === 'p1' ? b : a;
      moving.x = local.x;
      moving.y = local.y;
      if (e.shiftKey) {
        const len = Math.hypot(moving.x - fixed.x, moving.y - fixed.y);
        const step = (Math.round(angleOf(fixed, moving) / 45) * 45 * Math.PI) / 180;
        moving.x = fixed.x + Math.cos(step) * len;
        moving.y = fixed.y + Math.sin(step) * len;
      }
      if (state.rotation) {
        // bake the rotation into the end points so the pivot never jumps
        const c = { x: state.box.x + state.box.w / 2, y: state.box.y + state.box.h / 2 };
        a = rotatePoint(a.x, a.y, state.rotation, c.x, c.y);
        b = rotatePoint(b.x, b.y, state.rotation, c.x, c.y);
      }
      patch = { ...endpointsPatch(a, b), rotation: 0 };
    } else {
      const caps = capabilities(obj);
      const local = handlePoint(state, p);
      const corner = state.handle.length === 2;
      if (obj.type === 'text') {
        if (corner) {
          const next = resizedBox(state.box, state.handle, local, true);
          const s = next.w / state.box.w;
          const scaled = { ...obj, fontSize: Math.max(2, Math.round((Number(obj.fontSize) || TEXT_DEFAULTS.fontSize) * s * 100) / 100), w: next.w };
          if (obj.padding) scaled.padding = obj.padding * s;
          const size = ctx.textlayout.measure({ ...scaled, x: 0, y: 0 });
          const anchored = { x: state.handle.includes('w') ? state.box.x + state.box.w - size.w : state.box.x, y: state.handle.includes('n') ? state.box.y + state.box.h - size.h : state.box.y, w: size.w, h: size.h };
          const final = settleBox(anchored, state.box, state.rotation);
          patch = { fontSize: scaled.fontSize, x: final.x, y: final.y, w: final.w, h: final.h };
          if (obj.padding) patch.padding = scaled.padding;
        } else {
          const next = resizedBox(state.box, state.handle, local, false);
          const wrapped = { ...obj, autoWidth: false, w: Math.max(next.w, (Number(obj.fontSize) || TEXT_DEFAULTS.fontSize) * 1.2) };
          const size = ctx.textlayout.measure({ ...wrapped, x: 0, y: 0 });
          const anchored = { x: state.handle === 'w' ? state.box.x + state.box.w - wrapped.w : state.box.x, y: state.box.y, w: wrapped.w, h: size.h };
          const final = settleBox(anchored, state.box, state.rotation);
          patch = { autoWidth: false, x: final.x, y: final.y, w: final.w, h: final.h };
        }
      } else {
        const keepRatio = caps.keepRatio ? !e.shiftKey : e.shiftKey;
        const next = settleBox(resizedBox(state.box, state.handle, local, keepRatio), state.box, state.rotation);
        patch = resizePatch(obj, next);
      }
    }
    state.patch = patch;
    preview.set(state.id, { ...obj, ...patch });
    const layer = layers.get(state.view);
    if (layer) syncLayer(layer);
  }

  function finishHandle() {
    const state = drag;
    drag = null;
    preview.clear();
    const doc = activeDoc();
    if (doc && state.started && state.patch) {
      const label = state.kind === 'rotate' ? 'Rotate object' : 'Resize object';
      doc.transact(label, () => doc.updateObject(state.id, state.patch));
    }
    syncAll();
  }

  function startMarquee(e, hit) {
    drag = {
      kind: 'marquee',
      started: false,
      pageView: hit.pageView,
      start: { x: hit.x, y: hit.y },
      startClient: { x: e.clientX, y: e.clientY },
      additive: e.shiftKey || e.ctrlKey || e.metaKey,
      base: ctx.selection.get(),
      rect: null,
    };
  }

  function updateMarquee(e, hit) {
    const state = drag;
    if (!state.started) {
      if (Math.hypot(e.clientX - state.startClient.x, e.clientY - state.startClient.y) < MOVE_THRESHOLD) return;
      state.started = true;
    }
    state.rect = rectFromPoints(state.start, { x: hit.x, y: hit.y });
    const ids = state.pageView.page.objects.filter((obj) => rectsIntersect(objectBounds(obj), state.rect)).map((obj) => obj.id);
    ctx.selection.set(state.additive ? [...state.base, ...ids] : ids);
    const layer = layers.get(state.pageView);
    if (layer) renderSelection(layer);
  }

  function finishMarquee() {
    const state = drag;
    drag = null;
    if (!state.started && !state.additive) ctx.selection.clear();
    const layer = layers.get(state.pageView);
    if (layer) renderSelection(layer);
  }

  const handler = {
    onPointerDown(e, hit) {
      const target = e.target;
      if (editor) {
        if (editor.el.contains(target)) return true;
        endTextEdit(true);
      }
      if (noteUi && noteUi.kind === 'editor') {
        if (noteUi.el.contains(target)) return true;
        closeNoteEditor(true);
      }
      hideNoteBubble();
      const doc = activeDoc();
      if (!doc || !hit.pageView) return false;

      const handleEl = target && target.closest ? target.closest('[data-handle]') : null;
      if (handleEl && startHandle(e, hit, handleEl.dataset.handle, handleEl.dataset.target)) {
        claim(e);
        return true;
      }

      if (hit.objectId) {
        const found = doc.findObject(hit.objectId);
        if (!found) return false;
        claim(e);
        if (e.shiftKey || e.ctrlKey || e.metaKey) {
          // add to the selection now; an object that was already selected is removed on release — unless the
          // press turns into a drag (Shift then constrains the move to one axis)
          const already = ctx.selection.has(hit.objectId);
          if (!already) ctx.selection.add(hit.objectId);
          startMove(e, hit);
          drag.toggleOff = already ? hit.objectId : null;
          drag.modifier = true;
          return true;
        }
        if (!ctx.selection.has(hit.objectId)) ctx.selection.set([hit.objectId]);
        startMove(e, hit);
        return true;
      }

      // empty area: a marquee, unless the press starts on text (then it is an ordinary text selection)
      const onText = !!(target && target.closest && target.closest('.textLayer span, .textLayer br, .annotationLayer section'));
      if (e.altKey || (!onText && hit.page.objects.length > 0)) {
        claim(e);
        startMarquee(e, hit);
        return true;
      }
      return false;
    },

    onPointerMove(e, hit) {
      if (!hit.dragging) {
        hover(e, hit);
        return;
      }
      if (!drag) return;
      if (drag.kind === 'move') updateMove(e, hit);
      else if (drag.kind === 'marquee') updateMarquee(e, hit);
      else updateHandle(e, hit);
    },

    onPointerUp(e) {
      release();
      if (!drag) return;
      if (drag.kind === 'move') finishMove(e);
      else if (drag.kind === 'marquee') finishMarquee();
      else finishHandle();
    },

    onKeyDown(e) {
      const doc = activeDoc();
      if (!doc || editor || ctx.ui.currentView !== 'viewer') return false;
      const mod = e.ctrlKey || e.metaKey;
      if (e.altKey) return false;
      if (!mod) {
        if (e.key === 'Delete' || e.key === 'Backspace') return ctx.selection.size > 0 ? (deleteSelection(), true) : false;
        if (e.key.startsWith('Arrow') && ctx.selection.size > 0) {
          const step = e.shiftKey ? 10 : 1;
          const dx = e.key === 'ArrowLeft' ? -step : e.key === 'ArrowRight' ? step : 0;
          const dy = e.key === 'ArrowUp' ? -step : e.key === 'ArrowDown' ? step : 0;
          nudge(dx, dy);
          return true;
        }
        if (e.key === 'Enter' && ctx.selection.size === 1) {
          const found = doc.findObject(ctx.selection.get()[0]);
          const edit = found ? capabilities(found.obj).edit : null;
          if (edit === 'text') {
            beginTextEdit(found.obj.id);
            return true;
          }
          if (edit === 'note') {
            editNote(found.obj.id);
            return true;
          }
        }
        return false;
      }
      if (!e.shiftKey && (e.key === 'a' || e.key === 'A')) {
        const page = currentPage();
        if (!page || !page.objects.length) return false;
        selectAll();
        return true;
      }
      return false;
    },
  };

  function cancelDrag() {
    if (!drag) return;
    drag = null;
    preview.clear();
    setGhost(null);
    release();
    syncAll();
  }

  // ================================================================== actions
  function deleteSelection(label = 'Delete object') {
    const doc = activeDoc();
    if (!doc) return 0;
    const ids = selectedEntries().filter((f) => !f.obj.locked).map((f) => f.obj.id);
    if (!ids.length) {
      if (ctx.selection.size) ctx.ui.toast('Locked objects cannot be deleted. Unlock it first.', { type: 'info' });
      return 0;
    }
    doc.transact(label, () => doc.removeObjects(ids));
    return ids.length;
  }

  /** Moves the selection by (dx, dy) screen-wise points (right / down positive), whatever the page rotation. */
  function nudge(dx, dy) {
    const doc = activeDoc();
    const entries = movableSelection();
    if (!doc || !entries.length || (!dx && !dy)) return;
    doc.transact('Nudge object', () => {
      for (const { obj, page } of entries) {
        const d = visualDeltaToPage(page, dx, dy);
        doc.updateObject(obj.id, translatePatch(obj, d.x, d.y));
      }
    });
  }

  function selectAll() {
    const page = currentPage();
    if (!page) return;
    ctx.selection.set(page.objects.map((o) => o.id));
    clearTextSelection();
  }

  function reorder(toFront) {
    const doc = activeDoc();
    const entries = selectedEntries();
    if (!doc || !entries.length) return;
    doc.transact(toFront ? 'Bring to front' : 'Send to back', () => {
      // keep the relative order of the selected objects
      const sorted = [...entries].sort((a, b) => a.index - b.index);
      if (toFront) for (const { obj } of sorted) doc.reorderObject(obj.id, Number.MAX_SAFE_INTEGER);
      else for (const { obj } of sorted.reverse()) doc.reorderObject(obj.id, 0);
    });
  }

  function toggleLock() {
    const doc = activeDoc();
    const entries = selectedEntries();
    if (!doc || !entries.length) return;
    const lock = !entries.every((f) => f.obj.locked);
    doc.transact(lock ? 'Lock object' : 'Unlock object', () => {
      for (const { obj } of entries) doc.updateObject(obj.id, { locked: lock });
    });
  }

  // ------------------------------------------------------------------ clipboard
  function buildClip() {
    const doc = activeDoc();
    const entries = selectedEntries();
    if (!doc || !entries.length) return null;
    entries.sort((a, b) => doc.indexOfPage(a.page.id) - doc.indexOfPage(b.page.id) || a.index - b.index);
    const id = util.uid('clip');
    const assets = new Map();
    for (const { obj } of entries) {
      if (obj.type !== 'image' || !obj.assetId) continue;
      const asset = doc.assets.get(obj.assetId);
      if (asset) assets.set(obj.assetId, { bytes: asset.bytes, mime: asset.mime });
    }
    clips.set(id, { assets, counts: new Map() });
    while (clips.size > 4) clips.delete(clips.keys().next().value);
    const data = { clip: id, docId: doc.id, pageId: entries[0].page.id, objects: entries.map((f) => cloneObject(f.obj)) };
    const text = entries.filter((f) => f.obj.type === 'text' || f.obj.type === 'note').map((f) => f.obj.text || '').join('\n');
    return { data, text: text || `[${entries.length} BLA PDF object(s)]` };
  }

  function copy() {
    lastClip = buildClip();
    return !!lastClip;
  }

  function cut() {
    if (!copy()) return false;
    deleteSelection('Cut object');
    return true;
  }

  async function importAssets(doc, data) {
    const store = clips.get(data.clip);
    const map = new Map();
    const imported = (doc.viewState.assetImports = doc.viewState.assetImports || new Map());
    for (const obj of data.objects) {
      if (obj.type !== 'image' || !obj.assetId || map.has(obj.assetId)) continue;
      if (data.docId === doc.id && doc.assets.has(obj.assetId)) {
        map.set(obj.assetId, obj.assetId);
        continue;
      }
      const key = `${data.docId}:${obj.assetId}`;
      if (imported.has(key) && doc.assets.has(imported.get(key))) {
        map.set(obj.assetId, imported.get(key));
        continue;
      }
      const source = store ? store.assets.get(obj.assetId) : null;
      if (!source) continue;
      const asset = await doc.addAsset(source.bytes, source.mime);
      imported.set(key, asset.id);
      map.set(obj.assetId, asset.id);
    }
    return map;
  }

  /** Pastes a clip payload onto the page being viewed; the copies become the selection. */
  async function pasteData(data) {
    const doc = activeDoc();
    const page = currentPage();
    if (!doc || !page || !data || !Array.isArray(data.objects) || !data.objects.length) return [];
    const assetMap = await importAssets(doc, data);
    if (doc.disposed || doc.indexOfPage(page.id) < 0) return [];
    const store = clips.get(data.clip) || { counts: new Map() };
    const samePage = data.docId === doc.id && data.pageId === page.id;
    const count = (store.counts.get(page.id) || 0) + 1;
    store.counts.set(page.id, count);
    const step = (samePage ? count : count - 1) * PASTE_OFFSET;
    const objects = data.objects.filter((o) => o.type !== 'image' || assetMap.has(o.assetId)).map((o) => (o.type === 'image' ? { ...o, assetId: assetMap.get(o.assetId) } : { ...o }));
    if (!objects.length) return [];
    // keep the copies on the page
    const bounds = unionRects(objects.map(objectBounds));
    let dx = step;
    let dy = step;
    if (bounds.x + dx + bounds.w > page.width) dx = page.width - bounds.w - bounds.x;
    if (bounds.y + dy + bounds.h > page.height) dy = page.height - bounds.h - bounds.y;
    if (bounds.x + dx < 0) dx = -bounds.x;
    if (bounds.y + dy < 0) dy = -bounds.y;
    const created = doc.transact('Paste object', () => objects.map((o) => doc.addObject(page.id, { ...o, ...translatePatch(o, dx, dy), locked: false })));
    ctx.selection.set(created.map((o) => o.id));
    clearTextSelection();
    if (created.length) viewer().scrollToObject(created[0].id);
    return created;
  }

  function paste() {
    return lastClip ? pasteData(lastClip.data) : Promise.resolve([]);
  }

  function duplicate() {
    const doc = activeDoc();
    const entries = selectedEntries();
    if (!doc || !entries.length) return [];
    const created = doc.transact('Duplicate object', () =>
      entries.map(({ obj, page }) => {
        const d = visualDeltaToPage(page, PASTE_OFFSET, PASTE_OFFSET);
        const copyObj = cloneObject(obj);
        return doc.addObject(page.id, { ...copyObj, ...translatePatch(copyObj, d.x, d.y), locked: false });
      })
    );
    ctx.selection.set(created.map((o) => o.id));
    return created;
  }

  /** An image file / blob (clipboard, drop) becomes an image object in the middle of the visible page. */
  async function pasteImageBlob(blob) {
    const doc = activeDoc();
    if (!doc || !blob) return null;
    let bytes = new Uint8Array(await blob.arrayBuffer());
    let mime = blob.type === 'image/jpeg' ? 'image/jpeg' : 'image/png';
    if (blob.type !== 'image/png' && blob.type !== 'image/jpeg') {
      const bitmap = await createImageBitmap(blob);
      const canvas = document.createElement('canvas');
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      canvas.getContext('2d').drawImage(bitmap, 0, 0);
      bitmap.close();
      bytes = await util.canvasToBytes(canvas, 'image/png');
      mime = 'image/png';
    }
    const asset = await doc.addAsset(bytes, mime);
    const page = currentPage();
    if (!page) return null;
    const vis = page.rotation === 90 || page.rotation === 270 ? { w: page.height, h: page.width } : { w: page.width, h: page.height };
    let w = asset.width * 0.75; // 96 dpi → pt
    let h = asset.height * 0.75;
    const s = Math.min(1, (vis.w * 0.7) / w, (vis.h * 0.7) / h);
    w *= s;
    h *= s;
    return placeObject({ type: 'image', kind: 'image', assetId: asset.id, x: 0, y: 0, w, h }, { pageId: page.id });
  }

  function clipboardActive() {
    if (ctx.ui.currentView !== 'viewer' || !activeDoc() || editor) return false;
    if (document.querySelector('dialog[open]')) return false;
    const focus = document.activeElement;
    if (isTextInput(focus)) return false;
    return !focus || focus === document.body || viewer().element.contains(focus);
  }

  function onCopy(e) {
    if (!clipboardActive() || !ctx.selection.size || !e.clipboardData) return;
    const clip = buildClip();
    if (!clip) return;
    lastClip = clip;
    e.clipboardData.setData('text/plain', clip.text);
    e.clipboardData.setData(CLIP_MIME, JSON.stringify(clip.data));
    e.preventDefault();
    if (e.type === 'cut') deleteSelection('Cut object');
  }

  function onPaste(e) {
    if (!clipboardActive() || !e.clipboardData) return;
    const raw = e.clipboardData.getData(CLIP_MIME);
    if (raw) {
      e.preventDefault();
      let data = null;
      try {
        data = JSON.parse(raw);
      } catch {
        data = null;
      }
      pasteData(data).catch((err) => ctx.ui.toast(util.errorMessage(err), { type: 'error' }));
      return;
    }
    const file = [...(e.clipboardData.files || [])].find((f) => /^image\//.test(f.type));
    if (file) {
      e.preventDefault();
      pasteImageBlob(file).catch((err) => ctx.ui.toast(`The image could not be pasted. ${util.errorMessage(err)}`, { type: 'error' }));
    }
  }

  // ================================================================== placing objects
  function visibleCenter(pageView) {
    const page = pageView.el.getBoundingClientRect();
    const view = viewer().scrollElement.getBoundingClientRect();
    const left = Math.max(page.left, view.left);
    const right = Math.min(page.right, view.right);
    const top = Math.max(page.top, view.top);
    const bottom = Math.min(page.bottom, view.bottom);
    if (right - left < 8 || bottom - top < 8) return { x: pageView.page.width / 2, y: pageView.page.height / 2 };
    return pageView.clientToPage((left + right) / 2, (top + bottom) / 2);
  }

  /** The object moved so that its box is centred on `center`, kept inside the page where it fits. */
  function centredOn(obj, center, page) {
    const box = objectBox(obj);
    let dx = center.x - (box.x + box.w / 2);
    let dy = center.y - (box.y + box.h / 2);
    const bounds = objectBounds({ ...obj, ...translatePatch(obj, dx, dy) });
    if (bounds.w <= page.width) dx += clamp(0, -bounds.x, page.width - bounds.w - bounds.x);
    if (bounds.h <= page.height) dy += clamp(0, -bounds.y, page.height - bounds.h - bounds.y);
    return { ...obj, ...translatePatch(obj, dx, dy) };
  }

  function withUpright(obj, page, upright) {
    if (upright === false || obj.rotation !== undefined || !page.rotation) return obj;
    return capabilities(obj).rotate ? { ...obj, rotation: uprightRotation(page) } : obj;
  }

  /**
   * Adds an object in the middle of the visible part of a page (default: the page being viewed) and selects it.
   * `center` (page space) overrides the position. On a page the user rotated the object is turned upright.
   */
  function placeObject(obj, opts = {}) {
    const doc = activeDoc();
    if (!doc) throw new Error('No document is being shown.');
    const page = (opts.pageId && doc.pageById(opts.pageId)) || currentPage();
    if (!page) throw new Error('Destination page not found.');
    const pageView = viewer().getPageView(page.id);
    const center = opts.center || (pageView ? visibleCenter(pageView) : { x: page.width / 2, y: page.height / 2 });
    const stored = doc.addObject(page.id, centredOn(withUpright(obj, page, opts.upright), center, page));
    if (opts.select !== false) {
      ctx.selection.set([stored.id]);
      clearTextSelection();
    }
    return stored;
  }

  /**
   * "Click to place": the object follows the pointer as a preview; a click drops it there (and selects it).
   *   obj       template object (needs w / h); or
   *   makeObj   ({ page, pageView, x, y }) → object | Promise<object>   called at the click
   *   preview   object shown while moving when only makeObj is given
   *   sticky    keep placing after every click (default false)
   * Resolves with the stored object, or null when the user cancels (Esc / another tool).
   */
  function startPlacement(spec = {}) {
    if (placement) finishPlacement(null);
    if (!activeDoc()) return Promise.resolve(null);
    return new Promise((resolve) => {
      placement = { spec, template: spec.obj || spec.preview || null, resolve, placed: null };
      ctx.tools.activate('overlay.place');
    });
  }

  function finishPlacement(result) {
    const state = placement;
    if (!state) return;
    placement = null;
    setGhost(null);
    state.resolve(result);
  }

  const placeTool = {
    id: 'overlay.place',
    title: 'Place Object',
    icon: 'mouse-pointer-click',
    cursor: 'copy',
    onPointerDown(e) {
      e.preventDefault();
    },
    onPointerMove(e, hit) {
      if (!placement || !placement.template) return;
      const view = hit.overPageView;
      if (!view) {
        if (ghost) setGhost(null);
        return;
      }
      const p = view.clientToPage(e.clientX, e.clientY);
      setGhost({ pageView: view, objects: [{ ...centredOn(withUpright(placement.template, view.page, placement.spec.upright), p, view.page), opacity: 0.6 }] });
    },
    async onPointerUp(e, hit) {
      const state = placement;
      const view = hit.overPageView;
      const doc = activeDoc();
      if (!state || !view || !doc) return;
      const p = view.clientToPage(e.clientX, e.clientY);
      try {
        const made = state.spec.makeObj ? await state.spec.makeObj({ page: view.page, pageView: view, x: p.x, y: p.y }) : state.template;
        if (!made || placement !== state) return;
        const stored = doc.addObject(view.page.id, centredOn(withUpright(made, view.page, state.spec.upright), p, view.page));
        ctx.selection.set([stored.id]);
        focusViewer();
        if (state.spec.sticky) {
          state.placed = stored;
          return;
        }
        placement = null;
        setGhost(null);
        ctx.tools.finish();
        state.resolve(stored);
      } catch (err) {
        ctx.ui.toast(util.errorMessage(err), { type: 'error' });
      }
    },
    onDeactivate() {
      if (placement) finishPlacement(placement.placed || null);
    },
  };

  // ================================================================== in-place text editing
  function editorStyle(node, obj) {
    const css = ctx.textlayout.cssFont(obj);
    const size = Number(obj.fontSize) > 0 ? Number(obj.fontSize) : TEXT_DEFAULTS.fontSize;
    const page = editor.layer.pageView.page;
    const s = node.style;
    const sf = (v) => `calc(var(--scale-factor, 1) * ${Math.round(v * 1000) / 1000}px)`;
    s.left = `${(obj.x / page.width) * 100}%`;
    s.top = `${(obj.y / page.height) * 100}%`;
    s.fontFamily = css.family;
    s.fontWeight = css.weight;
    s.fontStyle = css.synthItalic ? 'oblique' : css.style;
    s.fontSize = sf(size);
    s.lineHeight = String(Number(obj.lineHeight) > 0 ? Number(obj.lineHeight) : TEXT_DEFAULTS.lineHeight);
    s.color = obj.color || '#000000';
    s.textAlign = obj.align || 'left';
    s.padding = sf(Number(obj.padding) || 0);
    s.background = obj.bg || 'transparent';
    s.webkitTextStroke = css.synthBold ? `${sf(size * ctx.textlayout.SYNTH_BOLD_STROKE)} currentColor` : '';
    if (obj.autoWidth) {
      s.whiteSpace = 'pre';
      s.width = 'auto';
      s.minWidth = sf(size);
      s.maxWidth = 'none';
    } else {
      s.whiteSpace = 'pre-wrap';
      s.width = sf(Math.max(Number(obj.w) || 0, size));
    }
    s.minHeight = sf(size * (Number(obj.lineHeight) || TEXT_DEFAULTS.lineHeight));
    const rotation = Number(obj.rotation) || 0;
    s.transformOrigin = `${sf((Number(obj.w) || 0) / 2)} ${sf((Number(obj.h) || 0) / 2)}`;
    s.transform = rotation ? `rotate(${rotation}deg)` : '';
  }

  function openEditor(state, layer) {
    if (editor) endTextEdit(true);
    hideNoteBubble();
    const node = el('textarea.bla-text-editor', { spellcheck: false, rows: 1, 'aria-label': 'Edit text', autocomplete: 'off' });
    node.value = String(state.obj.text ?? '');
    editor = { ...state, layer, el: node };
    editorStyle(node, state.obj);
    node.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' || (e.key === 'Enter' && (e.ctrlKey || e.metaKey))) {
        e.preventDefault();
        e.stopPropagation();
        endTextEdit(true);
        focusViewer();
      }
    });
    node.addEventListener('blur', () => {
      // a click elsewhere / another window: the edit is finished
      if (editor && editor.el === node && document.hasFocus()) endTextEdit(true);
    });
    layer.html.append(node);
    syncLayer(layer);
    node.focus({ preventScroll: true });
    if (state.selectAll) node.select();
    else node.setSelectionRange(node.value.length, node.value.length);
    bus.emit('overlay:textedit', { id: state.id || null, editing: true });
    ctx.commands.refresh();
    return true;
  }

  /** Opens the in-place editor on an existing text object. Resolves false when the object cannot be edited. */
  async function beginTextEdit(objId, opts = {}) {
    const doc = activeDoc();
    const found = doc ? doc.findObject(objId) : null;
    if (!found || found.obj.type !== 'text' || capabilities(found.obj).edit !== 'text') return false;
    const view = viewer().getPageView(found.page.id);
    if (!view) return false;
    if (!view.mounted || !layers.has(view)) {
      viewer().scrollToObject(objId);
      await nextFrame();
      await nextFrame();
    }
    const layer = layers.get(view);
    if (!layer || doc !== activeDoc() || !doc.findObject(objId)) return false;
    await ctx.textlayout.ensureFonts(found.obj);
    const current = doc.findObject(objId);
    if (!current || !layers.has(view)) return false;
    ctx.selection.set([objId]);
    return openEditor({ doc, pageId: current.page.id, id: objId, obj: current.obj, isNew: false, selectAll: !!opts.selectAll }, layer);
  }

  /**
   * Starts typing a NEW text object at (x, y) of a page. Nothing is added to the document until the edit ends
   * with some text (one undo step: "Tambah teks").
   */
  async function startNewText(spec = {}) {
    const doc = activeDoc();
    const page = doc ? (spec.pageId && doc.pageById(spec.pageId)) || currentPage() : null;
    if (!page) return false;
    const view = viewer().getPageView(page.id);
    const layer = view ? layers.get(view) : null;
    if (!layer) return false;
    const { pageId, ...style } = spec;
    const draft = { type: 'text', text: '', autoWidth: true, ...defaults.get('text'), ...style, x: Number(spec.x) || 0, y: Number(spec.y) || 0 };
    if (draft.rotation === undefined && page.rotation) draft.rotation = uprightRotation(page);
    await ctx.textlayout.ensureFonts({ ...draft, text: 'Ag' });
    if (!layers.has(view) || doc !== activeDoc()) return false;
    const size = ctx.textlayout.measure(draft);
    draft.w = draft.autoWidth ? 0 : Number(draft.w) || size.w;
    draft.h = size.h;
    ctx.selection.clear();
    return openEditor({ doc, pageId: page.id, id: null, obj: draft, isNew: true, selectAll: false }, layer);
  }

  /** Ends the in-place edit. commit: keep the text (empty text deletes the object); otherwise discard. */
  async function endTextEdit(commit = true) {
    const state = editor;
    if (!state) return null;
    editor = null;
    const text = state.el.value.replace(/\r\n?/g, '\n');
    state.el.remove();
    if (layers.get(state.layer.pageView) === state.layer) syncLayer(state.layer);
    bus.emit('overlay:textedit', { id: state.id || null, editing: false });
    ctx.commands.refresh();
    const doc = state.doc;
    if (!commit || doc.disposed) return null;
    const exists = state.isNew ? null : doc.findObject(state.id);
    if (!state.isNew && !exists) return null;
    if (!text.trim()) {
      if (exists) doc.transact('Delete text', () => doc.removeObjects([state.id]));
      return null;
    }
    const base = exists ? exists.obj : state.obj;
    const draft = { ...base, text };
    await ctx.textlayout.ensureFonts(draft);
    if (doc.disposed) return null;
    const size = ctx.textlayout.measure(draft);
    const w = draft.autoWidth ? size.w : Number(draft.w) || size.w;
    const box = keepTopLeft({ x: Number(base.x) || 0, y: Number(base.y) || 0, w: Number(base.w) || 0, h: Number(base.h) || 0 }, Number(base.rotation) || 0, w, size.h);
    const patch = { text, x: box.x, y: box.y, w: box.w, h: box.h };
    if (state.isNew) {
      if (doc.indexOfPage(state.pageId) < 0) return null;
      const stored = doc.transact('Add text', () => doc.addObject(state.pageId, { ...draft, ...patch }));
      if (doc === activeDoc()) ctx.selection.set([stored.id]);
      return stored;
    }
    if (!doc.findObject(state.id)) return null;
    return doc.transact('Edit text', () => doc.updateObject(state.id, patch));
  }

  // ================================================================== notes: hover bubble + editor
  function notePosition(node, obj, pageView) {
    const box = objectBox(obj);
    const a = pageView.pageToClient(box.x, box.y);
    const b = pageView.pageToClient(box.x + box.w, box.y + box.h);
    const right = Math.max(a.x, b.x);
    const top = Math.min(a.y, b.y);
    const width = node.offsetWidth || 240;
    const height = node.offsetHeight || 120;
    let left = right + 8;
    if (left + width > window.innerWidth - 8) left = Math.max(8, Math.min(a.x, b.x) - width - 8);
    node.style.left = `${Math.round(left)}px`;
    node.style.top = `${Math.round(clamp(top, 8, Math.max(8, window.innerHeight - height - 8)))}px`;
  }

  function hideNoteBubble() {
    if (noteUi && noteUi.kind === 'bubble') {
      noteUi.el.remove();
      noteUi = null;
    }
  }

  function showNoteBubble(obj, pageView) {
    if (noteUi && noteUi.kind === 'editor') return;
    if (noteUi && noteUi.id === obj.id) return;
    hideNoteBubble();
    const text = String(obj.text || '').trim();
    const node = el('div.bla-note-bubble', { role: 'tooltip' }, el('div.bla-note-text', { text: text || 'Empty note — double-click to write.' }));
    if (!text) node.classList.add('is-empty');
    document.body.append(node);
    notePosition(node, obj, pageView);
    noteUi = { kind: 'bubble', el: node, id: obj.id };
  }

  function closeNoteEditor(commit = true) {
    if (!noteUi || noteUi.kind !== 'editor') return;
    const state = noteUi;
    noteUi = null;
    const text = state.area.value.replace(/\r\n?/g, '\n');
    state.el.remove();
    const doc = state.doc;
    if (commit && !doc.disposed && doc.findObject(state.id) && text !== String(state.text || '')) {
      doc.transact('Edit note', () => doc.updateObject(state.id, { text }));
    }
  }

  /** Opens the small editor of a sticky note. */
  function editNote(objId) {
    const doc = activeDoc();
    const found = doc ? doc.findObject(objId) : null;
    if (!found || found.obj.type !== 'note' || found.obj.locked) return false;
    const view = viewer().getPageView(found.page.id);
    if (!view) return false;
    hideNoteBubble();
    closeNoteEditor(true);
    ctx.selection.set([objId]);
    const area = el('textarea.textarea.bla-note-area', { rows: 5, placeholder: 'Write a note…', spellcheck: false });
    area.value = String(found.obj.text || '');
    const done = el('button.btn.btn-sm.btn-primary', { type: 'button', text: 'Done' });
    const node = el('div.bla-note-editor', el('div.bla-note-head', ctx.ui.icon('note', { size: 16 }), el('span', { text: 'Note' })), area, el('div.bla-note-foot', el('span.subtle', { text: 'Esc to close' }), done));
    document.body.append(node);
    notePosition(node, found.obj, view);
    noteUi = { kind: 'editor', el: node, area, id: objId, doc, text: found.obj.text || '' };
    done.addEventListener('click', () => {
      closeNoteEditor(true);
      focusViewer();
    });
    area.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' || (e.key === 'Enter' && (e.ctrlKey || e.metaKey))) {
        e.preventDefault();
        e.stopPropagation();
        closeNoteEditor(true);
        focusViewer();
      }
    });
    node.addEventListener('focusout', () => {
      setTimeout(() => {
        if (noteUi && noteUi.el === node && !node.contains(document.activeElement) && document.hasFocus()) closeNoteEditor(true);
      }, 0);
    });
    area.focus();
    area.setSelectionRange(area.value.length, area.value.length);
    return true;
  }

  function hover(e, hit) {
    if (drag || editor) return;
    const doc = activeDoc();
    const found = doc && hit.objectId ? doc.findObject(hit.objectId) : null;
    if (found && found.obj.type === 'note' && hit.pageView) showNoteBubble(found.obj, hit.pageView);
    else hideNoteBubble();
  }

  // ================================================================== context menu, double click
  function onContextMenu(e) {
    if (ctx.tools.active !== 'select') return;
    const target = e.target && e.target.closest ? e.target.closest('.bla-objects [data-object-id]') : null;
    if (!target || editor) return;
    const doc = activeDoc();
    const id = target.dataset.objectId;
    const found = doc ? doc.findObject(id) : null;
    if (!found) return;
    e.preventDefault();
    e.stopPropagation();
    hideNoteBubble();
    if (!ctx.selection.has(id)) ctx.selection.set([id]);
    clearTextSelection();
    focusViewer();
    const entries = selectedEntries();
    const allLocked = entries.every((f) => f.obj.locked);
    const anyUnlocked = entries.some((f) => !f.obj.locked);
    const single = entries.length === 1 ? entries[0].obj : null;
    const edit = single ? capabilities(single).edit : null;
    const items = [];
    if (edit === 'text') items.push({ label: 'Edit Text', icon: 'text', shortcut: 'Enter', run: () => beginTextEdit(single.id) }, { separator: true });
    if (edit === 'note') items.push({ label: 'Edit Note', icon: 'note', shortcut: 'Enter', run: () => editNote(single.id) }, { separator: true });
    items.push(
      { label: 'Cut', icon: 'scissors', shortcut: 'Ctrl+X', disabled: !anyUnlocked, run: () => cut() },
      { label: 'Copy', icon: 'copy', shortcut: 'Ctrl+C', run: () => copy() },
      { label: 'Duplicate', icon: 'copy-plus', shortcut: 'Ctrl+D', run: () => duplicate() },
      { label: 'Delete', icon: 'trash-2', shortcut: 'Del', danger: true, disabled: !anyUnlocked, run: () => deleteSelection() },
      { separator: true },
      { label: 'Bring to Front', icon: 'bring-to-front', run: () => reorder(true) },
      { label: 'Send to Back', icon: 'send-to-back', run: () => reorder(false) },
      { separator: true },
      { label: allLocked ? 'Unlock' : 'Lock', icon: allLocked ? 'lock-open' : 'lock', run: () => toggleLock() }
    );
    for (const item of items) if (item.icon && !ctx.ui.hasIcon(item.icon)) delete item.icon;
    ctx.ui.contextMenu(items, e.clientX, e.clientY);
  }

  function onDoubleClick(e) {
    if (ctx.tools.active !== 'select' || editor) return;
    const target = e.target && e.target.closest ? e.target.closest('.bla-objects [data-object-id]') : null;
    if (!target) return;
    const doc = activeDoc();
    const found = doc ? doc.findObject(target.dataset.objectId) : null;
    if (!found) return;
    const edit = capabilities(found.obj).edit;
    if (edit === 'text') {
      e.preventDefault();
      cancelDrag();
      beginTextEdit(found.obj.id);
    } else if (edit === 'note') {
      e.preventDefault();
      cancelDrag();
      editNote(found.obj.id);
    }
  }

  // ================================================================== canvas painter
  function bitmapOf(asset) {
    let promise = bitmaps.get(asset);
    if (!promise) {
      promise = createImageBitmap(new Blob([asset.bytes], { type: asset.mime }));
      promise.catch(() => bitmaps.delete(asset));
      bitmaps.set(asset, promise);
    }
    return promise;
  }

  function docOfPage(page) {
    const list = ctx.docs.list;
    for (const doc of list) if (isDocModel(doc) && doc.pageById(page.id) === page) return doc;
    return null;
  }

  /**
   * Draws the objects of a page onto a 2D context that is already in page space (pt, y down).
   * `scale` (px per pt) is informational. Used by viewer.renderPageToCanvas({ withObjects: true }).
   */
  async function renderObjectsToCanvas(g, page, scale = 1, opts = {}) {
    if (!page || !page.objects || !page.objects.length) return;
    const doc = opts.doc || docOfPage(page);
    await paintObjects(g, page.objects, {
      textlayout: ctx.textlayout,
      loadBitmap(id) {
        const asset = doc ? doc.assets.get(id) : null;
        return asset ? bitmapOf(asset) : null;
      },
    });
  }

  // ================================================================== commands
  function registerCommands() {
    const { commands } = ctx;
    const viewing = () => !!activeDoc() && ctx.ui.currentView === 'viewer';
    const hasSelection = () => viewing() && ctx.selection.size > 0 && !editor;
    commands.register({
      id: 'edit.delete',
      title: 'Delete Object',
      icon: 'trash-2',
      menu: { path: 'Edit', order: 100, label: '&Delete Object', separatorBefore: true },
      enabled: hasSelection,
      run: () => deleteSelection(),
    });
    commands.register({
      id: 'edit.duplicate',
      title: 'Duplicate Object',
      icon: 'copy-plus',
      shortcut: 'Ctrl+D',
      allowInInput: false,
      menu: { path: 'Edit', order: 110, label: 'D&uplicate Object' },
      enabled: hasSelection,
      run: () => duplicate(),
    });
    commands.register({
      id: 'object.bringToFront',
      title: 'Bring to Front',
      icon: 'bring-to-front',
      menu: { path: 'Edit', order: 120, separatorBefore: true },
      enabled: hasSelection,
      run: () => reorder(true),
    });
    commands.register({
      id: 'object.sendToBack',
      title: 'Send to Back',
      icon: 'send-to-back',
      menu: { path: 'Edit', order: 130 },
      enabled: hasSelection,
      run: () => reorder(false),
    });
    commands.register({
      id: 'object.toggleLock',
      title: 'Lock Object',
      icon: 'lock',
      menu: { path: 'Edit', order: 140 },
      enabled: hasSelection,
      checked: () => hasSelection() && selectedEntries().every((f) => f.obj.locked),
      run: () => toggleLock(),
    });
  }

  // ================================================================== init
  function init() {
    const v = viewer();
    bus.on('pageview:mounted', ({ pageView }) => createLayer(pageView));
    bus.on('pageview:unmounted', ({ pageView }) => dropLayer(pageView));
    bus.on('pageview:layout', ({ pageView }) => {
      const layer = layers.get(pageView);
      if (layer) renderSelection(layer); // handles keep their size on screen
      hideNoteBubble();
    });
    bus.on('doc:changed', (e) => {
      if (!e || e.doc !== v.doc) return;
      if (e.kind === 'objects') syncPages(e.pageIds);
      else if (e.kind === 'pages') syncAll();
    });
    bus.on('selection:changed', renderAllSelections);
    bus.on('textlayout:fonts', () => {
      // text laid out with stand-in metrics → lay out again with the real font
      for (const layer of layers.values()) {
        let stale = false;
        for (const [id, entry] of layer.nodes) {
          if (entry.node.__provisional) {
            entry.node.remove();
            layer.nodes.delete(id);
            stale = true;
          }
        }
        if (stale) syncLayer(layer);
      }
    });
    const resetSession = () => {
      if (editor) endTextEdit(true);
      closeNoteEditor(true);
      hideNoteBubble();
      if (placement) ctx.tools.reset();
      drag = null;
      preview.clear();
      ghost = null;
      release();
    };
    bus.on('doc:activated', resetSession);
    bus.on('doc:closed', (e) => {
      if (e && editor && editor.doc === e.doc) {
        editor.el.remove();
        editor = null;
      }
    });
    bus.on('ui:view', () => {
      if (ctx.ui.currentView !== 'viewer') resetSession();
    });
    bus.on('tool:changed', (e) => {
      if (e && e.id !== 'select') {
        if (editor) endTextEdit(true);
        hideNoteBubble();
        cancelDrag();
      }
    });

    for (const view of v.mountedPageViews()) createLayer(view);

    ctx.tools.setObjectHandler(handler);
    ctx.tools.register(placeTool);
    v.setObjectPainter((g, { doc, page, scale }) => renderObjectsToCanvas(g, page, scale, { doc }));
    if (v.thumbnails && typeof v.thumbnails.refresh === 'function') v.thumbnails.refresh();

    const scroller = v.scrollElement;
    scroller.addEventListener('contextmenu', onContextMenu, true);
    scroller.addEventListener('dblclick', onDoubleClick);
    scroller.addEventListener('scroll', hideNoteBubble, { passive: true });
    scroller.addEventListener('pointerleave', hideNoteBubble);
    document.addEventListener('copy', onCopy);
    document.addEventListener('cut', onCopy);
    document.addEventListener('paste', onPaste);
    window.addEventListener('blur', cancelDrag);
    registerCommands();
  }

  return {
    init,
    defaults,
    placeObject,
    startPlacement,
    beginTextEdit,
    startNewText,
    endTextEdit,
    editNote,
    hitTest,
    renderObjectsToCanvas,
    copy,
    cut,
    paste,
    pasteData,
    pasteImageBlob,
    duplicate,
    deleteSelection,
    selectAll,
    nudge,
    bringToFront: () => reorder(true),
    sendToBack: () => reorder(false),
    toggleLock,
    refresh: syncAll,
    /** Layer internals of a page view ({ svg, html }) — for features that need to draw their own preview. */
    layerOf: (pageView) => layers.get(pageView) || null,
    get editing() {
      return !!editor;
    },
    get editingId() {
      return editor ? editor.id || null : null;
    },
    get placing() {
      return !!placement;
    },
    NOTE_SIZE,
    CLIP_MIME,
  };
}
