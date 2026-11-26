// Image work for signatures: pressure/velocity-sensitive strokes, handwriting-font rendering, background removal,
// tight cropping and PNG encoding. Pure canvas code — nothing here touches the document.

export const INKS = [
  { id: 'black', label: 'Black', color: '#111111' },
  { id: 'navy', label: 'Dark blue', color: '#1b2f6b' },
  { id: 'blue', label: 'Blue', color: '#1d4ed8' },
];

/** Largest PNG (bytes) accepted for one library entry; bigger results are scaled down until they fit. */
export const MAX_PNG_BYTES = 900 * 1024;
const MAX_SIDE = 1800;

export function makeCanvas(width, height) {
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width));
  canvas.height = Math.max(1, Math.round(height));
  return canvas;
}

export function hexToRgb(hex) {
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(String(hex || ''));
  return m ? [parseInt(m[1], 16), parseInt(m[2], 16), parseInt(m[3], 16)] : [0, 0, 0];
}

// ------------------------------------------------------------------------------------------------ strokes
//
// A stroke is { points: [{ x, y, w }] } in CSS pixels of the drawing pad; `w` is a width factor (≈ 0.5 … 1.6)
// derived from pen pressure, or from the speed of the pointer when the device reports no pressure.

/** Width factor for a new point. `prev` = previous point of the same stroke (with .t and .w) or null. */
export function widthFactor(prev, point, pointerType, pressure) {
  let target;
  if (pointerType === 'pen' && pressure > 0 && pressure !== 0.5) {
    target = 0.35 + Math.min(1, pressure) * 1.45;
  } else if (prev) {
    const dt = Math.max(1, point.t - prev.t);
    const speed = Math.hypot(point.x - prev.x, point.y - prev.y) / dt; // px per ms
    target = Math.min(1.3, Math.max(0.55, 1.3 - speed * 0.42));
  } else {
    target = 1;
  }
  if (!prev) return target;
  return prev.w * 0.72 + target * 0.28; // low-pass: the line swells and thins gradually
}

/**
 * Paints strokes as smooth curves (quadratic segments through the mid points) whose width varies per segment.
 * `g` must already be scaled so that stroke coordinates map to canvas pixels.
 */
export function paintStrokes(g, strokes, { color = '#111111', size = 3 } = {}) {
  g.save();
  g.strokeStyle = color;
  g.fillStyle = color;
  g.lineCap = 'round';
  g.lineJoin = 'round';
  for (const stroke of strokes) {
    const pts = stroke.points;
    if (!pts.length) continue;
    if (pts.length === 1) {
      g.beginPath();
      g.arc(pts[0].x, pts[0].y, Math.max(0.5, (size * pts[0].w) / 2), 0, Math.PI * 2);
      g.fill();
      continue;
    }
    let from = pts[0];
    for (let i = 1; i < pts.length; i++) {
      const cur = pts[i];
      const last = i === pts.length - 1;
      const to = last ? cur : { x: (cur.x + pts[i + 1].x) / 2, y: (cur.y + pts[i + 1].y) / 2 };
      g.beginPath();
      g.moveTo(from.x, from.y);
      if (last) g.lineTo(to.x, to.y);
      else g.quadraticCurveTo(cur.x, cur.y, to.x, to.y);
      g.lineWidth = Math.max(0.6, size * ((pts[i - 1].w + cur.w) / 2));
      g.stroke();
      from = to;
    }
  }
  g.restore();
}

/** Strokes of a pad (padWidth × padHeight CSS px) rendered at `scale` on a transparent canvas. */
export function strokesToCanvas(strokes, { padWidth, padHeight, scale = 3, color, size }) {
  const canvas = makeCanvas(padWidth * scale, padHeight * scale);
  const g = canvas.getContext('2d');
  g.scale(scale, scale);
  paintStrokes(g, strokes, { color, size });
  return canvas;
}

// ------------------------------------------------------------------------------------------------ cropping
/** Bounding box of the pixels whose alpha exceeds `minAlpha`, or null when the image is empty. */
export function alphaBounds(imageData, minAlpha = 12) {
  const { width, height, data } = imageData;
  let top = -1;
  let bottom = -1;
  let left = width;
  let right = -1;
  for (let y = 0; y < height; y++) {
    const row = y * width * 4 + 3;
    let found = false;
    for (let x = 0; x < width; x++) {
      if (data[row + x * 4] > minAlpha) {
        found = true;
        if (x < left) left = x;
        if (x > right) right = x;
      }
    }
    if (found) {
      if (top < 0) top = y;
      bottom = y;
    }
  }
  if (top < 0) return null;
  return { x: left, y: top, w: right - left + 1, h: bottom - top + 1 };
}

/** Copy of `canvas` cropped to its visible content (+ `pad` px); null when nothing is visible. */
export function trimCanvas(canvas, { pad = 2, minAlpha = 12 } = {}) {
  const g = canvas.getContext('2d', { willReadFrequently: true });
  const bounds = alphaBounds(g.getImageData(0, 0, canvas.width, canvas.height), minAlpha);
  if (!bounds) return null;
  const x = Math.max(0, bounds.x - pad);
  const y = Math.max(0, bounds.y - pad);
  const w = Math.min(canvas.width, bounds.x + bounds.w + pad) - x;
  const h = Math.min(canvas.height, bounds.y + bounds.h + pad) - y;
  const out = makeCanvas(w, h);
  out.getContext('2d').drawImage(canvas, x, y, w, h, 0, 0, w, h);
  return out;
}

export function scaleCanvas(canvas, factor) {
  const out = makeCanvas(canvas.width * factor, canvas.height * factor);
  const g = out.getContext('2d');
  g.imageSmoothingEnabled = true;
  g.imageSmoothingQuality = 'high';
  g.drawImage(canvas, 0, 0, out.width, out.height);
  return out;
}

function canvasBytes(canvas) {
  return new Promise((resolve, reject) => {
    canvas.toBlob(async (blob) => {
      if (!blob) reject(new Error('The signature image could not be created.'));
      else resolve(new Uint8Array(await blob.arrayBuffer()));
    }, 'image/png');
  });
}

/**
 * Encodes a canvas as PNG, scaling it down (never below 240 px on the long side) until the file fits the
 * library limit. → { png: Uint8Array, width, height }
 */
export async function encodePng(canvas, maxBytes = MAX_PNG_BYTES) {
  let current = canvas;
  const longSide = Math.max(current.width, current.height);
  if (longSide > MAX_SIDE) current = scaleCanvas(current, MAX_SIDE / longSide);
  let png = await canvasBytes(current);
  while (png.length > maxBytes && Math.max(current.width, current.height) > 240) {
    current = scaleCanvas(current, 0.78);
    png = await canvasBytes(current);
  }
  if (png.length > maxBytes) throw new Error('The image is too complex to save as a signature. Try removing its background or use a simpler image.');
  return { png, width: current.width, height: current.height };
}

// ------------------------------------------------------------------------------------------------ typed signature
const SCRIPT_FONTS = [
  'Segoe Script', 'Ink Free', 'Lucida Handwriting', 'Brush Script MT', 'Mistral', 'Freestyle Script', 'Gabriola',
  'Edwardian Script ITC', 'Vladimir Script', 'Kunstler Script', 'French Script MT', 'Palace Script MT', 'Rage Italic',
  'Bradley Hand ITC', 'Lucida Calligraphy', 'Monotype Corsiva', 'Segoe Print', 'Pristina', 'Viner Hand ITC', 'Harlow Solid Italic',
];
/** Used only when no handwriting font at all is installed: fonts that every Windows has, slanted. */
const SAFE_STYLES = [
  { family: 'Georgia', label: 'Georgia Italic', italic: true, fallback: true },
  { family: 'Times New Roman', label: 'Times Italic', italic: true, fallback: true },
  { family: 'Segoe UI', label: 'Segoe UI Italic', italic: true, fallback: true },
];
const MAX_STYLES = 8;

let fontStylesPromise = null;

/** Is `family` really available to the canvas? (A missing family silently falls back, so widths are compared.) */
function canvasHasFont(g, family) {
  const sample = 'Signature mmwwiill 0123';
  for (const base of ['monospace', 'serif']) {
    g.font = `64px ${base}`;
    const plain = g.measureText(sample).width;
    g.font = `64px "${family}", ${base}`;
    if (Math.abs(g.measureText(sample).width - plain) > 0.5) return true;
  }
  return false;
}

/**
 * Handwriting styles that are REALLY installed on this computer:
 * [{ family, label, italic?, fallback? }] (at most 8; safe slanted fonts when no script font exists).
 */
export function fontStyles(ctx) {
  if (fontStylesPromise) return fontStylesPromise;
  fontStylesPromise = (async () => {
    let installed = null;
    try {
      const list = await ctx.bla.fonts.list();
      installed = new Set(list.map((f) => String(f.family || '').toLowerCase()));
    } catch (err) {
      console.warn('[sign] system font list unavailable:', err);
    }
    const g = makeCanvas(4, 4).getContext('2d');
    const styles = [];
    for (const family of SCRIPT_FONTS) {
      // The system list is the first filter (when we have it); the canvas has the final word, because the
      // signature is drawn with it.
      if (installed && installed.size && !installed.has(family.toLowerCase())) continue;
      if (!canvasHasFont(g, family)) continue;
      styles.push({ family, label: family });
      if (styles.length >= MAX_STYLES) break;
    }
    if (styles.length) return styles;
    return SAFE_STYLES.filter((s) => canvasHasFont(g, s.family)).concat([{ family: 'cursive', label: 'Handwriting', generic: true, fallback: true }]).slice(0, 4);
  })();
  return fontStylesPromise;
}

export function cssFontFamily(style) {
  return style.generic ? style.family : `"${style.family}", cursive`;
}

/** Text in a handwriting font on a transparent canvas, cropped to the glyphs; null for empty text. */
export async function renderTyped(text, style, color, pixelSize = 190) {
  const content = String(text || '').replace(/\s+/g, ' ').trim();
  if (!content) return null;
  const font = `${style.italic ? 'italic ' : ''}400 ${pixelSize}px ${cssFontFamily(style)}`;
  try {
    await document.fonts.load(font, content);
  } catch {
    /* system fonts need no loading */
  }
  const probe = makeCanvas(4, 4).getContext('2d');
  probe.font = font;
  const metrics = probe.measureText(content);
  const pad = Math.ceil(pixelSize * 0.7);
  let scale = 1;
  const rawWidth = Math.ceil(metrics.width + pad * 2);
  if (rawWidth > 4000) scale = 4000 / rawWidth; // very long names: keep the canvas within sane limits
  const canvas = makeCanvas(rawWidth * scale, Math.ceil(pixelSize * 2.6) * scale);
  const g = canvas.getContext('2d');
  g.scale(scale, scale);
  g.font = font;
  g.fillStyle = color;
  g.textBaseline = 'alphabetic';
  g.fillText(content, pad, pixelSize * 1.6);
  return trimCanvas(canvas, { pad: 3 });
}

// ------------------------------------------------------------------------------------------------ uploads
const luminance = (r, g, b) => 0.299 * r + 0.587 * g + 0.114 * b;

/**
 * Decodes an image file and inspects it:
 * { canvas (≤ 1800 px), data: ImageData, width, height, original: { width, height }, hasAlpha, paper, threshold }
 *   hasAlpha   the image already has a transparent background
 *   paper      typical brightness of the border (the "paper")
 *   threshold  suggested cut-off for background removal
 */
export async function loadUpload(bytes, mime) {
  const url = URL.createObjectURL(new Blob([bytes], { type: mime || 'image/png' }));
  let img;
  try {
    img = await new Promise((resolve, reject) => {
      const node = new Image();
      node.onload = () => resolve(node);
      node.onerror = () => reject(new Error('This file is not a readable image. Use PNG, JPG, WebP, BMP or GIF.'));
      node.src = url;
    });
    if (!img.naturalWidth || !img.naturalHeight) throw new Error('The image is empty.');
    const factor = Math.min(1, MAX_SIDE / Math.max(img.naturalWidth, img.naturalHeight));
    const canvas = makeCanvas(img.naturalWidth * factor, img.naturalHeight * factor);
    const g = canvas.getContext('2d', { willReadFrequently: true });
    g.imageSmoothingQuality = 'high';
    g.drawImage(img, 0, 0, canvas.width, canvas.height);
    const data = g.getImageData(0, 0, canvas.width, canvas.height);
    const { width, height } = data;
    const px = data.data;

    let transparent = 0;
    for (let i = 3; i < px.length; i += 16) if (px[i] < 200) transparent += 1;
    const hasAlpha = transparent / (px.length / 16) > 0.02;

    // brightness of the border band = the paper the signature was written on
    const band = Math.max(2, Math.round(Math.min(width, height) * 0.04));
    const samples = [];
    const step = Math.max(1, Math.round(Math.max(width, height) / 400));
    const sample = (x, y) => {
      const i = (y * width + x) * 4;
      const a = px[i + 3] / 255;
      samples.push(luminance(px[i], px[i + 1], px[i + 2]) * a + 255 * (1 - a));
    };
    for (let x = 0; x < width; x += step) {
      for (let b = 0; b < band; b += 2) {
        sample(x, b);
        sample(x, height - 1 - b);
      }
    }
    for (let y = 0; y < height; y += step) {
      for (let b = 0; b < band; b += 2) {
        sample(b, y);
        sample(width - 1 - b, y);
      }
    }
    samples.sort((a, b) => a - b);
    const paper = samples.length ? samples[Math.floor(samples.length / 2)] : 255;
    const threshold = Math.round(Math.min(240, Math.max(90, paper - 30)));
    return { canvas, data, width, height, original: { width: img.naturalWidth, height: img.naturalHeight }, hasAlpha, paper, threshold };
  } finally {
    URL.revokeObjectURL(url);
  }
}

/**
 * Light background → transparent.
 *   remove     false keeps the picture as it is (apart from `ink`)
 *   threshold  0…255: pixels at least this bright become fully transparent; darker ones fade in over a short
 *              ramp so that edges stay smooth
 *   ink        [r, g, b] | null — paint every remaining pixel in this colour ("make the ink black/blue")
 * Without `ink` the colours are un-mixed from the white paper, so a soft edge does not keep a pale halo.
 */
export function removeBackground(source, { remove = true, threshold = 200, ink = null } = {}) {
  const { width, height } = source;
  const src = source.data;
  const out = new ImageData(width, height);
  const dst = out.data;
  const soft = Math.max(18, Math.min(72, threshold * 0.3));
  for (let i = 0; i < src.length; i += 4) {
    const a0 = src[i + 3] / 255;
    if (a0 === 0) continue;
    // the pixel as it looks on white paper
    const r = src[i] * a0 + 255 * (1 - a0);
    const g = src[i + 1] * a0 + 255 * (1 - a0);
    const b = src[i + 2] * a0 + 255 * (1 - a0);
    let alpha;
    if (remove) {
      const t = (threshold - luminance(r, g, b)) / soft;
      alpha = t <= 0 ? 0 : t >= 1 ? 1 : t;
    } else {
      alpha = a0;
    }
    if (alpha <= 0) continue;
    if (ink) {
      dst[i] = ink[0];
      dst[i + 1] = ink[1];
      dst[i + 2] = ink[2];
    } else if (remove && alpha < 1) {
      dst[i] = Math.max(0, Math.min(255, 255 - (255 - r) / alpha));
      dst[i + 1] = Math.max(0, Math.min(255, 255 - (255 - g) / alpha));
      dst[i + 2] = Math.max(0, Math.min(255, 255 - (255 - b) / alpha));
    } else if (remove) {
      dst[i] = r;
      dst[i + 1] = g;
      dst[i + 2] = b;
    } else {
      dst[i] = src[i];
      dst[i + 1] = src[i + 1];
      dst[i + 2] = src[i + 2];
    }
    dst[i + 3] = Math.round(alpha * 255);
  }
  return out;
}

export function imageDataToCanvas(imageData) {
  const canvas = makeCanvas(imageData.width, imageData.height);
  canvas.getContext('2d').putImageData(imageData, 0, 0);
  return canvas;
}
