// DocModel — one open document (ARCHITECTURE.md §4.3–4.5, real API in §8 "F2").
//
// The source bytes are never modified. Everything the user does lives in this model (page list, per-page
// objects, metadata) and is baked into a PDF only by the exporter.
//
// Immutability rules that make undo cheap and safe:
//   * `page.objects` is a frozen array of deep-frozen plain objects. Mutations go through doc.addObject /
//     updateObject / removeObjects, which REPLACE the array (and the object) — never edit them in place.
//     Re-read `page.objects` after every `doc:changed`.
//   * PageModel instances keep their identity for the whole session (also across undo/redo), `doc.pages` is the
//     same array instance for the whole session.
//   * Undo snapshots share the frozen records, so a step costs O(pages), not O(objects).
//
// Dirty tracking: every committed transaction gets a revision number; `doc.dirty` is true when the current
// revision differs from the one that was saved (so undoing back to the saved state clears the flag), or when
// form values were edited since the last save, or after doc.markDirty().

import { uid, clamp } from './util.js';
import { createHistory, DEFAULT_HISTORY_LIMIT } from './history.js';
import { loadSource, disposeSource } from './sources.js';
import { normalizeRotation } from './geometry.js';

const EMPTY_OBJECTS = Object.freeze([]);
const META_KEYS = ['title', 'author', 'subject', 'keywords'];
const IMAGE_MIMES = new Set(['image/png', 'image/jpeg']);

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze(value[key]);
  }
  return value;
}

/** Plain-JSON copy (drops functions/undefined), so stored objects never alias caller-owned data. */
function cloneJson(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

class PageModel {
  constructor(fields) {
    Object.assign(this, fields);
    // Cached frozen record of the current state; null = stale. Not enumerable so the model stays plain to inspect.
    Object.defineProperty(this, '_rec', { value: null, writable: true, enumerable: false });
  }
}

function recordOf(page) {
  if (!page._rec) {
    page._rec = Object.freeze({
      id: page.id,
      sourceId: page.sourceId,
      sourceIndex: page.sourceIndex,
      blank: page.blank,
      rotation: page.rotation,
      crop: page.crop,
      objects: page.objects,
      width: page.width,
      height: page.height,
    });
  }
  return page._rec;
}

/** What changed between two snapshots. */
function diffSnapshots(a, b) {
  const pageIds = new Set();
  const objectPageIds = new Set();
  const added = [];
  const removed = [];
  let structure = a.pages.length !== b.pages.length;

  const before = new Map();
  for (const rec of a.pages) before.set(rec.id, rec);
  const afterIds = new Set();
  for (let i = 0; i < b.pages.length; i++) {
    const rb = b.pages[i];
    afterIds.add(rb.id);
    const ra = before.get(rb.id);
    if (!ra) {
      structure = true;
      added.push(rb.id);
      pageIds.add(rb.id);
      continue;
    }
    if (!a.pages[i] || a.pages[i].id !== rb.id) {
      structure = true;
      pageIds.add(rb.id);
    }
    if (ra === rb) continue;
    if (ra.rotation !== rb.rotation || ra.crop !== rb.crop || ra.width !== rb.width || ra.height !== rb.height || ra.sourceId !== rb.sourceId || ra.sourceIndex !== rb.sourceIndex) {
      pageIds.add(rb.id);
    }
    if (ra.objects !== rb.objects) objectPageIds.add(rb.id);
  }
  for (const ra of a.pages) {
    if (!afterIds.has(ra.id)) {
      structure = true;
      removed.push(ra.id);
    }
  }
  const pages = structure || pageIds.size > 0;
  const meta = a.meta !== b.meta;
  return { pages, pageIds, added, removed, objectPageIds, meta, any: pages || objectPageIds.size > 0 || meta };
}

export class DocModel {
  #ctx;
  #history;
  #registry = new Map(); // every PageModel ever created in this document, by id (stable identity across undo)
  #txDepth = 0;
  #rev = 0;
  #revCounter = 0;
  #savedRev = 0;
  #formRev = 0;
  #savedFormRev = 0;
  #forcedDirty = false;
  #lastDirty = false;
  #pageIndex = null; // Map<pageId, index>
  #objectIndex = null; // Map<objectId, pageId>
  #metaRec;
  #disposed = false;

  constructor(ctx, { name = 'Untitled', filePath = null, historyLimit = DEFAULT_HISTORY_LIMIT } = {}) {
    this.#ctx = ctx;
    this.#history = createHistory({ limit: historyLimit });
    this.id = uid('doc');
    this.name = name;
    this.filePath = filePath;
    this.meta = { title: '', author: '', subject: '', keywords: '' };
    this.#metaRec = Object.freeze({ ...this.meta });
    /** @type {Map<string, object>} */
    this.sources = new Map();
    /** @type {Map<string, object>} */
    this.assets = new Map();
    /** @type {PageModel[]} */
    this.pages = [];
    /** Source the document was opened from (bookmarks are read from it); null for documents created empty. */
    this.primarySourceId = null;
    /** Free-form per-document UI state (zoom, scroll position, thumbnail selection, …). Not part of undo. */
    this.viewState = {};
    /**
     * Password protection written when the document is saved (see setSecurity). Frozen; not part of undo.
     * { mode: 'none' } | { mode: 'password', userPassword, ownerPassword, permissions, inherited }
     */
    this.security = Object.freeze({ mode: 'none' });
    this.isDocModel = true;
  }

  // ------------------------------------------------------------------ state flags
  get dirty() {
    return this.#forcedDirty || this.#rev !== this.#savedRev || this.#formRev !== this.#savedFormRev;
  }
  get disposed() {
    return this.#disposed;
  }
  get pageCount() {
    return this.pages.length;
  }
  get canUndo() {
    return this.#txDepth === 0 && this.#history.canUndo;
  }
  get canRedo() {
    return this.#txDepth === 0 && this.#history.canRedo;
  }
  get undoLabel() {
    return this.#history.undoLabel;
  }
  get redoLabel() {
    return this.#history.redoLabel;
  }
  /** True when form fields were edited since the last save (those edits are not part of undo). */
  get formDirty() {
    return this.#formRev !== this.#savedFormRev;
  }

  /** Identifies the current state; pass it to markSaved() when the save finishes (edits made meanwhile stay dirty). */
  saveToken() {
    return { rev: this.#rev, formRev: this.#formRev };
  }

  /** Marks a state (default: the current one) as the saved one. Called by the document manager after a save. */
  markSaved(token) {
    this.#forcedDirty = false;
    this.#savedRev = token ? token.rev : this.#rev;
    this.#savedFormRev = token ? token.formRev : this.#formRev;
    this.#syncDirty();
  }

  /** Forces the dirty flag (e.g. a document assembled in memory that has never been written to disk). */
  markDirty() {
    this.#forcedDirty = true;
    this.#syncDirty();
  }

  /** Forgets all undo steps; with `saved: true` the current state also becomes the clean baseline. */
  resetHistory({ saved = false } = {}) {
    this.#history.clear();
    if (saved) this.markSaved();
  }

  #syncDirty() {
    const now = this.dirty;
    if (now === this.#lastDirty) return;
    this.#lastDirty = now;
    this.#ctx.bus.emit('doc:dirty', { doc: this });
  }

  #assertAlive() {
    if (this.#disposed) throw new Error('This document is already closed.');
  }

  // ------------------------------------------------------------------ snapshots & transactions
  #snapshot() {
    return { pages: this.pages.map(recordOf), meta: this.#metaRec };
  }

  #restore(snap) {
    this.pages.length = 0;
    for (const rec of snap.pages) {
      let page = this.#registry.get(rec.id);
      if (!page) {
        page = new PageModel({ id: rec.id });
        this.#registry.set(rec.id, page);
      }
      page.sourceId = rec.sourceId;
      page.sourceIndex = rec.sourceIndex;
      page.blank = rec.blank;
      page.rotation = rec.rotation;
      page.crop = rec.crop;
      page.objects = rec.objects;
      page.width = rec.width;
      page.height = rec.height;
      page._rec = rec;
      this.pages.push(page);
    }
    this.#metaRec = snap.meta;
    this.meta = { ...snap.meta };
    this.#pageIndex = null;
    this.#objectIndex = null;
  }

  #emit(diff, origin, label) {
    const bus = this.#ctx.bus;
    if (diff.pages) {
      bus.emit('doc:changed', { doc: this, kind: 'pages', pageIds: [...diff.pageIds], added: diff.added, removed: diff.removed, origin, label });
    }
    if (diff.objectPageIds.size) {
      bus.emit('doc:changed', { doc: this, kind: 'objects', pageIds: [...diff.objectPageIds], origin, label });
    }
    if (diff.meta) bus.emit('doc:changed', { doc: this, kind: 'meta', origin, label });
    this.#syncDirty();
  }

  #commit(label, before) {
    const after = this.#snapshot();
    const diff = diffSnapshots(before, after);
    if (!diff.any) return;
    const entry = { label: label || 'Change', before, after, beforeRev: this.#rev, afterRev: ++this.#revCounter };
    this.#history.push(entry);
    this.#rev = entry.afterRev;
    this.#emit(diff, 'do', entry.label);
  }

  /**
   * Groups every mutation made inside `fn` into ONE undo step and one round of `doc:changed` events.
   * `fn` may be async (the step is committed when its promise resolves). If `fn` throws / rejects, the document
   * is rolled back to the state before the transaction. Nested calls join the outer transaction.
   */
  transact(label, fn) {
    this.#assertAlive();
    if (typeof label === 'function') {
      fn = label;
      label = '';
    }
    if (this.#txDepth > 0) {
      this.#txDepth += 1;
      try {
        return fn(this);
      } finally {
        this.#txDepth -= 1;
      }
    }
    const before = this.#snapshot();
    this.#txDepth = 1;
    let result;
    try {
      result = fn(this);
    } catch (err) {
      this.#txDepth = 0;
      this.#restore(before);
      throw err;
    }
    if (result && typeof result.then === 'function') {
      return result.then(
        (value) => {
          this.#txDepth = 0;
          this.#commit(label, before);
          return value;
        },
        (err) => {
          this.#txDepth = 0;
          this.#restore(before);
          throw err;
        }
      );
    }
    this.#txDepth = 0;
    this.#commit(label, before);
    return result;
  }

  undo() {
    if (this.#disposed || this.#txDepth > 0) return false;
    const entry = this.#history.undo();
    if (!entry) return false;
    this.#restore(entry.before);
    this.#rev = entry.beforeRev;
    this.#emit(diffSnapshots(entry.after, entry.before), 'undo', entry.label);
    return true;
  }

  redo() {
    if (this.#disposed || this.#txDepth > 0) return false;
    const entry = this.#history.redo();
    if (!entry) return false;
    this.#restore(entry.after);
    this.#rev = entry.afterRev;
    this.#emit(diffSnapshots(entry.before, entry.after), 'redo', entry.label);
    return true;
  }

  // ------------------------------------------------------------------ lookups
  pageById(id) {
    const index = this.indexOfPage(id);
    return index < 0 ? null : this.pages[index];
  }

  indexOfPage(id) {
    if (!this.#pageIndex) {
      this.#pageIndex = new Map();
      this.pages.forEach((p, i) => this.#pageIndex.set(p.id, i));
    }
    const index = this.#pageIndex.get(id);
    return index === undefined ? -1 : index;
  }

  /** → { obj, page, index } | null */
  findObject(id) {
    if (!this.#objectIndex) {
      this.#objectIndex = new Map();
      for (const page of this.pages) for (const obj of page.objects) this.#objectIndex.set(obj.id, page.id);
    }
    const page = this.pageById(this.#objectIndex.get(id));
    if (!page) return null;
    const index = page.objects.findIndex((o) => o.id === id);
    return index < 0 ? null : { obj: page.objects[index], page, index };
  }

  /** Source of a page, or null for blank pages. */
  sourceOf(page) {
    return page && page.sourceId ? this.sources.get(page.sourceId) || null : null;
  }

  /** pdf.js page proxy of a page (null for blank pages). */
  async pdfPageOf(page) {
    const source = this.sourceOf(page);
    return source ? source.getPage(page.sourceIndex) : null;
  }

  #requirePage(id) {
    const page = this.pageById(id);
    if (!page) throw new Error('Page not found in this document.');
    return page;
  }

  #pagesChanged() {
    this.#pageIndex = null;
    this.#objectIndex = null;
  }

  #setObjects(page, list) {
    page.objects = list.length ? Object.freeze(list) : EMPTY_OBJECTS;
    page._rec = null;
    this.#objectIndex = null;
  }

  #storeObject(obj, id) {
    const copy = cloneJson(obj) || {};
    copy.id = id;
    return deepFreeze(copy);
  }

  #createPage(spec) {
    if (!spec || typeof spec !== 'object') throw new Error('Invalid page specification.');
    const fields = {
      id: uid('page'),
      sourceId: null,
      sourceIndex: null,
      blank: undefined,
      rotation: normalizeRotation(spec.rotation || 0),
      crop: undefined,
      objects: EMPTY_OBJECTS,
      width: 0,
      height: 0,
    };
    if (spec.blank) {
      const width = Number(spec.blank.width);
      const height = Number(spec.blank.height);
      if (!(width > 0) || !(height > 0)) throw new Error('Invalid blank page size.');
      fields.blank = Object.freeze({ width, height });
      fields.width = width;
      fields.height = height;
    } else {
      const source = this.sources.get(spec.sourceId);
      if (!source) throw new Error('Unknown page source. Add it first with doc.addSource().');
      const size = source.pageSizes[spec.sourceIndex];
      if (!size) throw new Error(`Page ${Number(spec.sourceIndex) + 1} does not exist in “${source.name}”.`);
      fields.sourceId = source.id;
      fields.sourceIndex = spec.sourceIndex;
      fields.width = size.width;
      fields.height = size.height;
    }
    if (spec.crop) fields.crop = this.#normalizeCrop(fields, spec.crop);
    if (Array.isArray(spec.objects) && spec.objects.length) {
      fields.objects = Object.freeze(spec.objects.map((o) => this.#storeObject(o, uid('obj'))));
    }
    const page = new PageModel(fields);
    this.#registry.set(page.id, page);
    return page;
  }

  #normalizeCrop(page, rect) {
    const x = clamp(Number(rect.x) || 0, 0, page.width - 1);
    const y = clamp(Number(rect.y) || 0, 0, page.height - 1);
    const w = clamp(Number(rect.w) || 0, 1, page.width - x);
    const h = clamp(Number(rect.h) || 0, 1, page.height - y);
    if (x <= 0.01 && y <= 0.01 && w >= page.width - 0.01 && h >= page.height - 0.01) return undefined;
    return Object.freeze({ x, y, w, h });
  }

  // ------------------------------------------------------------------ sources & assets (not part of undo)
  /**
   * Adds a PDF as a page source. Shows the password dialog when the file is encrypted (unless
   * `interactive: false`). Does NOT insert pages — follow up with insertPages().
   */
  async addSource(bytes, name, opts = {}) {
    this.#assertAlive();
    const source = await loadSource(this.#ctx, bytes, name || 'Document', opts);
    if (this.#disposed) {
      disposeSource(source);
      throw new Error('This document is already closed.');
    }
    const storage = source.pdf.annotationStorage;
    // pdf.js raises onSetModified only on the first change after a reset → reset right away to hear every edit.
    storage.onSetModified = () => {
      storage.resetModified();
      if (source.formMuted > 0 || this.#disposed) return;
      this.#formRev += 1;
      const pageIds = this.pages.filter((p) => p.sourceId === source.id).map((p) => p.id);
      this.#ctx.bus.emit('doc:changed', { doc: this, kind: 'form', sourceId: source.id, pageIds, origin: 'do' });
      this.#syncDirty();
    };
    this.sources.set(source.id, source);
    if (!this.primarySourceId) this.primarySourceId = source.id;
    return source;
  }

  /** Registers an image (PNG/JPEG) used by objects. Fills width/height and a blob: URL for display. */
  async addAsset(bytes, mime) {
    this.#assertAlive();
    if (!(bytes instanceof Uint8Array) || !bytes.length) throw new Error('Image data is empty.');
    if (!IMAGE_MIMES.has(mime)) throw new Error('Unsupported image format. Use PNG or JPEG.');
    const blob = new Blob([bytes], { type: mime });
    let bitmap;
    try {
      bitmap = await createImageBitmap(blob);
    } catch {
      throw new Error('The image could not be read. The file may be corrupt or not a PNG/JPEG.');
    }
    const asset = { id: uid('asset'), mime, bytes, width: bitmap.width, height: bitmap.height, url: URL.createObjectURL(blob) };
    bitmap.close();
    if (this.#disposed) {
      URL.revokeObjectURL(asset.url);
      throw new Error('This document is already closed.');
    }
    this.assets.set(asset.id, asset);
    return asset;
  }

  // ------------------------------------------------------------------ pages
  /**
   * Inserts pages at `atIndex` (0…pageCount; omitted = at the end).
   * spec: { sourceId, sourceIndex } | { blank: { width, height } }, optional rotation, crop, objects (copied, new ids).
   */
  insertPages(atIndex, specs) {
    const list = Array.isArray(specs) ? specs : [specs];
    if (!list.length) return [];
    return this.transact(list.length > 1 ? 'Insert pages' : 'Insert pages', () => {
      const index = clamp(Number.isFinite(atIndex) ? Math.round(atIndex) : this.pages.length, 0, this.pages.length);
      const created = list.map((spec) => this.#createPage(spec));
      this.pages.splice(index, 0, ...created);
      this.#pagesChanged();
      return created;
    });
  }

  /** Removes pages. A document always keeps at least one page: removing all of them throws. */
  removePages(pageIds) {
    const ids = new Set(Array.isArray(pageIds) ? pageIds : [pageIds]);
    return this.transact('Delete pages', () => {
      const remaining = this.pages.filter((p) => !ids.has(p.id));
      const count = this.pages.length - remaining.length;
      if (!count) return 0;
      if (!remaining.length) throw new Error('A document must have at least one page, so not all pages can be deleted.');
      this.pages.length = 0;
      this.pages.push(...remaining);
      this.#pagesChanged();
      return count;
    });
  }

  /**
   * Moves pages (kept in document order) so that they start at gap `toIndex`, where the gap is counted in the
   * CURRENT order: 0 = before the first page, pageCount = after the last page.
   */
  movePages(pageIds, toIndex) {
    const ids = new Set(Array.isArray(pageIds) ? pageIds : [pageIds]);
    return this.transact('Move pages', () => {
      const gap = clamp(Math.round(Number(toIndex) || 0), 0, this.pages.length);
      const moving = [];
      const rest = [];
      let insertAt = 0;
      this.pages.forEach((page, i) => {
        if (ids.has(page.id)) moving.push(page);
        else {
          if (i < gap) insertAt += 1;
          rest.push(page);
        }
      });
      if (!moving.length) return false;
      rest.splice(insertAt, 0, ...moving);
      if (rest.every((p, i) => p === this.pages[i])) return false;
      this.pages.length = 0;
      this.pages.push(...rest);
      this.#pagesChanged();
      return true;
    });
  }

  /** Rotates pages by `delta` degrees clockwise (multiples of 90; negative = counter-clockwise). */
  rotatePages(pageIds, delta) {
    const ids = Array.isArray(pageIds) ? pageIds : [pageIds];
    const step = normalizeRotation(delta);
    if (!step) return;
    this.transact(step === 270 ? 'Rotate pages left' : 'Rotate pages', () => {
      for (const id of ids) {
        const page = this.pageById(id);
        if (!page) continue;
        page.rotation = normalizeRotation(page.rotation + step);
        page._rec = null;
      }
    });
  }

  /** Duplicates pages; every copy is inserted right after its original. Returns the copies in document order. */
  duplicatePages(pageIds) {
    const ids = new Set(Array.isArray(pageIds) ? pageIds : [pageIds]);
    return this.transact('Duplicate pages', () => {
      const copies = [];
      for (let i = this.pages.length - 1; i >= 0; i--) {
        const page = this.pages[i];
        if (!ids.has(page.id)) continue;
        const copy = this.#createPage({
          sourceId: page.sourceId,
          sourceIndex: page.sourceIndex,
          blank: page.blank,
          rotation: page.rotation,
          crop: page.crop,
          objects: page.objects,
        });
        this.pages.splice(i + 1, 0, copy);
        copies.unshift(copy);
      }
      if (copies.length) this.#pagesChanged();
      return copies;
    });
  }

  /** Sets (rect in page space) or clears (null) the visible area of pages. */
  setCrop(pageIds, rect) {
    const ids = Array.isArray(pageIds) ? pageIds : [pageIds];
    this.transact(rect ? 'Crop pages' : 'Remove crop', () => {
      for (const id of ids) {
        const page = this.pageById(id);
        if (!page) continue;
        const next = rect ? this.#normalizeCrop(page, rect) : undefined;
        const same = (!next && !page.crop) || (next && page.crop && next.x === page.crop.x && next.y === page.crop.y && next.w === page.crop.w && next.h === page.crop.h);
        if (same) continue;
        page.crop = next;
        page._rec = null;
      }
    });
  }

  // ------------------------------------------------------------------ objects
  /** Adds an object on top of the page's z-order (or at `opts.index`). Returns the stored (frozen) object. */
  addObject(pageId, obj, opts = {}) {
    return this.transact('Add object', () => {
      const page = this.#requirePage(pageId);
      const wantedId = obj && typeof obj.id === 'string' && obj.id && !this.findObject(obj.id) ? obj.id : uid('obj');
      const stored = this.#storeObject(obj, wantedId);
      const list = [...page.objects];
      const index = Number.isInteger(opts.index) ? clamp(opts.index, 0, list.length) : list.length;
      list.splice(index, 0, stored);
      this.#setObjects(page, list);
      return stored;
    });
  }

  /** Merges `patch` (object or (obj) => object) into an object. Returns the new stored object, or null. */
  updateObject(id, patch) {
    return this.transact('Edit object', () => {
      const found = this.findObject(id);
      if (!found) return null;
      const changes = typeof patch === 'function' ? patch(found.obj) : patch;
      const next = this.#storeObject({ ...found.obj, ...(changes || {}) }, id);
      if (JSON.stringify(next) === JSON.stringify(found.obj)) return found.obj;
      const list = [...found.page.objects];
      list[found.index] = next;
      this.#setObjects(found.page, list);
      return next;
    });
  }

  removeObjects(ids) {
    const set = new Set(Array.isArray(ids) ? ids : [ids]);
    return this.transact('Delete object', () => {
      let count = 0;
      for (const page of this.pages) {
        if (!page.objects.length) continue;
        const kept = page.objects.filter((o) => !set.has(o.id));
        if (kept.length === page.objects.length) continue;
        count += page.objects.length - kept.length;
        this.#setObjects(page, kept);
      }
      return count;
    });
  }

  /** Moves objects to another page (appended on top), keeping their ids. */
  moveObjectsToPage(ids, pageId) {
    const set = new Set(Array.isArray(ids) ? ids : [ids]);
    return this.transact('Move object', () => {
      const target = this.#requirePage(pageId);
      const moved = [];
      for (const page of this.pages) {
        if (page === target || !page.objects.length) continue;
        const kept = [];
        for (const o of page.objects) (set.has(o.id) ? moved : kept).push(o);
        if (kept.length !== page.objects.length) this.#setObjects(page, kept);
      }
      if (moved.length) this.#setObjects(target, [...target.objects, ...moved]);
      return moved.length;
    });
  }

  /** Changes the z-order of one object inside its page (0 = bottom). */
  reorderObject(id, toIndex) {
    return this.transact('Change object order', () => {
      const found = this.findObject(id);
      if (!found) return false;
      const list = [...found.page.objects];
      list.splice(found.index, 1);
      list.splice(clamp(Math.round(toIndex), 0, list.length), 0, found.obj);
      if (list.every((o, i) => o === found.page.objects[i])) return false;
      this.#setObjects(found.page, list);
      return true;
    });
  }

  // ------------------------------------------------------------------ metadata
  setMeta(patch) {
    this.transact('Change document properties', () => {
      const next = { ...this.#metaRec };
      for (const key of META_KEYS) {
        if (patch && patch[key] !== undefined) next[key] = String(patch[key] ?? '');
      }
      if (META_KEYS.every((k) => next[k] === this.#metaRec[k])) return;
      this.#metaRec = Object.freeze(next);
      this.meta = { ...next };
    });
  }

  /** Sets metadata read from the file without creating an undo step or dirtying the document. */
  initMeta(meta) {
    const next = { ...this.#metaRec };
    for (const key of META_KEYS) if (meta && typeof meta[key] === 'string') next[key] = meta[key];
    this.#metaRec = Object.freeze(next);
    this.meta = { ...next };
  }

  // ------------------------------------------------------------------ security (password protection on save)
  /**
   * Sets how the document is protected when it is SAVED (the session itself is never encrypted):
   *   { mode: 'none' } | { mode: 'password', userPassword, ownerPassword?, permissions?, inherited? }
   * `permissions` uses the pdf-lib names (printing: 'highResolution' | 'lowResolution' | false, copying, modifying,
   * annotating, fillingForms, contentAccessibility, documentAssembly); missing entries mean "allowed".
   * Without an owner password: restricted permissions get a random one (nobody can lift them), otherwise the
   * user password doubles as owner password. Not part of undo; marks the document dirty unless `opts.silent`
   * (state read from the file at open). Passwords are kept in memory only — never store or log them.
   */
  setSecurity(security, opts = {}) {
    this.#assertAlive();
    let next = { mode: 'none' };
    if (security && security.mode === 'password' && (security.userPassword || security.ownerPassword)) {
      const p = security.permissions || {};
      const flag = (key) => p[key] !== false;
      const permissions = {
        printing: p.printing === false ? false : p.printing === 'lowResolution' ? 'lowResolution' : 'highResolution',
        copying: flag('copying'),
        modifying: flag('modifying'),
        annotating: flag('annotating'),
        fillingForms: flag('fillingForms'),
        contentAccessibility: flag('contentAccessibility'),
        documentAssembly: flag('documentAssembly'),
      };
      const restricted = permissions.printing !== 'highResolution' || Object.values(permissions).some((v) => v === false);
      const userPassword = String(security.userPassword || '');
      let ownerPassword = security.ownerPassword ? String(security.ownerPassword) : '';
      let ownerGenerated = false;
      if (!ownerPassword) {
        if (restricted || !userPassword) {
          const bytes = crypto.getRandomValues(new Uint8Array(24));
          ownerPassword = Array.from(bytes, (b) => b.toString(36).padStart(2, '0')).join('');
          ownerGenerated = true;
        } else {
          ownerPassword = userPassword;
        }
      }
      next = { mode: 'password', userPassword, ownerPassword, ownerGenerated, permissions: Object.freeze(permissions), restricted, inherited: !!security.inherited };
    }
    this.security = Object.freeze(next);
    if (!opts.silent) this.markDirty();
    this.#ctx.bus.emit('doc:security', { doc: this });
  }

  /** The exporter's `encrypt` option for the current security state (undefined = save without protection). */
  encryptOptions() {
    const s = this.security;
    if (!s || s.mode !== 'password') return undefined;
    return { userPassword: s.userPassword, ownerPassword: s.ownerPassword, permissions: { ...s.permissions } };
  }

  // ------------------------------------------------------------------ lifecycle
  /** Releases pdf.js documents and blob URLs. Called by the document manager when the tab is closed. */
  dispose() {
    if (this.#disposed) return;
    this.#disposed = true;
    for (const asset of this.assets.values()) {
      try {
        URL.revokeObjectURL(asset.url);
      } catch {
        /* ignore */
      }
    }
    for (const source of this.sources.values()) disposeSource(source);
    this.#history.clear();
  }
}

export function isDocModel(value) {
  return value instanceof DocModel;
}
