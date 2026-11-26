// Screen back ends of the object display list (core/objects.js): SVG nodes for the object layer and a canvas
// painter for thumbnails / image export. The PDF back end lives in core/exporter.js — all three draw the same
// display list, so what is on screen is what gets saved.

import { displayList, pathToSvg } from '../core/objects.js';
import { SYNTH_BOLD_STROKE } from '../core/textlayout.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const XLINK_NS = 'http://www.w3.org/1999/xlink';
const SKEW_DEG = -12; // synthetic italics (matches SYNTH_ITALIC_SKEW = tan 12°)

/** Smallest pointer target of thin objects, in CSS px (converted to page units through --scale-factor). */
const HIT_PX = 12;

export function svgEl(tag, attrs, ...children) {
  const node = document.createElementNS(SVG_NS, tag);
  if (attrs) {
    for (const [key, value] of Object.entries(attrs)) {
      if (value === null || value === undefined || value === false) continue;
      if (key === 'style' && typeof value === 'object') Object.assign(node.style, value);
      else if (key === 'dataset') Object.assign(node.dataset, value);
      else if (key === 'href') node.setAttributeNS(XLINK_NS, 'href', value);
      else node.setAttribute(key, value === true ? '' : String(value));
    }
  }
  for (const child of children) if (child) node.append(child);
  return node;
}

const r3 = (v) => Math.round(v * 1000) / 1000;
const matrixAttr = (m) => `matrix(${m.map((v) => +v.toFixed(6)).join(' ')})`;

function pathNode(item) {
  return svgEl('path', {
    d: pathToSvg(item.d),
    fill: item.fill || 'none',
    stroke: item.stroke && item.width > 0 ? item.stroke : null,
    'stroke-width': item.stroke && item.width > 0 ? r3(item.width) : null,
    'stroke-linecap': item.cap === 'round' ? 'round' : null,
    'stroke-linejoin': item.join === 'round' ? 'round' : null,
    'stroke-dasharray': item.dash ? item.dash.map(r3).join(' ') : null,
  });
}

function textNode(item) {
  const css = item.face.css;
  const node = svgEl('text', {
    x: r3(item.x),
    y: r3(item.y),
    fill: item.color,
    'font-family': css.family,
    'font-size': r3(item.size),
    'font-weight': css.weight,
    'font-style': css.style,
    // The run occupies exactly the width the embedded font gives it — same advance as in the PDF.
    textLength: item.text.length > 1 && item.width > 0 ? r3(item.width) : null,
    lengthAdjust: 'spacing',
    stroke: item.synthBold ? item.color : null,
    'stroke-width': item.synthBold ? r3(item.size * SYNTH_BOLD_STROKE) : null,
    transform: item.synthItalic ? `translate(${r3(item.x)} ${r3(item.y)}) skewX(${SKEW_DEG}) translate(${r3(-item.x)} ${r3(-item.y)})` : null,
  });
  node.textContent = item.text;
  return node;
}

/**
 * SVG group of one object: <g class="bla-obj" data-object-id data-type>.
 * env: { textlayout, assetUrl(assetId) → string | null }
 * The returned node carries `__provisional = true` while its text layout waits for a font file.
 */
export function buildObjectNode(obj, env) {
  const list = displayList(obj, env);
  const group = svgEl('g', {
    class: 'bla-obj',
    dataset: { objectId: obj.id, type: obj.type },
    transform: list.matrix ? matrixAttr(list.matrix) : null,
    opacity: list.opacity < 1 ? r3(list.opacity) : null,
  });
  if (obj.locked) group.dataset.locked = '1';
  // Objects produced by a generator (watermark, page numbers, … — features/tools) are click-through (css/features/tools.css).
  if (obj.meta && obj.meta.generator) group.dataset.generator = String(obj.meta.generator);
  if (obj.type === 'image' && obj.kind) group.dataset.kind = obj.kind;
  if (list.blend === 'multiply') group.style.mixBlendMode = 'multiply';
  for (const item of list.items) {
    if (item.t === 'path') group.append(pathNode(item));
    else if (item.t === 'text') group.append(textNode(item));
    else if (item.t === 'image') {
      const url = env.assetUrl ? env.assetUrl(item.assetId) : null;
      if (url) group.append(svgEl('image', { href: url, x: r3(item.x), y: r3(item.y), width: r3(item.w), height: r3(item.h), preserveAspectRatio: 'none' }));
      else group.append(svgEl('rect', { class: 'bla-obj-missing', x: r3(item.x), y: r3(item.y), width: r3(item.w), height: r3(item.h) }));
    }
  }
  // pointer targets: invisible, at least HIT_PX wide for thin strokes
  for (const hit of list.hits) {
    const node = svgEl('path', { class: 'bla-obj-hit', d: pathToSvg(hit.d), fill: 'none', stroke: 'none' });
    if (hit.mode === 'fill') node.style.pointerEvents = 'fill';
    else {
      node.style.pointerEvents = 'stroke';
      node.style.strokeWidth = `max(${r3(hit.width)}px, calc(${HIT_PX}px / var(--scale-factor, 1)))`;
    }
    group.append(node);
  }
  group.__provisional = !!list.provisional;
  return group;
}

// ------------------------------------------------------------------------------------------------ canvas
function paintList(g, list, env) {
  g.save();
  if (list.matrix) g.transform(...list.matrix);
  if (list.opacity < 1) g.globalAlpha *= list.opacity;
  if (list.blend === 'multiply') g.globalCompositeOperation = 'multiply';
  for (const item of list.items) {
    if (item.t === 'path') {
      const path = new Path2D(pathToSvg(item.d));
      if (item.fill) {
        g.fillStyle = item.fill;
        g.fill(path);
      }
      if (item.stroke && item.width > 0) {
        g.strokeStyle = item.stroke;
        g.lineWidth = item.width;
        g.lineCap = item.cap === 'round' ? 'round' : 'butt';
        g.lineJoin = item.join === 'round' ? 'round' : 'miter';
        g.setLineDash(item.dash || []);
        g.stroke(path);
      }
    } else if (item.t === 'text') {
      const css = item.face.css;
      g.save();
      g.font = `${css.style} ${css.weight} ${item.size}px ${css.family}`;
      g.fontKerning = 'none';
      g.textBaseline = 'alphabetic';
      g.fillStyle = item.color;
      if (item.synthItalic) g.transform(1, 0, -Math.tan((-SKEW_DEG * Math.PI) / 180), 1, item.y * Math.tan((-SKEW_DEG * Math.PI) / 180), 0);
      // stretch / squeeze the run to the width of the embedded font (same as textLength on screen)
      const natural = g.measureText(item.text).width;
      if (natural > 0 && item.width > 0 && item.text.length > 1 && 'letterSpacing' in g) {
        g.letterSpacing = `${(item.width - natural) / item.text.length}px`;
      }
      g.fillText(item.text, item.x, item.y);
      if (item.synthBold) {
        g.strokeStyle = item.color;
        g.lineWidth = item.size * SYNTH_BOLD_STROKE;
        g.strokeText(item.text, item.x, item.y);
      }
      g.restore();
    } else if (item.t === 'image') {
      const bitmap = env.bitmaps ? env.bitmaps.get(item.assetId) : null;
      if (bitmap && item.w > 0 && item.h > 0) g.drawImage(bitmap, item.x, item.y, item.w, item.h);
    }
  }
  g.restore();
}

/**
 * Draws objects onto a 2D context that is already transformed to page space.
 * env: { textlayout, loadBitmap(assetId) → Promise<ImageBitmap | HTMLImageElement | null> }
 */
export async function paintObjects(g, objects, env) {
  if (!objects || !objects.length) return;
  const ids = new Set();
  for (const obj of objects) if (obj.type === 'image' && obj.assetId) ids.add(obj.assetId);
  const bitmaps = new Map();
  await Promise.all([
    env.textlayout ? env.textlayout.ensureFonts(objects) : null,
    ...[...ids].map(async (id) => {
      try {
        const bitmap = env.loadBitmap ? await env.loadBitmap(id) : null;
        if (bitmap) bitmaps.set(id, bitmap);
      } catch (err) {
        console.warn('[overlay] object image could not be drawn:', err);
      }
    }),
  ]);
  const paintEnv = { textlayout: env.textlayout, bitmaps };
  for (const obj of objects) paintList(g, displayList(obj, paintEnv), paintEnv);
}
