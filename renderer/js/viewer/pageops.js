// Page operations shared by commands (viewer/commands.js) and the thumbnail panel (context menu, Delete key).
// Every operation is one undo step on the DocModel; messages are shown here so callers stay small.

import { pageVisualSize } from '../core/geometry.js';

export function createPageOps(ctx, viewer) {
  const label = (n) => (n === 1 ? '1 page' : `${n} pages`);

  function rotate(doc, pageIds, delta) {
    if (!doc || !pageIds.length) return;
    doc.rotatePages(pageIds, delta);
  }

  /** Asks first, then removes. Refuses (with an explanation) to remove every page of the document. */
  async function remove(doc, pageIds) {
    if (!doc || !pageIds.length) return false;
    const ids = pageIds.filter((id) => doc.indexOfPage(id) >= 0);
    if (!ids.length) return false;
    if (ids.length >= doc.pages.length) {
      await ctx.ui.alert('Not all pages can be deleted.', {
        title: 'Delete Pages',
        detail: 'A document must have at least one page. Select fewer pages, or close the document if you no longer need it.',
      });
      return false;
    }
    const first = doc.indexOfPage(ids[0]) + 1;
    const ok = await ctx.ui.confirm(ids.length === 1 ? `Delete page ${first}?` : `Delete ${label(ids.length)}?`, {
      title: 'Delete Pages',
      detail: 'You can still revert this with Undo (Ctrl+Z).',
      okLabel: 'Delete',
      danger: true,
    });
    if (!ok) return false;
    doc.removePages(ids);
    return true;
  }

  function duplicate(doc, pageIds) {
    if (!doc || !pageIds.length) return [];
    const copies = doc.duplicatePages(pageIds);
    if (copies.length) ctx.ui.toast(`${label(copies.length)} duplicated.`, { type: 'success', timeout: 2200 });
    return copies;
  }

  /** Inserts a blank page before/after `refPageId`, with the displayed size of that page. */
  function insertBlank(doc, refPageId, where = 'after') {
    if (!doc) return null;
    const index = doc.indexOfPage(refPageId);
    const ref = index >= 0 ? doc.pages[index] : doc.pages[doc.pages.length - 1];
    const size = ref ? pageVisualSize(ref) : { w: 595.28, h: 841.89 };
    const at = index < 0 ? doc.pages.length : where === 'before' ? index : index + 1;
    const [page] = doc.insertPages(at, [{ blank: { width: size.w, height: size.h } }]);
    if (page && viewer.doc === doc) viewer.scrollToPage(doc.indexOfPage(page.id));
    return page || null;
  }

  return { rotate, remove, duplicate, insertBlank };
}
