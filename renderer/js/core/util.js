// Small shared helpers (ctx.util). No dependencies, no side effects.

let uidCounter = 0;

/** Unique, sortable-ish id: uid('obj') → "obj-lq3k2x-1". */
export function uid(prefix = 'id') {
  uidCounter += 1;
  return `${prefix}-${Date.now().toString(36)}${Math.floor(Math.random() * 1296).toString(36)}-${uidCounter}`;
}

export function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

export function round(value, decimals = 2) {
  const f = 10 ** decimals;
  return Math.round(value * f) / f;
}

export function debounce(fn, wait = 150) {
  let timer = null;
  let lastArgs = null;
  const run = () => {
    timer = null;
    const args = lastArgs;
    lastArgs = null;
    fn(...args);
  };
  const debounced = (...args) => {
    lastArgs = args;
    clearTimeout(timer);
    timer = setTimeout(run, wait);
  };
  debounced.cancel = () => {
    clearTimeout(timer);
    timer = null;
    lastArgs = null;
  };
  debounced.flush = () => {
    if (timer) {
      clearTimeout(timer);
      run();
    }
  };
  return debounced;
}

/** Leading + trailing throttle. */
export function throttle(fn, wait = 100) {
  let last = 0;
  let timer = null;
  let lastArgs = null;
  return (...args) => {
    const now = Date.now();
    lastArgs = args;
    if (now - last >= wait) {
      last = now;
      fn(...args);
    } else if (!timer) {
      timer = setTimeout(() => {
        timer = null;
        last = Date.now();
        fn(...lastArgs);
      }, wait - (now - last));
    }
  };
}

/** Coalesces calls into one per animation frame. */
export function rafThrottle(fn) {
  let scheduled = false;
  let lastArgs = null;
  return (...args) => {
    lastArgs = args;
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(() => {
      scheduled = false;
      fn(...lastArgs);
    });
  };
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const nextFrame = () => new Promise((r) => requestAnimationFrame(() => r()));

const HTML_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => HTML_ESCAPES[ch]);
}

/** 1536 → "1.5 KB" (Indonesian decimal comma). */
export function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return '—';
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = n / 1024;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i += 1;
  }
  const digits = value >= 100 ? 0 : value >= 10 ? 1 : 2;
  return `${value.toLocaleString('en-US', { maximumFractionDigits: digits })} ${units[i]}`;
}

export function formatNumber(value, maximumFractionDigits = 2) {
  return Number(value).toLocaleString('en-US', { maximumFractionDigits });
}

const DATE_FMT = new Intl.DateTimeFormat('en-US', { day: 'numeric', month: 'short', year: 'numeric' });
const TIME_FMT = new Intl.DateTimeFormat('en-US', { hour: '2-digit', minute: '2-digit' });

/** "Just now", "5 min ago", "Today 2:05 PM", "Yesterday 9:30 AM", "12 Nov 2026". */
export function formatRelativeTime(ms, now = Date.now()) {
  if (!ms) return '—';
  const diff = now - ms;
  if (diff < 60 * 1000) return 'Just now';
  if (diff < 60 * 60 * 1000) return `${Math.floor(diff / 60000)} min ago`;
  const date = new Date(ms);
  const startOfToday = new Date(now);
  startOfToday.setHours(0, 0, 0, 0);
  const time = TIME_FMT.format(date);
  if (ms >= startOfToday.getTime()) return `Today ${time}`;
  if (ms >= startOfToday.getTime() - 24 * 60 * 60 * 1000) return `Yesterday ${time}`;
  return DATE_FMT.format(date);
}

export function formatDateTime(ms) {
  if (!ms) return '—';
  const d = new Date(ms);
  return `${DATE_FMT.format(d)} ${TIME_FMT.format(d)}`;
}

/**
 * DOM builder.  el('button.btn.btn-primary', { title: 'x', onclick: fn, dataset: {id: 1} }, 'Label', childNode)
 *  - tag string: "tag#id.class1.class2" (tag defaults to div)
 *  - props: `class`/`className`, `style` (object or string), `dataset`, `attrs` (raw attributes), `text`, `html`,
 *    `on<event>` handlers, `aria-*`/`data-*`/`role` (set as attributes); everything else is assigned as a property.
 *  - children: strings, Nodes, arrays, null/false (skipped).
 */
export function el(spec, props, ...children) {
  const match = /^([a-z0-9-]*)((?:[#.][\w-]+)*)$/i.exec(spec || 'div');
  if (!match) throw new Error(`el: spesifikasi tidak valid "${spec}"`);
  const node = document.createElement(match[1] || 'div');
  for (const part of match[2].match(/[#.][\w-]+/g) || []) {
    if (part[0] === '#') node.id = part.slice(1);
    else node.classList.add(part.slice(1));
  }
  if (props instanceof Node || typeof props === 'string' || Array.isArray(props)) {
    children.unshift(props);
    props = null;
  }
  if (props) {
    for (const [key, value] of Object.entries(props)) {
      if (value === undefined || value === null || value === false) continue;
      if (key === 'class' || key === 'className') {
        for (const c of String(value).split(/\s+/).filter(Boolean)) node.classList.add(c);
      } else if (key === 'style') {
        if (typeof value === 'string') node.style.cssText = value;
        else for (const [k, v] of Object.entries(value)) k.startsWith('--') ? node.style.setProperty(k, v) : (node.style[k] = v);
      } else if (key === 'dataset') {
        for (const [k, v] of Object.entries(value)) if (v !== undefined && v !== null) node.dataset[k] = v;
      } else if (key === 'attrs') {
        for (const [k, v] of Object.entries(value)) if (v !== undefined && v !== null && v !== false) node.setAttribute(k, v === true ? '' : v);
      } else if (key === 'text') {
        node.textContent = value;
      } else if (key === 'html') {
        node.innerHTML = value;
      } else if (key.startsWith('on') && typeof value === 'function') {
        node.addEventListener(key.slice(2).toLowerCase(), value);
      } else if (key.startsWith('aria-') || key.startsWith('data-') || key === 'role' || key === 'for' || key === 'tabindex') {
        node.setAttribute(key, value === true ? 'true' : value);
      } else {
        node[key] = value;
      }
    }
  }
  appendChildren(node, children);
  return node;
}

function appendChildren(node, children) {
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    if (Array.isArray(child)) appendChildren(node, child);
    else node.append(child instanceof Node ? child : String(child));
  }
}

export function clear(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
  return node;
}

/** Reads a File/Blob into a Uint8Array. */
export async function readFileAsBytes(file) {
  return new Uint8Array(await file.arrayBuffer());
}

export function bytesToBlobUrl(bytes, mime = 'application/octet-stream') {
  return URL.createObjectURL(new Blob([bytes], { type: mime }));
}

export async function dataUrlToBytes(dataUrl) {
  const res = await fetch(dataUrl);
  return new Uint8Array(await res.arrayBuffer());
}

export function canvasToBytes(canvas, mime = 'image/png', quality) {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      async (blob) => {
        if (!blob) reject(new Error('The image could not be created from the canvas.'));
        else resolve(new Uint8Array(await blob.arrayBuffer()));
      },
      mime,
      quality
    );
  });
}

/** Loads image bytes/URL into an HTMLImageElement (decoded). */
export function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('The image could not be loaded.'));
    img.src = src;
  });
}

// ---- file-name helpers (Windows paths) ----
export function baseName(path) {
  const parts = String(path || '').split(/[\\/]+/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : '';
}
export function extName(path) {
  const m = /\.([^.\\/]+)$/.exec(baseName(path));
  return m ? m[1].toLowerCase() : '';
}
export function stripExt(name) {
  return String(name || '').replace(/\.[^.\\/]+$/, '');
}
/** Removes characters Windows does not allow in file names. */
export function safeFileName(name, fallback = 'document') {
  const cleaned = String(name || '').replace(/[<>:"/\\|?*\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().replace(/[. ]+$/, '');
  return cleaned || fallback;
}

/**
 * Parses a page-range expression like "1-3, 5, 8-" into sorted unique 0-based indexes.
 * Returns null when the expression is invalid or selects nothing.
 */
export function parsePageRanges(text, pageCount) {
  const out = new Set();
  const parts = String(text || '').split(/[,;]+/).map((s) => s.trim()).filter(Boolean);
  if (!parts.length) return null;
  for (const part of parts) {
    const m = /^(\d+)?\s*(-)?\s*(\d+)?$/.exec(part);
    if (!m || (!m[1] && !m[3])) return null;
    let from = m[1] ? Number(m[1]) : 1;
    let to = m[2] ? (m[3] ? Number(m[3]) : pageCount) : from;
    if (from > to) [from, to] = [to, from];
    if (from < 1 || to > pageCount) return null;
    for (let p = from; p <= to; p++) out.add(p - 1);
  }
  return out.size ? [...out].sort((a, b) => a - b) : null;
}

export function deepClone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

/** Human message from anything thrown. */
export function errorMessage(err) {
  if (!err) return 'An unknown error occurred.';
  if (typeof err === 'string') return err;
  return err.message || String(err);
}

export const util = {
  uid, clamp, round, debounce, throttle, rafThrottle, sleep, nextFrame, escapeHtml, formatBytes, formatNumber,
  formatRelativeTime, formatDateTime, el, clear, readFileAsBytes, bytesToBlobUrl, dataUrlToBytes, canvasToBytes,
  loadImage, baseName, extName, stripExt, safeFileName, parsePageRanges, deepClone, errorMessage,
};
