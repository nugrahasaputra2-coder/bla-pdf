// ctx.selection — ids of the selected objects of the ACTIVE document (ARCHITECTURE.md §4.6).
//   selection.get() → ids[] · selection.set(ids) · selection.clear() · selection.has(id) · selection.size
//   selection.add(ids) · selection.toggle(id) · selection.objects() → [{ obj, page }]
// Emits `selection:changed { ids }`. The selection is cleared when another document becomes active and pruned
// when objects disappear (delete, undo, page removal).

export function createSelection(ctx) {
  let ids = [];

  function set(next) {
    const list = [...new Set(Array.isArray(next) ? next : next ? [next] : [])];
    if (list.length === ids.length && list.every((id, i) => id === ids[i])) return;
    ids = list;
    ctx.bus.emit('selection:changed', { ids: [...ids] });
  }

  function activeDoc() {
    const doc = ctx.docs ? ctx.docs.active : null;
    return doc && typeof doc.findObject === 'function' ? doc : null;
  }

  function prune() {
    if (!ids.length) return;
    const doc = activeDoc();
    set(doc ? ids.filter((id) => doc.findObject(id)) : []);
  }

  ctx.bus.on('doc:activated', () => set([]));
  ctx.bus.on('doc:closed', prune);
  ctx.bus.on('doc:changed', (e) => {
    if (e && (e.kind === 'objects' || e.kind === 'pages')) prune();
  });

  return {
    get: () => [...ids],
    set,
    clear: () => set([]),
    has: (id) => ids.includes(id),
    add: (more) => set([...ids, ...(Array.isArray(more) ? more : [more])]),
    toggle: (id) => set(ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id]),
    /** Selected objects resolved against the active document. */
    objects() {
      const doc = activeDoc();
      return doc ? ids.map((id) => doc.findObject(id)).filter(Boolean) : [];
    },
    get size() {
      return ids.length;
    },
  };
}
