// Thumbnail service of the organize view: renders pages through viewer.renderPageToCanvas (objects included),
// with a queue that drops requests nobody is waiting for any more ("cancellation") and an LRU cache limited by
// total pixels, shared by every document.
//
//   thumbs.ensure(doc, page, cssWidth, { wanted(), onReady(entry) }) → entry | null
//        returns what the cache has right now (possibly outdated / too small → a fresh render is queued and
//        `onReady` fires when it is done). `wanted()` is asked right before the render starts: false = dropped.
//   thumbs.bump(pageIds) · thumbs.dropDoc(doc) · thumbs.stats()
//
// entry = { canvas, key, width (px), pageId }

import { pageVisualSize } from '../../core/geometry.js';

const BUCKETS = [96, 128, 176, 240, 320, 420, 560, 720];
const PIXEL_BUDGET = 30 * 1024 * 1024; // ≈ 120 MB of canvas memory at most
const CONCURRENCY = 2;

export function createThumbService(ctx) {
  const caches = new Map(); // docId → Map<pageId, entry>
  const revs = new Map(); // pageId → number (content revision: objects / form values)
  const jobs = new Map(); // `${docId}|${pageId}` → job
  const queue = []; // job keys, oldest first
  let running = 0;
  let pixels = 0;
  const counters = { rendered: 0, dropped: 0, evicted: 0, failed: 0, renderMs: 0 };

  const revOf = (page) => revs.get(page.id) || 0;
  /** Everything but the user rotation: an image of the same shape can be shown turned until the fresh one arrives. */
  const shapeOf = (page) => `${page.crop ? [page.crop.x, page.crop.y, page.crop.w, page.crop.h].join(',') : ''}|${page.width}x${page.height}`;
  const keyOf = (page) => `${page.rotation}|${shapeOf(page)}|${revOf(page)}`;
  const bucketFor = (px) => BUCKETS.find((b) => b >= px) || BUCKETS[BUCKETS.length - 1];

  function cacheOf(doc) {
    let cache = caches.get(doc.id);
    if (!cache) {
      cache = new Map();
      caches.set(doc.id, cache);
    }
    return cache;
  }

  function release(entry) {
    pixels -= entry.canvas.width * entry.canvas.height;
    entry.canvas.width = 0;
    entry.canvas.height = 0;
  }

  function store(doc, page, entry) {
    const cache = cacheOf(doc);
    const previous = cache.get(page.id);
    if (previous) {
      cache.delete(page.id);
      if (!previous.canvas.isConnected) release(previous);
      else pixels -= previous.canvas.width * previous.canvas.height; // still on screen for a moment: let the GC take it
    }
    cache.set(page.id, entry);
    pixels += entry.canvas.width * entry.canvas.height;
    if (pixels <= PIXEL_BUDGET) return;
    // Evict the least recently used canvases that are not on screen (other documents first).
    const order = [...caches.entries()].sort((a, b) => (a[0] === doc.id ? 1 : 0) - (b[0] === doc.id ? 1 : 0));
    for (const [, other] of order) {
      for (const [pageId, old] of other) {
        if (pixels <= PIXEL_BUDGET) return;
        if (old === entry || old.canvas.isConnected) continue;
        other.delete(pageId);
        release(old);
        counters.evicted += 1;
      }
    }
  }

  function touch(doc, page, entry) {
    const cache = cacheOf(doc);
    cache.delete(page.id);
    cache.set(page.id, entry);
  }

  function pump() {
    while (running < CONCURRENCY && queue.length) {
      const id = queue.shift();
      const job = jobs.get(id);
      if (!job) continue;
      let wanted = false;
      try {
        wanted = !job.doc.disposed && job.doc.indexOfPage(job.page.id) >= 0 && job.listeners.some((l) => !l.wanted || l.wanted());
      } catch {
        wanted = false;
      }
      if (!wanted) {
        jobs.delete(id);
        counters.dropped += 1;
        continue;
      }
      running += 1;
      job.started = true;
      run(id, job).finally(() => {
        running -= 1;
        pump();
      });
    }
  }

  async function run(id, job) {
    const { doc, page } = job;
    const key = keyOf(page);
    const shape = shapeOf(page);
    const rotation = page.rotation || 0;
    const width = job.width;
    const started = performance.now();
    let canvas = null;
    try {
      const vis = pageVisualSize(page);
      canvas = await ctx.viewer.renderPageToCanvas(doc, page.id, { scale: width / vis.w, withObjects: true });
    } catch (err) {
      counters.failed += 1;
      if (!doc.disposed) console.warn('[organize] thumbnail render failed:', err);
    }
    counters.renderMs += performance.now() - started;
    const current = jobs.get(id);
    if (current === job) jobs.delete(id);
    if (!canvas || doc.disposed) return;
    counters.rendered += 1;
    const entry = { canvas, key, shape, rotation, width, pageId: page.id };
    store(doc, page, entry);
    const stale = keyOf(page) !== key; // the page changed while it was being rendered
    for (const listener of job.listeners) {
      try {
        if (listener.onReady) listener.onReady(entry, stale);
      } catch (err) {
        console.error('[organize] thumbnail onReady failed:', err);
      }
    }
  }

  /**
   * @param cssWidth displayed width of the thumbnail in CSS px
   * @param {{ wanted?: () => boolean, onReady?: (entry, stale) => void }} listener
   */
  function ensure(doc, page, cssWidth, listener = {}) {
    if (!doc || doc.disposed || !page) return null;
    const need = bucketFor(Math.ceil(cssWidth * Math.max(1, window.devicePixelRatio || 1)));
    const key = keyOf(page);
    const entry = cacheOf(doc).get(page.id) || null;
    if (entry) touch(doc, page, entry);
    if (entry && entry.key === key && entry.width >= need) return entry;
    const id = `${doc.id}|${page.id}`;
    const existing = jobs.get(id);
    if (existing && !existing.started) {
      existing.width = Math.max(existing.width, need);
      existing.listeners = [listener];
    } else {
      jobs.set(id, { doc, page, width: need, listeners: [listener], started: false });
      queue.push(id);
    }
    pump();
    return entry;
  }

  /** Marks the content of pages as changed (objects, form values): cached images become outdated. */
  function bump(pageIds) {
    for (const id of pageIds || []) revs.set(id, (revs.get(id) || 0) + 1);
  }

  function dropDoc(doc) {
    if (!doc) return;
    const cache = caches.get(doc.id);
    if (cache) {
      for (const entry of cache.values()) release(entry);
      caches.delete(doc.id);
    }
    for (const [id, job] of jobs) if (job.doc === doc) jobs.delete(id);
    if (Array.isArray(doc.pages)) for (const page of doc.pages) revs.delete(page.id);
  }

  ctx.bus.on('doc:changed', (e) => {
    if (e && e.kind === 'objects') bump(e.pageIds);
  });
  ctx.bus.on('doc:closed', (e) => dropDoc(e && e.doc));

  return {
    ensure,
    bump,
    dropDoc,
    keyOf,
    shapeOf,
    stats() {
      let cached = 0;
      for (const cache of caches.values()) cached += cache.size;
      return { cached, pixels, queued: queue.length, running, ...counters };
    },
    whenIdle() {
      return new Promise((resolve) => {
        const check = () => (running === 0 && queue.length === 0 ? resolve() : setTimeout(check, 30));
        check();
      });
    },
  };
}
