// ctx.geometry — matrix / rectangle helpers and the page-space ↔ display mapping (ARCHITECTURE.md §4.4).
//
// Affine matrices use the pdf.js / PDF / CSS form: [a, b, c, d, e, f]  →  x' = a·x + c·y + e ;  y' = b·x + d·y + f
//
// "Page space"   = pdf.js viewport of the source page at scale 1 with its built-in /Rotate, origin top-left, y down, pt.
// "Visual space" = the page as displayed: page space after the optional crop and the user's extra rotation
//                  (PageModel.rotation), origin at the top-left corner of the displayed page, pt.

export const IDENTITY = [1, 0, 0, 1, 0, 0];

/** m1 ∘ m2 : applies m2 first, then m1. */
export function multiply(m1, m2) {
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ];
}

export function invert(m) {
  const det = m[0] * m[3] - m[1] * m[2];
  if (!det) throw new Error('The matrix is not invertible.');
  return [
    m[3] / det,
    -m[1] / det,
    -m[2] / det,
    m[0] / det,
    (m[2] * m[5] - m[3] * m[4]) / det,
    (m[1] * m[4] - m[0] * m[5]) / det,
  ];
}

export function applyToPoint(m, x, y) {
  return { x: m[0] * x + m[2] * y + m[4], y: m[1] * x + m[3] * y + m[5] };
}

export const translate = (tx, ty) => [1, 0, 0, 1, tx, ty];
export const scale = (sx, sy = sx) => [sx, 0, 0, sy, 0, 0];

/** Clockwise rotation (in a y-down space) by `degrees` around (cx, cy). */
export function rotate(degrees, cx = 0, cy = 0) {
  const r = (degrees * Math.PI) / 180;
  const cos = Math.cos(r);
  const sin = Math.sin(r);
  return [cos, sin, -sin, cos, cx - cos * cx + sin * cy, cy - sin * cx - cos * cy];
}

export function rotatePoint(x, y, degrees, cx = 0, cy = 0) {
  return applyToPoint(rotate(degrees, cx, cy), x, y);
}

/** Normalises a rect so that w/h are positive. */
export function normalizeRect(r) {
  const x = r.w < 0 ? r.x + r.w : r.x;
  const y = r.h < 0 ? r.y + r.h : r.y;
  return { x, y, w: Math.abs(r.w), h: Math.abs(r.h) };
}

export function rectFromPoints(a, b) {
  return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y) };
}

export function rectContains(r, x, y) {
  return x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h;
}

export function rectsIntersect(a, b) {
  return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
}

export function unionRects(rects) {
  if (!rects.length) return null;
  let x1 = Infinity;
  let y1 = Infinity;
  let x2 = -Infinity;
  let y2 = -Infinity;
  for (const r of rects) {
    x1 = Math.min(x1, r.x);
    y1 = Math.min(y1, r.y);
    x2 = Math.max(x2, r.x + r.w);
    y2 = Math.max(y2, r.y + r.h);
  }
  return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
}

/** Axis-aligned bounding box of a rect transformed by matrix m. */
export function transformRect(m, r) {
  const pts = [applyToPoint(m, r.x, r.y), applyToPoint(m, r.x + r.w, r.y), applyToPoint(m, r.x, r.y + r.h), applyToPoint(m, r.x + r.w, r.y + r.h)];
  const xs = pts.map((p) => p.x);
  const ys = pts.map((p) => p.y);
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y };
}

/** Normalises any angle to 0 | 90 | 180 | 270. */
export function normalizeRotation(degrees) {
  return (((Math.round(degrees / 90) * 90) % 360) + 360) % 360;
}

/** Size (pt) of a page as displayed: crop applied, then the user rotation. */
export function pageVisualSize(page) {
  const w = page.crop ? page.crop.w : page.width;
  const h = page.crop ? page.crop.h : page.height;
  return page.rotation === 90 || page.rotation === 270 ? { w: h, h: w } : { w, h };
}

/**
 * Matrix mapping page space → visual space, multiplied by `scale` (so with scale = px/pt it yields CSS pixels
 * relative to the top-left corner of the displayed page). Also valid as a CSS `matrix(a,b,c,d,e,f)`.
 */
export function pageToVisualMatrix(page, scale = 1) {
  const ox = page.crop ? page.crop.x : 0;
  const oy = page.crop ? page.crop.y : 0;
  const w = page.crop ? page.crop.w : page.width;
  const h = page.crop ? page.crop.h : page.height;
  let m;
  switch (normalizeRotation(page.rotation || 0)) {
    case 90:
      m = [0, 1, -1, 0, h + oy, -ox];
      break;
    case 180:
      m = [-1, 0, 0, -1, w + ox, h + oy];
      break;
    case 270:
      m = [0, -1, 1, 0, -oy, w + ox];
      break;
    default:
      m = [1, 0, 0, 1, -ox, -oy];
  }
  return scale === 1 ? m : m.map((v) => v * scale);
}

/** Inverse of pageToVisualMatrix: visual space (× scale) → page space. */
export function visualToPageMatrix(page, scale = 1) {
  return invert(pageToVisualMatrix(page, scale));
}

/** CSS `matrix(...)` string of a matrix. */
export function toCssMatrix(m) {
  return `matrix(${m.map((v) => +v.toFixed(6)).join(',')})`;
}

// ---------------------------------------------------------------------------------------------------------------
// Page space ↔ PDF user space
//
// pdf.js describes a page with a viewport whose `transform` maps PDF user space (origin bottom-left, y up, the
// page's own MediaBox/CropBox offsets and /Rotate) to page space. Its inverse is what the exporter needs to draw
// page-space geometry into a content stream.

/** Matrix PDF user space → page space of a pdf.js viewport created with `scale: 1`. */
export function pdfToPageMatrix(viewport) {
  return viewport.transform.slice(0, 6);
}

/** Matrix page space → PDF user space of a pdf.js viewport created with `scale: 1`. */
export function pageToPdfMatrix(viewport) {
  return invert(viewport.transform);
}

/** Page space → PDF user space for a page WITHOUT a source (blank page of `height` pt, MediaBox at the origin). */
export function blankPageToPdfMatrix(height) {
  return [1, 0, 0, -1, 0, height];
}

/** Page-space rect → PDF user-space rectangle [x1, y1, x2, y2] (lower-left / upper-right), for /Rect and /CropBox. */
export function rectToPdf(m, r) {
  const b = transformRect(m, r);
  return [b.x, b.y, b.x + b.w, b.y + b.h];
}

// ---------------------------------------------------------------------------------------------------------------
// Rotated rectangles, paths, hit tests

const centerOf = (r) => ({ x: r.x + r.w / 2, y: r.y + r.h / 2 });

/** Corners (tl, tr, br, bl) of a rect rotated clockwise by `degrees` around its centre. */
export function rotatedRectCorners(r, degrees = 0) {
  const pts = [
    { x: r.x, y: r.y },
    { x: r.x + r.w, y: r.y },
    { x: r.x + r.w, y: r.y + r.h },
    { x: r.x, y: r.y + r.h },
  ];
  if (!degrees) return pts;
  const m = rotate(degrees, r.x + r.w / 2, r.y + r.h / 2);
  return pts.map((p) => applyToPoint(m, p.x, p.y));
}

/** Axis-aligned bounding box of a rect rotated around its centre. */
export function rotatedRectBounds(r, degrees = 0) {
  return degrees ? boundsOfPoints(rotatedRectCorners(r, degrees)) : { x: r.x, y: r.y, w: r.w, h: r.h };
}

/** A point expressed in the un-rotated frame of a rect that is rotated around its centre. */
export function toRectFrame(r, degrees, x, y) {
  if (!degrees) return { x, y };
  const c = centerOf(r);
  return rotatePoint(x, y, -degrees, c.x, c.y);
}

/** Is (x, y) inside the rect rotated by `degrees` around its centre (grown by `tolerance`)? */
export function pointInRotatedRect(r, degrees, x, y, tolerance = 0) {
  const p = toRectFrame(r, degrees, x, y);
  return p.x >= r.x - tolerance && p.x <= r.x + r.w + tolerance && p.y >= r.y - tolerance && p.y <= r.y + r.h + tolerance;
}

export function boundsOfPoints(points) {
  if (!points.length) return null;
  let x1 = Infinity;
  let y1 = Infinity;
  let x2 = -Infinity;
  let y2 = -Infinity;
  for (const p of points) {
    if (p.x < x1) x1 = p.x;
    if (p.y < y1) y1 = p.y;
    if (p.x > x2) x2 = p.x;
    if (p.y > y2) y2 = p.y;
  }
  return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
}

/** Bounding box of several polylines ([[{x,y}, …], …]); null when there is no point at all. */
export function boundsOfPaths(paths) {
  const all = [];
  for (const path of paths || []) for (const p of path) all.push(p);
  return boundsOfPoints(all);
}

export function distance(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

/** Distance from point p to the segment a–b. */
export function distanceToSegment(p, a, b) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  if (!len2) return Math.hypot(p.x - a.x, p.y - a.y);
  let t = ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

/** Distance from point p to a polyline (Infinity for an empty one). */
export function distanceToPolyline(p, points) {
  if (!points || !points.length) return Infinity;
  if (points.length === 1) return Math.hypot(p.x - points[0].x, p.y - points[0].y);
  let best = Infinity;
  for (let i = 1; i < points.length; i++) {
    const d = distanceToSegment(p, points[i - 1], points[i]);
    if (d < best) best = d;
  }
  return best;
}

/** Is (x, y) inside the ellipse inscribed in rect r (grown by `tolerance`)? */
export function pointInEllipse(r, x, y, tolerance = 0) {
  const rx = r.w / 2 + tolerance;
  const ry = r.h / 2 + tolerance;
  if (rx <= 0 || ry <= 0) return false;
  const nx = (x - (r.x + r.w / 2)) / rx;
  const ny = (y - (r.y + r.h / 2)) / ry;
  return nx * nx + ny * ny <= 1;
}

/** Angle (degrees, clockwise in a y-down space, 0 = pointing right) of the vector a → b. */
export function angleOf(a, b) {
  return (Math.atan2(b.y - a.y, b.x - a.x) * 180) / Math.PI;
}

/** Normalises an angle to (−180, 180]. */
export function normalizeAngle(degrees) {
  let d = degrees % 360;
  if (d > 180) d -= 360;
  if (d <= -180) d += 360;
  return d;
}

// ---------------------------------------------------------------------------------------------------------------
// Quads (text markup): axis-aligned rects { x, y, w, h } in page space

/** Bounding box of quads. */
export const boundsOfQuads = (quads) => unionRects(quads || []);

/** Moves quads / points by (dx, dy). */
export const translateRect = (r, dx, dy) => ({ ...r, x: r.x + dx, y: r.y + dy });
export const translatePoint = (p, dx, dy) => ({ ...p, x: p.x + dx, y: p.y + dy });

/** Maps a rect from the box `from` into the box `to` (used when a group of rects is resized together). */
export function remapRect(r, from, to) {
  const sx = from.w ? to.w / from.w : 1;
  const sy = from.h ? to.h / from.h : 1;
  return { ...r, x: to.x + (r.x - from.x) * sx, y: to.y + (r.y - from.y) * sy, w: r.w * sx, h: r.h * sy };
}

export function remapPoint(p, from, to) {
  const sx = from.w ? to.w / from.w : 1;
  const sy = from.h ? to.h / from.h : 1;
  return { ...p, x: to.x + (p.x - from.x) * sx, y: to.y + (p.y - from.y) * sy };
}

export function createGeometry(/* ctx */) {
  return {
    IDENTITY, multiply, invert, applyToPoint, translate, scale, rotate, rotatePoint,
    normalizeRect, rectFromPoints, rectContains, rectsIntersect, unionRects, transformRect, normalizeRotation,
    pageVisualSize, pageToVisualMatrix, visualToPageMatrix, toCssMatrix,
    pdfToPageMatrix, pageToPdfMatrix, blankPageToPdfMatrix, rectToPdf,
    rotatedRectCorners, rotatedRectBounds, toRectFrame, pointInRotatedRect, boundsOfPoints, boundsOfPaths,
    distance, distanceToSegment, distanceToPolyline, pointInEllipse, angleOf, normalizeAngle,
    boundsOfQuads, translateRect, translatePoint, remapRect, remapPoint,
  };
}
