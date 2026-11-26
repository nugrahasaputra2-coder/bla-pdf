// "Susun Halaman" — the organize view (ui.registerView id 'organize', chrome 'toolbar').
//
//  * A virtualised grid of page thumbnails: positions are computed analytically, only the cells near the
//    viewport exist in the DOM, images come from the thumbnail service (cache + droppable queue).
//  * Selection is the viewer's page selection (viewer.pageSelection), so the "Halaman" side panel and this view
//    always agree. A separate "lead" page carries the keyboard focus.
//  * Pointer: click / Ctrl+click / Shift+click, marquee from empty space, drag to reorder (several pages at once,
//    insertion bar, auto-scroll at the edges, Esc cancels), "+" between two pages, double click → viewer.
//  * Files dropped from Explorer are inserted where they are dropped.
//  * Keyboard: arrows / Home / End / PageUp / PageDown, Shift extends, Ctrl+A, Del, Ctrl+D, R / Shift+R, Enter.

import { pageVisualSize } from '../../core/geometry.js';
import { isDocModel } from '../../core/docmodel.js';
import { parsePageRanges, formatPageRanges, pagesLabel } from './ranges.js';
import { mm } from './files.js';

const MIN_SIZE = 96;
const MAX_SIZE = 320;
const DEFAULT_SIZE = 168;
const SIZE_STEP = 8;
const PAD = 18; // free space around the grid
const CELL_PAD_X = 14;
const CELL_PAD_TOP = 8;
const META_H = 54; // label rows below the thumbnail
const DRAG_THRESHOLD = 5;
const EDGE = 44; // auto-scroll zone at the top / bottom edge

export function createOrganizeView(ctx, { thumbs, ops }) {
  const { ui, util } = ctx;
  const { el, clamp } = util;

  let doc = null;
  let active = false;
  let size = clamp(Math.round(Number(ctx.settings.get('organize.thumbSize', DEFAULT_SIZE)) || DEFAULT_SIZE), MIN_SIZE, MAX_SIZE);
  let cols = 1;
  let rows = 0;
  let boxW = size;
  let boxH = Math.round(size * 1.3);
  let cellW = boxW + 2 * CELL_PAD_X;
  let cellH = boxH + CELL_PAD_TOP + META_H;
  let offsetX = PAD;
  const cells = new Map(); // pageId → cell
  let press = null; // pointer pressed in the grid (click, drag or marquee)
  let autoScroll = 0;
  let indicator = null;
  let ghost = null;
  let marqueeEl = null;
  let gapMenuOpen = false;
  let fileDragDepth = 0;
  let lastShown = { from: 0, to: -1 };
  let lastWidth = 0; // scroller width the grid was last laid out for

  // ------------------------------------------------------------------ DOM
  const grid = el('div.org-grid');
  const gapBtn = el('button.org-gap-btn', { type: 'button', hidden: true, 'aria-label': 'Insert pages here' }, ui.icon('plus'));
  ui.setTip(gapBtn, 'Insert pages here');
  grid.append(gapBtn);
  const scroller = el('div.org-scroll', { tabindex: '0', role: 'listbox', 'aria-label': 'Document pages', 'aria-multiselectable': 'true' }, grid);
  const dropHint = el('div.org-drop-hint', ui.icon('file-up'), el('span', { text: 'Release to insert files at the line' }));
  const emptyEl = el('div.view-placeholder.org-empty', ui.icon('layout-grid'), el('strong', { text: 'No document' }), el('span', { text: 'Open a PDF file to organize its pages.' }));

  // --- bar, row 1: tools
  const buttons = []; // { id, btn, label, built }
  function cmdButton(id, opts = {}) {
    const btn = el('button.btn.btn-ghost.org-btn', { type: 'button', dataset: { command: id }, class: opts.label ? 'has-label' : 'btn-icon' });
    btn.addEventListener('click', () => runCommand(id));
    buttons.push({ id, btn, ...opts, built: null });
    return btn;
  }
  const sep = () => el('span.org-sep');

  const insertBtn = el('button.btn.btn-ghost.org-btn.has-label', { type: 'button', dataset: { action: 'insert' } }, ui.icon('file-plus'), el('span', { text: 'Insert' }), ui.icon('chevron-down', { class: 'org-caret' }));
  ui.setTip(insertBtn, 'Insert blank pages, pages from another PDF, or images');
  insertBtn.addEventListener('click', () => {
    ui.popupMenu(insertBtn, insertMenuItems(null), { align: 'start' }).then(refocus);
  });

  const sizeRange = el('input.range.org-size-range', { type: 'range', min: MIN_SIZE, max: MAX_SIZE, step: SIZE_STEP, 'aria-label': 'Thumbnail size' });
  const sizeDown = el('button.btn.btn-icon.btn-sm', { type: 'button', 'aria-label': 'Smaller thumbnails', onclick: () => setSize(size - 3 * SIZE_STEP) }, ui.icon('zoom-out'));
  const sizeUp = el('button.btn.btn-icon.btn-sm', { type: 'button', 'aria-label': 'Larger thumbnails', onclick: () => setSize(size + 3 * SIZE_STEP) }, ui.icon('zoom-in'));
  ui.setTip(sizeDown, 'Smaller thumbnails');
  ui.setTip(sizeUp, 'Larger thumbnails');
  ui.setTip(sizeRange, 'Thumbnail size', 'Ctrl+mouse wheel');
  sizeRange.addEventListener('input', () => setSize(Number(sizeRange.value)));

  const toolsRow = el(
    'div.org-bar-row.org-tools',
    cmdButton('page.organize', { label: 'Back', icon: 'arrow-left', tip: 'Back to the document view' }),
    sep(),
    cmdButton('page.rotateCcw'),
    cmdButton('page.rotateCw'),
    cmdButton('page.delete'),
    cmdButton('page.duplicate', { icon: 'copy-plus' }),
    sep(),
    insertBtn,
    cmdButton('page.extract', { label: 'Extract' }),
    cmdButton('page.replace', { label: 'Replace' }),
    cmdButton('page.reverse', { label: 'Reverse' }),
    cmdButton('page.split', { label: 'Split' }),
    sep(),
    cmdButton('edit.undo'),
    cmdButton('edit.redo'),
    el('span.org-grow'),
    el('div.org-size-box', sizeDown, sizeRange, sizeUp)
  );

  // --- bar, row 2: selection
  const selectInput = el('input.input.input-sm.org-select-input', { type: 'text', placeholder: 'e.g. 1-5, 8, 12-', spellcheck: false, autocomplete: 'off', 'aria-label': 'Select pages' });
  ui.setTip(selectInput, 'Type page numbers or ranges, then press Enter');
  const quick = [
    ['all', 'All', 'Select all pages', 'Ctrl+A'],
    ['even', 'Even', 'Select even-numbered pages'],
    ['odd', 'Odd', 'Select odd-numbered pages'],
    ['portrait', 'Portrait', 'Select portrait pages'],
    ['landscape', 'Landscape', 'Select landscape pages'],
    ['invert', 'Invert Selection', 'Swap selected and unselected pages'],
    ['none', 'Clear', 'Clear the selection', 'Esc'],
  ];
  const quickButtons = quick.map(([id, label, tip, kbd]) => {
    const btn = el('button.btn.btn-sm.org-chip', { type: 'button', dataset: { select: id }, text: label, onclick: () => quickSelect(id) });
    ui.setTip(btn, tip, kbd);
    return btn;
  });
  const summary = el('span.org-summary', { 'aria-live': 'polite' });
  const selectRow = el('div.org-bar-row.org-selectbar', el('label.org-select-label', { text: 'Select pages' }), selectInput, el('span.org-chips', quickButtons), el('span.org-grow'), summary);

  const bar = el('div.org-bar', { role: 'toolbar', 'aria-label': 'Organize pages toolbar' }, toolsRow, selectRow);
  const root = el('div.org', bar, el('div.org-body', scroller, dropHint, emptyEl));

  // ------------------------------------------------------------------ selection (shared with the Halaman panel)
  const sel = {
    get() {
      if (!doc) return [];
      if (ctx.viewer.doc === doc) return ctx.viewer.pageSelection.get();
      return (doc.viewState.pageSelection || []).filter((id) => doc.indexOfPage(id) >= 0);
    },
    set(ids, anchor) {
      if (!doc) return;
      if (ctx.viewer.doc === doc) {
        ctx.viewer.pageSelection.set(ids, anchor === undefined ? {} : { anchor });
      } else {
        doc.viewState.pageSelection = [...new Set(ids)].filter((id) => doc.indexOfPage(id) >= 0).sort((a, b) => doc.indexOfPage(a) - doc.indexOfPage(b));
        if (anchor !== undefined) doc.viewState.pageSelectionAnchor = anchor;
        paintStates();
      }
    },
    get anchor() {
      const id = doc ? doc.viewState.pageSelectionAnchor : null;
      return id && doc.indexOfPage(id) >= 0 ? id : null;
    },
  };

  const leadId = () => {
    const id = doc ? doc.viewState.organizeLead : null;
    return id && doc.indexOfPage(id) >= 0 ? id : null;
  };
  function setLead(id) {
    if (!doc) return;
    doc.viewState.organizeLead = id || null;
    paintStates();
  }
  function leadIndex() {
    const id = leadId();
    if (id) return doc.indexOfPage(id);
    const ids = sel.get();
    return ids.length ? doc.indexOfPage(ids[0]) : 0;
  }

  function rangeIds(fromId, toId) {
    const a = doc.indexOfPage(fromId);
    const b = doc.indexOfPage(toId);
    if (a < 0 || b < 0) return [toId];
    const ids = [];
    for (let i = Math.min(a, b); i <= Math.max(a, b); i++) ids.push(doc.pages[i].id);
    return ids;
  }

  // ------------------------------------------------------------------ layout
  function frameSize(page) {
    const vis = pageVisualSize(page);
    let w = boxW;
    let h = (boxW * vis.h) / vis.w;
    if (h > boxH) {
      h = boxH;
      w = (boxH * vis.w) / vis.h;
    }
    return { w: Math.max(8, Math.round(w)), h: Math.max(8, Math.round(h)) };
  }

  const cellPos = (index) => ({ left: offsetX + (index % cols) * cellW, top: PAD + Math.floor(index / cols) * cellH });

  /** Rectangle of the page image of cell `index`, in grid coordinates. */
  function frameRect(index) {
    const pos = cellPos(index);
    const fs = frameSize(doc.pages[index]);
    return { left: pos.left + (cellW - fs.w) / 2, top: pos.top + CELL_PAD_TOP + (boxH - fs.h), w: fs.w, h: fs.h };
  }

  function computeMetrics() {
    boxW = size;
    boxH = Math.round(size * 1.3);
    cellW = boxW + 2 * CELL_PAD_X;
    cellH = boxH + CELL_PAD_TOP + META_H;
    const width = scroller.clientWidth;
    lastWidth = width;
    const count = doc ? doc.pages.length : 0;
    cols = Math.max(1, Math.floor((width - 2 * PAD) / cellW));
    rows = Math.ceil(count / cols);
    offsetX = Math.max(PAD, Math.floor((width - Math.min(cols, Math.max(1, count)) * cellW) / 2));
    grid.style.height = `${rows * cellH + 2 * PAD}px`;
    root.style.setProperty('--org-box-h', `${boxH}px`);
    root.style.setProperty('--org-cell-w', `${cellW}px`);
    root.style.setProperty('--org-cell-h', `${cellH}px`);
  }

  function showCanvas(cell, entry, page) {
    const fs = frameSize(page);
    const delta = (((page.rotation || 0) - entry.rotation) % 360 + 360) % 360;
    const turned = delta === 90 || delta === 270;
    const canvas = entry.canvas;
    canvas.style.width = `${turned ? fs.h : fs.w}px`;
    canvas.style.height = `${turned ? fs.w : fs.h}px`;
    canvas.style.transform = `translate(-50%, -50%) rotate(${delta}deg)`;
    if (cell.shown !== entry) {
      cell.shown = entry;
      cell.canvasHost.replaceChildren(canvas);
      cell.el.classList.add('has-image');
    }
  }

  function ensureThumb(page, cell) {
    const target = doc;
    const fs = frameSize(page);
    const entry = thumbs.ensure(doc, page, fs.w, {
      wanted: () => active && doc === target && cells.has(page.id),
      onReady: (fresh, stale) => {
        const current = doc === target ? cells.get(page.id) : null;
        if (!current) return;
        if (fresh.shape === thumbs.shapeOf(page)) showCanvas(current, fresh, page);
        if (stale) ensureThumb(page, current);
      },
    });
    if (entry && entry.shape === thumbs.shapeOf(page)) showCanvas(cell, entry, page);
    else if (cell.shown && cell.shown.shape !== thumbs.shapeOf(page)) {
      cell.shown = null;
      cell.canvasHost.replaceChildren();
      cell.el.classList.remove('has-image');
    }
  }

  function actionButton(action, iconName, tip) {
    const btn = el('button.org-action', { type: 'button', dataset: { orgAction: action }, 'aria-label': tip, tabindex: '-1' }, ui.icon(iconName));
    ui.setTip(btn, tip);
    return btn;
  }

  function createCell(page) {
    const canvasHost = el('div.org-canvas');
    const frame = el('div.org-frame', canvasHost);
    const num = el('span.org-num');
    const rot = el('span.org-rot');
    const dims = el('div.org-dims');
    const actions = el('div.org-actions', actionButton('rotateCcw', 'rotate-ccw', 'Rotate counterclockwise'), actionButton('rotateCw', 'rotate-cw', 'Rotate clockwise'), actionButton('delete', 'trash-2', 'Delete this page'));
    const node = el('div.org-cell', { role: 'option', dataset: { pageId: page.id } }, el('div.org-box', frame), actions, el('div.org-meta', num, rot), dims);
    grid.append(node);
    const cell = { el: node, frame, canvasHost, num, rot, dims, shown: null, key: '' };
    cells.set(page.id, cell);
    return cell;
  }

  function paintCell(page, index, cell, selected, lead, dragging) {
    const pos = cellPos(index);
    const fs = frameSize(page);
    const vis = pageVisualSize(page);
    const key = `${pos.left}|${pos.top}|${fs.w}|${fs.h}|${index}|${page.rotation}|${vis.w}|${vis.h}`;
    if (cell.key !== key) {
      cell.key = key;
      cell.el.style.left = `${pos.left}px`;
      cell.el.style.top = `${pos.top}px`;
      cell.frame.style.width = `${fs.w}px`;
      cell.frame.style.height = `${fs.h}px`;
      cell.num.textContent = String(index + 1);
      cell.dims.textContent = `${mm(vis.w)} × ${mm(vis.h)} mm`;
      const turned = page.rotation || 0;
      cell.rot.hidden = !turned;
      if (turned) {
        cell.rot.replaceChildren(ui.icon('rotate-cw'), el('span', { text: `${turned}°` }));
        cell.rot.dataset.tip = `Rotated ${turned}° clockwise from the original`;
      }
      cell.el.setAttribute('aria-label', `Page ${index + 1}`);
    }
    const isSelected = selected.has(page.id);
    cell.el.classList.toggle('is-selected', isSelected);
    cell.el.classList.toggle('is-lead', page.id === lead);
    cell.el.classList.toggle('is-dragged', !!dragging && dragging.has(page.id));
    cell.el.setAttribute('aria-selected', String(isSelected));
  }

  function renderVisible() {
    if (!doc || !active || !scroller.clientHeight) return;
    const count = doc.pages.length;
    const top = scroller.scrollTop;
    const bottom = top + scroller.clientHeight;
    const firstRow = Math.max(0, Math.floor((top - PAD) / cellH) - 1);
    const lastRow = Math.min(rows - 1, Math.floor((bottom - PAD) / cellH) + 1);
    const from = firstRow * cols;
    const to = Math.min(count - 1, (lastRow + 1) * cols - 1);
    lastShown = { from, to };
    const selected = new Set(sel.get());
    const lead = leadId();
    const dragging = press && press.started && press.kind === 'cell' ? press.idSet : null;
    const wanted = new Set();
    for (let i = from; i <= to; i++) {
      const page = doc.pages[i];
      wanted.add(page.id);
      const cell = cells.get(page.id) || createCell(page);
      paintCell(page, i, cell, selected, lead, dragging);
      ensureThumb(page, cell);
    }
    for (const [id, cell] of cells) {
      if (wanted.has(id)) continue;
      cell.el.remove();
      cells.delete(id);
    }
  }

  /** Selection / lead / drag classes only (no layout). */
  function paintStates() {
    if (!doc || !active) return;
    const selected = new Set(sel.get());
    const lead = leadId();
    const dragging = press && press.started && press.kind === 'cell' ? press.idSet : null;
    for (const [id, cell] of cells) {
      const isSelected = selected.has(id);
      cell.el.classList.toggle('is-selected', isSelected);
      cell.el.classList.toggle('is-lead', id === lead);
      cell.el.classList.toggle('is-dragged', !!dragging && dragging.has(id));
      cell.el.setAttribute('aria-selected', String(isSelected));
    }
    paintSummary(selected);
  }

  function paintSummary(selected = new Set(sel.get())) {
    if (!doc) {
      summary.textContent = '';
      return;
    }
    const count = doc.pages.length;
    summary.textContent = selected.size ? `${pagesLabel(count)} · ${selected.size.toLocaleString('en-US')} selected` : `${pagesLabel(count)}`;
    if (document.activeElement !== selectInput) {
      const text = selected.size ? formatPageRanges([...selected].map((id) => doc.indexOfPage(id))) : '';
      selectInput.value = text.length > 60 ? '' : text;
      selectInput.classList.remove('is-invalid');
    }
  }

  /** Recomputes the grid. `keep`: page index that stays at the top of the viewport (resize / thumbnail size). */
  function layout({ animate = false, keepIndex = null } = {}) {
    if (!active) return;
    root.classList.toggle('is-empty', !doc);
    if (!doc) {
      for (const cell of cells.values()) cell.el.remove();
      cells.clear();
      grid.style.height = '0px';
      paintSummary();
      return;
    }
    if (!scroller.clientWidth) return;
    grid.classList.toggle('is-animated', animate);
    computeMetrics();
    if (keepIndex !== null && doc.pages.length) scroller.scrollTop = Math.max(0, cellPos(clamp(keepIndex, 0, doc.pages.length - 1)).top - PAD);
    hideGapButton();
    renderVisible();
    paintSummary();
  }

  function firstVisibleIndex() {
    if (!doc || !cellH) return 0;
    const row = Math.max(0, Math.floor((scroller.scrollTop - PAD + cellH * 0.35) / cellH));
    return clamp(row * cols, 0, Math.max(0, doc.pages.length - 1));
  }

  function ensureVisible(index, { center = false } = {}) {
    if (!doc || !scroller.clientHeight || index < 0) return;
    const pos = cellPos(index);
    const viewTop = scroller.scrollTop;
    const viewH = scroller.clientHeight;
    if (center) scroller.scrollTop = Math.max(0, pos.top - (viewH - cellH) / 2);
    else if (pos.top - PAD < viewTop) scroller.scrollTop = Math.max(0, pos.top - PAD);
    else if (pos.top + cellH + PAD > viewTop + viewH) scroller.scrollTop = pos.top + cellH + PAD - viewH;
    renderVisible();
  }

  function setSize(next, { remember = true } = {}) {
    const value = clamp(Math.round(next / SIZE_STEP) * SIZE_STEP, MIN_SIZE, MAX_SIZE);
    sizeRange.value = String(value);
    sizeRange.style.setProperty('--range-fill', `${((value - MIN_SIZE) / (MAX_SIZE - MIN_SIZE)) * 100}%`);
    sizeDown.disabled = value <= MIN_SIZE;
    sizeUp.disabled = value >= MAX_SIZE;
    if (value === size) return;
    const keep = firstVisibleIndex();
    size = value;
    if (remember) ctx.settings.set('organize.thumbSize', size);
    layout({ keepIndex: keep });
  }

  // ------------------------------------------------------------------ commands & menus
  function refocus() {
    if (active && !document.querySelector('dialog[open]') && document.activeElement !== selectInput) scroller.focus({ preventScroll: true });
  }

  function runCommand(id, args) {
    return ctx.commands
      .run(id, { source: 'ui', ...(args || {}) })
      .catch(() => {})
      .finally(refocus);
  }

  function paintButtons() {
    if (!active) return;
    for (const item of buttons) {
      const cmd = ctx.commands.get(item.id);
      item.btn.hidden = !cmd;
      if (!cmd) continue;
      if (item.built !== cmd) {
        item.built = cmd;
        item.btn.replaceChildren(ui.icon(item.icon || cmd.icon || 'square-dashed'));
        if (item.label) item.btn.append(el('span', { text: item.label }));
        item.btn.setAttribute('aria-label', item.tip || cmd.title);
      }
      item.btn.disabled = !ctx.commands.isEnabled(item.id);
      ui.setTip(item.btn, item.tip || cmd.title, ctx.commands.shortcutLabel(item.id) || item.kbd || '');
    }
    insertBtn.disabled = !doc;
    selectInput.disabled = !doc;
    for (const btn of quickButtons) btn.disabled = !doc;
  }

  /** Items of the insert menu; `at` = fixed gap (from the "+" button / context menu), null = ask in the dialog. */
  function insertMenuItems(at) {
    const args = at === null ? {} : { at };
    const items = [];
    if (at !== null) {
      items.push({ label: 'Blank Page (same size)', icon: 'file-plus', run: () => runCommand('page.insertBlank', args) });
    }
    items.push(
      { label: at === null ? 'Blank Page…' : 'Blank Page with Another Size…', icon: at === null ? 'file-plus' : 'file', run: () => runCommand('page.insertBlankDialog', args) },
      { label: 'From PDF File…', icon: 'file-input', run: () => runCommand('page.insertFile', args) },
      { label: 'From Image…', icon: 'image-plus', run: () => runCommand('page.insertImage', args) }
    );
    return items;
  }

  function openInViewer(index) {
    if (!doc || index < 0) return;
    const target = clamp(index, 0, doc.pages.length - 1);
    const viewer = ctx.viewer;
    // While hidden the viewer records the page as its pending position; once shown it scrolls there.
    viewer.scrollToPage(target);
    ui.showView('viewer');
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        if (ui.currentView === 'viewer' && viewer.doc === doc && viewer.currentPageIndex !== target) viewer.scrollToPage(target);
        viewer.scrollElement.focus({ preventScroll: true });
      })
    );
  }

  function quickSelect(kind) {
    if (!doc) return;
    const pages = doc.pages;
    let ids;
    if (kind === 'all') ids = pages.map((p) => p.id);
    else if (kind === 'none') ids = [];
    else if (kind === 'even') ids = pages.filter((_, i) => i % 2 === 1).map((p) => p.id);
    else if (kind === 'odd') ids = pages.filter((_, i) => i % 2 === 0).map((p) => p.id);
    else if (kind === 'portrait' || kind === 'landscape') {
      ids = pages
        .filter((p) => {
          const vis = pageVisualSize(p);
          return kind === 'landscape' ? vis.w > vis.h : vis.w <= vis.h;
        })
        .map((p) => p.id);
    } else if (kind === 'invert') {
      const current = new Set(sel.get());
      ids = pages.filter((p) => !current.has(p.id)).map((p) => p.id);
    } else return;
    sel.set(ids, ids[0] || null);
    if (ids.length) {
      setLead(ids[0]);
      if (kind !== 'all' && kind !== 'invert') ensureVisible(doc.indexOfPage(ids[0]));
    } else if (kind !== 'none' && kind !== 'invert') {
      const names = { even: 'even-numbered', portrait: 'potret', landscape: 'lanskap', odd: 'odd-numbered' };
      ui.toast(`This document has no ${names[kind] || ''} pages.`, { type: 'info', timeout: 2600 });
    }
    paintStates();
    refocus();
  }

  function commitSelectInput() {
    if (!doc) return;
    const text = selectInput.value.trim();
    if (!text) {
      sel.set([]);
      return;
    }
    const parsed = parsePageRanges(text, doc.pages.length);
    if (!parsed.ok) {
      selectInput.classList.add('is-invalid');
      ui.toast(parsed.error, { type: 'error', timeout: 5000 });
      return;
    }
    selectInput.classList.remove('is-invalid');
    const ids = parsed.indices.map((i) => doc.pages[i].id);
    sel.set(ids, ids[0]);
    setLead(ids[0]);
    ensureVisible(parsed.indices[0]);
    if (parsed.clamped) ui.toast(`Range cut at the last page (${doc.pages.length}).`, { type: 'info', timeout: 3000 });
    selectInput.value = formatPageRanges(parsed.indices);
    selectInput.select();
  }

  // ------------------------------------------------------------------ hit testing
  const gridPoint = (clientX, clientY) => {
    const rect = grid.getBoundingClientRect();
    return { x: clientX - rect.left, y: clientY - rect.top };
  };

  /** Insertion gap nearest to a point: { gap (0…count), row, col } — col may equal the row length (end of row). */
  function gapAt(clientX, clientY) {
    const p = gridPoint(clientX, clientY);
    const count = doc.pages.length;
    const row = clamp(Math.floor((p.y - PAD) / cellH), 0, Math.max(0, rows - 1));
    const inRow = Math.max(0, Math.min(cols, count - row * cols));
    const col = clamp(Math.round((p.x - offsetX) / cellW), 0, inRow);
    return { gap: Math.min(count, row * cols + col), row, col };
  }

  function paintIndicator(at) {
    if (!indicator) {
      indicator = el('div.org-drop');
      grid.append(indicator);
    }
    indicator.style.left = `${offsetX + at.col * cellW - 2}px`;
    indicator.style.top = `${PAD + at.row * cellH + CELL_PAD_TOP - 4}px`;
    indicator.style.height = `${boxH + 8}px`;
  }

  function removeIndicator() {
    if (indicator) indicator.remove();
    indicator = null;
  }

  // ------------------------------------------------------------------ "+" between pages
  function hideGapButton() {
    if (gapMenuOpen) return;
    gapBtn.hidden = true;
  }

  function updateGapHover(e) {
    if (!doc || press || gapMenuOpen) return;
    if (e.target === gapBtn || gapBtn.contains(e.target)) return;
    const p = gridPoint(e.clientX, e.clientY);
    const count = doc.pages.length;
    const row = Math.floor((p.y - PAD) / cellH);
    if (row < 0 || row >= rows) return hideGapButton();
    const yIn = p.y - PAD - row * cellH - CELL_PAD_TOP;
    if (yIn < 0 || yIn > boxH) return hideGapButton();
    const exact = (p.x - offsetX) / cellW;
    const col = Math.round(exact);
    const inRow = Math.min(cols, count - row * cols);
    if (col < 0 || col > inRow || Math.abs(exact - col) * cellW > 11) return hideGapButton();
    gapBtn.dataset.gap = String(row * cols + col);
    gapBtn.style.left = `${offsetX + col * cellW}px`;
    gapBtn.style.top = `${PAD + row * cellH + CELL_PAD_TOP + boxH / 2}px`;
    gapBtn.hidden = false;
    return undefined;
  }

  gapBtn.addEventListener('click', () => {
    if (!doc) return;
    const at = clamp(Number(gapBtn.dataset.gap) || 0, 0, doc.pages.length);
    gapMenuOpen = true;
    ui.popupMenu(gapBtn, [{ heading: `Insert ${ops.describeGap(doc, at)}` }, ...insertMenuItems(at)], { align: 'start' }).then(() => {
      gapMenuOpen = false;
      gapBtn.hidden = true;
      refocus();
    });
  });

  // ------------------------------------------------------------------ pointer: click, drag to reorder, marquee
  function stopAutoScroll() {
    if (autoScroll) clearInterval(autoScroll);
    autoScroll = 0;
  }

  function updateAutoScroll() {
    stopAutoScroll();
    if (!press || !press.started) return;
    const box = scroller.getBoundingClientRect();
    const y = press.lastY;
    let speed = 0;
    if (y < box.top + EDGE) speed = -Math.ceil(((box.top + EDGE - y) / EDGE) * 22);
    else if (y > box.bottom - EDGE) speed = Math.ceil(((y - (box.bottom - EDGE)) / EDGE) * 22);
    speed = clamp(speed, -40, 40);
    if (!speed) return;
    autoScroll = setInterval(() => {
      if (!press || !press.started) return stopAutoScroll();
      const before = scroller.scrollTop;
      scroller.scrollTop += speed;
      if (scroller.scrollTop === before) return undefined;
      renderVisible();
      if (press.kind === 'cell') updateDrag();
      else updateMarquee();
      return undefined;
    }, 16);
  }

  function updateDrag() {
    press.at = gapAt(press.lastX, press.lastY);
    paintIndicator(press.at);
    if (ghost) {
      ghost.style.left = `${press.lastX + 14}px`;
      ghost.style.top = `${press.lastY + 18}px`;
    }
  }

  function updateMarquee() {
    const p = gridPoint(press.lastX, press.lastY);
    const maxX = grid.clientWidth;
    const maxY = grid.clientHeight;
    const x0 = clamp(Math.min(press.startX, p.x), 0, maxX);
    const x1 = clamp(Math.max(press.startX, p.x), 0, maxX);
    const y0 = clamp(Math.min(press.startY, p.y), 0, maxY);
    const y1 = clamp(Math.max(press.startY, p.y), 0, maxY);
    marqueeEl.style.left = `${x0}px`;
    marqueeEl.style.top = `${y0}px`;
    marqueeEl.style.width = `${x1 - x0}px`;
    marqueeEl.style.height = `${y1 - y0}px`;
    // hit test analytically, so pages scrolled out of the DOM count too
    const count = doc.pages.length;
    const rowFrom = clamp(Math.floor((y0 - PAD) / cellH), 0, Math.max(0, rows - 1));
    const rowTo = clamp(Math.floor((y1 - PAD) / cellH), 0, Math.max(0, rows - 1));
    const colFrom = clamp(Math.floor((x0 - offsetX) / cellW), 0, cols - 1);
    const colTo = clamp(Math.floor((x1 - offsetX) / cellW), 0, cols - 1);
    const hits = [];
    for (let row = rowFrom; row <= rowTo; row++) {
      for (let col = colFrom; col <= colTo; col++) {
        const index = row * cols + col;
        if (index >= count) break;
        const r = frameRect(index);
        if (r.left < x1 && r.left + r.w > x0 && r.top < y1 && r.top + r.h > y0) hits.push(doc.pages[index].id);
      }
    }
    const next = press.additive ? [...new Set([...press.base, ...hits])] : hits;
    sel.set(next, hits[0] || sel.anchor || undefined);
    if (hits.length) doc.viewState.organizeLead = hits[hits.length - 1];
    paintStates();
  }

  function endPressVisuals() {
    stopAutoScroll();
    if (press && press.started) {
      try {
        scroller.releasePointerCapture(press.pointerId);
      } catch {
        /* capture already released */
      }
    }
    scroller.classList.remove('is-dragging', 'is-marquee');
    removeIndicator();
    if (ghost) ghost.remove();
    ghost = null;
    if (marqueeEl) marqueeEl.remove();
    marqueeEl = null;
  }

  /** Abandons the current press (Esc, pointercancel, view hidden). A marquee restores the selection it started with. */
  function cancelPress() {
    if (!press) return;
    const p = press;
    endPressVisuals();
    press = null;
    if (p.started && p.kind === 'marquee') sel.set(p.original);
    paintStates();
  }

  function onPointerDown(e) {
    if (!doc || e.button !== 0) return;
    if (e.target.closest('.org-actions, .org-gap-btn')) return;
    hideGapButton();
    const node = e.target.closest('.org-cell');
    const ctrl = e.ctrlKey || e.metaKey;
    const selected = sel.get();
    if (node) {
      const id = node.dataset.pageId;
      if (doc.indexOfPage(id) < 0) return;
      const wasSelected = selected.includes(id);
      press = { kind: 'cell', id, x: e.clientX, y: e.clientY, lastX: e.clientX, lastY: e.clientY, pointerId: e.pointerId, started: false, pending: null, at: null };
      if (e.shiftKey) {
        const anchor = sel.anchor || leadId() || id;
        const range = rangeIds(anchor, id);
        sel.set(ctrl ? [...new Set([...selected, ...range])] : range, anchor);
      } else if (ctrl) {
        if (wasSelected) press.pending = 'toggle-off';
        else sel.set([...selected, id], id);
      } else if (wasSelected) {
        press.pending = 'single';
      } else {
        sel.set([id], id);
      }
      setLead(id);
    } else {
      const p = gridPoint(e.clientX, e.clientY);
      press = { kind: 'marquee', x: e.clientX, y: e.clientY, lastX: e.clientX, lastY: e.clientY, startX: p.x, startY: p.y, pointerId: e.pointerId, started: false, additive: ctrl || e.shiftKey, base: ctrl || e.shiftKey ? selected : [], original: selected };
    }
  }

  function onPointerMove(e) {
    if (!press) {
      updateGapHover(e);
      return;
    }
    if (!doc || !(e.buttons & 1)) {
      cancelPress();
      return;
    }
    if (!press.started) {
      if (Math.hypot(e.clientX - press.x, e.clientY - press.y) < DRAG_THRESHOLD) return;
      if (press.kind === 'cell' && doc.pages.length < 2) return;
      press.started = true;
      press.pending = null;
      scroller.setPointerCapture(press.pointerId);
      if (press.kind === 'cell') {
        if (!sel.get().includes(press.id)) sel.set([press.id], press.id);
        press.ids = sel.get();
        press.idSet = new Set(press.ids);
        scroller.classList.add('is-dragging');
        ghost = el('div.org-ghost', ui.icon(press.ids.length > 1 ? 'files' : 'file'), el('span', { text: press.ids.length > 1 ? `Move ${pagesLabel(press.ids.length)}` : `Move page ${doc.indexOfPage(press.id) + 1}` }), el('small', { text: 'Esc to cancel' }));
        root.append(ghost);
        paintStates();
      } else {
        scroller.classList.add('is-marquee');
        marqueeEl = el('div.org-marquee');
        grid.append(marqueeEl);
      }
    }
    press.lastX = e.clientX;
    press.lastY = e.clientY;
    if (press.kind === 'cell') updateDrag();
    else updateMarquee();
    updateAutoScroll();
  }

  function onPointerUp(e) {
    if (!press || !doc) {
      press = null;
      return;
    }
    const p = press;
    if (p.started) {
      endPressVisuals();
      press = null;
      if (p.kind === 'cell') {
        const target = doc;
        const ids = p.ids.filter((id) => target.indexOfPage(id) >= 0);
        const before = ids.length ? target.indexOfPage(ids[0]) : -1;
        if (p.at && ids.length && target.movePages(ids, p.at.gap)) {
          const now = target.indexOfPage(ids[0]);
          ui.statusbar.setText(ids.length > 1 ? `${pagesLabel(ids.length)} moved to positions ${now + 1}–${now + ids.length}.` : `Page ${before + 1} moved to position ${now + 1}.`);
          setLead(ids[0]);
          ensureVisible(now);
        }
      }
      paintStates();
      return;
    }
    press = null;
    if (e.type === 'pointercancel') return;
    if (p.kind === 'cell') {
      if (p.pending === 'toggle-off') sel.set(sel.get().filter((id) => id !== p.id));
      else if (p.pending === 'single') sel.set([p.id], p.id);
    } else if (!p.additive) {
      sel.set([]);
    }
    paintStates();
  }

  function onDoubleClick(e) {
    if (!doc || e.target.closest('.org-actions, .org-gap-btn')) return;
    const node = e.target.closest('.org-cell');
    if (node) openInViewer(doc.indexOfPage(node.dataset.pageId));
  }

  function onClick(e) {
    const btn = e.target.closest('[data-org-action]');
    if (!btn || !doc) return;
    const node = btn.closest('.org-cell');
    const id = node && node.dataset.pageId;
    if (!id || doc.indexOfPage(id) < 0) return;
    const action = btn.dataset.orgAction;
    if (action === 'rotateCw') ops.rotate(doc, [id], 90);
    else if (action === 'rotateCcw') ops.rotate(doc, [id], -90);
    else if (action === 'delete') ops.remove(doc, [id], { confirm: 'never' }).then(refocus);
  }

  function onContextMenu(e) {
    if (!doc) return;
    e.preventDefault();
    const node = e.target.closest('.org-cell');
    if (!node) {
      const at = gapAt(e.clientX, e.clientY).gap;
      ui.contextMenu([{ heading: `Insert ${ops.describeGap(doc, at)}` }, ...insertMenuItems(at), { separator: true }, { label: 'Select All', shortcut: 'Ctrl+A', run: () => quickSelect('all') }], e.clientX, e.clientY).then(refocus);
      return;
    }
    const id = node.dataset.pageId;
    if (!sel.get().includes(id)) sel.set([id], id);
    setLead(id);
    const ids = sel.get();
    const many = ids.length > 1;
    const index = doc.indexOfPage(id);
    ui.contextMenu(
      [
        { label: `Open Page ${index + 1} in Viewer`, icon: 'eye', shortcut: 'Enter', run: () => openInViewer(index) },
        { separator: true },
        { command: 'page.rotateCw', shortcut: 'R' },
        { command: 'page.rotateCcw', shortcut: 'Shift+R' },
        { separator: true },
        { label: 'Insert Before…', icon: 'file-plus', run: () => ui.popupMenu(node, insertMenuItems(doc.indexOfPage(ids[0])), { align: 'start' }).then(refocus) },
        { label: 'Insert After…', run: () => ui.popupMenu(node, insertMenuItems(doc.indexOfPage(ids[ids.length - 1]) + 1), { align: 'start' }).then(refocus) },
        { command: 'page.duplicate', label: many ? `Duplicate ${ids.length} Pages` : 'Duplicate', shortcut: 'Ctrl+D' },
        { command: 'page.extract', label: many ? `Extract ${ids.length} Pages…` : 'Extract…' },
        { command: 'page.replace', label: many ? `Replace ${ids.length} Pages…` : 'Replace…' },
        ...(many ? [{ command: 'page.reverse', label: 'Reverse Selected Order' }] : []),
        { separator: true },
        { command: 'page.delete', label: many ? `Delete ${ids.length} Pages` : 'Delete', shortcut: 'Del', danger: true },
      ],
      e.clientX,
      e.clientY
    ).then(refocus);
  }

  // ------------------------------------------------------------------ files dropped from Explorer
  const hasFiles = (e) => !!e.dataTransfer && [...e.dataTransfer.types].includes('Files');

  function endFileDrag() {
    fileDragDepth = 0;
    root.classList.remove('is-file-drag');
    removeIndicator();
  }

  function onDragOver(e) {
    if (!doc || !hasFiles(e)) return;
    e.preventDefault(); // this view takes the drop itself (the shell then does not open the files in new tabs)
    e.dataTransfer.dropEffect = 'copy';
    root.classList.add('is-file-drag');
    paintIndicator(gapAt(e.clientX, e.clientY));
  }

  function onDrop(e) {
    if (!doc || !hasFiles(e)) return;
    e.preventDefault();
    const at = gapAt(e.clientX, e.clientY).gap;
    const files = [...e.dataTransfer.files];
    endFileDrag();
    if (!files.length) return;
    ops
      .insertFromFiles(doc, { inputs: files.map((file) => ({ file })), at, dialog: false })
      .catch((err) => ui.toast(util.errorMessage(err), { type: 'error', timeout: 8000 }))
      .finally(refocus);
  }

  // ------------------------------------------------------------------ keyboard
  function handleKey(e, inGrid) {
    if (!doc) return false;
    const key = e.key;
    const ctrl = e.ctrlKey || e.metaKey;
    const count = doc.pages.length;
    const lead = clamp(leadIndex(), 0, count - 1);
    const move = (index) => {
      const next = clamp(index, 0, count - 1);
      const id = doc.pages[next].id;
      if (e.shiftKey) {
        const anchor = sel.anchor || doc.pages[lead].id;
        sel.set(rangeIds(anchor, id), anchor);
      } else {
        sel.set([id], id);
      }
      setLead(id);
      ensureVisible(next);
    };
    const perScreen = Math.max(1, Math.floor(scroller.clientHeight / cellH)) * cols;
    if (key === 'Escape') {
      if (press && press.started) cancelPress();
      else if (sel.get().length) sel.set([]);
      else return false;
      return true;
    }
    if (ctrl && !e.shiftKey && !e.altKey && key.toLowerCase() === 'a') {
      quickSelect('all');
      return true;
    }
    if (ctrl && !e.shiftKey && !e.altKey && key.toLowerCase() === 'd') {
      runCommand('page.duplicate');
      return true;
    }
    if (ctrl || e.altKey) return false;
    if (key === 'Delete') runCommand('page.delete');
    else if (key === 'ArrowRight') move(lead + 1);
    else if (key === 'ArrowLeft') move(lead - 1);
    else if (key === 'ArrowDown') move(lead + cols > count - 1 ? (Math.floor(lead / cols) < rows - 1 ? count - 1 : lead) : lead + cols);
    else if (key === 'ArrowUp') move(lead - cols < 0 ? lead : lead - cols);
    else if (key === 'Home') move(0);
    else if (key === 'End') move(count - 1);
    else if (key === 'PageDown') move(lead + perScreen);
    else if (key === 'PageUp') move(lead - perScreen);
    else if (key === 'r' || key === 'R') runCommand(e.shiftKey ? 'page.rotateCcw' : 'page.rotateCw');
    else if (key === 'Enter' && inGrid) openInViewer(lead);
    else return false;
    return true;
  }

  // Capture phase: these keys belong to the page grid while this view is on screen, wherever the focus sits
  // (a toolbar button, the body after a dialog closed) — except while typing or inside menus / dialogs.
  window.addEventListener(
    'keydown',
    (e) => {
      if (!active || !doc || e.defaultPrevented || e.isComposing) return;
      if (document.querySelector('dialog[open]') || (ui.isMenuOpen && ui.isMenuOpen())) return;
      const target = e.target;
      if (target && target.closest && target.closest('input, textarea, select, [contenteditable="true"]')) return;
      const inGrid = !target || target === document.body || target === document.documentElement || scroller.contains(target);
      if (handleKey(e, inGrid)) {
        e.preventDefault();
        e.stopPropagation();
      }
    },
    true
  );

  selectInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      commitSelectInput();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      selectInput.blur();
      paintSummary();
      scroller.focus({ preventScroll: true });
    }
  });
  selectInput.addEventListener('input', () => selectInput.classList.remove('is-invalid'));
  selectInput.addEventListener('focus', () => selectInput.select());
  selectInput.addEventListener('blur', () => paintSummary());

  scroller.addEventListener('scroll', util.rafThrottle(() => {
    hideGapButton();
    renderVisible();
  }), { passive: true });
  scroller.addEventListener('pointerdown', onPointerDown);
  scroller.addEventListener('pointermove', onPointerMove);
  scroller.addEventListener('pointerup', onPointerUp);
  scroller.addEventListener('pointercancel', () => cancelPress());
  scroller.addEventListener('pointerleave', () => {
    if (!press) hideGapButton();
  });
  scroller.addEventListener('dblclick', onDoubleClick);
  scroller.addEventListener('click', onClick);
  scroller.addEventListener('contextmenu', onContextMenu);
  scroller.addEventListener('dragenter', (e) => {
    if (!doc || !hasFiles(e)) return;
    e.preventDefault();
    fileDragDepth += 1;
  });
  scroller.addEventListener('dragover', onDragOver);
  scroller.addEventListener('dragleave', (e) => {
    if (!hasFiles(e)) return;
    fileDragDepth = Math.max(0, fileDragDepth - 1);
    if (!fileDragDepth || !scroller.contains(e.relatedTarget)) endFileDrag();
  });
  scroller.addEventListener('drop', onDrop);
  scroller.addEventListener(
    'wheel',
    (e) => {
      if (!doc || !e.ctrlKey) return;
      e.preventDefault();
      setSize(size + (e.deltaY < 0 ? 2 : -2) * SIZE_STEP);
    },
    { passive: false }
  );
  new ResizeObserver(() => {
    if (!active || !doc || !scroller.clientWidth) return;
    if (scroller.clientWidth === lastWidth) renderVisible(); // only the height changed: more / fewer rows are visible
    else layout({ keepIndex: firstVisibleIndex() });
  }).observe(scroller);

  // ------------------------------------------------------------------ document binding
  function bind(next) {
    const target = isDocModel(next) && !next.disposed ? next : null;
    cancelPress();
    endFileDrag();
    for (const cell of cells.values()) cell.el.remove();
    cells.clear();
    doc = target;
    root.classList.toggle('is-empty', !doc);
    if (!doc) {
      layout();
      paintButtons();
      return;
    }
    // Like Acrobat: the page being read is selected when the view opens (a multi-selection is kept).
    const viewer = ctx.viewer;
    const current = viewer.doc === doc ? doc.pages[clamp(viewer.currentPageIndex, 0, doc.pages.length - 1)] : doc.pages[0];
    const selected = sel.get();
    let focus = current;
    if (selected.length > 1) focus = doc.pageById(selected[0]) || current;
    else if (current) sel.set([current.id], current.id);
    doc.viewState.organizeLead = focus ? focus.id : null;
    scroller.scrollTop = 0;
    layout();
    if (focus) ensureVisible(doc.indexOfPage(focus.id), { center: true });
    paintButtons();
    paintStates();
  }

  const formBump = util.debounce(() => {
    if (active) renderVisible();
  }, 500);
  const formIds = new Set();

  ctx.bus.on('doc:activated', (e) => {
    if (active) bind(e ? e.doc : null);
  });
  ctx.bus.on('doc:changed', (e) => {
    if (!e || !e.doc) return;
    if (e.kind === 'form') {
      for (const id of e.pageIds || []) formIds.add(id);
      setTimeout(() => {
        thumbs.bump([...formIds]);
        formIds.clear();
        formBump();
      }, 0);
      return;
    }
    if (!active || e.doc !== doc) return;
    if (e.kind === 'pages') {
      if (press) cancelPress();
      layout({ animate: true });
    } else if (e.kind === 'objects') {
      renderVisible();
    }
  });
  ctx.bus.on('viewer:pageselection', (e) => {
    if (active && e && e.doc === doc) paintStates();
  });
  ctx.bus.on('commands:refresh', paintButtons);

  ui.registerView({
    id: 'organize',
    title: 'Organize Pages',
    chrome: 'toolbar',
    render(container) {
      container.classList.add('org-view');
      container.append(root);
      setSize(size, { remember: false });
    },
    onShow(activeDoc) {
      active = true;
      bind(activeDoc);
      scroller.focus({ preventScroll: true });
    },
    onHide() {
      cancelPress();
      endFileDrag();
      gapMenuOpen = false;
      gapBtn.hidden = true;
      active = false;
      for (const cell of cells.values()) cell.el.remove();
      cells.clear();
    },
  });

  return {
    element: root,
    scrollElement: scroller,
    get doc() {
      return doc;
    },
    get active() {
      return active;
    },
    /** Selects pages and scrolls the first one into view. */
    reveal(ids) {
      if (!doc || !active) return;
      const alive = ids.filter((id) => doc.indexOfPage(id) >= 0);
      sel.set(alive, alive[0] || null);
      if (alive.length) {
        setLead(alive[0]);
        ensureVisible(doc.indexOfPage(alive[0]));
      }
      paintStates();
    },
    selection: () => sel.get(),
    setSize,
    openInViewer,
    /** Facts about the grid (tests, diagnostics). */
    state() {
      return {
        active,
        size,
        cols,
        rows,
        cellW,
        cellH,
        boxW,
        boxH,
        offsetX,
        pad: PAD,
        cells: cells.size,
        shown: { ...lastShown },
        canvases: scroller.querySelectorAll('canvas').length,
        lead: doc && leadId() ? doc.indexOfPage(leadId()) : -1,
        selected: doc ? sel.get().map((id) => doc.indexOfPage(id)) : [],
        dragging: !!(press && press.started),
        thumbs: thumbs.stats(),
      };
    },
  };
}
