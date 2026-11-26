// window.bla for the WEB build (iPad / iPhone / Mac in Safari, Chrome, Edge) — same surface as app/main/preload.js.
// Loaded as a module BEFORE js/app.js (scripts/build-web.ps1 injects it into renderer/index.html).
//
// Files live in a small virtual file system of forward-slash paths:
//   /Opened/<name>       a file the user picked or dropped (File object, or a FileSystemFileHandle on Chrome)
//   /Saved/<name>        a save target chosen with showSaveFilePicker (Chrome/Edge desktop)
//   /Folder-<n>/<name>   inside a folder chosen with showDirectoryPicker (Chrome/Edge desktop)
//   /Downloads/<name>    everywhere else (Safari): writing the file DOWNLOADS it (iPad: Files → Downloads)
// Every written file also stays in memory, so the app can read it back during the session.
// Recent files are cached in IndexedDB (bytes included) so they can be reopened on iPad.

const APP_VERSION = '1.1.1'; // replaced by build-web.ps1
const MAX_RECENT = 15;
const MAX_RECENT_BYTES = 60 * 1024 * 1024;

// ------------------------------------------------------------------ errors
const errorCodes = new Map();
function fail(code, message) {
  errorCodes.delete(message);
  errorCodes.set(message, code);
  if (errorCodes.size > 200) errorCodes.delete(errorCodes.keys().next().value);
  return new Error(message);
}

function toBytes(value) {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  throw new TypeError('Data must be a Uint8Array.');
}

// ------------------------------------------------------------------ paths
const SEP_RE = /[\\/]+/;
const trimTrailing = (p) => (p.length > 1 ? p.replace(/[\\/]+$/, '') : p);
function basename(p) {
  const parts = trimTrailing(String(p)).split(SEP_RE);
  return parts[parts.length - 1] || '';
}
function dirname(p) {
  const s = trimTrailing(String(p));
  const idx = Math.max(s.lastIndexOf('\\'), s.lastIndexOf('/'));
  if (idx < 0) return '.';
  if (idx === 0) return '/';
  return s.slice(0, idx);
}
function join(...parts) {
  const cleaned = parts.filter((x) => typeof x === 'string' && x.length);
  if (!cleaned.length) return '.';
  let out = cleaned[0];
  for (const part of cleaned.slice(1)) out = `${out.replace(/[\\/]+$/, '')}/${part.replace(/^[\\/]+/, '')}`;
  return out.replace(/\\/g, '/');
}
const key = (p) => String(p).replace(/\\/g, '/').toLowerCase();

// ------------------------------------------------------------------ feature detection
// ?safari in the URL simulates Safari (no File System Access API) on Chrome, for testing
const simulateSafari = new URLSearchParams(location.search).has('safari');
const hasOpenPicker = !simulateSafari && typeof window.showOpenFilePicker === 'function';
const hasSavePicker = !simulateSafari && typeof window.showSaveFilePicker === 'function';
const hasDirPicker = !simulateSafari && typeof window.showDirectoryPicker === 'function';
const isApple = /Mac|iPhone|iPad|iPod/.test(navigator.platform || '') || (navigator.userAgent.includes('Mac') && navigator.maxTouchPoints > 1);

// ------------------------------------------------------------------ virtual files
/** key → { path, bytes?, file?, handle?, mtimeMs, loader? } */
const files = new Map();
/** '/Folder-n' (lower) → FileSystemDirectoryHandle */
const folders = new Map();
let folderCounter = 0;

/** A path is free when no file uses it, or only a stale entry (recent-list copy / earlier pick) that no open tab shows. */
function pathInUse(path) {
  const entry = files.get(key(path));
  if (!entry) return false;
  const docs = window.__bla && window.__bla.docs;
  return !!(docs && typeof docs.findByPath === 'function' && docs.findByPath(path));
}

function uniquePath(dir, name) {
  let path = `${dir}/${name}`;
  let n = 2;
  while (pathInUse(path)) {
    path = `${dir} (${n})/${name}`;
    n += 1;
  }
  return path;
}

function registerFile(file, handle) {
  // the same File/handle picked again → same path (so the app sees it is already open)
  for (const entry of files.values()) {
    if (entry.file === file && file) return entry.path;
  }
  const path = uniquePath('/Opened', file.name || 'Document.pdf');
  files.set(key(path), { path, file, handle: handle || null, mtimeMs: file.lastModified || Date.now() });
  return path;
}

function folderOf(path) {
  const dir = key(dirname(path));
  return folders.get(dir) || null;
}

async function readEntry(entry) {
  if (entry.bytes) return entry.bytes;
  if (entry.loader) {
    entry.bytes = await entry.loader();
    return entry.bytes;
  }
  if (entry.file) return new Uint8Array(await entry.file.arrayBuffer());
  if (entry.handle) return new Uint8Array(await (await entry.handle.getFile()).arrayBuffer());
  throw fail('ENOENT', `“${basename(entry.path)}” was not found. It may have been moved or deleted.`);
}

function mimeFor(name) {
  const ext = (/\.([a-z0-9]+)$/i.exec(name) || [])[1] || '';
  return {
    pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', txt: 'text/plain', json: 'application/json',
  }[ext.toLowerCase()] || 'application/octet-stream';
}

const isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.userAgent.includes('Mac') && navigator.maxTouchPoints > 1);

/** "Show in Folder" / "Open Folder" in a browser: say where the files went. */
function showWhereHint(path) {
  const ctx = window.__bla;
  if (!ctx || !ctx.ui) return;
  const p = String(path || '');
  const folder = p.startsWith('/Downloads') || p.startsWith('/Opened') || !p
    ? (isIOS ? 'the Files app → Downloads' : 'your Downloads folder')
    : `the folder “${basename(dirname(p)) || basename(p)}” you chose`;
  ctx.ui.toast(`The files are in ${folder}.`, { type: 'info', timeout: 6000 });
}

let downloadHintShown = false;
function download(name, bytes) {
  const blob = new Blob([bytes], { type: mimeFor(name) });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.rel = 'noopener';
  a.style.display = 'none';
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
  if (!downloadHintShown) {
    downloadHintShown = true;
    const ctx = window.__bla;
    const where = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.userAgent.includes('Mac') && navigator.maxTouchPoints > 1)
      ? 'Files app → Downloads'
      : 'your Downloads folder';
    if (ctx && ctx.ui) ctx.ui.toast(`Files are saved by downloading them to ${where}.`, { type: 'info', timeout: 7000 });
  }
}

// queue downloads a little apart: Safari drops some when many start in the same tick
let downloadChain = Promise.resolve();
function queueDownload(name, bytes) {
  downloadChain = downloadChain.then(() => {
    download(name, bytes);
    return new Promise((r) => setTimeout(r, 350));
  });
  return downloadChain;
}

async function writeHandle(handle, bytes) {
  if (handle.queryPermission && (await handle.queryPermission({ mode: 'readwrite' })) !== 'granted') {
    const res = handle.requestPermission ? await handle.requestPermission({ mode: 'readwrite' }) : 'denied';
    if (res !== 'granted') throw fail('EACCES', 'Permission to write this file was not given.');
  }
  const w = await handle.createWritable();
  await w.write(bytes);
  await w.close();
}

// ------------------------------------------------------------------ file input fallback
function acceptFor(filters) {
  const exts = [];
  for (const f of filters || []) for (const e of f.extensions || []) if (e !== '*') exts.push(`.${e}`);
  return exts.join(',');
}

function pickWithInput(opts) {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = !!opts.multi;
    const accept = acceptFor(opts.filters);
    if (accept) input.accept = accept;
    input.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
    let done = false;
    const finish = (list) => {
      if (done) return;
      done = true;
      input.remove();
      resolve(list);
    };
    input.addEventListener('change', () => finish([...(input.files || [])]));
    input.addEventListener('cancel', () => finish([]));
    document.body.append(input);
    input.click();
  });
}

function pickerTypes(filters) {
  const types = [];
  for (const f of filters || []) {
    const exts = (f.extensions || []).filter((e) => e !== '*').map((e) => `.${e}`);
    if (!exts.length) continue;
    types.push({ description: f.name, accept: { [mimeFor(`x${exts[0]}`)]: exts } });
  }
  return types;
}

const isAbort = (err) => err && (err.name === 'AbortError' || err.name === 'NotAllowedError');

// ------------------------------------------------------------------ store (localStorage)
const STORE_PREFIX = 'bla-pdf:';

// First visit on a narrow screen (iPad portrait, iPhone): start with both side panes closed so the page gets the room.
try {
  if (localStorage.getItem(`${STORE_PREFIX}settings`) === null && Math.min(window.innerWidth, screen.width || 9999) < 1000) {
    const phone = Math.min(window.innerWidth, screen.width || 9999) < 700;
    localStorage.setItem(`${STORE_PREFIX}settings`, JSON.stringify({ toolsPanelCollapsed: true, sidebar: { collapsed: phone } }));
  }
} catch { /* storage unavailable */ }
const RESERVED = new Set(['recent', 'window', 'dialog-state', 'fonts-cache']);
const store = {
  get: async (k, fallback) => {
    if (RESERVED.has(k)) throw fail('EINVAL', `The key "${k}" is reserved by the app.`);
    try {
      const raw = localStorage.getItem(STORE_PREFIX + k);
      return raw === null ? (fallback === undefined ? null : fallback) : JSON.parse(raw);
    } catch {
      return fallback === undefined ? null : fallback;
    }
  },
  set: async (k, value) => {
    if (RESERVED.has(k)) throw fail('EINVAL', `The key "${k}" is reserved by the app.`);
    try {
      localStorage.setItem(STORE_PREFIX + k, JSON.stringify(value === undefined ? null : value));
    } catch {
      /* private mode / quota: settings just do not persist */
    }
    return true;
  },
};

// ------------------------------------------------------------------ recent (IndexedDB)
let dbPromise = null;
function db() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open('bla-pdf', 1);
      req.onupgradeneeded = () => {
        req.result.createObjectStore('recent', { keyPath: 'id' });
        req.result.createObjectStore('blobs');
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    }).catch((err) => {
      console.warn('[bla-web] IndexedDB unavailable:', err);
      return null;
    });
  }
  return dbPromise;
}
async function tx(storeName, mode, fn) {
  const d = await db();
  if (!d) return null;
  return new Promise((resolve, reject) => {
    const t = d.transaction(storeName, mode);
    const s = t.objectStore(storeName);
    let result;
    Promise.resolve(fn(s)).then((r) => { result = r; });
    t.oncomplete = () => resolve(result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}
const reqP = (req) => new Promise((resolve, reject) => { req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error); });

async function recentAll() {
  try {
    const list = (await tx('recent', 'readonly', (s) => reqP(s.getAll()))) || [];
    return list.sort((a, b) => b.openedAt - a.openedAt);
  } catch {
    return [];
  }
}

function recentLoader(id) {
  return async () => {
    const bytes = await tx('blobs', 'readonly', (s) => reqP(s.get(id)));
    if (!bytes) throw fail('ENOENT', 'This recent file is no longer stored on this device.');
    return toBytes(bytes);
  };
}

const recent = {
  list: async () => {
    const list = await recentAll();
    return list.map((e) => {
      // make the path readable again in this session
      if (!files.has(key(e.path))) files.set(key(e.path), { path: e.path, mtimeMs: e.mtimeMs, loader: recentLoader(e.id) });
      return { path: e.path, name: basename(e.path), dir: dirname(e.path), size: e.size, mtimeMs: e.mtimeMs, openedAt: e.openedAt };
    });
  },
  add: async (path) => {
    const entry = files.get(key(path));
    if (!entry) return true;
    try {
      const bytes = await readEntry(entry);
      if (bytes.length > MAX_RECENT_BYTES) return true;
      const id = key(path);
      const all = await recentAll();
      const keep = all.filter((e) => e.id !== id);
      const drop = keep.slice(MAX_RECENT - 1);
      await tx('recent', 'readwrite', (s) => {
        s.put({ id, path: entry.path, size: bytes.length, mtimeMs: entry.mtimeMs || Date.now(), openedAt: Date.now() });
        for (const e of drop) s.delete(e.id);
      });
      await tx('blobs', 'readwrite', (s) => {
        s.put(bytes.slice(), id);
        for (const e of drop) s.delete(e.id);
      });
    } catch (err) {
      console.warn('[bla-web] recent.add failed:', err);
    }
    return true;
  },
  remove: async (path) => {
    const id = key(path);
    await tx('recent', 'readwrite', (s) => s.delete(id)).catch(() => {});
    await tx('blobs', 'readwrite', (s) => s.delete(id)).catch(() => {});
    return true;
  },
  clear: async () => {
    await tx('recent', 'readwrite', (s) => s.clear()).catch(() => {});
    await tx('blobs', 'readwrite', (s) => s.clear()).catch(() => {});
    return true;
  },
};

// ------------------------------------------------------------------ printing (render pages into this document, then window.print)
async function print(pdfBytes, opts = {}) {
  const pdfjsLib = await import('../vendor/pdfjs/build/pdf.min.mjs');
  const { PDFJS_WORKER_SRC, pdfjsDocumentOptions } = await import('../renderer/js/core/pdfjs-env.js');
  pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER_SRC;
  const task = pdfjsLib.getDocument({ data: toBytes(pdfBytes).slice(), ...pdfjsDocumentOptions() });
  const root = document.createElement('div');
  root.id = 'bla-print-root';
  const urls = [];
  try {
    const pdf = await task.promise;
    const dpi = pdf.numPages > 80 ? 110 : pdf.numPages > 30 ? 130 : 170;
    for (let n = 1; n <= pdf.numPages; n++) {
      const page = await pdf.getPage(n);
      const base = page.getViewport({ scale: 1 });
      const scale = Math.min(dpi / 72, 3600 / Math.max(base.width, base.height), Math.sqrt((12 * 1e6) / (base.width * base.height)));
      const viewport = page.getViewport({ scale });
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.floor(viewport.width));
      canvas.height = Math.max(1, Math.floor(viewport.height));
      await page.render({ canvas, viewport, intent: 'print', background: '#ffffff' }).promise;
      const blob = await new Promise((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('The page could not be rendered.'))), 'image/jpeg', 0.92));
      canvas.width = 0;
      canvas.height = 0;
      page.cleanup();
      const img = new Image();
      img.alt = '';
      img.src = URL.createObjectURL(blob);
      urls.push(img.src);
      await img.decode();
      const sheet = document.createElement('div');
      sheet.className = `bla-sheet ${base.width > base.height ? 'is-landscape' : 'is-portrait'}`;
      sheet.append(img);
      root.append(sheet);
    }
  } catch (err) {
    throw fail('EPRINT', (err && err.message) || 'The document could not be printed.');
  } finally {
    task.destroy().catch(() => {});
  }
  document.body.append(root);
  const oldTitle = document.title;
  if (opts.title) document.title = opts.title;
  document.documentElement.classList.add('bla-printing');
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  try {
    window.print();
  } finally {
    // Safari returns from print() before the sheet closes on iPad; keep the pages until focus returns
    const cleanup = () => {
      document.documentElement.classList.remove('bla-printing');
      document.title = oldTitle;
      root.remove();
      for (const u of urls) URL.revokeObjectURL(u);
    };
    window.addEventListener('afterprint', cleanup, { once: true });
    setTimeout(() => { if (root.isConnected) cleanup(); }, 120_000);
  }
  return { printed: true };
}

// ------------------------------------------------------------------ in-page menu bar (replaces the native menu)
let menuTemplate = [];
let menuBar = null;
const stripMnemonic = (label) => String(label || '').replace(/&&/g, '\u0000').replace(/&/g, '').replace(/\u0000/g, '&');

// desktop-only commands that mean nothing in a browser tab
const HIDDEN_COMMANDS = new Set(['app.quit', 'file.showInFolder', 'app.devtools', 'app.checkUpdate']);

function templateToItems(list, nested = false) {
  const items = [];
  for (const it of list) {
    if (it.type === 'separator') items.push({ separator: true });
    else if (it.role) continue; // cut/copy/paste: the OS provides them
    else if (Array.isArray(it.submenu)) {
      items.push({ separator: true }, { heading: stripMnemonic(it.label) });
      items.push(...templateToItems(it.submenu, true));
      items.push({ separator: true });
    } else if (it.id && !HIDDEN_COMMANDS.has(it.id)) items.push({ command: it.id });
  }
  if (nested) return items;
  // no leading / trailing / doubled separators, no heading directly followed by a separator
  const clean = [];
  for (const it of items) {
    if (it.separator && (!clean.length || clean[clean.length - 1].separator)) continue;
    clean.push(it);
  }
  while (clean.length && clean[clean.length - 1].separator) clean.pop();
  return clean.filter((it, i) => !(it.heading && (!clean[i + 1] || clean[i + 1].separator)));
}

function renderMenuBar() {
  const strip = document.querySelector('header.tabstrip');
  if (!strip) return;
  if (!menuBar || !menuBar.isConnected) {
    menuBar = document.createElement('nav');
    menuBar.className = 'web-menubar';
    menuBar.setAttribute('aria-label', 'Menu');
    strip.prepend(menuBar);
  }
  menuBar.replaceChildren();
  for (const top of menuTemplate) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'web-menubar-item';
    b.textContent = stripMnemonic(top.label);
    b.addEventListener('click', () => {
      const ctx = window.__bla;
      if (!ctx || !ctx.ui || !ctx.ui.popupMenu) return;
      b.classList.add('is-open');
      Promise.resolve(ctx.ui.popupMenu(b, templateToItems(top.submenu || []), { align: 'start', side: 'bottom' })).finally(() => b.classList.remove('is-open'));
    });
    menuBar.append(b);
  }
}

// ------------------------------------------------------------------ events
const listeners = { 'menu-command': new Set(), 'open-files': new Set(), 'combine-files': new Set(), 'before-close': new Set() };
const pendingOpen = [];
let dirty = false;

window.addEventListener('beforeunload', (e) => {
  if (!dirty) return;
  e.preventDefault();
  e.returnValue = '';
});

// PWA "Open with" on Chrome/Edge desktop (manifest file_handlers)
if ('launchQueue' in window) {
  window.launchQueue.setConsumer(async (params) => {
    if (!params.files || !params.files.length) return;
    const paths = [];
    for (const h of params.files) {
      try {
        paths.push(registerFile(await h.getFile(), h));
      } catch { /* ignore */ }
    }
    if (!paths.length) return;
    if (listeners['open-files'].size) for (const cb of listeners['open-files']) cb(paths);
    else pendingOpen.push(...paths);
  });
}

// ------------------------------------------------------------------ the bridge
const bla = {
  app: {
    info: async () => ({
      name: 'BLA PDF',
      version: APP_VERSION,
      platform: 'web',
      isTest: false,
      userDataPath: '',
      web: { apple: isApple, standalone: matchMedia('(display-mode: standalone)').matches || navigator.standalone === true },
      versions: { browser: navigator.userAgent },
    }),
  },
  dialog: {
    openFiles: async (opts = {}) => {
      let picked = [];
      if (hasOpenPicker) {
        try {
          const types = pickerTypes(opts.filters);
          const handles = await window.showOpenFilePicker({ multiple: !!opts.multi, ...(types.length ? { types, excludeAcceptAllOption: false } : {}) });
          for (const h of handles) picked.push({ file: await h.getFile(), handle: h });
        } catch (err) {
          if (isAbort(err)) return [];
          picked = (await pickWithInput(opts)).map((file) => ({ file }));
        }
      } else {
        picked = (await pickWithInput(opts)).map((file) => ({ file }));
      }
      if (!opts.multi) picked = picked.slice(0, 1);
      return picked.map(({ file, handle }) => ({ path: registerFile(file, handle), name: file.name, size: file.size }));
    },
    saveFile: async (opts = {}) => {
      const name = basename(opts.defaultPath || '') || 'Document.pdf';
      if (hasSavePicker) {
        try {
          const types = pickerTypes(opts.filters);
          const handle = await window.showSaveFilePicker({ suggestedName: name, ...(types.length ? { types } : {}) });
          const path = uniquePath('/Saved', handle.name);
          files.set(key(path), { path, handle, mtimeMs: Date.now() });
          return path;
        } catch (err) {
          if (isAbort(err)) return null;
        }
      }
      // Safari: ask for the name in the app's own dialog, then download
      const ctx = window.__bla;
      let chosen = name;
      if (ctx && ctx.ui && ctx.ui.form) {
        const res = await ctx.ui.form({
          title: opts.title || 'Save As',
          width: 420,
          fields: [{ name: 'name', label: 'File name', type: 'text', value: name, required: true }],
          submitLabel: 'Download',
        }).catch(() => undefined);
        if (res === undefined) chosen = name;
        else if (!res) return null;
        else chosen = String(res.name || name).trim() || name;
        const ext = (/\.[a-z0-9]+$/i.exec(name) || [''])[0];
        if (ext && !chosen.toLowerCase().endsWith(ext.toLowerCase())) chosen += ext;
      }
      return `/Downloads/${chosen.replace(/[\\/:*?"<>|]+/g, '_')}`;
    },
    pickFolder: async () => {
      if (hasDirPicker) {
        try {
          const dir = await window.showDirectoryPicker({ mode: 'readwrite' });
          folderCounter += 1;
          const path = `/${dir.name || `Folder-${folderCounter}`}`;
          const unique = folders.has(key(path)) ? `${path} (${folderCounter})` : path;
          folders.set(key(unique), dir);
          return unique;
        } catch (err) {
          if (isAbort(err)) return null;
        }
      }
      return '/Downloads';
    },
    message: async (opts = {}) => {
      const buttons = Array.isArray(opts.buttons) && opts.buttons.length ? opts.buttons : ['OK'];
      if (buttons.length <= 1) {
        window.alert([opts.message, opts.detail].filter(Boolean).join('\n\n'));
        return 0;
      }
      return window.confirm([opts.message, opts.detail].filter(Boolean).join('\n\n')) ? 0 : (Number.isInteger(opts.cancelId) ? opts.cancelId : buttons.length - 1);
    },
  },
  fs: {
    read: async (path) => {
      const entry = files.get(key(path));
      if (entry) return readEntry(entry);
      const dir = folderOf(path);
      if (dir) {
        try {
          const fh = await dir.getFileHandle(basename(path));
          return new Uint8Array(await (await fh.getFile()).arrayBuffer());
        } catch { /* fall through */ }
      }
      throw fail('ENOENT', `File "${basename(path)}" was not found. It may have been moved or deleted.`);
    },
    write: async (path, data) => {
      const bytes = toBytes(data).slice();
      const name = basename(path);
      const k = key(path);
      const entry = files.get(k);
      const dir = folderOf(path);
      let delivered = false;
      if (dir) {
        const fh = await dir.getFileHandle(name, { create: true });
        await writeHandle(fh, bytes);
        delivered = true;
      } else if (entry && entry.handle && entry.handle.createWritable) {
        try {
          await writeHandle(entry.handle, bytes);
          delivered = true;
        } catch (err) {
          console.warn('[bla-web] writing through the file handle failed, downloading instead:', err);
        }
      }
      if (!delivered) await queueDownload(name, bytes);
      files.set(k, { path: entry ? entry.path : path.replace(/\\/g, '/'), bytes, handle: entry ? entry.handle : null, mtimeMs: Date.now() });
      return { size: bytes.length };
    },
    stat: async (path) => {
      const entry = files.get(key(path));
      if (entry) {
        const size = entry.bytes ? entry.bytes.length : entry.file ? entry.file.size : 0;
        return { exists: true, size, mtimeMs: entry.mtimeMs || 0, isDirectory: false };
      }
      if (folders.has(key(path))) return { exists: true, size: 0, mtimeMs: 0, isDirectory: true };
      const dir = folderOf(path);
      if (dir) {
        try {
          const f = await (await dir.getFileHandle(basename(path))).getFile();
          return { exists: true, size: f.size, mtimeMs: f.lastModified, isDirectory: false };
        } catch { /* missing */ }
      }
      return { exists: false, size: 0, mtimeMs: 0, isDirectory: false };
    },
    pathForFile: async (file) => (file && typeof file.arrayBuffer === 'function' ? registerFile(file, null) : ''),
    join,
    basename,
    dirname,
  },
  recent,
  store,
  fonts: {
    list: async () => [],
    read: async () => { throw fail('ENOENT', 'System fonts are not available in the web version.'); },
  },
  shell: {
    openExternal: async (url) => {
      if (/^(https?:|mailto:)/i.test(String(url))) window.open(String(url), '_blank', 'noopener');
      return true;
    },
    showItemInFolder: async (path) => {
      showWhereHint(path);
      return true;
    },
    openPath: async (path) => {
      const entry = files.get(key(path));
      if (!entry) showWhereHint(path);
      else {
        const bytes = await readEntry(entry);
        const url = URL.createObjectURL(new Blob([bytes], { type: mimeFor(entry.path) }));
        window.open(url, '_blank', 'noopener');
        setTimeout(() => URL.revokeObjectURL(url), 120_000);
      }
      return true;
    },
  },
  print,
  menu: {
    set: async (template) => {
      menuTemplate = Array.isArray(template) ? template : [];
      renderMenuBar();
      return true;
    },
  },
  window: {
    setTitle: async (title) => {
      document.title = String(title || 'BLA PDF');
      return true;
    },
    setDirty: async (value) => {
      dirty = !!value;
      return true;
    },
    confirmClose: async () => true,
    toggleFullScreen: async () => {
      try {
        if (document.fullscreenElement) await document.exitFullscreen();
        else await document.documentElement.requestFullscreen();
      } catch { /* not supported (iPhone) */ }
      return true;
    },
    toggleDevTools: async () => true,
  },
  update: {
    // The web version updates itself (service worker); there is no installer.
    check: async () => ({ status: 'current', current: APP_VERSION }),
    install: async () => { throw fail('EINVAL', 'The web version updates automatically.'); },
    restart: async () => { location.reload(); return true; },
    openFolder: async () => true,
  },
  errorCode: (err) => {
    const message = typeof err === 'string' ? err : err && typeof err.message === 'string' ? err.message : '';
    return errorCodes.get(message) || null;
  },
  on: (name, cb) => {
    if (!listeners[name] || typeof cb !== 'function') throw new TypeError(`Unknown event: ${String(name)}`);
    listeners[name].add(cb);
    if (name === 'open-files' && pendingOpen.length) {
      const paths = pendingOpen.splice(0);
      setTimeout(() => cb(paths), 0);
    }
    return () => listeners[name].delete(cb);
  },
  /** Web-only extras. */
  web: { isApple, hasSavePicker, hasDirPicker },
};

window.bla = bla;
document.documentElement.classList.add('is-web');
if (isApple) document.documentElement.classList.add('is-apple');

// ------------------------------------------------------------------ service worker (offline + updates)
if ('serviceWorker' in navigator && window.isSecureContext) {
  navigator.serviceWorker.register('../sw.js', { scope: '../' }).then((reg) => {
    reg.addEventListener('updatefound', () => {
      const nw = reg.installing;
      if (!nw) return;
      nw.addEventListener('statechange', () => {
        if (nw.state === 'installed' && navigator.serviceWorker.controller) {
          const ctx = window.__bla;
          if (ctx && ctx.ui) {
            ctx.ui.toast('A new version of BLA PDF is ready.', {
              type: 'info',
              timeout: 0,
              action: {
                label: 'Reload',
                run: () => {
                  navigator.serviceWorker.addEventListener('controllerchange', () => location.reload(), { once: true });
                  nw.postMessage('skip-waiting');
                },
              },
            });
          }
        }
      });
    });
  }).catch((err) => console.warn('[bla-web] service worker:', err));
}
