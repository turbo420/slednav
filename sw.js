// Offline cache: app shell + pdf.js from CDN. Bump VERSION when files change.
const VERSION = 'slednav-v12';
const SHELL = ['./', 'index.html', 'style.css', 'app.js', 'geo-utils.js', 'manifest.webmanifest', 'icon.svg'];
const CDN = [
  'https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build/pdf.min.mjs',
  'https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build/pdf.worker.min.mjs',
  'https://cdn.jsdelivr.net/npm/geotiff@2.1.3/+esm',
  'https://cdn.jsdelivr.net/npm/proj4@2.12.1/+esm',
  'https://cdn.jsdelivr.net/npm/fflate@0.8.2/esm/browser.js',
  'https://cdn.jsdelivr.net/npm/leaflet@1.9.4/dist/leaflet-src.esm.js',
  'https://cdn.jsdelivr.net/npm/leaflet@1.9.4/dist/leaflet.css',
];

self.addEventListener('install', (e) => {
  e.waitUntil((async () => {
    const c = await caches.open(VERSION);
    await c.addAll(SHELL);
    await Promise.all(CDN.map((u) => c.add(u).catch(() => {})));
    self.skipWaiting();
  })());
});

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    // Only clear this app's own old caches (other apps on the same github.io origin share Cache Storage)
    for (const k of await caches.keys()) if (k !== VERSION && /^(fieldmap|slednav)-/.test(k)) await caches.delete(k);
    self.clients.claim();
  })());
});

// Network-first for the app shell (so updates arrive), cache-first for the CDN.
self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const isCdn = req.url.startsWith('https://cdn.jsdelivr.net/');
  // Map tiles and place search (used while calibrating) go straight to the network
  if (!isCdn && new URL(req.url).origin !== location.origin) return;
  e.respondWith((async () => {
    const c = await caches.open(VERSION);
    if (isCdn) {
      const hit = await c.match(req);
      if (hit) return hit;
      const res = await fetch(req);
      if (res.ok) c.put(req, res.clone());
      return res;
    }
    try {
      // no-cache: revalidate with the server so updates aren't held back by the browser's HTTP cache
      const same = new URL(req.url).origin === location.origin;
      const res = await fetch(req, same ? { cache: 'no-cache' } : undefined);
      if (res.ok && new URL(req.url).origin === location.origin) c.put(req, res.clone());
      return res;
    } catch {
      return (await c.match(req, { ignoreSearch: true })) || (await c.match('index.html'));
    }
  })());
});
