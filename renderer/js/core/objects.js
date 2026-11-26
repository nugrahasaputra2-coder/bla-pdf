// Objects (annotations) — pure geometry + the DISPLAY LIST every renderer draws from (ARCHITECTURE.md §4.5, §8 "F3").
//
// An object is plain JSON (see §4.5). This module knows, for every type:
//   * its box and how to move / resize it (all geometry fields stay in sync: paths, quads, x1…y2);
//   * what the user may do with it (capabilities);
//   * whether a point hits it;
//   * its display list: a renderer-neutral description (paths, text runs, images) in page space.
//
// The display list is the single source of truth for appearance. Three back ends consume it:
// the SVG object layer and the canvas painter (viewer/objrender.js) and the PDF exporter (core/exporter.js) —
// which is what makes the screen, thumbnails and saved file agree.
//
//   displayList(obj, { textlayout }) → {
//     matrix: [a,b,c,d,e,f] | null     rotation around the centre of the object's box (page space)
//     opacity: 0…1, blend: 'multiply' | null
//     items: [ { t: 'path', d, fill, stroke, width, cap, join, dash }
//            | { t: 'text', text, x, y (baseline), width, size, color, face, synthBold, synthItalic }
//            | { t: 'image', assetId, x, y, w, h } ]
//     hits:  [ { d, mode: 'fill' | 'stroke', width } ]     pointer targets (screen only)
//   }
//   A path `d` is an array of commands: ['M', x, y] · ['L', x, y] · ['C', x1, y1, x2, y2, x, y] · ['Z'].

import {
  rotate, unionRects, boundsOfPaths, rotatedRectBounds, toRectFrame, distanceToSegment, distanceToPolyline,
  pointInEllipse, remapRect, remapPoint,
} from './geometry.js';

export const OBJECT_TYPES = Object.freeze(['text', 'image', 'ink', 'shape', 'markup', 'note', 'whiteout', 'redact']);

export const NOTE_SIZE = 20;
export const MIN_OBJECT_SIZE = 4;

const KAPPA = 0.5522847498307936;
const num = (v, fallback = 0) => (Number.isFinite(Number(v)) ? Number(v) : fallback);
const hasQuads = (obj) => (obj.type === 'markup' || obj.type === 'redact') && Array.isArray(obj.quads);
const isLine = (obj) => obj.type === 'shape' && (obj.shape === 'line' || obj.shape === 'arrow');

// ------------------------------------------------------------------ colours
/** '#rrggbb' (or '#rgb') → [r, g, b] in 0…1; anything else → black. */
export function parseColor(hex) {
  let s = typeof hex === 'string' ? hex.trim().replace(/^#/, '') : '';
  if (s.length === 3) s = s.replace(/./g, (c) => c + c);
  if (!/^[0-9a-f]{6}$/i.test(s)) return [0, 0, 0];
  return [parseInt(s.slice(0, 2), 16) / 255, parseInt(s.slice(2, 4), 16) / 255, parseInt(s.slice(4, 6), 16) / 255];
}

export function toHex([r, g, b]) {
  const part = (v) => Math.round(Math.min(1, Math.max(0, v)) * 255).toString(16).padStart(2, '0');
  return `#${part(r)}${part(g)}${part(b)}`;
}

/** Darker shade of a colour (factor 0…1 = remaining brightness). */
export function shade(hex, factor) {
  return toHex(parseColor(hex).map((v) => v * factor));
}

// ------------------------------------------------------------------ boxes
/** Un-rotated box { x, y, w, h } of an object, derived from its real geometry. */
export function objectBox(obj) {
  if (obj.type === 'ink') {
    const b = boundsOfPaths(obj.paths);
    if (b) return b;
  } else if (obj.type === 'markup' || obj.type === 'redact') {
    const b = unionRects(obj.quads || []);
    if (b) return b;
  } else if (isLine(obj)) {
    const x1 = num(obj.x1, obj.x);
    const y1 = num(obj.y1, obj.y);
    const x2 = num(obj.x2, num(obj.x) + num(obj.w));
    const y2 = num(obj.y2, num(obj.y) + num(obj.h));
    return { x: Math.min(x1, x2), y: Math.min(y1, y2), w: Math.abs(x2 - x1), h: Math.abs(y2 - y1) };
  }
  return { x: num(obj.x), y: num(obj.y), w: Math.max(0, num(obj.w)), h: Math.max(0, num(obj.h)) };
}

/** End points { a, b } of a line / arrow (falls back to the box diagonal when x1…y2 are missing). */
export function lineEnds(obj) {
  const x = num(obj.x);
  const y = num(obj.y);
  return {
    a: { x: num(obj.x1, x), y: num(obj.y1, y) },
    b: { x: num(obj.x2, x + num(obj.w)), y: num(obj.y2, y + num(obj.h)) },
  };
}

/** Axis-aligned bounds of the object as displayed (rotation applied, stroke width included). */
export function objectBounds(obj) {
  const box = objectBox(obj);
  let pad = 0;
  if (obj.type === 'ink') pad = num(obj.width, 1) / 2;
  else if (obj.type === 'shape') pad = num(obj.strokeWidth, 1) / 2 + (obj.shape === 'arrow' ? arrowHead(obj).half : 0);
  const grown = { x: box.x - pad, y: box.y - pad, w: box.w + 2 * pad, h: box.h + 2 * pad };
  return rotatedRectBounds(grown, num(obj.rotation));
}

export function objectCenter(obj) {
  const b = objectBox(obj);
  return { x: b.x + b.w / 2, y: b.y + b.h / 2 };
}

/** Fields x, y, w, h recomputed from the real geometry (ink paths, quads, line end points). */
export function syncBox(obj) {
  const b = objectBox(obj);
  return { x: b.x, y: b.y, w: b.w, h: b.h };
}

// ------------------------------------------------------------------ capabilities
/**
 * What the object layer lets the user do:
 *   move, rotate: bool
 *   resize: 'none' | 'box' (8 handles) | 'corners' (4, aspect ratio kept) | 'text' (sides = wrap width, corners =
 *           scale font) | 'ends' (line / arrow end points)
 *   edit: 'text' | 'note' | null (double click)
 */
export function capabilities(obj) {
  const locked = !!obj.locked;
  const base = { move: !locked, rotate: !locked, resize: 'box', edit: null, keepRatio: false, locked };
  switch (obj.type) {
    case 'text':
      return { ...base, resize: locked ? 'none' : 'text', edit: locked ? null : 'text' };
    case 'image':
      return { ...base, resize: locked ? 'none' : 'corners', keepRatio: true };
    case 'ink':
      return { ...base, resize: locked ? 'none' : 'box' };
    case 'shape':
      if (isLine(obj)) return { ...base, rotate: false, resize: locked ? 'none' : 'ends' };
      return { ...base, resize: locked ? 'none' : 'box' };
    case 'markup':
      return { ...base, move: false, rotate: false, resize: 'none' };
    case 'note':
      return { ...base, rotate: false, resize: 'none', edit: locked ? null : 'note' };
    case 'whiteout':
      return { ...base, resize: locked ? 'none' : 'box' };
    case 'redact': {
      // a box mark can be moved / resized; a mark made from selected text follows that text
      const area = !obj.quads || obj.quads.length <= 1;
      return { ...base, rotate: false, move: area && !locked, resize: area && !locked ? 'box' : 'none' };
    }
    default:
      return { ...base, resize: locked ? 'none' : 'box' };
  }
}

// ------------------------------------------------------------------ geometry edits (return a PATCH)
/** Patch that moves the object by (dx, dy). */
export function translatePatch(obj, dx, dy) {
  const patch = { x: num(obj.x) + dx, y: num(obj.y) + dy };
  if (obj.type === 'ink' && Array.isArray(obj.paths)) patch.paths = obj.paths.map((path) => path.map((p) => ({ x: p.x + dx, y: p.y + dy })));
  if (hasQuads(obj)) patch.quads = obj.quads.map((q) => ({ x: q.x + dx, y: q.y + dy, w: q.w, h: q.h }));
  if (isLine(obj)) {
    const b = objectBox(obj);
    patch.x1 = num(obj.x1, b.x) + dx;
    patch.y1 = num(obj.y1, b.y) + dy;
    patch.x2 = num(obj.x2, b.x + b.w) + dx;
    patch.y2 = num(obj.y2, b.y + b.h) + dy;
    patch.x = b.x + dx;
    patch.y = b.y + dy;
    patch.w = b.w;
    patch.h = b.h;
  } else if (obj.type === 'ink' || hasQuads(obj)) {
    const b = objectBox(obj);
    patch.x = b.x + dx;
    patch.y = b.y + dy;
    patch.w = b.w;
    patch.h = b.h;
  }
  return patch;
}

/** Patch that maps the object's geometry from its current box into `box` (free resize, no rotation change). */
export function resizePatch(obj, box) {
  const from = objectBox(obj);
  const patch = { x: box.x, y: box.y, w: box.w, h: box.h };
  if (obj.type === 'ink' && Array.isArray(obj.paths)) patch.paths = obj.paths.map((path) => path.map((p) => remapPoint({ x: p.x, y: p.y }, from, box)));
  if (hasQuads(obj)) patch.quads = obj.quads.map((q) => remapRect({ x: q.x, y: q.y, w: q.w, h: q.h }, from, box));
  if (isLine(obj)) {
    const a = remapPoint({ x: num(obj.x1, from.x), y: num(obj.y1, from.y) }, from, box);
    const b = remapPoint({ x: num(obj.x2, from.x + from.w), y: num(obj.y2, from.y + from.h) }, from, box);
    Object.assign(patch, { x1: a.x, y1: a.y, x2: b.x, y2: b.y });
  }
  return patch;
}

/** Patch that sets the end points of a line / arrow. */
export function endpointsPatch(a, b) {
  return { x1: a.x, y1: a.y, x2: b.x, y2: b.y, x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(b.x - a.x), h: Math.abs(b.y - a.y) };
}

/** Deep JSON copy of an object without its id (for copy / paste / duplicate). */
export function cloneObject(obj) {
  const copy = JSON.parse(JSON.stringify(obj));
  delete copy.id;
  return copy;
}

// ------------------------------------------------------------------ hit test
/** Does the page-space point (x, y) hit the object? `tolerance` in pt (grows thin targets). */
export function hitTestObject(obj, x, y, tolerance = 0) {
  const box = objectBox(obj);
  const p = toRectFrame(box, num(obj.rotation), x, y);
  const inBox = (grow) => p.x >= box.x - grow && p.x <= box.x + box.w + grow && p.y >= box.y - grow && p.y <= box.y + box.h + grow;
  switch (obj.type) {
    case 'ink': {
      const reach = tolerance + num(obj.width, 1) / 2;
      if (!inBox(reach)) return false;
      return (obj.paths || []).some((path) => distanceToPolyline(p, path) <= reach);
    }
    case 'markup':
    case 'redact':
      return (obj.quads || []).some((q) => p.x >= q.x - tolerance && p.x <= q.x + q.w + tolerance && p.y >= q.y - tolerance && p.y <= q.y + q.h + tolerance);
    case 'shape': {
      const reach = tolerance + num(obj.strokeWidth, 1) / 2;
      if (isLine(obj)) {
        const a = { x: num(obj.x1, box.x), y: num(obj.y1, box.y) };
        const b = { x: num(obj.x2, box.x + box.w), y: num(obj.y2, box.y + box.h) };
        return distanceToSegment(p, a, b) <= reach + (obj.shape === 'arrow' ? 1 : 0);
      }
      if (obj.shape === 'ellipse') {
        if (!pointInEllipse(box, p.x, p.y, reach)) return false;
        if (obj.fill) return true;
        const inner = { x: box.x + reach, y: box.y + reach, w: box.w - 2 * reach, h: box.h - 2 * reach };
        return inner.w <= 0 || inner.h <= 0 || !pointInEllipse(inner, p.x, p.y, 0);
      }
      if (!inBox(reach)) return false;
      if (obj.fill) return true;
      return !(p.x > box.x + reach && p.x < box.x + box.w - reach && p.y > box.y + reach && p.y < box.y + box.h - reach);
    }
    default:
      return inBox(tolerance);
  }
}

// ------------------------------------------------------------------ path builders
export function rectPath(r) {
  return [['M', r.x, r.y], ['L', r.x + r.w, r.y], ['L', r.x + r.w, r.y + r.h], ['L', r.x, r.y + r.h], ['Z']];
}

export function ellipsePath(r) {
  const cx = r.x + r.w / 2;
  const cy = r.y + r.h / 2;
  const rx = r.w / 2;
  const ry = r.h / 2;
  const kx = rx * KAPPA;
  const ky = ry * KAPPA;
  return [
    ['M', cx + rx, cy],
    ['C', cx + rx, cy + ky, cx + kx, cy + ry, cx, cy + ry],
    ['C', cx - kx, cy + ry, cx - rx, cy + ky, cx - rx, cy],
    ['C', cx - rx, cy - ky, cx - kx, cy - ry, cx, cy - ry],
    ['C', cx + kx, cy - ry, cx + rx, cy - ky, cx + rx, cy],
    ['Z'],
  ];
}

export function roundedRectPath(r, radius) {
  const rad = Math.max(0, Math.min(radius, r.w / 2, r.h / 2));
  if (!rad) return rectPath(r);
  const k = rad * (1 - KAPPA);
  const x2 = r.x + r.w;
  const y2 = r.y + r.h;
  return [
    ['M', r.x + rad, r.y],
    ['L', x2 - rad, r.y],
    ['C', x2 - k, r.y, x2, r.y + k, x2, r.y + rad],
    ['L', x2, y2 - rad],
    ['C', x2, y2 - k, x2 - k, y2, x2 - rad, y2],
    ['L', r.x + rad, y2],
    ['C', r.x + k, y2, r.x, y2 - k, r.x, y2 - rad],
    ['L', r.x, r.y + rad],
    ['C', r.x, r.y + k, r.x + k, r.y, r.x + rad, r.y],
    ['Z'],
  ];
}

/** Smooth curve through freehand points (quadratic mid-point smoothing, emitted as cubic segments). */
export function smoothPath(points) {
  const pts = (points || []).filter((p) => p && Number.isFinite(p.x) && Number.isFinite(p.y));
  if (!pts.length) return [];
  if (pts.length === 1) return [['M', pts[0].x, pts[0].y], ['L', pts[0].x + 0.01, pts[0].y]]; // a dot (round caps)
  if (pts.length === 2) return [['M', pts[0].x, pts[0].y], ['L', pts[1].x, pts[1].y]];
  const d = [['M', pts[0].x, pts[0].y]];
  let start = pts[0];
  const quad = (c, e) => {
    d.push(['C', start.x + (2 / 3) * (c.x - start.x), start.y + (2 / 3) * (c.y - start.y), e.x + (2 / 3) * (c.x - e.x), e.y + (2 / 3) * (c.y - e.y), e.x, e.y]);
    start = e;
  };
  for (let i = 1; i < pts.length - 1; i++) {
    const mid = { x: (pts[i].x + pts[i + 1].x) / 2, y: (pts[i].y + pts[i + 1].y) / 2 };
    quad(pts[i], i === pts.length - 2 ? pts[i + 1] : mid);
  }
  return d;
}

/** Size of an arrow head for a shape: { length, half } (pt). */
export function arrowHead(obj) {
  const sw = Math.max(0.25, num(obj.strokeWidth, 1));
  const length = Math.max(7, sw * 4.2);
  return { length, half: length * 0.4 };
}

const fmt = (v) => {
  const r = Math.round(v * 1000) / 1000;
  return Object.is(r, -0) ? '0' : String(r);
};

/** Path commands → SVG path data (also accepted by Path2D). */
export function pathToSvg(d) {
  let out = '';
  for (const c of d) {
    if (c[0] === 'Z') out += 'Z';
    else out += c[0] + c.slice(1).map(fmt).join(' ');
  }
  return out;
}

// ------------------------------------------------------------------ display list
function shapeItems(obj, box) {
  const strokeWidth = Math.max(0, num(obj.strokeWidth, 1));
  const stroke = strokeWidth > 0 && obj.stroke !== null ? obj.stroke || '#000000' : null;
  const dash = Array.isArray(obj.dash) && obj.dash.length && obj.dash.every((v) => Number(v) > 0) ? obj.dash.map(Number) : null;
  const items = [];
  const hits = [];
  if (isLine(obj)) {
    const a = { x: num(obj.x1, box.x), y: num(obj.y1, box.y) };
    const b = { x: num(obj.x2, box.x + box.w), y: num(obj.y2, box.y + box.h) };
    const color = stroke || '#000000';
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    let end = b;
    if (obj.shape === 'arrow' && len > 0.01) {
      const head = arrowHead(obj);
      const length = Math.min(head.length, len);
      const half = head.half * (length / head.length);
      const ux = (b.x - a.x) / len;
      const uy = (b.y - a.y) / len;
      const base = { x: b.x - ux * length, y: b.y - uy * length };
      end = { x: b.x - ux * length * 0.85, y: b.y - uy * length * 0.85 };
      items.push({ t: 'path', d: [['M', a.x, a.y], ['L', end.x, end.y]], fill: null, stroke: color, width: strokeWidth || 1, cap: 'butt', join: 'miter', dash });
      items.push({ t: 'path', d: [['M', b.x, b.y], ['L', base.x - uy * half, base.y + ux * half], ['L', base.x + uy * half, base.y - ux * half], ['Z']], fill: color, stroke: null, width: 0, cap: 'butt', join: 'miter', dash: null });
    } else {
      items.push({ t: 'path', d: [['M', a.x, a.y], ['L', b.x, b.y]], fill: null, stroke: color, width: strokeWidth || 1, cap: 'round', join: 'round', dash });
    }
    hits.push({ d: [['M', a.x, a.y], ['L', b.x, b.y]], mode: 'stroke', width: strokeWidth || 1 });
    return { items, hits };
  }
  const d = obj.shape === 'ellipse' ? ellipsePath(box) : rectPath(box);
  const fill = obj.fill || null;
  items.push({ t: 'path', d, fill, stroke, width: strokeWidth, cap: 'butt', join: 'miter', dash });
  if (fill) hits.push({ d, mode: 'fill', width: 0 });
  hits.push({ d, mode: 'stroke', width: strokeWidth });
  return { items, hits };
}

function noteItems(obj, box) {
  const color = obj.color || '#ffd54a';
  const dark = shade(color, 0.42);
  const s = Math.min(box.w, box.h) || NOTE_SIZE;
  const X = (u) => box.x + u * s;
  const Y = (v) => box.y + v * s;
  const lw = s * 0.06;
  const r = s * 0.12;
  // speech bubble: rounded body + tail at the lower left
  const bx1 = X(0.05);
  const by1 = Y(0.08);
  const bx2 = X(0.95);
  const by2 = Y(0.74);
  const k = r * (1 - KAPPA);
  const bubble = [
    ['M', bx1 + r, by1],
    ['L', bx2 - r, by1],
    ['C', bx2 - k, by1, bx2, by1 + k, bx2, by1 + r],
    ['L', bx2, by2 - r],
    ['C', bx2, by2 - k, bx2 - k, by2, bx2 - r, by2],
    ['L', X(0.48), by2],
    ['L', X(0.22), Y(0.95)],
    ['L', X(0.24), by2],
    ['L', bx1 + r, by2],
    ['C', bx1 + k, by2, bx1, by2 - k, bx1, by2 - r],
    ['L', bx1, by1 + r],
    ['C', bx1, by1 + k, bx1 + k, by1, bx1 + r, by1],
    ['Z'],
  ];
  const line = (v, to) => ({ t: 'path', d: [['M', X(0.24), Y(v)], ['L', X(to), Y(v)]], fill: null, stroke: dark, width: lw, cap: 'round', join: 'round', dash: null });
  return {
    items: [{ t: 'path', d: bubble, fill: color, stroke: dark, width: lw, cap: 'round', join: 'round', dash: null }, line(0.3, 0.76), line(0.5, 0.62)],
    hits: [{ d: rectPath(box), mode: 'fill', width: 0 }],
  };
}

function markupItems(obj) {
  const color = obj.color || (obj.kind === 'highlight' ? '#ffe14d' : '#e11d48');
  const items = [];
  const hits = [];
  for (const q of obj.quads || []) {
    if (!(q.w > 0) || !(q.h > 0)) continue;
    hits.push({ d: rectPath(q), mode: 'fill', width: 0 });
    if (obj.kind === 'highlight') {
      items.push({ t: 'path', d: rectPath(q), fill: color, stroke: null, width: 0, cap: 'butt', join: 'miter', dash: null });
    } else {
      const thick = Math.max(0.6, q.h * 0.065);
      const cy = q.y + q.h * (obj.kind === 'strike' ? 0.56 : 0.92);
      items.push({ t: 'path', d: rectPath({ x: q.x, y: cy - thick / 2, w: q.w, h: thick }), fill: color, stroke: null, width: 0, cap: 'butt', join: 'miter', dash: null });
    }
  }
  return { items, hits };
}

/**
 * Renderer-neutral appearance of an object in page space. `env.textlayout` is required for text objects.
 * Unknown types yield an empty list (they are simply not drawn).
 */
export function displayList(obj, env = {}) {
  const box = objectBox(obj);
  const rotation = num(obj.rotation);
  const list = {
    matrix: rotation ? rotate(rotation, box.x + box.w / 2, box.y + box.h / 2) : null,
    opacity: obj.opacity === undefined || obj.opacity === null ? 1 : Math.min(1, Math.max(0, num(obj.opacity, 1))),
    blend: null,
    items: [],
    hits: [],
    box,
  };
  switch (obj.type) {
    case 'text': {
      if (obj.bg) list.items.push({ t: 'path', d: rectPath(box), fill: obj.bg, stroke: null, width: 0, cap: 'butt', join: 'miter', dash: null });
      const layout = env.textlayout ? env.textlayout.layout(obj) : null;
      if (layout) {
        list.provisional = layout.provisional;
        const color = obj.color || '#000000';
        for (const line of layout.lines) {
          for (const run of line.runs) {
            if (!run.text.trim()) continue;
            list.items.push({ t: 'text', text: run.text, x: run.x, y: line.y, width: run.width, size: layout.size, color, face: run.face, synthBold: run.synthBold, synthItalic: run.synthItalic });
          }
        }
      }
      list.hits.push({ d: rectPath(box), mode: 'fill', width: 0 });
      break;
    }
    case 'image':
      list.items.push({ t: 'image', assetId: obj.assetId, x: box.x, y: box.y, w: box.w, h: box.h });
      list.hits.push({ d: rectPath(box), mode: 'fill', width: 0 });
      break;
    case 'ink': {
      const color = obj.color || '#000000';
      const width = Math.max(0.1, num(obj.width, 1.5));
      for (const path of obj.paths || []) {
        const d = smoothPath(path);
        if (!d.length) continue;
        list.items.push({ t: 'path', d, fill: null, stroke: color, width, cap: 'round', join: 'round', dash: null });
        list.hits.push({ d, mode: 'stroke', width });
      }
      break;
    }
    case 'shape': {
      const { items, hits } = shapeItems(obj, box);
      list.items = items;
      list.hits = hits;
      break;
    }
    case 'markup': {
      const { items, hits } = markupItems(obj);
      list.items = items;
      list.hits = hits;
      if (obj.kind === 'highlight') list.blend = 'multiply';
      list.matrix = null; // markup follows the text it marks: never rotated
      break;
    }
    case 'note': {
      const { items, hits } = noteItems(obj, box);
      list.items = items;
      list.hits = hits;
      list.matrix = null;
      break;
    }
    case 'redact': {
      // an UNAPPLIED redaction mark: red outline over a light tint, text stays readable (multiply). Not exported —
      // features/tools/redact.js removes the content under it.
      for (const q of obj.quads && obj.quads.length ? obj.quads : [box]) {
        if (!(q.w > 0) || !(q.h > 0)) continue;
        list.items.push({ t: 'path', d: rectPath(q), fill: '#fecaca', stroke: '#dc2626', width: 1, cap: 'butt', join: 'miter', dash: null });
        list.hits.push({ d: rectPath(q), mode: 'fill', width: 0 });
      }
      list.blend = 'multiply';
      list.matrix = null;
      break;
    }
    case 'whiteout':
      list.items.push({ t: 'path', d: rectPath(box), fill: obj.fill || '#ffffff', stroke: null, width: 0, cap: 'butt', join: 'miter', dash: null });
      list.hits.push({ d: rectPath(box), mode: 'fill', width: 0 });
      break;
    default:
      break;
  }
  return list;
}

/** Human name of an object (menus, status messages). */
export function objectLabel(obj) {
  switch (obj.type) {
    case 'text':
      return 'Text';
    case 'image':
      return obj.kind === 'signature' ? 'Signature' : obj.kind === 'initials' ? 'Initials' : obj.kind === 'stamp' ? 'Stamp' : 'Image';
    case 'ink':
      return 'Drawing';
    case 'shape':
      return obj.shape === 'line' ? 'Line' : obj.shape === 'arrow' ? 'Arrow' : obj.shape === 'ellipse' ? 'Ellipse' : 'Rectangle';
    case 'markup':
      return obj.kind === 'underline' ? 'Underline' : obj.kind === 'strike' ? 'Strikethrough' : 'Highlight';
    case 'note':
      return 'Note';
    case 'whiteout':
      return 'Whiteout';
    case 'redact':
      return 'Redaction mark';
    default:
      return 'Object';
  }
}
