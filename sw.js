// Offline cache: app shell + pdf.js from CDN. Bump VERSION when files change.
const VERSION = 'slednav-v29';
// Basemap tiles you've viewed, kept across app updates so they work with no signal
const TILES = 'slednav-tiles', TILE_MAX = 6000;
const isTile = (u) => /^https:\/\/([abc]\.tile\.opentopomap\.org|tile\.openstreetmap\.org|server\.arcgisonline\.com\/ArcGIS\/rest\/services\/World_Imagery)\//.test(u);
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
    for (const k of await caches.keys()) if (k !== VERSION && k !== TILES && /^(fieldmap|slednav)-/.test(k)) await caches.delete(k);
    self.clients.claim();
  })());
});

// Network-first for the app shell (so updates arrive), cache-first for the CDN.
self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  if (isTile(req.url)) { e.respondWith(tile(req)); return; }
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

// Tiles: cache first (works offline), else network and keep a copy; trim the oldest when the cache gets big
let tilePuts = 0;
async function tile(req) {
  const c = await caches.open(TILES);
  const key = req.url.replace(/^https:\/\/[abc]\.tile\.opentopomap/, 'https://a.tile.opentopomap'); // one copy whatever the subdomain
  const hit = await c.match(key);
  if (hit) return hit;
  const res = await fetch(req);
  if (res.ok) {
    await c.put(key, res.clone());
    if (++tilePuts % 200 === 0) {
      const keys = await c.keys();
      for (const k of keys.slice(0, Math.max(0, keys.length - TILE_MAX))) await c.delete(k);
    }
  }
  return res;
}