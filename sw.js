// BLA PDF web — service worker: works offline after the first visit, updates when a new build is published.
// build-web.ps1 fills in VERSION and PRECACHE (JSON array of paths relative to this file).
const VERSION = '1.1.1';
const CORE = `bla-pdf-core-${VERSION}`;
const LAZY = 'bla-pdf-lazy'; // cmaps, standard fonts, OCR data: cached the first time they are needed
const PRECACHE = [
  "assets/icon.ico",
  "assets/icon.png",
  "assets/logo.svg",
  "index.html",
  "manifest.webmanifest",
  "renderer/css/base.css",
  "renderer/css/bla-tokens.css",
  "renderer/css/features/annotate.css",
  "renderer/css/features/organize.css",
  "renderer/css/features/sign.css",
  "renderer/css/features/tools.css",
  "renderer/css/overlay.css",
  "renderer/css/pdfjs-layers.css",
  "renderer/css/print.css",
  "renderer/css/shell.css",
  "renderer/css/viewer.css",
  "renderer/index.html",
  "renderer/js/app.js",
  "renderer/js/core/bus.js",
  "renderer/js/core/commands.js",
  "renderer/js/core/docmodel.js",
  "renderer/js/core/docs.js",
  "renderer/js/core/exporter.js",
  "renderer/js/core/geometry.js",
  "renderer/js/core/history.js",
  "renderer/js/core/objects.js",
  "renderer/js/core/pdfjs.js",
  "renderer/js/core/pdfjs-env.js",
  "renderer/js/core/pdflib.js",
  "renderer/js/core/selection.js",
  "renderer/js/core/settings.js",
  "renderer/js/core/sources.js",
  "renderer/js/core/textlayout.js",
  "renderer/js/core/tools.js",
  "renderer/js/core/util.js",
  "renderer/js/features/annotate/common.js",
  "renderer/js/features/annotate/index.js",
  "renderer/js/features/annotate/panel.js",
  "renderer/js/features/annotate/propbar.js",
  "renderer/js/features/annotate/stamps.js",
  "renderer/js/features/annotate/tools.js",
  "renderer/js/features/annotate/widgets.js",
  "renderer/js/features/organize/files.js",
  "renderer/js/features/organize/index.js",
  "renderer/js/features/organize/merge.js",
  "renderer/js/features/organize/ops.js",
  "renderer/js/features/organize/ranges.js",
  "renderer/js/features/organize/split.js",
  "renderer/js/features/organize/thumbs.js",
  "renderer/js/features/organize/view.js",
  "renderer/js/features/sign/create-dialog.js",
  "renderer/js/features/sign/fill.js",
  "renderer/js/features/sign/forms.js",
  "renderer/js/features/sign/imaging.js",
  "renderer/js/features/sign/index.js",
  "renderer/js/features/sign/library.js",
  "renderer/js/features/sign/manage-dialog.js",
  "renderer/js/features/sign/place.js",
  "renderer/js/features/tools/common.js",
  "renderer/js/features/tools/compress.js",
  "renderer/js/features/tools/convert.js",
  "renderer/js/features/tools/crop.js",
  "renderer/js/features/tools/index.js",
  "renderer/js/features/tools/ocr.js",
  "renderer/js/features/tools/pagenumbers.js",
  "renderer/js/features/tools/prefs.js",
  "renderer/js/features/tools/properties.js",
  "renderer/js/features/tools/protect.js",
  "renderer/js/features/tools/redact.js",
  "renderer/js/features/tools/snapshot.js",
  "renderer/js/features/tools/update.js",
  "renderer/js/features/tools/watermark.js",
  "renderer/js/print.js",
  "renderer/js/ui/contextmenu.js",
  "renderer/js/ui/dialogs.js",
  "renderer/js/ui/home.js",
  "renderer/js/ui/icons.js",
  "renderer/js/ui/icons-data.js",
  "renderer/js/ui/menu.js",
  "renderer/js/ui/shell.js",
  "renderer/js/ui/sidebar.js",
  "renderer/js/ui/tabs.js",
  "renderer/js/ui/toast.js",
  "renderer/js/ui/toolbar.js",
  "renderer/js/ui/toolspanel.js",
  "renderer/js/ui/tooltip.js",
  "renderer/js/viewer/chrome.js",
  "renderer/js/viewer/commands.js",
  "renderer/js/viewer/linkservice.js",
  "renderer/js/viewer/objrender.js",
  "renderer/js/viewer/outline.js",
  "renderer/js/viewer/overlay.js",
  "renderer/js/viewer/pageops.js",
  "renderer/js/viewer/pageview.js",
  "renderer/js/viewer/search.js",
  "renderer/js/viewer/thumbnails.js",
  "renderer/js/viewer/viewer.js",
  "vendor/fontkit/fontkit.umd.min.js",
  "vendor/pdfjs/build/pdf.min.mjs",
  "vendor/pdfjs/build/pdf.worker.min.mjs",
  "vendor/pdfjs/LICENSE",
  "vendor/pdfjs/web/pdf_viewer.css",
  "vendor/pdfjs/web/pdf_viewer.mjs",
  "vendor/pdf-lib/pdf-lib.esm.js",
  "vendor/pdf-lib/pdf-lib.esm.min.js",
  "vendor/pdf-lib/pdf-lib.min.js",
  "web/bla-web.js",
  "web/icon-180.png",
  "web/icon-192.png",
  "web/icon-512.png",
  "web/web.css"
];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CORE);
    await cache.addAll(PRECACHE.map((p) => new Request(p, { cache: 'reload' })));
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const name of await caches.keys()) {
      if (name.startsWith('bla-pdf-core-') && name !== CORE) await caches.delete(name);
    }
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  event.respondWith((async () => {
    const hit = await caches.match(req, { ignoreSearch: true });
    if (hit) return hit;
    const res = await fetch(req);
    if (res.ok && res.type === 'basic') {
      const copy = res.clone();
      caches.open(LAZY).then((c) => c.put(req, copy)).catch(() => {});
    }
    return res;
  })().catch(async () => (await caches.match(req, { ignoreSearch: true })) || Response.error()));
});

// the page asks the waiting worker to take over (after the user clicks "Reload")
self.addEventListener('message', (event) => {
  if (event.data === 'skip-waiting') self.skipWaiting();
});
