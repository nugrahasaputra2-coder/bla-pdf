// Shared pieces of the annotate feature: palettes, the logical property schema of objects, the "live edit"
// helper (many small changes → ONE undo step), the page colour sampler (pipette) and small geometry helpers.

import { rotate, rotatePoint, applyToPoint, pageToVisualMatrix } from '../../core/geometry.js';

// ------------------------------------------------------------------ palettes
export const PALETTE_INK = ['#111111', '#525252', '#dc2626', '#ea580c', '#ca8a04', '#16a34a', '#0d9488', '#1d4ed8', '#7c3aed', '#db2777', '#ffffff'];
export const PALETTE_MARKER = ['#ffe14d', '#a3e635', '#67e8f9', '#f9a8d4', '#fdba74', '#c4b5fd'];
export const PALETTE_LINE = ['#dc2626', '#16a34a', '#1d4ed8', '#111111', '#ea580c', '#7c3aed'];
export const PALETTE_FILL = ['#ffffff', '#fef9c3', '#dcfce7', '#dbeafe', '#fee2e2', '#f3e8ff', '#e5e5e5', '#111111', '#dc2626', '#1d4ed8', '#16a34a'];
export const PALETTE_NOTE = ['#ffd54a', '#86efac', '#7dd3fc', '#f9a8d4', '#fdba74', '#d8b4fe'];
export const PALETTE_COVER = ['#ffffff', '#fafaf9', '#f5f5f4', '#fefce8', '#e5e5e5', '#111111'];

export const SHAPE_TOOLS = ['annot.rect', 'annot.ellipse', 'annot.line', 'annot.arrow'];
export const MARKUP_TOOLS = ['annot.highlight', 'annot.underline', 'annot.strike'];

export const isHex = (v) => typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v);

// ------------------------------------------------------------------ logical properties
const isLineShape = (obj) => obj.type === 'shape' && (obj.shape === 'line' || obj.shape === 'arrow');

/** Logical style properties an object supports, in the order they appear in the property bar. */
export function propsOf(obj) {
  switch (obj.type) {
    case 'text':
      return ['fontFamily', 'fontSize', 'color', 'bold', 'italic', 'align', 'lineHeight', 'bg', 'opacity'];
    case 'ink':
      return ['color', 'width', 'opacity'];
    case 'shape':
      return isLineShape(obj) ? ['color', 'width', 'dash', 'opacity'] : ['color', 'width', 'fill', 'dash', 'opacity'];
    case 'markup':
      return ['color'];
    case 'note':
      return ['color'];
    case 'whiteout':
      return ['color', 'opacity'];
    case 'image':
      return ['opacity'];
    default:
      return [];
  }
}

/** Key of ctx.overlay.defaults for an object (null: nothing is remembered for that type). */
export function defaultsKeyOf(obj) {
  switch (obj.type) {
    case 'text':
    case 'ink':
    case 'shape':
    case 'note':
    case 'whiteout':
      return obj.type;
    case 'markup':
      return obj.kind === 'underline' || obj.kind === 'strike' ? obj.kind : 'highlight';
    default:
      return null;
  }
}

const COLOR_FIELD = { text: 'color', ink: 'color', shape: 'stroke', markup: 'color', note: 'color', whiteout: 'fill' };
const WIDTH_FIELD = { ink: 'width', shape: 'strokeWidth' };

/** Dash array of a line style for a stroke width (pt). */
export function dashFor(style, width) {
  const w = Math.max(0.5, Number(width) || 1);
  if (style === 'dashed') return [Math.max(4, w * 4), Math.max(3, w * 2.5)];
  if (style === 'dotted') return [Math.max(1, w), Math.max(2, w * 1.8)];
  return null;
}

export function dashStyleOf(obj) {
  if (!Array.isArray(obj.dash) || !obj.dash.length) return 'solid';
  if (obj.dashStyle === 'dotted' || obj.dashStyle === 'dashed') return obj.dashStyle;
  return obj.dash[0] <= (Number(obj.strokeWidth) || 1) * 1.5 ? 'dotted' : 'dashed';
}

/** Value of a logical property of an object (or of a defaults record shaped like one). */
export function getProp(obj, prop) {
  switch (prop) {
    case 'color':
      return obj[COLOR_FIELD[obj.type]] || (obj.type === 'whiteout' ? '#ffffff' : '#000000');
    case 'width':
      return Number(obj[WIDTH_FIELD[obj.type]]) || 1;
    case 'fill':
      return obj.fill || null;
    case 'bg':
      return obj.bg || null;
    case 'dash':
      return dashStyleOf(obj);
    case 'opacity':
      return obj.opacity === undefined || obj.opacity === null ? 1 : Number(obj.opacity);
    case 'fontSize':
      return Number(obj.fontSize) || 12;
    case 'lineHeight':
      return Number(obj.lineHeight) || 1.25;
    case 'align':
      return obj.align || 'left';
    case 'bold':
    case 'italic':
      return !!obj[prop];
    case 'fontFamily':
      return obj.fontFamily || 'Helvetica';
    default:
      return obj[prop];
  }
}

/** Patch that sets a logical property on an object (or a defaults record: pass { type, …record }). */
export function patchProp(obj, prop, value) {
  switch (prop) {
    case 'color':
      return { [COLOR_FIELD[obj.type]]: value };
    case 'width': {
      const patch = { [WIDTH_FIELD[obj.type]]: value };
      if (obj.type === 'shape' && Array.isArray(obj.dash) && obj.dash.length) patch.dash = dashFor(dashStyleOf(obj), value);
      return patch;
    }
    case 'fill':
      return { fill: value || null };
    case 'bg':
      return { bg: value || null };
    case 'dash':
      return { dash: dashFor(value, obj.strokeWidth), dashStyle: value === 'solid' ? null : value };
    case 'opacity':
      return { opacity: Math.round(Math.min(1, Math.max(0.05, Number(value) || 1)) * 100) / 100 };
    default:
      return { [prop]: value };
  }
}

/** Do changes of this property alter the layout of a text object (so its box must be measured again)? */
export const affectsTextLayout = (prop) => ['fontFamily', 'fontSize', 'bold', 'italic', 'lineHeight'].includes(prop);

export const PROP_LABELS = {
  fontFamily: 'Change font',
  fontSize: 'Change font size',
  color: 'Change color',
  bold: 'Change bold',
  italic: 'Change italic',
  align: 'Change text alignment',
  lineHeight: 'Change line height',
  bg: 'Change text background',
  fill: 'Change fill color',
  width: 'Change stroke width',
  dash: 'Change line style',
  opacity: 'Change opacity',
};

// ------------------------------------------------------------------ geometry
/** New box of size (w, h) whose rotated top-left corner stays where the rotated top-left of `box` is. */
export function keepTopLeft(box, rotation, w, h) {
  if (!rotation) return { x: box.x, y: box.y, w, h };
  const tl = rotatePoint(box.x, box.y, rotation, box.x + box.w / 2, box.y + box.h / 2);
  const half = applyToPoint(rotate(rotation, 0, 0), w / 2, h / 2);
  return { x: tl.x + half.x - w / 2, y: tl.y + half.y - h / 2, w, h };
}

/** Ramer–Douglas–Peucker simplification of a polyline. */
export function simplify(points, epsilon) {
  if (points.length <= 2) return points.slice();
  const keep = new Uint8Array(points.length);
  keep[0] = 1;
  keep[points.length - 1] = 1;
  const stack = [[0, points.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    const pa = points[a];
    const pb = points[b];
    const dx = pb.x - pa.x;
    const dy = pb.y - pa.y;
    const len = Math.hypot(dx, dy) || 1e-9;
    let worst = -1;
    let dist = epsilon;
    for (let i = a + 1; i < b; i++) {
      const p = points[i];
      const d = len < 1e-6 ? Math.hypot(p.x - pa.x, p.y - pa.y) : Math.abs(dy * (p.x - pa.x) - dx * (p.y - pa.y)) / len;
      if (d > dist) {
        dist = d;
        worst = i;
      }
    }
    if (worst > 0) {
      keep[worst] = 1;
      stack.push([a, worst], [worst, b]);
    }
  }
  return points.filter((_, i) => keep[i]);
}

/** Light jitter removal (weighted moving average, end points untouched) followed by simplification. */
export function smoothStroke(points, epsilon) {
  if (points.length < 3) return points.map((p) => ({ x: round2(p.x), y: round2(p.y) }));
  const smooth = points.map((p, i) => {
    if (i === 0 || i === points.length - 1) return p;
    const a = points[i - 1];
    const b = points[i + 1];
    return { x: (a.x + 2 * p.x + b.x) / 4, y: (a.y + 2 * p.y + b.y) / 4 };
  });
  return simplify(smooth, epsilon).map((p) => ({ x: round2(p.x), y: round2(p.y) }));
}

export const round2 = (v) => Math.round(v * 100) / 100;

// ------------------------------------------------------------------ live edit (one undo step for a gesture)
/**
 * Keeps ONE document transaction open while a slider / colour picker is being dragged: every change is applied
 * to the model right away (the object layer is refreshed by hand, no events fire) and the whole gesture is
 * committed as a single undo step by end().
 */
export function createLiveEdit(ctx) {
  let session = null;

  function end() {
    if (!session) return;
    const s = session;
    session = null;
    clearTimeout(s.timer);
    s.resolve();
  }

  /** Runs `fn` (which mutates `doc`) inside the gesture's transaction. `idleMs` auto-ends a forgotten gesture. */
  function apply(doc, label, fn, idleMs = 0) {
    if (session && session.doc !== doc) end();
    if (!session) {
      let resolve;
      const gate = new Promise((r) => (resolve = r));
      session = { doc, resolve, timer: null };
      Promise.resolve(doc.transact(label, () => gate)).catch((err) => console.error('[annotate] failed to save change:', err));
    }
    clearTimeout(session.timer);
    if (idleMs > 0) session.timer = setTimeout(end, idleMs);
    try {
      fn();
    } finally {
      ctx.overlay.refresh();
    }
  }

  return {
    apply,
    end,
    get active() {
      return !!session;
    },
  };
}

// ------------------------------------------------------------------ page colour sampler (pipette)
const toHex = (r, g, b) => `#${[r, g, b].map((v) => Math.round(v).toString(16).padStart(2, '0')).join('')}`;

/**
 * Reads colours of the rendered page (without objects). The page is rendered once off-screen and kept until
 * another page is asked for, so repeated samples are cheap.
 *   sampler.at(doc, page, x, y) → '#rrggbb'
 *   sampler.background(doc, page, rect) → most common colour around `rect`
 *   sampler.ink(doc, page, rect, bg) → colour of what is drawn inside `rect` (text), far from `bg`
 */
export function createSampler(ctx) {
  const SCALE = 1.5;
  let cache = null;

  async function load(doc, page) {
    const key = `${page.id}|${page.rotation || 0}|${JSON.stringify(page.crop || null)}|${page.width}x${page.height}`;
    if (cache && cache.doc === doc && cache.key === key) return cache;
    const canvas = await ctx.viewer.renderPageToCanvas(doc, page.id, { scale: SCALE, withObjects: false });
    const g = canvas.getContext('2d', { willReadFrequently: true });
    const image = g.getImageData(0, 0, canvas.width, canvas.height);
    cache = { doc, key, data: image.data, width: canvas.width, height: canvas.height, matrix: pageToVisualMatrix(page, SCALE) };
    canvas.width = 0;
    canvas.height = 0;
    return cache;
  }

  function pixel(c, x, y) {
    const p = applyToPoint(c.matrix, x, y);
    const px = Math.min(c.width - 1, Math.max(0, Math.round(p.x)));
    const py = Math.min(c.height - 1, Math.max(0, Math.round(p.y)));
    const i = (py * c.width + px) * 4;
    return [c.data[i], c.data[i + 1], c.data[i + 2]];
  }

  async function at(doc, page, x, y) {
    const c = await load(doc, page);
    // median of a small neighbourhood: one stray pixel (JPEG noise, a glyph edge) must not decide
    const samples = [];
    const d = 1 / SCALE;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) samples.push(pixel(c, x + dx * d, y + dy * d));
    const mid = (k) => samples.map((s) => s[k]).sort((a, b) => a - b)[4];
    return toHex(mid(0), mid(1), mid(2));
  }

  async function background(doc, page, rect) {
    const c = await load(doc, page);
    const pad = 2;
    const r = { x: rect.x - pad, y: rect.y - pad, w: rect.w + 2 * pad, h: rect.h + 2 * pad };
    const counts = new Map();
    const add = (x, y) => {
      if (x < 0 || y < 0 || x > page.width || y > page.height) return;
      const [cr, cg, cb] = pixel(c, x, y);
      const key = ((cr >> 2) << 12) | ((cg >> 2) << 6) | (cb >> 2);
      const entry = counts.get(key);
      if (entry) {
        entry.n += 1;
        entry.r += cr;
        entry.g += cg;
        entry.b += cb;
      } else counts.set(key, { n: 1, r: cr, g: cg, b: cb });
    };
    const steps = 24;
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      add(r.x + r.w * t, r.y);
      add(r.x + r.w * t, r.y + r.h);
      add(r.x, r.y + r.h * t);
      add(r.x + r.w, r.y + r.h * t);
    }
    let best = null;
    for (const entry of counts.values()) if (!best || entry.n > best.n) best = entry;
    return best ? toHex(best.r / best.n, best.g / best.n, best.b / best.n) : '#ffffff';
  }

  async function ink(doc, page, rect, bgHex) {
    const c = await load(doc, page);
    const bg = [parseInt(bgHex.slice(1, 3), 16), parseInt(bgHex.slice(3, 5), 16), parseInt(bgHex.slice(5, 7), 16)];
    const found = [];
    const nx = Math.max(8, Math.min(160, Math.round(rect.w * SCALE)));
    const ny = Math.max(4, Math.min(40, Math.round(rect.h * SCALE)));
    for (let j = 0; j <= ny; j++) {
      for (let i = 0; i <= nx; i++) {
        const p = pixel(c, rect.x + (rect.w * i) / nx, rect.y + (rect.h * j) / ny);
        const dist = Math.abs(p[0] - bg[0]) + Math.abs(p[1] - bg[1]) + Math.abs(p[2] - bg[2]);
        if (dist > 90) found.push([dist, p]);
      }
    }
    if (found.length < 3) return null;
    // the pixels farthest from the background are the cores of the strokes (the rest is anti-aliasing)
    found.sort((a, b) => b[0] - a[0]);
    const top = found.slice(0, Math.max(3, Math.ceil(found.length * 0.2)));
    const avg = (k) => top.reduce((sum, f) => sum + f[1][k], 0) / top.length;
    return toHex(avg(0), avg(1), avg(2));
  }

  ctx.bus.on('doc:closed', (e) => {
    if (cache && e && cache.doc === e.doc) cache = null;
  });
  ctx.bus.on('doc:changed', (e) => {
    if (cache && e && e.doc === cache.doc && e.kind === 'pages') cache = null;
  });

  return { at, background, ink };
}

// ------------------------------------------------------------------ misc
/** Metadata stamped on objects created by the annotate tools (shown by the Anotasi panel). */
export function newMeta(ctx, extra) {
  const author = String(ctx.settings.get('annotate.author', '') || '').trim();
  return { createdAt: new Date().toISOString(), ...(author ? { author } : {}), ...(extra || {}) };
}

export function focusViewer(ctx) {
  const scroller = ctx.viewer.scrollElement;
  if (scroller && document.activeElement !== scroller) scroller.focus({ preventScroll: true });
}

export const activeDoc = (ctx) => {
  const doc = ctx.viewer.doc;
  return doc && doc.isDocModel && !doc.disposed ? doc : null;
};

export const isViewing = (ctx) => !!activeDoc(ctx) && ctx.ui.currentView === 'viewer';
