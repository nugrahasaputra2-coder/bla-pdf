// Link handling for the pdf.js annotation layer and the bookmark panel.
//
// Destinations are resolved against the SOURCE pdf (named destination → explicit destination → source page
// index + position) and then mapped onto the current page order of the document, so internal links and
// bookmarks keep working after pages were reordered, removed or duplicated.
// External links never navigate the window: they go through bla.shell.openExternal (the main process asks first).

const EXTERNAL_SCHEMES = /^(https?:|mailto:)/i;

export function createLinks(ctx, viewer) {
  const services = new WeakMap();

  /** → { sourceIndex, x, y } (x/y in page space, null = unspecified) or null when the destination is invalid. */
  async function resolveDestination(source, dest) {
    let explicit = dest;
    if (typeof dest === 'string') explicit = await source.pdf.getDestination(dest);
    if (!Array.isArray(explicit) || !explicit.length) return null;
    const [ref, kind, ...args] = explicit;
    let sourceIndex;
    if (ref && typeof ref === 'object') sourceIndex = await source.pdf.getPageIndex(ref);
    else if (Number.isInteger(ref)) sourceIndex = ref;
    else return null;
    if (!(sourceIndex >= 0 && sourceIndex < source.pageCount)) return null;

    const pdfPage = await source.getPage(sourceIndex);
    const viewport = pdfPage.getViewport({ scale: 1 });
    const viewLeft = pdfPage.view[0];
    const viewTop = pdfPage.view[3];
    const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
    let left = null;
    let top = null;
    switch (kind && kind.name) {
      case 'XYZ':
        left = num(args[0]);
        top = num(args[1]);
        break;
      case 'FitH':
      case 'FitBH':
        top = num(args[0]);
        break;
      case 'FitV':
      case 'FitBV':
        left = num(args[0]);
        break;
      case 'FitR':
        left = num(args[0]);
        top = num(args[3]);
        break;
      default:
        break; // Fit / FitB → top of the page
    }
    if (left === null && top === null) return { sourceIndex, x: null, y: null };
    const [x, y] = viewport.convertToViewportPoint(left === null ? viewLeft : left, top === null ? viewTop : top);
    return { sourceIndex, x: left === null ? null : x, y: top === null ? null : y };
  }

  /** Index (in the current order) of the page showing `sourceIndex` of `source`; the one nearest to the current page wins. */
  function pageIndexFor(source, sourceIndex) {
    const doc = viewer.doc;
    if (!doc) return -1;
    const current = viewer.currentPageIndex;
    let best = -1;
    doc.pages.forEach((page, i) => {
      if (page.sourceId !== source.id || page.sourceIndex !== sourceIndex) return;
      if (best < 0 || Math.abs(i - current) < Math.abs(best - current)) best = i;
    });
    return best;
  }

  async function goToDestination(source, dest) {
    try {
      const target = await resolveDestination(source, dest);
      if (!target) return false;
      const index = pageIndexFor(source, target.sourceIndex);
      if (index < 0) {
        ctx.ui.toast('The destination page no longer exists in this document.', { type: 'info' });
        return false;
      }
      const point = target.y === null && target.x === null ? {} : { x: target.x ?? 0, y: target.y ?? 0 };
      viewer.scrollToPage(index, { ...point, align: 'top' });
      return true;
    } catch (err) {
      console.warn('[viewer] link destination could not be opened:', err);
      return false;
    }
  }

  function openExternal(url) {
    const text = String(url || '').trim();
    if (!EXTERNAL_SCHEMES.test(text)) {
      ctx.ui.toast(`This link could not be opened: ${text.slice(0, 120)}`, { type: 'error' });
      return;
    }
    ctx.bla.shell.openExternal(text).catch((err) => ctx.ui.toast(ctx.util.errorMessage(err), { type: 'error' }));
  }

  function executeNamedAction(action) {
    const map = { NextPage: 'nav.next', PrevPage: 'nav.prev', FirstPage: 'nav.first', LastPage: 'nav.last', Print: 'file.print', Find: 'edit.find', GoToPage: 'nav.goto' };
    const id = map[action];
    if (id) ctx.commands.run(id, { source: 'ui' }).catch(() => {});
  }

  /** pdf.js `linkService` for the annotation layer of pages coming from `source`. */
  function serviceFor(source) {
    let service = services.get(source);
    if (!service) {
      service = {
        eventBus: null,
        externalLinkEnabled: true,
        isInPresentationMode: false,
        getDestinationHash: () => '#',
        getAnchorUrl: () => '#',
        addLinkAttributes(link, url) {
          link.href = '#';
          link.dataset.tip = String(url || '');
          link.onclick = () => {
            openExternal(url);
            return false;
          };
        },
        goToDestination: (dest) => goToDestination(source, dest),
        goToPage(pageNumber) {
          const index = pageIndexFor(source, Number(pageNumber) - 1);
          if (index >= 0) viewer.scrollToPage(index);
        },
        executeNamedAction,
        executeSetOCGState() {},
        getAttachmentContent: (id) => source.pdf.getAttachmentContent(id),
        cachePageRef() {},
      };
      services.set(source, service);
    }
    return service;
  }

  return { serviceFor, resolveDestination, pageIndexFor, goToDestination, openExternal };
}
