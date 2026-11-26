// "Cari" — find text in the whole document (side panel, Ctrl+F).
//
// The text of every source page is extracted once (source.pageText, cached) and searched as one string per
// page, so matches may span several text runs. Results are expressed per PageModel, therefore they stay correct
// after pages were reordered, duplicated or rotated (the result list is rebuilt from the cached text).
// Highlights are measured on the rendered text layer (exact glyph boxes) and stored in page space.
//
//   viewer.search.open() · .setQuery(text, { matchCase?, wholeWord? }) → Promise · .next() · .prev() · .clear()
//   viewer.search.count · .activeIndex · .query · .searching · .results (copy)

import { el, debounce } from '../core/util.js';
import { isDocModel } from '../core/docmodel.js';

const MAX_LIST = 300;
const CONTEXT_CHARS = 30;
const WORD_CHAR = /[\p{L}\p{N}_]/u;

function buildRegex(query, matchCase) {
  const pattern = query
    .trim()
    .split(/\s+/)
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('\\s+');
  return new RegExp(pattern, matchCase ? 'gu' : 'giu');
}

function findMatches(text, regex, wholeWord) {
  const out = [];
  regex.lastIndex = 0;
  for (let m = regex.exec(text); m; m = regex.exec(text)) {
    if (!m[0].length) {
      regex.lastIndex += 1;
      continue;
    }
    const start = m.index;
    const end = start + m[0].length;
    if (wholeWord) {
      const before = start > 0 ? text[start - 1] : '';
      const after = end < text.length ? text[end] : '';
      if ((before && WORD_CHAR.test(before)) || (after && WORD_CHAR.test(after))) continue;
    }
    out.push([start, end]);
  }
  return out;
}

const oneLine = (s) => s.replace(/\s+/g, ' ');

export function createSearch(ctx, viewer) {
  let doc = null; // document the results belong to
  let query = '';
  let matchCase = false;
  let wholeWord = false;
  let results = []; // [{ pageId, start, end, before, match, after }]
  let byPage = new Map(); // pageId → result indexes
  let active = -1;
  let runToken = 0;
  let searching = false;
  let progressText = '';
  let panel = null; // DOM references while the panel is visible
  let listedFor = null; // results array currently rendered in the list

  const keyOf = (r) => `${r.pageId}:${r.start}:${r.end}`;

  function saveState() {
    if (doc && !doc.disposed) doc.viewState.search = { query, matchCase, wholeWord };
  }

  // ------------------------------------------------------------------ searching
  async function run({ keepActive = false, reveal: wantReveal = true } = {}) {
    const token = ++runToken;
    const target = viewer.doc;
    const previousKey = keepActive && doc === target && results[active] ? keyOf(results[active]) : null;
    doc = target;
    results = [];
    byPage = new Map();
    active = -1;
    saveState();
    if (!target || !query.trim()) {
      searching = false;
      paint();
      refreshMarks();
      ctx.commands.refresh();
      return 0;
    }
    searching = true;
    progressText = 'Searching…';
    paint();
    const regex = buildRegex(query, matchCase);
    const memo = new Map();
    const pages = [...target.pages];
    const found = [];
    let lastPaint = performance.now();
    for (let i = 0; i < pages.length; i++) {
      const page = pages[i];
      const source = target.sourceOf(page);
      if (!source) continue;
      const key = `${source.id}:${page.sourceIndex}`;
      let entry = memo.get(key);
      if (!entry) {
        let pageText = null;
        try {
          pageText = await source.pageText(page.sourceIndex);
        } catch (err) {
          console.warn(`[search] text of page ${i + 1} could not be read:`, err);
        }
        if (token !== runToken) return -1;
        entry = { text: pageText ? pageText.text : '', matches: pageText ? findMatches(pageText.text, regex, wholeWord) : [] };
        memo.set(key, entry);
      }
      for (const [start, end] of entry.matches) {
        const text = entry.text;
        const from = Math.max(0, start - CONTEXT_CHARS);
        const to = Math.min(text.length, end + CONTEXT_CHARS);
        found.push({
          pageId: page.id,
          start,
          end,
          before: (from > 0 ? '…' : '') + oneLine(text.slice(from, start)).trimStart(),
          match: oneLine(text.slice(start, end)),
          after: oneLine(text.slice(end, to)).trimEnd() + (to < text.length ? '…' : ''),
        });
      }
      if (performance.now() - lastPaint > 150) {
        progressText = `Searching… page ${i + 1} of ${pages.length}`;
        paintCount();
        lastPaint = performance.now();
        await new Promise((r) => setTimeout(r));
        if (token !== runToken) return -1;
      }
    }
    results = found;
    results.forEach((r, i) => {
      if (!byPage.has(r.pageId)) byPage.set(r.pageId, []);
      byPage.get(r.pageId).push(i);
    });
    searching = false;
    if (previousKey) active = results.findIndex((r) => keyOf(r) === previousKey);
    if (active < 0 && results.length) {
      // Start at the first match on or after the page being read.
      const current = viewer.currentPageIndex;
      active = results.findIndex((r) => target.indexOfPage(r.pageId) >= current);
      if (active < 0) active = 0;
    }
    paint();
    refreshMarks();
    ctx.commands.refresh();
    if (results.length && wantReveal && !previousKey) reveal(active);
    return results.length;
  }

  const runSoon = debounce(() => run(), 220);

  function setQuery(text, opts = {}) {
    query = String(text ?? '');
    if (typeof opts.matchCase === 'boolean') matchCase = opts.matchCase;
    if (typeof opts.wholeWord === 'boolean') wholeWord = opts.wholeWord;
    runSoon.cancel();
    if (panel) {
      if (panel.input.value !== query) panel.input.value = query;
      paintOptions();
    }
    return run();
  }

  function go(direction) {
    if (!results.length) return;
    active = (active + direction + results.length) % results.length;
    paintActive();
    refreshMarks();
    reveal(active);
  }

  function activate(index) {
    if (!results[index]) return;
    active = index;
    paintActive();
    refreshMarks();
    reveal(active);
  }

  // ------------------------------------------------------------------ geometry of a match
  /** Exact page-space rectangles of a match, measured on the rendered text layer of `view`. */
  function matchRects(view, pageText, start, end) {
    const divs = view.textDivs;
    if (!divs) return [];
    const map = pageText.map;
    let lo = 0;
    let hi = map.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (map[mid][0] <= start) lo = mid;
      else hi = mid - 1;
    }
    const rects = [];
    const range = document.createRange();
    for (let k = lo; k < map.length && map[k][0] < end; k++) {
      const [offset, , divIndex] = map[k];
      const div = divs[divIndex];
      const node = div && div.firstChild;
      if (!node || node.nodeType !== Node.TEXT_NODE || !div.isConnected) continue;
      const a = Math.max(0, start - offset);
      const b = Math.min(node.length, end - offset);
      if (b <= a) continue;
      range.setStart(node, a);
      range.setEnd(node, b);
      for (const cr of range.getClientRects()) {
        if (cr.width > 0.3 && cr.height > 0.3) rects.push(view.clientRectToPage(cr));
      }
    }
    // Join the pieces of one line into a single box.
    const merged = [];
    for (const r of rects) {
      const last = merged[merged.length - 1];
      const sameLine = last && Math.min(last.y + last.h, r.y + r.h) - Math.max(last.y, r.y) > Math.min(last.h, r.h) * 0.5;
      if (sameLine && r.x <= last.x + last.w + last.h) {
        const x2 = Math.max(last.x + last.w, r.x + r.w);
        const y1 = Math.min(last.y, r.y);
        const y2 = Math.max(last.y + last.h, r.y + r.h);
        last.x = Math.min(last.x, r.x);
        last.w = x2 - last.x;
        last.y = y1;
        last.h = y2 - y1;
      } else {
        merged.push({ ...r });
      }
    }
    return merged;
  }

  /** Approximate position of a match from the text-run geometry (used before the page is rendered). */
  async function approxPoint(result) {
    const page = doc.pageById(result.pageId);
    const source = page ? doc.sourceOf(page) : null;
    if (!source) return null;
    const [pageText, content, pdfPage] = await Promise.all([source.pageText(page.sourceIndex), source.textContent(page.sourceIndex), source.getPage(page.sourceIndex)]);
    const entry = [...pageText.map].reverse().find((m) => m[0] <= result.start);
    const item = entry ? content.items[entry[1]] : null;
    if (!item) return null;
    const [x, y] = pdfPage.getViewport({ scale: 1 }).convertToViewportPoint(item.transform[4], item.transform[5]);
    return { x, y };
  }

  async function reveal(index) {
    const result = results[index];
    const target = doc;
    if (!result || !target || target !== viewer.doc) return;
    const token = runToken;
    let point = null;
    try {
      const view = viewer.getPageView(result.pageId);
      if (view && view.textDivs) {
        const pageText = await view.source.pageText(view.page.sourceIndex);
        const rects = matchRects(view, pageText, result.start, result.end);
        if (rects.length) point = { x: rects[0].x, y: rects[0].y + rects[0].h / 2 };
      }
      if (!point) point = await approxPoint(result);
    } catch (err) {
      console.warn('[search] result position could not be computed:', err);
    }
    if (token !== runToken || target !== viewer.doc) return;
    const pageIndex = target.indexOfPage(result.pageId);
    if (pageIndex < 0) return;
    viewer.scrollToPage(pageIndex, point ? { ...point, align: 'center', ifNeeded: true } : {});
  }

  // ------------------------------------------------------------------ highlights
  async function markView(view) {
    const indexes = panel && doc === viewer.doc ? byPage.get(view.pageId) : null;
    if (!indexes || !indexes.length) {
      view.setMarks(null);
      return;
    }
    if (!view.textDivs) return; // painted when the text layer is ready (pageview:textlayer)
    const token = runToken;
    const pageText = await view.source.pageText(view.page.sourceIndex);
    if (token !== runToken || !view.mounted || !view.textDivs) return;
    const rects = [];
    for (const i of indexes) {
      const r = results[i];
      if (!r) continue;
      for (const q of matchRects(view, pageText, r.start, r.end)) rects.push({ ...q, active: i === active });
    }
    view.setMarks(rects);
  }

  function refreshMarks() {
    for (const view of viewer.mountedPageViews()) markView(view).catch(() => {});
  }

  // ------------------------------------------------------------------ panel
  function paintOptions() {
    if (!panel) return;
    panel.caseBtn.setAttribute('aria-pressed', String(matchCase));
    panel.wordBtn.setAttribute('aria-pressed', String(wholeWord));
  }

  function paintCount() {
    if (!panel) return;
    let text = '';
    if (searching) text = progressText;
    else if (!query.trim()) text = '';
    else if (!results.length) text = 'No results';
    else text = `${active + 1} of ${results.length}`;
    panel.count.textContent = text;
    panel.count.classList.toggle('is-empty', !searching && !!query.trim() && !results.length);
    panel.prevBtn.disabled = !results.length;
    panel.nextBtn.disabled = !results.length;
  }

  function paintList() {
    if (!panel || listedFor === results) return;
    listedFor = results;
    const nodes = [];
    if (!query.trim()) {
      nodes.push(el('div.empty-state', ctx.ui.icon('search'), el('span', { text: 'Type a word or phrase to search the whole document.' })));
    } else if (!results.length && !searching) {
      nodes.push(el('div.empty-state', ctx.ui.icon('file-search'), el('strong', { text: 'No results' }), el('span', { text: `“${query.trim()}” was not found in this document.` })));
    } else {
      const shown = results.slice(0, MAX_LIST);
      shown.forEach((r, i) => {
        const pageNo = doc ? doc.indexOfPage(r.pageId) + 1 : 0;
        nodes.push(
          el(
            'button.bla-search-item',
            { type: 'button', dataset: { index: i } },
            el('span.bla-search-page', { text: `Page ${pageNo}` }),
            el('span.bla-search-snippet', r.before, el('mark', { text: r.match }), r.after)
          )
        );
      });
      if (results.length > shown.length) {
        nodes.push(el('div.bla-search-more', { text: `Showing ${shown.length} of ${results.length} results. Use the Next button for more.` }));
      }
    }
    panel.list.replaceChildren(...nodes);
    panel.list.scrollTop = 0;
  }

  function paintActive() {
    if (!panel) return;
    paintCount();
    const previous = panel.list.querySelector('.bla-search-item.is-active');
    if (previous) previous.classList.remove('is-active');
    const node = panel.list.querySelector(`.bla-search-item[data-index="${active}"]`);
    if (node) {
      node.classList.add('is-active');
      node.scrollIntoView({ block: 'nearest' });
    }
  }

  function paint() {
    if (!panel) return;
    paintOptions();
    paintList();
    paintActive();
  }

  function renderPanel(container, panelDoc) {
    panel = null;
    listedFor = null;
    if (!isDocModel(panelDoc)) {
      container.append(el('div.empty-state', ctx.ui.icon('search'), el('span', { text: 'Open a document to start searching.' })));
      return;
    }
    const input = el('input.input', { type: 'text', placeholder: 'Find in document…', spellcheck: false, autocomplete: 'off', 'aria-label': 'Find in document' });
    const caseBtn = el('button.btn.btn-icon', { type: 'button', 'aria-pressed': 'false', 'aria-label': 'Match case' }, ctx.ui.icon('case-sensitive'));
    const wordBtn = el('button.btn.btn-icon', { type: 'button', 'aria-pressed': 'false', 'aria-label': 'Whole words' }, ctx.ui.icon('whole-word'));
    const prevBtn = el('button.btn.btn-icon', { type: 'button', 'aria-label': 'Previous result' }, ctx.ui.icon('chevron-up'));
    const nextBtn = el('button.btn.btn-icon', { type: 'button', 'aria-label': 'Next result' }, ctx.ui.icon('chevron-down'));
    const count = el('span.bla-search-count', { 'aria-live': 'polite' });
    const list = el('div.bla-search-results');
    ctx.ui.setTip(caseBtn, 'Match case');
    ctx.ui.setTip(wordBtn, 'Whole words only');
    ctx.ui.setTip(prevBtn, 'Previous result', 'Shift+Enter');
    ctx.ui.setTip(nextBtn, 'Next result', 'Enter');
    container.append(
      el(
        'div.bla-search',
        el('div.bla-search-head', el('div.input-affix', ctx.ui.icon('search'), input), el('div.bla-search-options', caseBtn, wordBtn, count, prevBtn, nextBtn)),
        list
      )
    );
    panel = { input, caseBtn, wordBtn, prevBtn, nextBtn, count, list };

    // Each document remembers its own query.
    if (doc !== panelDoc) {
      const saved = panelDoc.viewState.search || {};
      query = saved.query || '';
      matchCase = !!saved.matchCase;
      wholeWord = !!saved.wholeWord;
      results = [];
      byPage = new Map();
      active = -1;
      doc = panelDoc;
    }
    input.value = query;

    input.addEventListener('input', () => {
      query = input.value;
      saveState();
      runSoon();
    });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        if (runSoon.flush) runSoon.flush();
        if (results.length && !searching) go(e.shiftKey ? -1 : 1);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        if (input.value) {
          input.value = '';
          setQuery('');
        } else {
          viewer.scrollElement.focus({ preventScroll: true });
        }
      }
    });
    caseBtn.addEventListener('click', () => setQuery(query, { matchCase: !matchCase }));
    wordBtn.addEventListener('click', () => setQuery(query, { wholeWord: !wholeWord }));
    prevBtn.addEventListener('click', () => go(-1));
    nextBtn.addEventListener('click', () => go(1));
    list.addEventListener('click', (e) => {
      const item = e.target.closest('.bla-search-item');
      if (item) activate(Number(item.dataset.index));
    });

    paint();
    if (query.trim() && !results.length && !searching) run({ reveal: false });
    else refreshMarks();
  }

  ctx.ui.sidebar.registerPanel({
    id: 'search',
    title: 'Find',
    icon: 'search',
    order: 30,
    render: renderPanel,
    onHide() {
      panel = null;
      listedFor = null;
      for (const view of viewer.mountedPageViews()) view.setMarks(null);
    },
  });

  ctx.bus.on('pageview:textlayer', (e) => {
    if (e && e.pageView) markView(e.pageView).catch(() => {});
  });
  // Page list changed (reorder / remove / duplicate): rebuild the results from the cached page texts right away.
  ctx.bus.on('doc:changed', (e) => {
    if (e && e.doc === doc && e.kind === 'pages' && doc === viewer.doc && query.trim()) run({ keepActive: true, reveal: false });
  });
  ctx.bus.on('doc:closed', (e) => {
    if (e && e.doc === doc) {
      runToken += 1;
      doc = null;
      results = [];
      byPage = new Map();
      active = -1;
      searching = false;
    }
  });

  return {
    /** Shows the panel and puts the caret into the search box. */
    open() {
      ctx.ui.sidebar.show('search');
      if (panel) {
        panel.input.focus();
        panel.input.select();
      }
    },
    setQuery,
    next: () => go(1),
    prev: () => go(-1),
    clear: () => setQuery(''),
    get count() {
      return results.length;
    },
    get activeIndex() {
      return active;
    },
    get query() {
      return query;
    },
    get searching() {
      return searching;
    },
    get results() {
      return results.map((r) => ({ ...r, pageIndex: doc ? doc.indexOfPage(r.pageId) : -1 }));
    },
  };
}
