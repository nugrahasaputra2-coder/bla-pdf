// ctx.tools — interactive tools (ARCHITECTURE.md §4.7, real API in §8 "F2").
//
//   tools.register({ id, title, icon, cursor?, sticky?, textSelect?, forms?,
//                    onActivate?(ctx, args), onDeactivate?(ctx),
//                    onPointerDown?(e, hit), onPointerMove?(e, hit), onPointerUp?(e, hit), onKeyDown?(e) → true = consumed })
//   tools.activate(id, args) · tools.active (id) · tools.reset() (→ 'select') · tools.finish() (reset unless sticky)
//   tools.get(id) · tools.list() · tools.setObjectHandler(handler|null)
//
// Pointer routing: the viewer hands its scroll element to tools.attachSurface(el). Primary-button pointer events
// on that surface go to the active tool together with `hit`:
//   hit = { pageView, page, x, y, objectId, overPageView, dragging }
//     pageView/page  page under the pointer (null outside every page). While the button is held, the page where
//                    the drag started — x/y then keep referring to THAT page, even outside its bounds.
//     x, y           position in page space (pt); null when pageView is null
//     objectId       id of the object under the pointer (closest [data-object-id]), or null
//     overPageView   page currently under the pointer (differs from pageView during a cross-page drag)
// onPointerMove is also called while no button is pressed (hover, dragging: false).
//
// Built-in tools: 'select' (text selection + form filling; object picking is delegated to the handler given to
// setObjectHandler — the object layer) and 'hand' (drag to pan; holding Space activates it temporarily).
// Esc returns to 'select'.

import { isTextInput } from './commands.js';

const NATIVE_CONTROL = 'input, textarea, select, button, a[href], [contenteditable="true"]';

export function createTools(ctx) {
  const registry = new Map();
  let activeId = 'select';
  let surface = null;
  let objectHandler = null;
  let drag = null; // { tool, pageView }
  let spaceHold = null; // { previous } while Space keeps the hand tool active
  let pan = null;

  const activeTool = () => registry.get(activeId) || null;

  function safeCall(tool, name, ...args) {
    if (!tool || typeof tool[name] !== 'function') return undefined;
    try {
      return tool[name](...args);
    } catch (err) {
      console.error(`[tools] ${tool.id}.${name} gagal:`, err);
      return undefined;
    }
  }

  function applySurfaceState() {
    if (!surface) return;
    const tool = activeTool();
    surface.dataset.tool = activeId;
    surface.classList.toggle('allow-text-select', !!(tool && tool.textSelect));
    surface.classList.toggle('allow-forms', !!(tool && tool.forms));
    if (tool && tool.cursor) {
      surface.style.setProperty('--tool-cursor', tool.cursor);
      surface.classList.add('has-tool-cursor');
    } else {
      surface.style.removeProperty('--tool-cursor');
      surface.classList.remove('has-tool-cursor');
    }
  }

  function register(def) {
    if (!def || !def.id) throw new Error('tools.register: butuh { id }');
    registry.set(def.id, def);
    if (def.id === activeId) applySurfaceState();
    return def;
  }

  function activate(id, args) {
    const next = registry.get(id);
    if (!next) {
      console.warn(`[tools] alat "${id}" belum terdaftar`);
      return false;
    }
    const previousId = activeId;
    const prev = registry.get(previousId);
    if (prev !== next) {
      endDrag();
      safeCall(prev, 'onDeactivate', ctx);
    }
    if (!(args && args.temporary)) spaceHold = null;
    activeId = id;
    safeCall(next, 'onActivate', ctx, args);
    applySurfaceState();
    ctx.bus.emit('tool:changed', { id, previous: previousId });
    return true;
  }

  const reset = () => activate('select');

  /** Call when a one-shot action is done: returns to 'select' unless the active tool is sticky. */
  function finish() {
    const tool = activeTool();
    if (tool && !tool.sticky && activeId !== 'select') reset();
  }

  // ------------------------------------------------------------------ pointer routing
  function buildHit(e, fixedView) {
    const viewer = ctx.viewer;
    const over = viewer && typeof viewer.pageViewFromPoint === 'function' ? viewer.pageViewFromPoint(e.clientX, e.clientY) : null;
    const pageView = fixedView || over;
    const target = e.target && typeof e.target.closest === 'function' ? e.target.closest('[data-object-id]') : null;
    const hit = { pageView: pageView || null, page: null, x: null, y: null, objectId: target ? target.dataset.objectId : null, overPageView: over || null, dragging: !!fixedView };
    if (pageView) {
      const pt = pageView.clientToPage(e.clientX, e.clientY);
      hit.page = pageView.page;
      hit.x = pt.x;
      hit.y = pt.y;
    }
    return hit;
  }

  function onDragMove(e) {
    if (!drag) return;
    safeCall(drag.tool, 'onPointerMove', e, buildHit(e, drag.pageView));
  }

  function onDragEnd(e) {
    if (!drag) return;
    const { tool, pageView } = drag;
    endDrag();
    safeCall(tool, 'onPointerUp', e, buildHit(e, pageView));
  }

  function endDrag() {
    if (!drag) return;
    drag = null;
    window.removeEventListener('pointermove', onDragMove, true);
    window.removeEventListener('pointerup', onDragEnd, true);
    window.removeEventListener('pointercancel', onDragEnd, true);
  }

  function onPointerDown(e) {
    if (e.button !== 0 || !surface) return;
    // Clicks on the surface's own scrollbars are not tool input.
    if (e.target === surface) {
      const rect = surface.getBoundingClientRect();
      if (e.clientX - rect.left >= surface.clientWidth || e.clientY - rect.top >= surface.clientHeight) return;
    }
    const tool = activeTool();
    if (!tool) return;
    // Form fields and links keep their native behaviour while the tool allows forms.
    if (tool.forms && e.target.closest && e.target.closest('.annotationLayer') && e.target.closest(NATIVE_CONTROL)) return;
    const hit = buildHit(e, null);
    endDrag();
    drag = { tool, pageView: hit.pageView };
    window.addEventListener('pointermove', onDragMove, true);
    window.addEventListener('pointerup', onDragEnd, true);
    window.addEventListener('pointercancel', onDragEnd, true);
    safeCall(tool, 'onPointerDown', e, hit);
  }

  function onHoverMove(e) {
    if (drag) return;
    const tool = activeTool();
    if (tool && typeof tool.onPointerMove === 'function') safeCall(tool, 'onPointerMove', e, buildHit(e, null));
  }

  /** Called by the viewer with its scroll element (pages live inside it). */
  function attachSurface(el) {
    if (surface === el) return;
    if (surface) {
      surface.removeEventListener('pointerdown', onPointerDown);
      surface.removeEventListener('pointermove', onHoverMove);
    }
    surface = el;
    if (surface) {
      surface.addEventListener('pointerdown', onPointerDown);
      surface.addEventListener('pointermove', onHoverMove);
      applySurfaceState();
    }
  }

  // ------------------------------------------------------------------ keyboard
  const surfaceVisible = () => !!surface && surface.isConnected && surface.offsetParent !== null;
  const modalOpen = () => !!document.querySelector('dialog[open]') || (ctx.ui && typeof ctx.ui.isMenuOpen === 'function' && ctx.ui.isMenuOpen());

  function releaseSpaceHold() {
    if (!spaceHold) return;
    const previous = spaceHold.previous;
    spaceHold = null;
    if (activeId === 'hand' && registry.has(previous)) activate(previous);
  }

  function onKeyDown(e) {
    if (e.defaultPrevented || e.isComposing || !surfaceVisible() || modalOpen()) return;
    const target = e.target;
    if (isTextInput(target)) return;
    // Tool keys only when the focus is in the viewer (or nowhere), never while a side panel or toolbar is in use.
    const inViewer = !target || target === document.body || target === document.documentElement || surface.contains(target);

    if (inViewer && e.code === 'Space' && !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey) {
      // (input = a focused form checkbox / radio of the PDF: Space toggles it, like in any form)
      if (target && target.closest && target.closest('button, a[href], [role="button"], summary, input, select')) return;
      e.preventDefault(); // Space would otherwise scroll the page
      if (!e.repeat && !drag && activeId !== 'hand' && registry.has('hand')) {
        const previous = activeId;
        activate('hand', { temporary: true });
        spaceHold = { previous };
      }
      return;
    }

    const tool = activeTool();
    if (inViewer && tool && typeof tool.onKeyDown === 'function' && safeCall(tool, 'onKeyDown', e) === true) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    if (e.key === 'Escape' && !e.ctrlKey && !e.altKey && !e.shiftKey) {
      if (activeId !== 'select') {
        // Leaving a tool works from anywhere (e.g. right after clicking its toolbar button).
        reset();
        e.preventDefault();
      } else if (inViewer) {
        if (ctx.selection.size) ctx.selection.clear();
        const sel = window.getSelection();
        if (sel && !sel.isCollapsed) sel.removeAllRanges();
      }
    }
  }

  function onKeyUp(e) {
    if (e.code === 'Space') releaseSpaceHold();
  }

  window.addEventListener('keydown', onKeyDown, true);
  window.addEventListener('keyup', onKeyUp, true);
  window.addEventListener('blur', () => {
    releaseSpaceHold();
    endDrag();
    pan = null;
    if (surface) surface.classList.remove('is-panning');
  });

  // ------------------------------------------------------------------ built-in tools
  register({
    id: 'select',
    title: 'Select',
    icon: 'mouse-pointer-2',
    sticky: true,
    textSelect: true,
    forms: true,
    onPointerDown(e, hit) {
      if (objectHandler && typeof objectHandler.onPointerDown === 'function' && objectHandler.onPointerDown(e, hit) === true) return;
      if (!hit.objectId && ctx.selection.size) ctx.selection.clear();
    },
    onPointerMove(e, hit) {
      if (objectHandler && typeof objectHandler.onPointerMove === 'function') objectHandler.onPointerMove(e, hit);
    },
    onPointerUp(e, hit) {
      if (objectHandler && typeof objectHandler.onPointerUp === 'function') objectHandler.onPointerUp(e, hit);
    },
    onKeyDown(e) {
      return objectHandler && typeof objectHandler.onKeyDown === 'function' ? objectHandler.onKeyDown(e) : false;
    },
  });

  register({
    id: 'hand',
    title: 'Hand Tool',
    icon: 'hand',
    sticky: true,
    cursor: 'grab',
    onPointerDown(e) {
      if (!surface) return;
      pan = { x: e.clientX, y: e.clientY, left: surface.scrollLeft, top: surface.scrollTop };
      surface.classList.add('is-panning');
      e.preventDefault();
    },
    onPointerMove(e) {
      if (!pan || !surface) return;
      surface.scrollLeft = pan.left - (e.clientX - pan.x);
      surface.scrollTop = pan.top - (e.clientY - pan.y);
    },
    onPointerUp() {
      pan = null;
      if (surface) surface.classList.remove('is-panning');
    },
    onDeactivate() {
      pan = null;
      if (surface) surface.classList.remove('is-panning');
    },
  });

  return {
    register,
    activate,
    reset,
    finish,
    attachSurface,
    /**
     * The object layer registers itself here. While the 'select' tool is active it receives
     * onPointerDown/Move/Up(e, hit) and onKeyDown(e); return true from onPointerDown / onKeyDown to claim the event.
     */
    setObjectHandler(handler) {
      objectHandler = handler || null;
    },
    get objectHandler() {
      return objectHandler;
    },
    get: (id) => registry.get(id) || null,
    list: () => [...registry.values()],
    get active() {
      return activeId;
    },
    get surface() {
      return surface;
    },
    /** True while Space is temporarily holding the hand tool. */
    get temporary() {
      return !!spaceHold;
    },
  };
}
