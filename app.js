// SledNav: offline snowmobile trail maps (PWA)
// ---------------------------------------------------------------
import { toMgrs, fmtDms, bearing, cardinal } from './geo-utils.js';
const PDFJS_VER = '4.10.38';
const PDFJS_URL = `https://cdn.jsdelivr.net/npm/pdfjs-dist@${PDFJS_VER}/build/pdf.min.mjs`;
const PDFJS_WORKER = `https://cdn.jsdelivr.net/npm/pdfjs-dist@${PDFJS_VER}/build/pdf.worker.min.mjs`;
const GEOTIFF_URL = 'https://cdn.jsdelivr.net/npm/geotiff@2.1.3/+esm';
const PROJ4_URL = 'https://cdn.jsdelivr.net/npm/proj4@2.12.1/+esm';
const FFLATE_URL = 'https://cdn.jsdelivr.net/npm/fflate@0.8.2/esm/browser.js';
const MAX_DIM = 4096;         // longest side of the rendered map image
const MAX_PIXELS = 16_000_000; // keep under mobile canvas limits

const $ = (id) => document.getElementById(id);

// ================================================================
// Storage (IndexedDB): "maps" = metadata + features, "images" = blobs
// ================================================================
const store = {
  db: null,
  open() {
    return new Promise((res, rej) => {
      // DB keeps its original name so maps imported before the SledNav rename are kept
      const r = indexedDB.open('fieldmap', 1);
      r.onupgradeneeded = () => {
        r.result.createObjectStore('maps', { keyPath: 'id' });
        r.result.createObjectStore('images');
      };
      r.onsuccess = () => { this.db = r.result; res(); };
      r.onerror = () => rej(r.error);
    });
  },
  tx(name, mode, fn) {
    return new Promise((res, rej) => {
      const t = this.db.transaction(name, mode);
      const out = fn(t.objectStore(name));
      t.oncomplete = () => res(out?.result);
      t.onerror = () => rej(t.error);
    });
  },
  allMaps() { return this.tx('maps', 'readonly', (s) => s.getAll()); },
  putMap(m) { return this.tx('maps', 'readwrite', (s) => s.put(m)); },
  getImage(id) { return this.tx('images', 'readonly', (s) => s.get(id)); },
  putImage(id, blob) { return this.tx('images', 'readwrite', (s) => s.put(blob, id)); },
  async deleteMap(id) {
    await this.tx('maps', 'readwrite', (s) => s.delete(id));
    await this.tx('images', 'readwrite', (s) => s.delete(id));
  },
};

const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

// ================================================================
// Units & formatting
// ================================================================
const SETTINGS_KEY = 'slednav:settings';
const settings = {
  theme: 'day',                                    // day | sun | night
  units: localStorage.getItem('units') || 'imperial',
  fuelRange: 0,                                    // metres on a full tank, 0 = off
  contactName: '', contactPhone: '',
  marker: 'sled',                                  // sled | dot (you-are-here marker)
  autoSwitch: true,                                // open the next map when you ride off this one
  baseOutlines: false,                             // outline your trail maps on the basemap
  ...JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}'),
};
const saveSettings = () => localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
const isMetric = () => settings.units !== 'imperial';
const isIOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

const fmtSpeed = (ms) => (ms == null ? '–' : Math.round(isMetric() ? ms * 3.6 : ms * 2.23694).toString());
const speedUnit = () => (isMetric() ? 'km/h' : 'mph');
const fmtElev = (m) => (m == null ? '–' : isMetric() ? `${Math.round(m)} m` : `${Math.round(m * 3.28084)} ft`);
const fmtDuration = (sec) => {
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60);
  return h ? `${h}h ${String(m).padStart(2, '0')}m` : `${m}m ${String(Math.floor(sec % 60)).padStart(2, '0')}s`;
};
function fmtDist(m) {
  if (isMetric()) return m < 1000 ? `${m.toFixed(0)} m` : `${(m / 1000).toFixed(m < 1e5 ? 2 : 0)} km`;
  const ft = m * 3.28084;
  return ft < 1000 ? `${ft.toFixed(0)} ft` : `${(m / 1609.344).toFixed(m < 1.6e5 ? 2 : 0)} mi`;
}
function fmtArea(m2) {
  if (isMetric()) return m2 < 1e5 ? `${m2.toFixed(0)} m²` : `${(m2 / 1e4).toFixed(2)} ha`;
  const ac = m2 / 4046.856;
  return ac < 1 ? `${(m2 * 10.7639).toFixed(0)} ft²` : `${ac.toFixed(2)} ac`;
}
const fmtLL = (lat, lon) => `${lat.toFixed(6)}, ${lon.toFixed(6)}`;

// ================================================================
// Geodesy
// ================================================================
const R = 6371008.8;
const rad = (d) => (d * Math.PI) / 180;
function haversine(a, b) {
  const dLat = rad(b[0] - a[0]), dLon = rad(b[1] - a[1]);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a[0])) * Math.cos(rad(b[0])) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
const pathLength = (pts) => pts.reduce((s, p, i) => (i ? s + haversine(pts[i - 1], p) : 0), 0);
function polygonArea(pts) {
  if (pts.length < 3) return 0;
  const lat0 = pts.reduce((s, p) => s + p[0], 0) / pts.length;
  const xy = pts.map((p) => [rad(p[1]) * R * Math.cos(rad(lat0)), rad(p[0]) * R]);
  let a = 0;
  for (let i = 0; i < xy.length; i++) {
    const [x1, y1] = xy[i], [x2, y2] = xy[(i + 1) % xy.length];
    a += x1 * y2 - x2 * y1;
  }
  return Math.abs(a) / 2;
}

// ================================================================
// Georeference transform: least-squares affine (lon,lat) <-> (px,py)
// ================================================================
function solve3(A, b) { // Gaussian elimination, 3x3
  const M = A.map((r, i) => [...r, b[i]]);
  for (let c = 0; c < 3; c++) {
    let p = c;
    for (let r = c + 1; r < 3; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    [M[c], M[p]] = [M[p], M[c]];
    if (Math.abs(M[c][c]) < 1e-15) return null;
    for (let r = 0; r < 3; r++) {
      if (r === c) continue;
      const f = M[r][c] / M[c][c];
      for (let k = c; k < 4; k++) M[r][k] -= f * M[c][k];
    }
  }
  return [M[0][3] / M[0][0], M[1][3] / M[1][1], M[2][3] / M[2][2]];
}
function buildGeo(points) {
  if (!points || points.length < 3) return null;
  // Center for numerical stability
  const lon0 = points.reduce((s, p) => s + p.lon, 0) / points.length;
  const lat0 = points.reduce((s, p) => s + p.lat, 0) / points.length;
  const AtA = [[0, 0, 0], [0, 0, 0], [0, 0, 0]], Atx = [0, 0, 0], Aty = [0, 0, 0];
  for (const p of points) {
    const row = [p.lon - lon0, p.lat - lat0, 1];
    for (let i = 0; i < 3; i++) {
      for (let j = 0; j < 3; j++) AtA[i][j] += row[i] * row[j];
      Atx[i] += row[i] * p.px;
      Aty[i] += row[i] * p.py;
    }
  }
  const cx = solve3(AtA, Atx), cy = solve3(AtA, Aty);
  if (!cx || !cy) return null;
  const [a, b, c] = cx, [d, e, f] = cy;
  const det = a * e - b * d;
  if (Math.abs(det) < 1e-12) return null;
  const toPx = (lat, lon) => {
    const x = lon - lon0, y = lat - lat0;
    return [a * x + b * y + c, d * x + e * y + f];
  };
  const toLL = (px, py) => {
    const u = px - c, v = py - f;
    const x = (e * u - b * v) / det, y = (-d * u + a * v) / det;
    return [y + lat0, x + lon0];
  };
  // RMS residual in pixels, for user feedback
  const rms = Math.sqrt(points.reduce((s, p) => {
    const [x, y] = toPx(p.lat, p.lon);
    return s + (x - p.px) ** 2 + (y - p.py) ** 2;
  }, 0) / points.length);
  // pixels per metre near a point
  const pxPerMeter = (lat, lon) => {
    const [x0, y0] = toPx(lat, lon);
    const [x1, y1] = toPx(lat + 100 / 111320, lon);
    const [x2, y2] = toPx(lat, lon + 100 / (111320 * Math.cos(rad(lat))));
    return (Math.hypot(x1 - x0, y1 - y0) + Math.hypot(x2 - x0, y2 - y0)) / 200;
  };
  return { toPx, toLL, rms, pxPerMeter };
}

// ================================================================
// GeoPDF detection: find /GPTS + /LPTS (ISO 32000 geospatial measure)
// ================================================================
// Inflate a FlateDecode stream; keeps whatever decoded before any trailing junk
// (PDF streams often carry an EOL or padding after the zlib data).
async function inflate(bytes) {
  const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate')).getReader();
  const parts = [];
  let len = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value); len += value.length;
    }
  } catch (e) { if (!len) throw e; }
  const out = new Uint8Array(len);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
const latin1 = (u8) => {
  let s = '';
  for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
  return s;
};
const nums = (s) => s.trim().split(/[\s,]+/).filter(Boolean).map(Number);

async function findGeoMeasures(buf) {
  const u8 = new Uint8Array(buf);
  const raw = latin1(u8);
  const chunks = [raw];
  // Decompress object/content streams that might hold the measure dictionary.
  const re = /(?<!end)stream\r?\n/g;
  let m;
  while ((m = re.exec(raw))) {
    const start = m.index + m[0].length;
    const end = raw.indexOf('endstream', start);
    if (end < 0) break;
    const head = raw.slice(Math.max(0, m.index - 400), m.index);
    const dictStart = head.lastIndexOf('<<');
    const dict = dictStart >= 0 ? head.slice(dictStart) : head;
    re.lastIndex = end + 9;
    if (!/FlateDecode/.test(dict) || /\/Image|\/DCTDecode|\/JPX|\/FontFile/.test(dict)) continue;
    if (end - start > 8_000_000) continue;
    try { chunks.push(latin1(await inflate(u8.subarray(start, end)))); } catch { /* not plain flate */ }
  }
  const results = [];
  const vpBoxes = [];
  for (const text of chunks) {
    for (const vm of text.matchAll(/\/VP\s*\[/g)) {
      const win = text.slice(vm.index, vm.index + 4000);
      for (const bm of win.matchAll(/\/BBox\s*\[([^\]]*)\]/g)) vpBoxes.push(nums(bm[1]));
    }
    for (const gm of text.matchAll(/\/GPTS\s*\[([^\]]*)\]/g)) {
      const g = nums(gm[1]);
      const around = text.slice(Math.max(0, gm.index - 1500), gm.index + 1500);
      const lm = around.match(/\/LPTS\s*\[([^\]]*)\]/);
      const l = lm ? nums(lm[1]) : [0, 0, 0, 1, 1, 1, 1, 0];
      const before = text.slice(Math.max(0, gm.index - 1500), gm.index);
      const bms = [...before.matchAll(/\/BBox\s*\[([^\]]*)\]/g)];
      const bbox = bms.length ? nums(bms[bms.length - 1][1]) : null;
      if (g.length >= 6 && g.length === l.length) results.push({ gpts: g, lpts: l, bbox });
    }
  }
  return { results, vpBoxes };
}

// ================================================================
// Importing maps
// ================================================================
let pdfjs = null;
async function loadPdfJs() {
  if (!pdfjs) {
    pdfjs = await import(PDFJS_URL);
    pdfjs.GlobalWorkerOptions.workerSrc = PDFJS_WORKER;
  }
  return pdfjs;
}
function fitScale(w, h) {
  return Math.min(MAX_DIM / Math.max(w, h), Math.sqrt(MAX_PIXELS / (w * h)));
}
const canvasBlob = (cv, type = 'image/jpeg', q = 0.9) => new Promise((r) => cv.toBlob(r, type, q));
function thumbnail(source, w, h) {
  const s = 320 / Math.max(w, h);
  const c = document.createElement('canvas');
  c.width = Math.round(w * s); c.height = Math.round(h * s);
  c.getContext('2d').drawImage(source, 0, 0, c.width, c.height);
  return c.toDataURL('image/jpeg', 0.7);
}

// Returns one result per page the user picks (a single-page PDF skips the question).
async function importPdf(file) {
  const buf = await file.arrayBuffer();
  const { results, vpBoxes } = await findGeoMeasures(buf.slice(0));
  const lib = await loadPdfJs();
  const pdf = await lib.getDocument({ data: new Uint8Array(buf) }).promise;
  let pages = [1];
  if (pdf.numPages > 1) {
    toast('Reading pages…', 60000);
    pages = await choosePdfPages(pdf, file.name);
    if (!pages.length) return [];
    toast('Importing…', 60000);
  }
  const out = [];
  // Embedded GeoPDF measures can't be tied to a page here, so (as before) they apply to page 1 only
  for (const n of pages) out.push({ ...(await renderPdfPage(pdf, n, n === 1 ? results : [], vpBoxes)), page: n, pages: pdf.numPages });
  return out;
}
async function choosePdfPages(pdf, name) {
  const n = pdf.numPages, items = [];
  for (let i = 1; i <= n; i++) {
    let img = '';
    if (i <= 30) {
      const p = await pdf.getPage(i);
      const v = p.getViewport({ scale: 1 });
      const vp = p.getViewport({ scale: 220 / Math.max(v.width, v.height) });
      const c = document.createElement('canvas');
      c.width = Math.ceil(vp.width); c.height = Math.ceil(vp.height);
      const cx = c.getContext('2d'); cx.fillStyle = '#fff'; cx.fillRect(0, 0, c.width, c.height);
      await p.render({ canvasContext: cx, viewport: vp }).promise;
      img = `<img src="${c.toDataURL('image/jpeg', 0.75)}" alt="">`;
    }
    items.push(`<label class="page-pick"><input type="checkbox" name="p${i}" checked>${img}<span>Page ${i}</span></label>`);
  }
  toast('', 1);
  const r = await dialog({
    title: `Import which pages?`,
    html: `<p><small>${esc(name)} has ${n} pages. Each page you tick becomes its own map. Untick pages that aren't maps (ads, legends).</small></p><div class="page-grid">${items.join('')}</div>`,
    buttons: [{ label: 'Cancel', value: 'no' }, { label: 'Import', value: 'ok', cls: 'primary' }],
  });
  if (r.button !== 'ok') return [];
  return Array.from({ length: n }, (_, i) => i + 1).filter((i) => r.values['p' + i]);
}
async function renderPdfPage(pdf, pageNo, results, vpBoxes) {
  const page = await pdf.getPage(pageNo);
  const base = page.getViewport({ scale: 1 });
  const viewport = page.getViewport({ scale: fitScale(base.width, base.height) });
  const cv = document.createElement('canvas');
  cv.width = Math.floor(viewport.width); cv.height = Math.floor(viewport.height);
  const ctx = cv.getContext('2d');
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, cv.width, cv.height);
  await page.render({ canvasContext: ctx, viewport }).promise;

  // Turn the best geospatial measure into pixel control points
  let geoPoints = null;
  if (results.length) {
    const area = (b) => (b ? Math.abs((b[2] - b[0]) * (b[3] - b[1])) : 0);
    const largestVP = vpBoxes.sort((a, b) => area(b) - area(a))[0];
    const pick = results
      .map((r) => ({ ...r, bbox: r.bbox || largestVP || page.view }))
      .sort((a, b) => area(b.bbox) - area(a.bbox))[0];
    const [x1, y1, x2, y2] = pick.bbox;
    geoPoints = [];
    for (let i = 0; i < pick.gpts.length / 2; i++) {
      const lat = pick.gpts[2 * i], lon = pick.gpts[2 * i + 1];
      const lx = pick.lpts[2 * i], ly = pick.lpts[2 * i + 1];
      const pageX = x1 + lx * (x2 - x1), pageY = y1 + ly * (y2 - y1);
      const [px, py] = viewport.convertToViewportPoint(pageX, pageY);
      geoPoints.push({ px, py, lat, lon });
    }
    if (!buildGeo(geoPoints)) geoPoints = null;
  }
  const blob = await canvasBlob(cv);
  return { blob, width: cv.width, height: cv.height, thumb: thumbnail(cv, cv.width, cv.height), geoPoints };
}

async function importImage(file) {
  const bmp = await createImageBitmap(file);
  let { width, height } = bmp;
  let blob = file;
  const s = fitScale(width, height);
  if (s < 1) {
    const cv = document.createElement('canvas');
    cv.width = Math.round(width * s); cv.height = Math.round(height * s);
    cv.getContext('2d').drawImage(bmp, 0, 0, cv.width, cv.height);
    blob = await canvasBlob(cv);
    width = cv.width; height = cv.height;
  }
  return { blob, width, height, thumb: thumbnail(bmp, bmp.width, bmp.height), geoPoints: null, pages: 1 };
}

// ---------------- GeoTIFF ----------------
let proj4Lib = null;
const loadProj4 = async () => (proj4Lib ||= (await import(PROJ4_URL)).default);

/** Returns a proj4 definition for an EPSG code, or null if unknown. */
async function projDefFor(code) {
  if (code === 3857 || code === 900913 || code === 3785) return 'EPSG:3857';
  const z = code % 100;
  if (code > 32600 && code <= 32660) return `+proj=utm +zone=${z} +datum=WGS84 +units=m +no_defs`;
  if (code > 32700 && code <= 32760) return `+proj=utm +zone=${z} +south +datum=WGS84 +units=m +no_defs`;
  if (code >= 26901 && code <= 26923) return `+proj=utm +zone=${z} +datum=NAD83 +units=m +no_defs`;
  if (code >= 26701 && code <= 26722) return `+proj=utm +zone=${z} +ellps=clrk66 +towgs84=-8,160,176,0,0,0,0 +units=m +no_defs`;
  if (code === 32767 || !code) return null; // user-defined
  // Anything else: look it up online (only works with a connection; result is remembered)
  const key = 'proj:' + code;
  const cached = localStorage.getItem(key);
  if (cached) return cached;
  try {
    const res = await fetch(`https://epsg.io/${code}.proj4`);
    const txt = (await res.text()).trim();
    if (res.ok && txt.startsWith('+')) { localStorage.setItem(key, txt); return txt; }
  } catch { /* offline */ }
  return null;
}

/** Control points (full-res pixel -> lat/lon), scaled to the stored image size. */
async function tiffControlPoints(image, W, H, sx, sy) {
  const keys = image.getGeoKeys() || {};
  const ties = image.getTiePoints?.() || [];
  const fd = image.fileDirectory;
  let pixToCrs;
  if (fd.ModelTransformation) {
    const m = fd.ModelTransformation;                 // full affine, rotation and shear included
    pixToCrs = (px, py) => [m[0] * px + m[1] * py + m[3], m[4] * px + m[5] * py + m[7]];
  } else if (fd.ModelPixelScale) {
    const o = image.getOrigin(), r = image.getResolution();
    pixToCrs = (px, py) => [o[0] + px * r[0], o[1] + py * r[1]];
  } else if (ties.length < 3) return null;

  let toLonLat;
  if (keys.GTModelTypeGeoKey === 2 || (!keys.ProjectedCSTypeGeoKey && keys.GeographicTypeGeoKey)) {
    toLonLat = (x, y) => [x, y];
  } else {
    const def = await projDefFor(keys.ProjectedCSTypeGeoKey);
    if (!def) return null;
    const proj4 = await loadProj4();
    const conv = proj4(def, 'EPSG:4326');
    toLonLat = (x, y) => conv.forward([x, y]);
  }
  const src = pixToCrs
    ? Array.from({ length: 25 }, (_, k) => {
        const px = (W * (k % 5)) / 4, py = (H * Math.floor(k / 5)) / 4;
        return [px, py, ...pixToCrs(px, py)];
      })
    : ties.map((t) => [t.i, t.j, t.x, t.y]); // GCP-style georeference
  const pts = src.map(([px, py, x, y]) => {
    const [lon, lat] = toLonLat(x, y);
    return { px: px * sx, py: py * sy, lat, lon };
  }).filter((p) => isFinite(p.lat) && isFinite(p.lon));
  return buildGeo(pts) ? pts : null;
}

async function tiffToImageData(image, w, h) {
  const fd = image.fileDirectory;
  const spp = image.getSamplesPerPixel();
  const bps = image.getBitsPerSample();
  const isFloat = fd.SampleFormat?.[0] === 3;
  const out = new Uint8ClampedArray(w * h * 4);
  if (spp === 1 && fd.PhotometricInterpretation !== 3 && (bps > 8 || isFloat)) {
    // Single-band data (e.g. elevation): percentile stretch to grayscale
    const r = await image.readRasters({ width: w, height: h, samples: [0], interleave: true });
    const nd = image.getGDALNoData();
    const ok = (v) => Number.isFinite(v) && v !== nd;
    const step = Math.max(1, Math.floor(r.length / 50000));
    const sample = [];
    for (let i = 0; i < r.length; i += step) if (ok(r[i])) sample.push(r[i]);
    sample.sort((a, b) => a - b);
    const lo = sample[Math.floor(sample.length * 0.02)] ?? 0, hi = sample[Math.floor(sample.length * 0.98)] ?? 1;
    for (let i = 0; i < r.length; i++) {
      const g = ((r[i] - lo) / (hi - lo || 1)) * 255;
      out[4 * i] = out[4 * i + 1] = out[4 * i + 2] = g;
      out[4 * i + 3] = ok(r[i]) ? 255 : 0;
    }
  } else {
    const rgb = await image.readRGB({ width: w, height: h, interleave: true });
    let k = 1;
    if (bps > 8) { let m = 0; for (let i = 0; i < rgb.length; i++) if (rgb[i] > m) m = rgb[i]; k = m > 255 ? 255 / m : 1; }
    for (let i = 0, j = 0; i < w * h; i++, j += 3) {
      out[4 * i] = rgb[j] * k; out[4 * i + 1] = rgb[j + 1] * k; out[4 * i + 2] = rgb[j + 2] * k; out[4 * i + 3] = 255;
    }
  }
  return new ImageData(out, w, h);
}

async function importGeoTiff(file) {
  const { fromArrayBuffer } = await import(GEOTIFF_URL);
  const tiff = await fromArrayBuffer(await file.arrayBuffer());
  const image = await tiff.getImage(0);
  const W = image.getWidth(), H = image.getHeight();
  const s = Math.min(1, fitScale(W, H));
  const w = Math.max(1, Math.round(W * s)), h = Math.max(1, Math.round(H * s));
  // Read pixels from the smallest overview that is still big enough (much faster)
  let src = image;
  const n = await tiff.getImageCount();
  for (let i = 1; i < n; i++) {
    const ov = await tiff.getImage(i);
    if (ov.getWidth() >= w && ov.getWidth() < src.getWidth() && !ov.fileDirectory.NewSubfileType?.toString().match(/^4$/)) src = ov;
  }
  const cv = document.createElement('canvas');
  cv.width = w; cv.height = h;
  cv.getContext('2d').putImageData(await tiffToImageData(src, w, h), 0, 0);
  let geoPoints = null;
  try { geoPoints = await tiffControlPoints(image, W, H, w / W, h / H); } catch (e) { console.warn('GeoTIFF georef', e); }
  return { blob: await canvasBlob(cv, 'image/png'), width: w, height: h, thumb: thumbnail(cv, w, h), geoPoints, geoSource: 'geotiff' };
}

// ---------------- KML / KMZ / GPX ----------------
const parseXml = (text) => {
  const d = new DOMParser().parseFromString(text, 'application/xml');
  if (d.getElementsByTagName('parsererror').length) throw new Error('Not valid XML');
  return d;
};
const tags = (el, name) => [...el.getElementsByTagNameNS('*', name)];
const child = (el, name) => tags(el, name)[0];
const textOf = (el, name) => child(el, name)?.textContent.trim() || '';
const kmlCoords = (s) => s.trim().split(/\s+/).map((t) => t.split(',').map(Number)).filter((c) => c.length >= 2 && isFinite(c[0]) && isFinite(c[1])).map(([lon, lat]) => [lat, lon]);
const kmlColor = (abgr) => (/^[0-9a-f]{8}$/i.test(abgr) ? `#${abgr.slice(6, 8)}${abgr.slice(4, 6)}${abgr.slice(2, 4)}` : null);

async function unzipKmz(buf) {
  const { unzipSync } = await import(FFLATE_URL);
  const files = unzipSync(new Uint8Array(buf));
  const names = Object.keys(files).filter((n) => /\.kml$/i.test(n));
  const main = names.find((n) => /(^|\/)doc\.kml$/i.test(n)) || names[0];
  if (!main) throw new Error('No KML inside this KMZ');
  const doc = parseXml(new TextDecoder().decode(files[main]));
  const base = main.includes('/') ? main.slice(0, main.lastIndexOf('/') + 1) : '';
  const find = (href) => {
    const h = decodeURIComponent(href.replace(/^\.\//, ''));
    if (files[base + h]) return files[base + h];
    if (files[h]) return files[h];
    const low = h.toLowerCase().split('/').pop();
    const k = Object.keys(files).find((n) => n.toLowerCase().split('/').pop() === low);
    return k ? files[k] : null;
  };
  return { doc, find };
}

function featuresFromKml(doc) {
  // Resolve style colors: <Style id> and <StyleMap id> (normal pair)
  const styles = {};
  for (const st of tags(doc, 'Style')) {
    const id = st.getAttribute('id');
    if (!id) continue;
    styles[id] = kmlColor(textOf(child(st, 'LineStyle') || st, 'color')) || kmlColor(textOf(child(st, 'IconStyle') || st, 'color'));
  }
  for (const sm of tags(doc, 'StyleMap')) {
    const pair = tags(sm, 'Pair').find((p) => textOf(p, 'key') === 'normal');
    const ref = pair && textOf(pair, 'styleUrl').replace(/^.*#/, '');
    if (sm.getAttribute('id') && ref) styles[sm.getAttribute('id')] = styles[ref];
  }
  const out = [];
  for (const pm of tags(doc, 'Placemark')) {
    const name = textOf(pm, 'name');
    const note = (child(pm, 'description')?.textContent || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    const inline = child(pm, 'Style');
    const color = (inline && (kmlColor(textOf(inline, 'color')))) || styles[textOf(pm, 'styleUrl').replace(/^.*#/, '')] || null;
    const add = (type, coords, extra = {}) => coords.length && out.push({ id: uid(), type, name: name || (type === 'pin' ? 'Pin' : 'Line'), note, color: color || (type === 'pin' ? COLORS[0] : type === 'track' ? COLORS[1] : COLORS[4]), coords, created: Date.now(), ...extra });
    for (const p of tags(pm, 'Point')) add('pin', kmlCoords(textOf(p, 'coordinates')).slice(0, 1));
    for (const l of tags(pm, 'LineString')) add('line', kmlCoords(textOf(l, 'coordinates')));
    for (const l of tags(pm, 'LinearRing')) add('line', kmlCoords(textOf(l, 'coordinates')));
    for (const t of tags(pm, 'Track')) { // gx:Track
      const coords = tags(t, 'coord').map((c) => c.textContent.trim().split(/\s+/).map(Number)).map(([lon, lat]) => [lat, lon]);
      const times = tags(t, 'when').map((w) => w.textContent.trim());
      add('track', coords, times.length === coords.length ? { times } : {});
    }
  }
  return out;
}

function featuresFromGpx(doc) {
  const ll = (el) => [parseFloat(el.getAttribute('lat')), parseFloat(el.getAttribute('lon'))];
  const out = [];
  for (const w of tags(doc, 'wpt')) out.push({ id: uid(), type: 'pin', name: textOf(w, 'name') || 'Waypoint', note: textOf(w, 'desc') || textOf(w, 'cmt'), color: COLORS[0], coords: [ll(w)], created: Date.now() });
  for (const t of tags(doc, 'trk')) {
    for (const seg of tags(t, 'trkseg')) {
      const pts = tags(seg, 'trkpt');
      if (pts.length > 1) out.push({ id: uid(), type: 'track', name: textOf(t, 'name') || 'Track', note: textOf(t, 'desc'), color: COLORS[1], coords: pts.map(ll), times: pts.map((p) => textOf(p, 'time')), created: Date.now() });
    }
  }
  for (const r of tags(doc, 'rte')) {
    const pts = tags(r, 'rtept');
    if (pts.length > 1) out.push({ id: uid(), type: 'line', name: textOf(r, 'name') || 'Route', note: '', color: COLORS[4], coords: pts.map(ll), created: Date.now() });
  }
  return out.filter((f) => f.coords.every((c) => isFinite(c[0]) && isFinite(c[1])));
}

async function readFeatureFile(file) {
  if (/\.kmz$/i.test(file.name)) return featuresFromKml((await unzipKmz(await file.arrayBuffer())).doc);
  const doc = parseXml(await file.text());
  return doc.documentElement.localName === 'gpx' ? featuresFromGpx(doc) : featuresFromKml(doc);
}

/** Corner lat/lon of a GroundOverlay in image order: TL, TR, BR, BL. */
function overlayCorners(go) {
  const quad = child(go, 'LatLonQuad');
  if (quad) { const c = kmlCoords(textOf(quad, 'coordinates')); return c.length === 4 ? [c[3], c[2], c[1], c[0]] : null; }
  const box = child(go, 'LatLonBox');
  if (!box) return null;
  const n = +textOf(box, 'north'), s = +textOf(box, 'south'), e = +textOf(box, 'east'), w = +textOf(box, 'west');
  const rot = rad(+textOf(box, 'rotation') || 0);
  const cLat = (n + s) / 2, cLon = (e + w) / 2, k = Math.cos(rad(cLat));
  return [[n, w], [n, e], [s, e], [s, w]].map(([lat, lon]) => {
    const x = (lon - cLon) * k, y = lat - cLat; // rotate counter-clockwise about the centre
    return [cLat + x * Math.sin(rot) + y * Math.cos(rot), cLon + (x * Math.cos(rot) - y * Math.sin(rot)) / k];
  });
}

/** KMZ with GroundOverlay(s) -> a map. Multiple tiles (e.g. Garmin custom maps) are stitched. */
async function importKmz(file) {
  const { doc, find } = await unzipKmz(await file.arrayBuffer());
  const overlays = [];
  for (const go of tags(doc, 'GroundOverlay')) {
    const bytes = find(textOf(child(go, 'Icon') || go, 'href'));
    const corners = overlayCorners(go);
    if (bytes && corners) overlays.push({ img: await createImageBitmap(new Blob([bytes])), corners, rotated: !!child(go, 'LatLonQuad') || +textOf(go, 'rotation') });
  }
  if (!overlays.length) throw new Error('No image overlay in this KMZ. To add its pins and lines, open a map, then use Pins & tracks → Import.');
  let cv, geoPoints;
  if (overlays.length === 1) {
    const { img, corners } = overlays[0];
    const s = Math.min(1, fitScale(img.width, img.height));
    cv = document.createElement('canvas');
    cv.width = Math.round(img.width * s); cv.height = Math.round(img.height * s);
    cv.getContext('2d').drawImage(img, 0, 0, cv.width, cv.height);
    geoPoints = [[0, 0], [cv.width, 0], [cv.width, cv.height], [0, cv.height]].map(([px, py], i) => ({ px, py, lat: corners[i][0], lon: corners[i][1] }));
  } else {
    // Stitch axis-aligned tiles on a lat/lon grid
    const lats = overlays.flatMap((o) => o.corners.map((c) => c[0])), lons = overlays.flatMap((o) => o.corners.map((c) => c[1]));
    const N = Math.max(...lats), S = Math.min(...lats), E = Math.max(...lons), Wl = Math.min(...lons);
    const o0 = overlays[0];
    const ppdX = o0.img.width / (o0.corners[1][1] - o0.corners[0][1]), ppdY = o0.img.height / (o0.corners[0][0] - o0.corners[3][0]);
    let W = (E - Wl) * ppdX, H = (N - S) * ppdY;
    const s = Math.min(1, fitScale(W, H));
    W = Math.round(W * s); H = Math.round(H * s);
    cv = document.createElement('canvas');
    cv.width = W; cv.height = H;
    const c2 = cv.getContext('2d');
    const X = (lon) => ((lon - Wl) / (E - Wl)) * W, Y = (lat) => ((N - lat) / (N - S)) * H;
    for (const o of overlays) {
      const [tl, , br] = o.corners;
      c2.drawImage(o.img, X(tl[1]), Y(tl[0]), X(br[1]) - X(tl[1]), Y(br[0]) - Y(tl[0]));
    }
    geoPoints = [[0, 0, N, Wl], [W, 0, N, E], [W, H, S, E], [0, H, S, Wl]].map(([px, py, lat, lon]) => ({ px, py, lat, lon }));
  }
  overlays.forEach((o) => o.img.close?.());
  return {
    blob: await canvasBlob(cv), width: cv.width, height: cv.height, thumb: thumbnail(cv, cv.width, cv.height),
    geoPoints, geoSource: 'kmz', features: featuresFromKml(doc),
  };
}

async function handleImport(file) {
  toast('Importing…', 60000);
  try {
    const n = file.name.toLowerCase();
    if (/\.(kml|gpx)$/.test(n)) throw new Error('KML/GPX files hold pins and lines, not a map image. Open a map, then use Pins & tracks → Import.');
    const list = /\.pdf$/.test(n) || file.type === 'application/pdf' ? await importPdf(file)
      : [/\.tiff?$/.test(n) || file.type === 'image/tiff' ? await importGeoTiff(file)
        : /\.kmz$/.test(n) ? await importKmz(file)
        : await importImage(file)];
    if (!list.length) { toast('Import cancelled'); return; }
    const base = file.name.replace(/\.[^.]+$/, '');
    const t0 = Date.now();
    for (const [i, r] of list.entries()) {
      const map = {
        id: uid(), name: r.pages > 1 ? `${base} – page ${r.page}` : base, created: t0 - i, // library is newest-first, so page 1 lists first
        width: r.width, height: r.height, thumb: r.thumb,
        geoPoints: r.geoPoints, geoSource: r.geoPoints ? (r.geoSource || 'pdf') : null, features: r.features || [],
      };
      await store.putImage(map.id, r.blob);
      await store.putMap(map);
    }
    markChanged(); keepStorage();
    const geo = list.filter((r) => r.geoPoints).length;
    toast(list.length > 1
      ? `Imported ${list.length} maps` + (geo === list.length ? ' ✓' : `. Calibrate ${geo ? 'the others' : 'each one'} to use GPS.`)
      : list[0].geoPoints ? 'Georeferenced map imported ✓'
      : /\.tiff?$/.test(n) ? 'Imported, but its projection wasn\'t recognized. Calibrate it to use GPS.'
      : 'Imported. Calibrate it to use GPS.', 4000);
    renderLibrary();
  } catch (e) {
    console.error(e);
    toast('Import failed: ' + (e.message || e));
  }
}

// ================================================================
// UI helpers
// ================================================================
let toastTimer;
function toast(msg, ms = 2500) {
  const t = $('toast');
  t.textContent = msg; t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), ms);
}
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** Generic dialog. fields: [{name,label,value,type}], buttons: [{label,value,cls}] -> {button, values} */
function dialog({ title, html = '', fields = [], buttons = [{ label: 'OK', value: 'ok', cls: 'primary' }] }) {
  const dlg = $('dlg'), form = $('dlgForm');
  // Hidden first submit button makes Enter trigger the primary action (not e.g. "Delete")
  const primary = buttons.find((b) => b.cls === 'primary') || buttons[buttons.length - 1];
  form.innerHTML = `<button value="${primary.value}" hidden></button><h3>${esc(title)}</h3>${html}` +
    fields.map((f) => `<label>${esc(f.label)}${f.type === 'textarea'
      ? `<textarea name="${f.name}" rows="3">${esc(f.value)}</textarea>`
      : `<input name="${f.name}" type="${f.type || 'text'}" ${f.step ? `step="${f.step}"` : ''} value="${esc(f.value)}">`}</label>`).join('') +
    `<div class="actions">${buttons.map((b) => `<button value="${b.value}" class="${b.cls || ''}">${esc(b.label)}</button>`).join('')}</div>`;
  return new Promise((res) => {
    // Resolve on submit (fires immediately) rather than relying only on the 'close' event,
    // which some browsers defer until the next rendered frame.
    let done = false;
    const finish = (button) => {
      if (done) return;
      done = true;
      form.onsubmit = dlg.onclose = null;
      res({ button, values: Object.fromEntries(new FormData(form)) });
    };
    form.onsubmit = (e) => {
      e.preventDefault();
      const button = e.submitter?.value ?? primary.value;
      finish(button);
      dlg.close(button);
    };
    // (Escape key path.) Ignore a late 'close' from the previous dialog if this one is already showing.
    dlg.onclose = () => { if (!dlg.open) finish(dlg.returnValue); };
    dlg.returnValue = '';
    dlg.showModal();
    form.querySelector('input,textarea')?.focus();
  });
}
const confirmDlg = async (title, text, okLabel = 'Delete') =>
  (await dialog({ title, html: `<p>${esc(text)}</p>`, buttons: [{ label: 'Cancel', value: 'no' }, { label: okLabel, value: 'yes', cls: 'danger' }] })).button === 'yes';

function downloadBlob(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 30000);
}
function download(name, text, type) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

// ================================================================
// Library screen
// ================================================================
// "2 pins · 1 ride" (nothing when the map has none)
function featureSummary(features) {
  const n = (type) => features.filter((f) => f.type === type).length;
  return [[n('pin'), 'pin'], [n('track'), 'ride'], [n('line'), 'line']]
    .filter(([c]) => c).map(([c, w]) => `${c} ${w}${c === 1 ? '' : 's'}`).join(' · ');
}
async function renderLibrary() {
  const maps = (await store.allMaps()).filter((m) => !isBase(m)).sort((a, b) => b.created - a.created);
  $('emptyHint').classList.toggle('hidden', maps.length > 0);
  $('mapList').innerHTML = maps.map((m) => `
    <div class="map-card" data-id="${m.id}">
      <img src="${m.thumb}" alt="" data-open>
      <div class="meta">
        <div class="name">${esc(m.name)}</div>
        <div class="meta-row">
          ${m.geoPoints ? `<span class="badge">Georeferenced</span>` : `<span class="badge warn">Needs calibration</span>`}
          <small>${featureSummary(m.features)}</small>
          <button class="ghost" data-rename title="Rename" aria-label="Rename">✎</button>
          <button class="ghost" data-del title="Delete" aria-label="Delete">🗑</button>
        </div>
      </div>
    </div>`).join('');
  $('mapList').querySelectorAll('.map-card').forEach((card) => {
    const m = maps.find((x) => x.id === card.dataset.id);
    card.querySelector('[data-open]').onclick = () => openMap(m);
    card.querySelector('[data-del]').onclick = async () => {
      if (await confirmDlg('Delete map?', `"${m.name}" and its pins and tracks will be removed from this device. This can't be undone.`)) {
        await store.deleteMap(m.id); markChanged(); renderLibrary();
      }
    };
    card.querySelector('[data-rename]').onclick = async () => {
      const r = await dialog({ title: 'Rename map', fields: [{ name: 'name', label: 'Name', value: m.name }],
        buttons: [{ label: 'Cancel', value: 'no' }, { label: 'Save', value: 'ok', cls: 'primary' }] });
      if (r.button === 'ok' && r.values.name.trim()) { m.name = r.values.name.trim(); await store.putMap(m); markChanged(); renderLibrary(); }
    };
  });
  renderBackupStatus(maps.length);
}

// ================================================================
// Map viewer state
// ================================================================
const canvas = $('canvas');
let ctx = canvas.getContext('2d');   // swapped briefly to draw the location marker for the basemap
const S = {
  map: null, img: null, geo: null,
  view: { s: 1, tx: 0, ty: 0 },
  mode: 'view',            // view | measure | calibrate
  measure: [],             // [[lat,lon]] or [[px,py]] if not georeferenced
  calPoints: [],
  pos: null,               // {lat, lon, acc, heading, alt}
  speed: null,             // m/s
  course: null,            // direction of travel, degrees
  compass: null,           // device compass heading, degrees
  lastFix: null,           // previous raw fix {lat, lon, t}
  anchor: null,            // last fix used for distance (filters GPS jitter)
  follow: false,
  track: null,             // ride being recorded (a 'track' feature with .stats)
  nav: null,               // {name, lat, lon} navigation target
  fuelLow: false,
  sosOpen: false,
  dirty: true,
};
let watchId = null, wakeLock = null;

async function openMap(m, { quiet = false } = {}) {
  // Load the picture first, then swap map, georeference and image together (draw() never sees a mix)
  const img = await createImageBitmap(await store.getImage(m.id));
  const oldImg = S.img;
  // Rides saved before finished rides were hidden: take them off the map once (Pins & rides → Show brings one back)
  let tidy = false;
  for (const f of m.features || []) if (f.type === 'track' && f.hidden === undefined && f.id !== S.track?.id) { f.hidden = true; tidy = true; }
  if (tidy) store.putMap(m);
  leaveBasemap();
  S.map = m;
  S.geo = buildGeo(m.geoPoints);
  S.img = img;
  if (oldImg && oldImg !== img) oldImg.close?.();
  S.follow = false; $('btnLocate').classList.remove('on');   // opening a map to look at it shouldn't jump to you
  S.wasOnMap = false;                                          // auto-switch only after you've been on this map
  $('mapTitle').textContent = m.name;
  $('library').classList.remove('active');
  $('viewer').classList.add('active');
  setMode('view');
  resize();
  fitView();
  startGps();
  updateDash(); updateNav();
  if (!S.geo && !quiet) toast('This map has no georeference yet. Tap More → Calibrate.', 4000);
}

async function closeMap() {
  if (S.track) await stopTrack();
  if (!S.sosOpen) stopGps();
  S.img?.close?.();
  S.map = S.img = S.geo = null;
  leaveBasemap();
  $('drawer').classList.remove('open');
  $('viewer').classList.remove('active');
  $('library').classList.add('active');
  renderLibrary();
}
const CHANGED_KEY = 'slednav:changed';
const markChanged = () => localStorage.setItem(CHANGED_KEY, Date.now());
const save = () => { if (!S.map) return; markChanged(); return store.putMap(S.map); };

// ---------- view transform ----------
const dpr = () => window.devicePixelRatio || 1;
function resize() {
  const r = canvas.getBoundingClientRect();
  canvas.width = Math.round(r.width * dpr());
  canvas.height = Math.round(r.height * dpr());
  S.dirty = true;
  if (BASE.on && BASE.map) { BASE.map.invalidateSize(); baseSync(); }
}
function fitView() {
  if (BASE.on) return;
  const r = canvas.getBoundingClientRect();
  const s = Math.min(r.width / S.map.width, r.height / S.map.height) * 0.95;
  S.view = { s, tx: (r.width - S.map.width * s) / 2, ty: (r.height - S.map.height * s) / 2 };
  S.dirty = true;
}
const toScreen = (px, py) => [px * S.view.s + S.view.tx, py * S.view.s + S.view.ty];
const toImage = (sx, sy) => [(sx - S.view.tx) / S.view.s, (sy - S.view.ty) / S.view.s];
function zoomAt(factor, sx, sy) {
  if (BASE.on) return BASE.map.setZoomAround([sx, sy], BASE.map.getZoom() + (factor > 1 ? 1 : -1));
  const r = canvas.getBoundingClientRect();
  const minS = Math.min(r.width / S.map.width, r.height / S.map.height) * 0.5;
  const ns = Math.min(Math.max(S.view.s * factor, minS), 20);
  const f = ns / S.view.s;
  S.view.tx = sx - (sx - S.view.tx) * f;
  S.view.ty = sy - (sy - S.view.ty) * f;
  S.view.s = ns;
  S.dirty = true;
}
function centerOn(px, py) {
  // (following you from a zoomed-out world view: come in close enough to ride by)
  if (BASE.on) return BASE.map.setView(BASE_GEO.toLL(px, py), Math.max(BASE.map.getZoom(), S.follow ? 12 : 0), { animate: false });
  const r = canvas.getBoundingClientRect();
  S.view.tx = r.width / 2 - px * S.view.s;
  S.view.ty = r.height / 2 - py * S.view.s;
  S.dirty = true;
}
const center = () => { const r = canvas.getBoundingClientRect(); return toImage(r.width / 2, r.height / 2); };

// ================================================================
// Rendering
// ================================================================
const COLORS = ['#d9412b', '#2b7de0', '#2f9e44', '#9c36b5', '#e0702b', '#1d1f1c'];
function draw() {
  requestAnimationFrame(draw);
  if (!S.map || (!S.img && !BASE.on) || !S.dirty) return;
  S.dirty = false;
  const k = dpr();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.setTransform(k * S.view.s, 0, 0, k * S.view.s, k * S.view.tx, k * S.view.ty);
  ctx.imageSmoothingQuality = 'high';
  if (S.img) {                                        // on the basemap, Leaflet draws the map underneath
    ctx.shadowColor = '#0004'; ctx.shadowBlur = 8 / S.view.s;
    ctx.drawImage(S.img, 0, 0);
    ctx.shadowBlur = 0;
  }
  ctx.setTransform(k, 0, 0, k, 0, 0); // screen-space overlays

  const g = S.geo;
  const llToScreen = (ll) => toScreen(...g.toPx(ll[0], ll[1]));
  if (g) {
    for (const f of S.map.features) {
      if (f.hidden) continue;                          // finished rides stay saved but off the map until shown
      if (f.type === 'pin') drawPin(llToScreen(f.coords[0]), f.color, f.name);
      else drawLine(f.coords.map(llToScreen), f.color, 4);
    }
    if (S.track) drawLine(S.track.coords.map(llToScreen), S.track.color, 4);
  }
  // measuring line
  if (S.mode === 'measure' && S.measure.length) {
    const pts = S.measure.map((p) => (g ? llToScreen(p) : toScreen(...p)));
    if (pts.length >= 3) {
      ctx.beginPath(); pts.forEach((p, i) => (i ? ctx.lineTo(...p) : ctx.moveTo(...p))); ctx.closePath();
      ctx.fillStyle = '#e0702b22'; ctx.fill();
    }
    drawLine(pts, '#e0702b', 3, [8, 6]);
    pts.forEach((p) => dot(p, 5, '#fff', '#e0702b'));
  }
  // calibration points
  if (S.mode === 'calibrate') {
    S.calPoints.forEach((p, i) => {
      const [x, y] = toScreen(p.px, p.py);
      ctx.strokeStyle = i === S.calBad ? '#ffb000' : '#d9412b'; ctx.lineWidth = i === S.calBad ? 4 : 2;
      ctx.beginPath(); ctx.arc(x, y, 10, 0, 7); ctx.moveTo(x - 15, y); ctx.lineTo(x + 15, y); ctx.moveTo(x, y - 15); ctx.lineTo(x, y + 15); ctx.stroke();
      label([x + 12, y - 12], String(i + 1));
    });
    if (S.calPend?.px != null) {
      const [x, y] = toScreen(S.calPend.px, S.calPend.py);
      ctx.strokeStyle = '#ff6b1a'; ctx.lineWidth = 3;
      ctx.beginPath(); ctx.arc(x, y, 12, 0, 7); ctx.moveTo(x - 18, y); ctx.lineTo(x + 18, y); ctx.moveTo(x, y - 18); ctx.lineTo(x, y + 18); ctx.stroke();
    }
  }
  // Truck and navigation target
  const truck = getTruck();
  if (g && truck) drawTruck(llToScreen([truck.lat, truck.lon]));
  if (g) for (const m of getMeetups()) drawPin(llToScreen([m.lat, m.lon]), MEETUP_COLOR, `👥 ${m.name}`);
  if (g && S.nav && S.pos) {
    drawLine([llToScreen([S.pos.lat, S.pos.lon]), llToScreen([S.nav.lat, S.nav.lon])], '#ff6b1a', 3, [10, 8]);
    if (!(truck && S.nav.truck)) dot(llToScreen([S.nav.lat, S.nav.lon]), 9, '#ff6b1a', '#fff', 3);
  }
  // GPS position
  if (g && S.pos) {
    const [px, py] = g.toPx(S.pos.lat, S.pos.lon);
    const [x, y] = toScreen(px, py);
    const accR = S.pos.acc * g.pxPerMeter(S.pos.lat, S.pos.lon) * S.view.s;
    ctx.fillStyle = '#2b7de022'; ctx.strokeStyle = '#2b7de066'; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.arc(x, y, Math.max(accR, 0), 0, 7); ctx.fill(); ctx.stroke();
    if (settings.marker === 'dot') drawDot(x, y, myHeading()); else drawMe(x, y, myHeading());
    // Only mention it if you were on this map and rode off it (not when you open a map just to look)
    const off = px < 0 || py < 0 || px > S.map.width || py > S.map.height;
    $('offMap').classList.toggle('hidden', !(off && S.wasOnMap));
  } else $('offMap').classList.add('hidden');
  updateReadout();
}
function dot([x, y], r, fill, stroke, w = 2) {
  ctx.beginPath(); ctx.arc(x, y, r, 0, 7);
  ctx.fillStyle = fill; ctx.fill(); ctx.lineWidth = w; ctx.strokeStyle = stroke; ctx.stroke();
}
function drawLine(pts, color, w, dash = []) {
  if (pts.length < 2) return;
  ctx.setLineDash(dash); ctx.lineJoin = ctx.lineCap = 'round';
  ctx.beginPath(); pts.forEach((p, i) => (i ? ctx.lineTo(...p) : ctx.moveTo(...p)));
  ctx.strokeStyle = '#fff'; ctx.lineWidth = w + 3; ctx.stroke();
  ctx.strokeStyle = color; ctx.lineWidth = w; ctx.stroke();
  ctx.setLineDash([]);
}
function drawPin([x, y], color, name) {
  ctx.fillStyle = color; ctx.strokeStyle = '#fff'; ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(x, y);
  ctx.bezierCurveTo(x - 4, y - 10, x - 11, y - 14, x - 11, y - 22);
  ctx.arc(x, y - 22, 11, Math.PI, 0);
  ctx.bezierCurveTo(x + 11, y - 14, x + 4, y - 10, x, y);
  ctx.fill(); ctx.stroke();
  dot([x, y - 22], 4, '#fff', '#fff', 0);
  if (name && S.view.s > 0.15) label([x + 13, y - 22], name);
}
// Truck badge icon: a pickup truck (side view, facing left) inside a circle.
// `disc` fills the circle, `body` the truck; any CSS colour works, including currentColor / var().
const truckSvg = (disc, body) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64" aria-hidden="true">
  <circle cx="32" cy="32" r="31" style="fill:${disc}"/>
  <g transform="translate(5.6 4.8) scale(0.8)">
    <path d="M6 34 Q6 29 11 28.5 L20 27.5 L25.5 18.5 Q26.3 17.5 27.5 17.5 L35 17.5 Q37 17.5 37 19.5 L37 26 L58 26 Q60 26 60 28 L60 39 Q60 41 58 41 L8 41 Q6 41 6 39 Z" style="fill:${body}"/>
    <path d="M24.5 27 L28.3 20.3 L34.3 20.3 L34.3 27 Z" style="fill:${disc}"/>
    <rect x="39.5" y="28.5" width="18" height="2" rx="1" style="fill:${disc}"/>
    ${[17, 48].map((cx) => `<circle cx="${cx}" cy="41.5" r="6.8" stroke-width="2.6" style="fill:${body};stroke:${disc}"/><circle cx="${cx}" cy="41.5" r="2.4" style="fill:${disc}"/>`).join('')}
  </g>
</svg>`;const truckImg = new Image();
truckImg.onload = () => { S.dirty = true; };
truckImg.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(truckSvg('#ff6b1a', '#ffffff'));

/** Which way the "you are here" sled points: travel direction when moving, else compass, else last course. */
function myHeading() {
  if ((S.speed ?? 0) > 2 && S.course != null) return S.course;
  return S.compass ?? S.course ?? 0;
}

/** "You are here": a top-down snowmobile (blue, so it never looks like the orange Truck badge). */
// Classic blue dot with a faint direction cone
function drawDot(x, y, headingDeg) {
  if (S.course != null || S.compass != null) {
    const a = (headingDeg - 90) * Math.PI / 180;
    ctx.fillStyle = '#2b7de055';
    ctx.beginPath(); ctx.moveTo(x, y); ctx.arc(x, y, 34, a - 0.45, a + 0.45); ctx.closePath(); ctx.fill();
  }
  ctx.save(); ctx.shadowColor = '#0006'; ctx.shadowBlur = 4;
  ctx.fillStyle = '#2b7de0'; ctx.strokeStyle = '#fff'; ctx.lineWidth = 3;
  ctx.beginPath(); ctx.arc(x, y, 9, 0, 7); ctx.fill(); ctx.stroke();
  ctx.restore();
}
function drawMe(x, y, headingDeg) {
  const BLUE = '#2b7de0', DARK = '#13294b', GLASS = '#cfe6ff';
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(rad(headingDeg));
  ctx.lineJoin = ctx.lineCap = 'round';
  // white backing so it reads on any map
  ctx.shadowColor = '#0007'; ctx.shadowBlur = 5;
  ctx.fillStyle = '#fff';
  ctx.beginPath(); ctx.roundRect(-15, -23, 30, 44, 10); ctx.fill();
  ctx.shadowBlur = 0;
  // skis + spindles
  ctx.fillStyle = DARK;
  ctx.beginPath(); ctx.roundRect(-12.5, -21, 3.4, 17, 1.7); ctx.roundRect(9.1, -21, 3.4, 17, 1.7); ctx.fill();
  ctx.strokeStyle = DARK; ctx.lineWidth = 2;
  ctx.beginPath(); ctx.moveTo(-9.5, -9); ctx.lineTo(-6, -7); ctx.moveTo(9.5, -9); ctx.lineTo(6, -7); ctx.stroke();
  // track
  ctx.beginPath(); ctx.roundRect(-5.5, 9, 11, 11, 2); ctx.fill();
  ctx.strokeStyle = '#ffffff88'; ctx.lineWidth = 1;
  ctx.beginPath(); for (const ty of [12, 15, 18]) { ctx.moveTo(-4, ty); ctx.lineTo(4, ty); } ctx.stroke();
  // body / hood
  ctx.fillStyle = BLUE;
  ctx.beginPath();
  ctx.moveTo(0, -18);
  ctx.quadraticCurveTo(7.5, -15, 8, -3);
  ctx.lineTo(8, 9); ctx.quadraticCurveTo(8, 11, 6, 11);
  ctx.lineTo(-6, 11); ctx.quadraticCurveTo(-8, 11, -8, 9);
  ctx.lineTo(-8, -3);
  ctx.quadraticCurveTo(-7.5, -15, 0, -18);
  ctx.closePath(); ctx.fill();
  // windshield, handlebar, seat
  ctx.fillStyle = GLASS;
  ctx.beginPath(); ctx.moveTo(-6, -4); ctx.quadraticCurveTo(0, -9, 6, -4); ctx.lineTo(6, -2); ctx.lineTo(-6, -2); ctx.closePath(); ctx.fill();
  ctx.strokeStyle = DARK; ctx.lineWidth = 2.2;
  ctx.beginPath(); ctx.moveTo(-9.5, -0.5); ctx.lineTo(9.5, -0.5); ctx.stroke();
  ctx.fillStyle = DARK;
  ctx.beginPath(); ctx.roundRect(-3.6, 1.5, 7.2, 9, 3.2); ctx.fill();
  // headlight
  ctx.fillStyle = '#fff6c2';
  ctx.beginPath(); ctx.arc(0, -14.5, 1.8, 0, Math.PI * 2); ctx.fill();
  ctx.restore();
}

function drawTruck([x, y]) {
  // white ring + soft shadow so the badge stands out on any map
  ctx.save();
  ctx.shadowColor = '#0006'; ctx.shadowBlur = 6; ctx.shadowOffsetY = 1;
  ctx.fillStyle = '#fff';
  ctx.beginPath(); ctx.arc(x, y, 20, 0, Math.PI * 2); ctx.fill();
  ctx.restore();
  if (truckImg.complete && truckImg.naturalWidth) ctx.drawImage(truckImg, x - 17, y - 17, 34, 34);
  if (S.view.s > 0.1) label([x + 24, y], 'Truck');
}
function label([x, y], text) {
  ctx.font = '600 12px system-ui, sans-serif';
  ctx.lineWidth = 3; ctx.strokeStyle = '#fff'; ctx.fillStyle = '#1d1f1c';
  ctx.strokeText(text, x, y + 4); ctx.fillText(text, x, y + 4);
}
function updateReadout() {
  const c = center();
  let txt = '';
  if (S.geo) {
    const [lat, lon] = S.geo.toLL(...c);
    txt = `✛ ${fmtLL(lat, lon)}`;
    if (S.pos) txt += `  ·  ${fmtDist(haversine([S.pos.lat, S.pos.lon], [lat, lon]))} from you`;
  } else txt = 'Not georeferenced';
  const el = $('coordReadout');
  if (el.textContent !== txt) el.textContent = txt;
}

// ================================================================
// Gestures: pan, pinch, wheel, double-tap, tap
// ================================================================
const pointers = new Map();
let gesture = null, lastTap = 0;
canvas.addEventListener('pointerdown', (e) => {
  canvas.setPointerCapture(e.pointerId);
  pointers.set(e.pointerId, [e.offsetX, e.offsetY]);
  if (pointers.size === 1) gesture = { start: [e.offsetX, e.offsetY], t: Date.now(), moved: false };
  else gesture = { ...gesture, moved: true };
  S.follow = false; $('btnLocate').classList.remove('on');
});
canvas.addEventListener('pointermove', (e) => {
  if (!pointers.has(e.pointerId)) return;
  const prev = [...pointers.values()];
  const old = pointers.get(e.pointerId);
  pointers.set(e.pointerId, [e.offsetX, e.offsetY]);
  if (pointers.size === 1) {
    S.view.tx += e.offsetX - old[0]; S.view.ty += e.offsetY - old[1];
    if (gesture && Math.hypot(e.offsetX - gesture.start[0], e.offsetY - gesture.start[1]) > 8) gesture.moved = true;
  } else if (pointers.size === 2) {
    const cur = [...pointers.values()];
    const d0 = Math.hypot(prev[0][0] - prev[1][0], prev[0][1] - prev[1][1]);
    const d1 = Math.hypot(cur[0][0] - cur[1][0], cur[0][1] - cur[1][1]);
    const m0 = [(prev[0][0] + prev[1][0]) / 2, (prev[0][1] + prev[1][1]) / 2];
    const m1 = [(cur[0][0] + cur[1][0]) / 2, (cur[0][1] + cur[1][1]) / 2];
    S.view.tx += m1[0] - m0[0]; S.view.ty += m1[1] - m0[1];
    if (d0 > 0) zoomAt(d1 / d0, m1[0], m1[1]);
  }
  S.dirty = true;
});
const endPointer = (e) => {
  if (!pointers.has(e.pointerId)) return;
  pointers.delete(e.pointerId);
  if (pointers.size === 0 && gesture && !gesture.moved && Date.now() - gesture.t < 400) {
    const now = Date.now();
    if (S.mode === 'view' && now - lastTap < 300) { zoomAt(2, e.offsetX, e.offsetY); lastTap = 0; }
    else { lastTap = now; onTap(e.offsetX, e.offsetY); }
  }
  if (pointers.size === 0) gesture = null;
};
canvas.addEventListener('pointerup', endPointer);
canvas.addEventListener('pointercancel', endPointer);
canvas.addEventListener('wheel', (e) => {
  e.preventDefault();
  zoomAt(Math.exp(-e.deltaY * 0.0015), e.offsetX, e.offsetY);
}, { passive: false });

function onTap(sx, sy) {
  const [px, py] = toImage(sx, sy);
  if (S.mode === 'measure') {
    S.measure.push(S.geo ? S.geo.toLL(px, py) : [px, py]);
    updateMeasure();
  } else if (S.mode === 'calibrate') {
    calTapTrail(px, py);
  } else if (S.geo) {
    // hit-test pins
    const hit = S.map.features.filter((f) => f.type === 'pin').find((f) => {
      const [x, y] = toScreen(...S.geo.toPx(...f.coords[0]));
      return Math.hypot(x - sx, y - 22 - sy) < 18;
    });
    if (hit) editFeature(hit);
    else {
      const mu = getMeetups().find((m) => {
        const [x, y] = toScreen(...S.geo.toPx(m.lat, m.lon));
        return Math.hypot(x - sx, y - 22 - sy) < 18;
      });
      if (mu) meetupDialog(mu);
    }
  }
  S.dirty = true;
}

// ================================================================
// GPS
// ================================================================
function startGps() {
  if (watchId != null) return;
  if (!('geolocation' in navigator)) { toast('GPS not available on this device'); return; }
  S.gpsErr = null;
  watchId = navigator.geolocation.watchPosition((p) => { S.gpsErr = null; S.gpsRetry = false; onFix(p); }, gpsError,
    { enableHighAccuracy: true, maximumAge: 2000, timeout: 30000 });
}
// Explain location problems in plain words (computers have no GPS chip: they use Wi-Fi/network location)
const GPS_HELP = {
  1: ['Location is blocked',
    'This browser isn\'t allowed to share your location with SledNav. Click the icon at the left of the address bar ' +
    '(a lock or "site settings"), set <b>Location</b> to <b>Allow</b>, then reload the page.<br><br>' +
    'On an iPhone: Settings → Privacy &amp; Security → Location Services → Safari Websites → While Using the App.'],
  2: ['Location not available',
    'Your device couldn\'t work out where it is. On a Windows computer: Start → Settings → Privacy &amp; security → ' +
    '<b>Location</b>, turn on <b>Location services</b> and <b>Let desktop apps access your location</b>, then reload. ' +
    'Computers estimate location from Wi-Fi, so it can be off by a few hundred feet or more. A phone outdoors uses real GPS.'],
};
function gpsError(err) {
  S.gpsErr = err.code;
  if (err.code === 3) { toast('Still looking for your location…'); return; } // timeout: the watch keeps trying
  // Denied / unavailable: stop, so tapping ◎ can try again after the user fixes the setting
  if (watchId != null) navigator.geolocation.clearWatch(watchId);
  watchId = null;
  if (S.gpsRetry) { S.gpsRetry = false; gpsHelp(); }
  else toast(GPS_HELP[err.code]?.[0] + ': tap ◎ for help', 5000);
}
function gpsHelp() {
  const [title, text] = GPS_HELP[S.gpsErr] || ['Location', 'Waiting for a location fix…'];
  return dialog({ title, html: `<p>${text}</p>`, buttons: [{ label: 'OK', value: 'ok', cls: 'primary' }] });
}
function stopGps() {
  if (watchId != null) navigator.geolocation.clearWatch(watchId);
  watchId = null; S.pos = null; S.speed = null; S.lastFix = null; S.anchor = null;
}

function onFix(p) {
  const c = p.coords, t = p.timestamp;
  const here = [c.latitude, c.longitude];
  const prev = S.lastFix;
  const dt = prev ? Math.min((t - prev.t) / 1000, 10) : 0;

  // Speed: use the receiver's value, else estimate from the last fix
  let spd = c.speed != null && c.speed >= 0 ? c.speed : null;
  if (spd == null && prev && dt > 0 && c.accuracy < 50) spd = haversine([prev.lat, prev.lon], here) / dt;
  S.speed = spd;

  // Distance only counts once we've moved further than the GPS noise
  const good = c.accuracy < 50;
  let moved = good && S.anchor ? haversine(S.anchor, here) : 0;
  // A jump faster than 360 km/h is a GPS glitch, not riding: restart from here without counting it
  if (moved && prev && moved / Math.max((t - prev.t) / 1000, 0.5) > 100) { S.anchor = null; moved = 0; }
  if (good && (!S.anchor || moved > Math.max(5, c.accuracy / 2))) {
    if (S.anchor) {
      if (c.heading == null || isNaN(c.heading)) S.course = bearing(S.anchor, here);
      addFuelUsed(moved);
      if (S.track) S.track.stats.dist += moved;
    }
    S.anchor = here;
    if (S.track) {
      S.track.coords.push(here);
      S.track.times.push(new Date(t).toISOString());
      if (S.track.coords.length % 10 === 0) save();
    }
  }
  if (c.heading != null && !isNaN(c.heading) && (spd ?? 0) > 1) S.course = c.heading;

  if (S.track && spd != null) {
    if (spd > 1.5) S.track.stats.movingSec += dt;
    if (c.accuracy < 30 && spd < 70) S.track.stats.maxSpeed = Math.max(S.track.stats.maxSpeed, spd);
  }

  S.lastFix = { lat: here[0], lon: here[1], t };
  S.pos = { lat: here[0], lon: here[1], acc: c.accuracy, heading: S.course, alt: c.altitude };
  if (S.follow && S.geo) centerOn(...S.geo.toPx(S.pos.lat, S.pos.lon));
  S.dirty = true;
  updateDash(); updateNav(); checkFuel();
  autoSwitchMap();
  if (S.sosOpen) renderSos();
}

// ================================================================
// Features (pins, tracks, lines)
// ================================================================
async function addPin() {
  if (!S.geo) return toast('Calibrate this map first');
  const opts = [{ label: 'Cancel', value: 'no' }, { label: 'At crosshair', value: 'center', cls: 'primary' }];
  if (S.pos) opts.splice(1, 0, { label: 'At my location', value: 'gps', cls: 'primary' });
  const n = S.map.features.filter((f) => f.type === 'pin').length + 1;
  const r = await dialog({ title: 'Add pin', fields: [{ name: 'name', label: 'Name', value: `Pin ${n}` }, { name: 'note', label: 'Note', type: 'textarea', value: '' }], buttons: opts });
  if (r.button !== 'gps' && r.button !== 'center') return;
  const ll = r.button === 'gps' ? [S.pos.lat, S.pos.lon] : S.geo.toLL(...center());
  S.map.features.push({ id: uid(), type: 'pin', name: r.values.name || `Pin ${n}`, note: r.values.note, color: COLORS[0], coords: [ll], created: Date.now() });
  await save(); S.dirty = true; renderFeatures();
}

async function editFeature(f) {
  const info = f.type === 'pin'
    ? `<p><small>${fmtLL(...f.coords[0])}${S.pos ? ' · ' + fmtDist(haversine([S.pos.lat, S.pos.lon], f.coords[0])) + ' away' : ''}</small></p>`
    : `<p><small>${f.coords.length} points · ${fmtDist(pathLength(f.coords))}${f.stats ? ` · ${fmtDuration((f.stats.end - f.stats.start) / 1000)} · max ${fmtSpeed(f.stats.maxSpeed)} ${speedUnit()}` : ''}</small></p>`;
  const btns = [{ label: 'Delete', value: 'del', cls: 'danger' }, { label: 'Go to', value: 'go' }, { label: 'Cancel', value: 'no' }, { label: 'Save', value: 'ok', cls: 'primary' }];
  if (f.type === 'pin') btns.splice(1, 0, { label: 'Navigate', value: 'nav' }, { label: 'Share', value: 'share' });
  const r = await dialog({
    title: f.type === 'pin' ? 'Pin' : f.type === 'track' ? 'Ride' : 'Line',
    html: info + `<p>${COLORS.map((c) => `<label style="display:inline-block;margin-right:.4rem"><input type="radio" name="color" value="${c}" ${c === f.color ? 'checked' : ''} style="width:auto"> <span style="color:${c}">●</span></label>`).join('')}</p>`,
    fields: [{ name: 'name', label: 'Name', value: f.name }, { name: 'note', label: 'Note', type: 'textarea', value: f.note || '' }],
    buttons: btns,
  });
  if (r.button === 'nav') {
    $('drawer').classList.remove('open');
    return startNav({ name: f.name, lat: f.coords[0][0], lon: f.coords[0][1] });
  }
  if (r.button === 'share') return shareMeetup({ name: f.name, lat: f.coords[0][0], lon: f.coords[0][1] });
  if (r.button === 'del') {
    if (await confirmDlg('Delete?', `Delete "${f.name}"?`)) S.map.features = S.map.features.filter((x) => x !== f);
  } else if (r.button === 'ok') {
    f.name = r.values.name || f.name; f.note = r.values.note; f.color = r.values.color || f.color;
  } else if (r.button === 'go') {
    showRide(f);
  }
  await save(); S.dirty = true; renderFeatures();
}

function renderFeatures() {
  const fs = S.map?.features || [];
  const mus = getMeetups();
  const muHtml = mus.length ? `<b class="list-head">👥 Meet-ups (on every map)</b>` + mus.map((m) => `
    <div class="feature" data-mu="${m.id}">
      <span class="dot" style="background:${MEETUP_COLOR}"></span>
      <div class="info"><b>${esc(m.name)}</b>
        <small>${S.pos ? fmtDist(haversine([S.pos.lat, S.pos.lon], [m.lat, m.lon])) + ' away · ' : ''}${fmtLL(m.lat, m.lon)}</small></div>
    </div>`).join('') + `<b class="list-head">On this map</b>` : '';
  // Imported files are listed as one row each (Hide / Remove the whole file), not item by item
  const files = [...new Set(fs.filter((f) => f.src).map((f) => f.src))];
  const fileHtml = files.map((src) => {
    const items = fs.filter((f) => f.src === src), off = items.every((f) => f.hidden);
    return `<div class="feature${off ? ' off' : ''}" data-src="${esc(src)}">
      <span class="dot" style="background:${items[0].color}"></span>
      <div class="info"><b>📂 ${esc(src)}</b><small>Imported · ${featureSummary(items)}${off ? ' · hidden' : ''}</small></div>
      <button class="show-btn" data-file-show>${off ? 'Show' : 'Hide'}</button>
      <button class="show-btn danger" data-file-del>Remove</button>
    </div>`;
  }).join('');
  const own = fs.filter((f) => !f.src);
  $('featureList').innerHTML = muHtml + fileHtml + (own.length ? own.map((f) => `
    <div class="feature${f.hidden ? ' off' : ''}" data-id="${f.id}">
      <span class="dot" style="background:${f.color}"></span>
      <div class="info"><b>${f.type === 'pin' ? '📍' : '〰'} ${esc(f.name)}</b>
        <small>${f.type === 'pin' ? fmtLL(...f.coords[0]) : fmtDist(pathLength(f.coords)) + (f.hidden ? ' · hidden' : '')}</small></div>
      ${f.type !== 'pin' && f !== S.track ? `<button class="show-btn" data-show="${f.id}">${f.hidden ? 'Show' : 'Hide'}</button>` : ''}
    </div>`).join('') : files.length ? '' : '<p class="hint">No pins or rides on this map yet.</p>');
  $('featureList').querySelectorAll('[data-src]').forEach((el) => {
    const src = el.dataset.src, items = () => S.map.features.filter((f) => f.src === src);
    el.querySelector('[data-file-show]').onclick = async () => {
      const show = items().every((f) => f.hidden);
      for (const f of items()) f.hidden = !show;
      await save(); S.dirty = true; renderFeatures();
    };
    el.querySelector('[data-file-del]').onclick = async () => {
      if (!(await confirmDlg('Remove import?', `Remove everything imported from "${src}" (${featureSummary(items())}) from this map?`))) return;
      S.map.features = S.map.features.filter((f) => f.src !== src);
      await save(); S.dirty = true; renderFeatures();
    };
  });
  $('featureList').querySelectorAll('.feature').forEach((el) => {
    el.querySelector('.info').onclick = el.dataset.mu
      ? () => meetupDialog(mus.find((m) => m.id === el.dataset.mu))
      : () => editFeature(fs.find((f) => f.id === el.dataset.id));
  });
  $('featureList').querySelectorAll('[data-show]').forEach((b) => {
    b.onclick = async () => {
      const f = fs.find((x) => x.id === b.dataset.show);
      if (f.hidden) return showRide(f);
      f.hidden = true;
      await save(); S.dirty = true; renderFeatures();
    };
  });
}

// Put a ride (or line) back on the map and frame the whole of it
async function showRide(f) {
  f.hidden = false;
  $('drawer').classList.remove('open');
  if (BASE.on && f.coords.length) {
    S.follow = false; $('btnLocate').classList.remove('on');
    BASE.map.fitBounds(f.coords, { padding: [40, 40], maxZoom: 16 });
  } else if (S.geo && f.coords.length) {
    const px = f.coords.map((c) => S.geo.toPx(...c)), xs = px.map((p) => p[0]), ys = px.map((p) => p[1]);
    const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
    const { width: w, height: h } = canvas.getBoundingClientRect();
    const fit = Math.min(w / S.map.width, h / S.map.height) * 0.95;   // never smaller than the whole map
    S.follow = false; $('btnLocate').classList.remove('on');
    if (px.length > 1) S.view.s = Math.max(fit, Math.min(fit * 16, w * 0.8 / Math.max(x1 - x0, 1), h * 0.7 / Math.max(y1 - y0, 1)));
    centerOn((x0 + x1) / 2, (y0 + y1) / 2);
  }
  await save(); S.dirty = true; renderFeatures();
}

async function toggleTrack() {
  if (S.track) return stopTrack();
  if (!S.geo) return toast('Calibrate this map first');
  const now = Date.now();
  S.track = {
    id: uid(), type: 'track', name: `Ride ${new Date().toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}`,
    color: COLORS[1], coords: [], times: [], created: now,
    stats: { start: now, end: now, dist: 0, movingSec: 0, maxSpeed: 0 },
  };
  if (S.anchor) { S.track.coords.push(S.anchor); S.track.times.push(new Date().toISOString()); }
  S.map.features.push(S.track);
  $('btnTrack').classList.add('rec'); $('trackLabel').textContent = 'Stop';
  try { wakeLock = await navigator.wakeLock?.request('screen'); } catch { /* optional */ }
  updateDash();
  toast('Ride started. Keep SledNav open on screen; use 🔓 to lock touch.', 3500);
}
async function stopTrack() {
  const t = S.track;
  S.track = null;
  t.stats.end = Date.now();
  $('btnTrack').classList.remove('rec'); $('trackLabel').textContent = 'Ride';
  wakeLock?.release?.(); wakeLock = null;
  updateDash();
  if (t.coords.length < 2) {
    S.map.features = S.map.features.filter((f) => f !== t);
    toast('Ride discarded (too short)');
  } else {
    const s = t.stats;
    const avg = s.movingSec > 0 ? s.dist / s.movingSec : null;
    t.hidden = true;                                   // off the map now; Pins & rides → Show brings it back
    dialog({
      title: 'Ride saved',
      buttons: [{ label: 'OK', value: 'ok' }, { label: 'Show on map', value: 'show', cls: 'primary' }],
      html: `<p style="font-size:1.1rem;line-height:1.7">
        Distance: <b>${fmtDist(s.dist)}</b><br>
        Total time: <b>${fmtDuration((s.end - s.start) / 1000)}</b><br>
        Moving time: <b>${fmtDuration(s.movingSec)}</b><br>
        Average moving: <b>${fmtSpeed(avg)} ${speedUnit()}</b><br>
        Top speed: <b>${fmtSpeed(s.maxSpeed)} ${speedUnit()}</b></p>
        <p><small>It's off the map now. Open ☰ Pins &amp; rides and tap <b>Show</b> to see it again.</small></p>`,
    }).then((r) => { if (r.button === 'show') showRide(t); });
  }
  await save(); S.dirty = true; renderFeatures();
}

// ================================================================
// Measure tool
// ================================================================
function updateMeasure() {
  const p = S.measure;
  let t;
  if (!S.geo) t = 'Calibrate the map to measure real distances';
  else if (p.length < 2) t = 'Tap the map to add points';
  else {
    t = `Distance: <b>${fmtDist(pathLength(p))}</b>`;
    if (p.length >= 3) t += ` · Area: <b>${fmtArea(polygonArea(p))}</b>`;
  }
  $('measureText').innerHTML = t;
  $('mSave').disabled = !S.geo || p.length < 2;
}

// ================================================================
// Manual calibration (for maps without embedded georeference)
// ================================================================
// ---- Calibration check: find a control point that doesn't agree with the others ----
const calResid = (g, p) => { const [x, y] = g.toPx(p.lat, p.lon); return Math.hypot(x - p.px, y - p.py) / g.pxPerMeter(p.lat, p.lon); };
const rmsOf = (a) => Math.sqrt(a.reduce((s, v) => s + v * v, 0) / a.length);
function calQuality(g) {
  const pts = S.calPoints, n = pts.length;
  S.calBad = -1;
  let t = '', errs = null;
  if (g && n === 3) t += '<br>Lined up. Add a <b>4th point</b> so SledNav can check them for mistakes.';
  if (g && n >= 4) {
    errs = pts.map((p) => calResid(g, p));            // metres between each point and the fitted map
    const acc = rmsOf(errs);
    // With 5+ points: if leaving one out makes the rest agree, that one is the mistake
    let badBy = 0;
    if (n >= 5 && acc > 30) {
      const drop = pts.map((_, i) => {
        const rest = pts.filter((__, j) => j !== i), gi = buildGeo(rest);
        return gi ? { i, rms: rmsOf(rest.map((p) => calResid(gi, p))), off: calResid(gi, pts[i]) } : null;
      }).filter(Boolean).sort((a, b) => a.rms - b.rms);
      if (drop.length && drop[0].rms < acc * 0.4) { S.calBad = drop[0].i; badBy = drop[0].off; }
    }
    if (S.calBad >= 0) t += `<br><b class="cal-warn">⚠ Point ${S.calBad + 1} looks off by about ${fmtDist(badBy)}.</b> Remove it (✕) and tap that spot again.`;
    else if (acc > 60) t += `<br><b class="cal-warn">⚠ Points don't agree (about ±${fmtDist(acc)}).</b> ` +
      (n === 4 ? 'Add a 5th point so SledNav can tell which one is off.' : 'Check them against the real map.');
    else t += `<br>Points agree ✓ Accuracy about <b>±${fmtDist(Math.max(acc, 1))}</b>.`;
  }
  if (n) {
    t += '<div class="cal-chips">' + pts.map((p, i) => `<button type="button" class="cal-chip${i === S.calBad ? ' bad' : ''}" data-rm="${i}" aria-label="Remove point ${i + 1}">${i + 1}${errs ? ` · ${fmtDist(errs[i])}` : ''} ✕</button>`).join('') + '</div>';
  }
  return t;
}function updateCal() {
  const n = S.calPoints.length;
  const g = buildGeo(S.calPoints);
  let t;
  if (!REF.on) t = `Tap a spot on the map whose coordinates you know (crossroads, summit, your current spot). Points: <b>${n}</b>, at least 3 needed.`;
  else if (S.calPend?.px != null) t = `Now tap the <b>same spot</b> on the real map below.`;
  else if (S.calPend?.lat != null) t = `Now tap the <b>same spot</b> on your trail map above.`;
  else t = `Tap a spot on your trail map, then the same spot on the real map (road crossings, trailheads, bridges). Points: <b>${n}</b> of 3+, spread out.`;
  t += calQuality(g);
  $('calText').innerHTML = t;
  $('calDone').disabled = !g;
}
async function addCalPoint(px, py) {
  if (px == null) {
    if (S.calPend?.px == null) return toast('Tap the spot on your trail map first');
    ({ px, py } = S.calPend);
  }
  const btns = [{ label: 'Cancel', value: 'no' }];
  if (S.pos) btns.push({ label: 'Use my GPS', value: 'gps' });
  btns.push({ label: 'Add', value: 'ok', cls: 'primary' });
  const r = await dialog({
    title: `Control point ${S.calPoints.length + 1}`,
    html: '<p><small>Enter decimal degrees (e.g. 45.5231, -122.6765), or paste "lat, lon" into Latitude.</small></p>',
    fields: [{ name: 'lat', label: 'Latitude', value: '' }, { name: 'lon', label: 'Longitude', value: '' }],
    buttons: btns,
  });
  let lat, lon;
  if (r.button === 'gps') { lat = S.pos.lat; lon = S.pos.lon; }
  else if (r.button === 'ok') {
    const both = r.values.lat.split(/[,\s]+/).filter(Boolean);
    lat = parseFloat(both[0]); lon = both.length > 1 ? parseFloat(both[1]) : parseFloat(r.values.lon);
  } else return;
  if (!(Math.abs(lat) <= 90 && Math.abs(lon) <= 180)) return toast('Invalid coordinates');
  S.calPoints.push({ px, py, lat, lon });
  S.calPend = null;
  updateCal(); refMarkers(); S.dirty = true;
}

// ---- Basemap: a world map (topo / street / satellite) used like any trail map ----
// It opens in the same map screen, so the dashboard, Ride, Pin, Truck, Meet-up, More, lock and SOS all work.
// Its pins and rides live in a map record of their own (BASE_ID, no picture). Leaflet draws the tiles and
// takes the gestures; the canvas on top draws pins, rides and you, kept in step through a Web Mercator
// "georeference" (BASE_GEO). Tiles you've looked at are kept by the service worker for use without signal.
const BASE_ID = 'basemap', BASE_Z = 14, WORLD = 256 * 2 ** BASE_Z;
const BASE = { on: false, map: null, layers: null, cur: null, outlines: null };
const BASE_VIEW_KEY = 'slednav:baseView', BASE_LAYER_KEY = 'slednav:baseLayer';
const BASE_GEO = {
  toPx(lat, lon) {
    const s = Math.sin(rad(Math.max(-85, Math.min(85, lat))));
    return [(lon + 180) / 360 * WORLD, (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * WORLD];
  },
  toLL(x, y) {
    const n = Math.PI - 2 * Math.PI * y / WORLD;
    return [180 / Math.PI * Math.atan(Math.sinh(n)), x / WORLD * 360 - 180];
  },
  pxPerMeter: (lat) => WORLD / (40075016.686 * Math.cos(rad(lat))),
  rms: 0,
};
const isBase = (m) => m?.id === BASE_ID;

async function openBasemap() {
  let L;
  try { L = await loadLeaflet(); } catch { return toast('The basemap needs signal the first time you open it', 4000); }
  const rec = (await store.allMaps()).find(isBase) ||
    { id: BASE_ID, name: 'Basemap', created: 0, width: WORLD, height: WORLD, geoPoints: null, features: [] };
  const old = S.img;
  S.map = rec; S.geo = BASE_GEO; S.img = null;
  old?.close?.();
  BASE.on = true;
  document.body.classList.add('on-basemap');
  S.follow = true; $('btnLocate').classList.add('on');      // the basemap starts on you (drag the map to look around)
  S.wasOnMap = true;
  $('mapTitle').textContent = 'Basemap';
  $('library').classList.remove('active');
  $('viewer').classList.add('active');
  setMode('view');
  resize();
  if (!BASE.map) {
    const attr = '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a>';
    const opt = { crossOrigin: true, keepBuffer: 4 };
    BASE.layers = {
      Topo: L.tileLayer('https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png', { ...opt, maxZoom: 17, subdomains: 'abc',
        attribution: attr + ', <a href="https://opentopomap.org" target="_blank" rel="noopener">OpenTopoMap</a> (CC-BY-SA)' }),
      Street: L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { ...opt, maxZoom: 19, attribution: attr }),
      Satellite: L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
        { ...opt, maxZoom: 19, attribution: 'Imagery &copy; Esri' }),
    };
    // No zoom animation: the canvas on top follows the map exactly, frame by frame
    BASE.map = L.map('baseMap', { zoomControl: false, zoomAnimation: false, fadeAnimation: true, maxZoom: 19 }).setView([45, -95], 4);
    BASE.map.attributionControl.setPosition('bottomleft');
    BASE.outlines = L.layerGroup().addTo(BASE.map);
    BASE.map.on('move zoom viewreset resize', baseSync);
    BASE.map.on('moveend', () => {
      if (!BASE.on) return;
      const c = BASE.map.getCenter();
      localStorage.setItem(BASE_VIEW_KEY, JSON.stringify({ lat: c.lat, lon: c.lng, z: BASE.map.getZoom() }));
    });
    BASE.map.on('dragstart', () => { S.follow = false; $('btnLocate').classList.remove('on'); });
    BASE.map.on('click', (e) => onTap(e.containerPoint.x, e.containerPoint.y));
    document.querySelectorAll('.base-layers [data-layer]').forEach((b) => { b.onclick = () => baseLayer(b.dataset.layer); });
  }
  baseLayer(localStorage.getItem(BASE_LAYER_KEY) || 'Topo');
  baseDrawMaps(await store.allMaps());
  startGps();
  updateDash(); updateNav();
  $('baseNote').textContent = 'No signal: only areas you looked at before with signal will show.';
  $('baseNote').classList.toggle('hidden', navigator.onLine);
  requestAnimationFrame(() => {
    BASE.map.invalidateSize();
    const v = JSON.parse(localStorage.getItem(BASE_VIEW_KEY) || 'null');
    if (S.pos) BASE.map.setView([S.pos.lat, S.pos.lon], 13);
    else if (v) BASE.map.setView([v.lat, v.lon], v.z);
    baseSync();
  });
}
// Leaving the basemap for the library or a trail map
function leaveBasemap() {
  if (!BASE.on) return;
  BASE.on = false;
  document.body.classList.remove('on-basemap');
  $('baseNote').classList.add('hidden');
}
// Keep the canvas's view transform equal to Leaflet's, so everything the canvas draws sits on the right spot
function baseSync() {
  if (!BASE.on) return;
  const z = BASE.map.getZoom(), s = 2 ** (z - BASE_Z);
  const c = BASE.map.getCenter(), [px, py] = BASE_GEO.toPx(c.lat, c.lng);
  const cp = BASE.map.latLngToContainerPoint(c);
  S.view = { s, tx: cp.x - px * s, ty: cp.y - py * s };
  S.dirty = true;
}
function baseLayer(name) {
  const l = BASE.layers[name] || BASE.layers.Topo;
  if (BASE.cur !== l) { BASE.cur?.remove(); l.addTo(BASE.map); BASE.cur = l; }
  localStorage.setItem(BASE_LAYER_KEY, name);
  document.querySelectorAll('.base-layers [data-layer]').forEach((b) => b.classList.toggle('on', b.dataset.layer === name));
}
// Outlines of your trail maps (Settings → on/off); tap one to open that map
function baseDrawMaps(maps) {
  const L = REF.L;
  BASE.outlines.clearLayers();
  if (!settings.baseOutlines) return;
  for (const m of maps) {
    const g = !isBase(m) && m.geoPoints && buildGeo(m.geoPoints);
    if (!g) continue;
    const corners = [[0, 0], [m.width, 0], [m.width, m.height], [0, m.height]].map(([x, y]) => g.toLL(x, y));
    const ask = async () => {
      const r = await dialog({ title: m.name, html: `<p><small>${featureSummary(m.features)}</small></p>`,
        buttons: [{ label: 'Cancel', value: 'no' }, { label: 'Open this map', value: 'open', cls: 'primary' }] });
      if (r.button !== 'open') return;
      if (S.track && S.pos) await switchToMap(m);   // a ride in progress carries on, on the trail map
      else openMap(m);
    };
    L.polygon(corners, { color: '#ff6b1a', weight: 3, fillColor: '#ff6b1a', fillOpacity: 0.08, bubblingMouseEvents: false })
      .on('click', ask).addTo(BASE.outlines);
    const top = [(corners[0][0] + corners[1][0]) / 2, (corners[0][1] + corners[1][1]) / 2];
    L.marker(top, { icon: L.divIcon({ className: '', html: `<div class="base-map-label">${esc(m.name)}</div>`, iconSize: [0, 0] }) })
      .on('click', ask).addTo(BASE.outlines);
  }
}

// ---- Reference map: line up the trail map against a real map (needs signal) ----
const LEAFLET = 'https://cdn.jsdelivr.net/npm/leaflet@1.9.4/dist/';
const REF = { L: null, map: null, layer: null, on: false };
async function loadLeaflet() {
  if (REF.L) return REF.L;
  if (!document.querySelector('link[data-leaflet]')) {
    const l = document.createElement('link');
    l.rel = 'stylesheet'; l.href = LEAFLET + 'leaflet.css'; l.dataset.leaflet = '1';
    document.head.appendChild(l);
  }
  REF.L = await import(LEAFLET + 'leaflet-src.esm.js');
  return REF.L;
}
async function openRefMap() {
  REF.on = false;
  if (!navigator.onLine) { toast('No signal: type coordinates for each point instead', 4000); return; }
  let L;
  try { L = await loadLeaflet(); } catch { toast('Real map unavailable: type coordinates instead', 4000); return; }
  if (S.mode !== 'calibrate') return;
  $('refWrap').classList.remove('hidden');
  REF.on = true;
  if (!REF.map) {
    const attr = '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a>';
    const layers = {
      Street: L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: attr }),
      Topo: L.tileLayer('https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png', { maxZoom: 17, subdomains: 'abc',
        attribution: attr + ', <a href="https://opentopomap.org" target="_blank" rel="noopener">OpenTopoMap</a> (CC-BY-SA)' }),
      Satellite: L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
        { maxZoom: 19, attribution: 'Imagery &copy; Esri' }),
    };
    REF.map = L.map('refMap', { zoomControl: false, layers: [layers.Street] }).setView([45, -95], 4);
    L.control.zoom({ position: 'bottomright' }).addTo(REF.map);
    L.control.layers(layers, null, { position: 'topright' }).addTo(REF.map);
    REF.layer = L.layerGroup().addTo(REF.map);
    REF.map.on('click', (e) => calTapRef(e.latlng.lat, e.latlng.lng));
    $('refSearch').onsubmit = async (e) => {
      e.preventDefault();
      const q = $('refQ').value.trim();
      if (!q) return;
      try {
        const res = await fetch('https://nominatim.openstreetmap.org/search?format=json&limit=1&q=' + encodeURIComponent(q));
        const hit = (await res.json())[0];
        if (!hit) return toast('Place not found');
        REF.map.setView([+hit.lat, +hit.lon], 13);
        $('refQ').blur();
      } catch { toast('Search failed'); }
    };
  }
  requestAnimationFrame(() => {
    resize(); fitView(); REF.map.invalidateSize();
    // Start where the map probably is
    if (S.geo) REF.map.setView(S.geo.toLL(S.map.width / 2, S.map.height / 2), 12);
    else if (S.pos) REF.map.setView([S.pos.lat, S.pos.lon], 12);
    else navigator.geolocation?.getCurrentPosition((p) => {
      if (REF.on && !S.calPoints.length) REF.map.setView([p.coords.latitude, p.coords.longitude], 11);
    }, () => {}, { maximumAge: 600000, timeout: 8000 });
  });
  refMarkers(); updateCal();
}
function closeRefMap() {
  REF.on = false;
  $('refWrap').classList.add('hidden');
  requestAnimationFrame(() => { resize(); fitView(); });
}
function refMarkers() {
  if (!REF.map) return;
  const L = REF.L;
  REF.layer.clearLayers();
  const pin = (ll, text, cls = '') => L.marker(ll, { interactive: false,
    icon: L.divIcon({ className: '', html: `<div class="cal-pin ${cls}">${text}</div>`, iconSize: [0, 0] }) }).addTo(REF.layer);
  S.calPoints.forEach((p, i) => pin([p.lat, p.lon], i + 1, i === S.calBad ? 'bad' : ''));
  if (S.calPend?.lat != null) pin([S.calPend.lat, S.calPend.lon], S.calPoints.length + 1, 'pending');
}
function calPair() {
  const p = S.calPend;
  if (p.px == null || p.lat == null) return;
  S.calPoints.push({ px: p.px, py: p.py, lat: p.lat, lon: p.lon });
  S.calPend = null;
  navigator.vibrate?.(20);
}
function calTapTrail(px, py) {
  if (!REF.on) return addCalPoint(px, py);
  if (S.calPend?.lat != null) { S.calPend.px = px; S.calPend.py = py; calPair(); }
  else {
    S.calPend = { px, py };
    // With 3+ points we can guess where this spot is: bring the real map there
    const g = buildGeo(S.calPoints);
    if (g) REF.map.panTo(g.toLL(px, py));
  }
  updateCal(); refMarkers(); S.dirty = true;
}
function calTapRef(lat, lon) {
  if (S.mode !== 'calibrate') return;
  if (S.calPend?.px != null) { S.calPend.lat = lat; S.calPend.lon = lon; calPair(); }
  else S.calPend = { lat, lon };
  updateCal(); refMarkers(); S.dirty = true;
}

// ================================================================
// Modes
// ================================================================
function setMode(mode) {
  S.mode = mode;
  $('measurePanel').classList.toggle('hidden', mode !== 'measure');
  $('calPanel').classList.toggle('hidden', mode !== 'calibrate');
  $('crosshair').classList.toggle('hidden', mode === 'calibrate');
  if (mode === 'measure') { S.measure = []; updateMeasure(); }
  document.body.classList.toggle('calibrating', mode === 'calibrate');
  if (mode === 'calibrate') { S.calPoints = []; S.calPend = null; updateCal(); openRefMap(); }
  else { S.calPoints = []; S.calPend = null; if (REF.on) closeRefMap(); }
  S.dirty = true;
}

async function importFeatures(file) {
  if (!S.geo) return toast('Calibrate this map first');
  try {
    const fs = await readFeatureFile(file);
    if (!fs.length) return toast('No pins, lines or tracks found in that file');
    const [mw, mh] = [S.map.width, S.map.height];
    const outside = fs.filter((f) => f.coords.every((c) => {
      const [x, y] = S.geo.toPx(...c);
      return x < 0 || y < 0 || x > mw || y > mh;
    })).length;
    for (const f of fs) f.src = file.name;           // so the whole file can be hidden or removed in one go
    S.map.features.push(...fs);
    await save(); S.dirty = true; renderFeatures();
    toast(`Imported ${fs.length} item${fs.length === 1 ? '' : 's'}` + (outside ? ` (${outside} outside this map)` : ''), 3500);
  } catch (e) {
    console.error(e);
    toast('Import failed: ' + (e.message || e));
  }
}

// ================================================================
// Export (GPX / KML)
// ================================================================
async function exportFeatures() {
  const n = S.map.features.length;
  const items = [];
  if (BASE.on) {                                     // the basemap has no picture of its own: just pins and rides
    if (!n) return toast('No pins or rides on the basemap yet');
    const r = await dialog({ title: 'Export', html: `<p><small>Your basemap ${featureSummary(S.map.features)}: GPX for GPS units, KML for Google Earth.</small></p>
      <div class="menu"><button value="gpx"><span>📍</span>Pins &amp; rides (GPX)</button><button value="kml"><span>🌍</span>Pins &amp; rides (KML)</button></div>`,
      buttons: [{ label: 'Cancel', value: 'no' }] });
    if (r.button === 'gpx') exportGpx();
    if (r.button === 'kml') exportKml();
    return;
  }
  if (S.geo) items.push(['gpdf', '📄', 'GeoPDF'], ['gtif', '🗺', 'GeoTIFF'], ['map', '🌐', 'Map (KMZ)']);
  items.push(['jpg', '🖼', 'Whole map picture (JPG)']);
  if (n) items.push(['gpx', '📍', 'Pins & rides (GPX)'], ['kml', '🌍', 'Pins & rides (KML)']);
  const what = featureSummary(S.map.features);
  const r = await dialog({
    title: 'Export',
    html: `<p><small>${S.geo
      ? `<b>GeoPDF</b> and <b>GeoTIFF</b> are the standard GPS-ready map files for Avenza Maps, Gaia, QGIS, ArcGIS and SledNav on another phone.
        <b>Map (KMZ)</b> also carries your ${what || 'pins and rides'} and opens in Google Earth.`
      : 'This map isn\'t calibrated yet, so it exports as a picture. Calibrate it first to export a map that lines up with GPS.'}
      <br><br><b>Whole map picture</b> saves the full map as one picture to view or print anywhere${S.geo && what ? `, with your ${what} drawn on it` : ''}.${
      n ? '<br><br><b>Pins & rides</b> saves just those: GPX for GPS units, KML for Google Earth.' : ''}</small></p>
      <div class="menu">${items.map(([v, i, l]) => `<button value="${v}"><span>${i}</span>${l}</button>`).join('')}</div>`,
    buttons: [{ label: 'Cancel', value: 'no' }],
  });
  if (r.button === 'map') exportMapKmz();
  if (r.button === 'gtif') exportGeoTiff();
  if (r.button === 'gpdf') exportGeoPdf();
  if (r.button === 'jpg') exportMapPicture();
  if (r.button === 'gpx') exportGpx();
  if (r.button === 'kml') exportKml();
}

// Offer a finished file: iPhone share sheet (Save to Files, AirDrop, Messages…) or a normal download.
// The share sheet only opens straight from a tap, hence the second "Save" tap after the file is built.
async function offerFile(file, title, what) {
  const useShare = isIOS && navigator.canShare?.({ files: [file] });
  const mb = (file.size / 1048576).toFixed(1);
  const r = await dialog({
    title,
    html: `<p>${what} <b>${mb} MB</b>.</p><p><small>${useShare
      ? 'Tap Save, then choose <b>Save to Files</b>, AirDrop, Messages or Mail.'
      : 'It downloads to this device.'}</small></p>`,
    buttons: [{ label: 'Cancel', value: 'no' }, { label: 'Save', value: 'save', cls: 'primary' }],
  });
  if (r.button !== 'save') return;
  if (useShare) {
    try { await navigator.share({ files: [file], title: file.name }); }
    catch (e) { if (e.name !== 'AbortError') downloadBlob(file, file.name); }
  } else downloadBlob(file, file.name);
}

async function exportMapKmz() {
  toast('Preparing map…', 60000);
  try {
    let img = await store.getImage(S.map.id);
    // Big PNGs (e.g. from GeoTIFFs) become a high-quality JPEG: several times smaller to text or AirDrop
    if (img.type === 'image/png' && img.size > 2e6) {
      const bm = await createImageBitmap(img);
      const cv = document.createElement('canvas');
      cv.width = bm.width; cv.height = bm.height;
      const cx = cv.getContext('2d'); cx.fillStyle = '#fff'; cx.fillRect(0, 0, cv.width, cv.height); cx.drawImage(bm, 0, 0);
      bm.close?.();
      img = await canvasBlob(cv, 'image/jpeg', 0.9);
    }
    const ext = img.type === 'image/png' ? 'png' : 'jpg';
    const g = S.geo, W = S.map.width, H = S.map.height;
    // Corners in KML LatLonQuad order (lower-left, lower-right, upper-right, upper-left) as lon,lat
    const quad = [[0, H], [W, H], [W, 0], [0, 0]].map(([x, y]) => { const [lat, lon] = g.toLL(x, y); return `${lon.toFixed(7)},${lat.toFixed(7)}`; }).join(' ');
    const name = esc(S.map.name);
    const kml = `<?xml version="1.0" encoding="UTF-8"?>
<kml xmlns="http://www.opengis.net/kml/2.2" xmlns:gx="http://www.google.com/kml/ext/2.2">
<Document><name>${name}</name>
  <GroundOverlay><name>${name}</name><Icon><href>files/map.${ext}</href></Icon>
    <gx:LatLonQuad><coordinates>${quad}</coordinates></gx:LatLonQuad>
  </GroundOverlay>
${kmlPlacemarks()}
</Document>
</kml>
`;
    const { zipSync, strToU8 } = await import(FFLATE_URL);
    const zip = zipSync({ 'doc.kml': strToU8(kml), [`files/map.${ext}`]: [new Uint8Array(await img.arrayBuffer()), { level: 0 }] });
    toast('Map ready', 800);
    const what = featureSummary(S.map.features);
    await offerFile(new File([zip], `${fileBase()}.kmz`, { type: 'application/vnd.google-earth.kmz' }), 'Map ready',
      `<b>${esc(S.map.name)}</b>${what ? ` with ${what}` : ''}, lined up for GPS.`);
  } catch (e) { console.error(e); toast('Export failed: ' + (e.message || e)); }
}

// Map picture with a white background (no transparency), full size
function mapCanvas() {
  const cv = document.createElement('canvas');
  cv.width = S.map.width; cv.height = S.map.height;
  const c = cv.getContext('2d');
  c.fillStyle = '#fff'; c.fillRect(0, 0, cv.width, cv.height);
  c.drawImage(S.img, 0, 0);
  return cv;
}
// Pixel corner (0,0) and how lon/lat change per pixel along x and y (the georeference is affine in lat/lon)
function mapAffine() {
  const g = S.geo, W = S.map.width, H = S.map.height;
  const [lat0, lon0] = g.toLL(0, 0), [latX, lonX] = g.toLL(W, 0), [latY, lonY] = g.toLL(0, H);
  return { lon0, lat0, A: (lonX - lon0) / W, B: (lonY - lon0) / H, D: (latX - lat0) / W, E: (latY - lat0) / H };
}

// ---- GeoTIFF (WGS84 lat/lon, Deflate + horizontal predictor, stripped RGB) ----
async function exportGeoTiff() {
  toast('Preparing GeoTIFF…', 60000);
  try {
    const { zlibSync } = await import(FFLATE_URL);
    const W = S.map.width, H = S.map.height;
    const px = mapCanvas().getContext('2d').getImageData(0, 0, W, H).data;
    const rowsPerStrip = Math.max(1, Math.min(H, Math.floor(262144 / (W * 3))));
    const strips = [];
    for (let y0 = 0; y0 < H; y0 += rowsPerStrip) {
      const rows = Math.min(rowsPerStrip, H - y0), raw = new Uint8Array(rows * W * 3);
      for (let r = 0; r < rows; r++) {
        const src = (y0 + r) * W * 4, dst = r * W * 3;
        for (let x = 0; x < W; x++) { raw[dst + x * 3] = px[src + x * 4]; raw[dst + x * 3 + 1] = px[src + x * 4 + 1]; raw[dst + x * 3 + 2] = px[src + x * 4 + 2]; }
        for (let x = W - 1; x > 0; x--) for (let k = 0; k < 3; k++) raw[dst + x * 3 + k] -= raw[dst + (x - 1) * 3 + k]; // predictor 2
      }
      strips.push(zlibSync(raw, { level: 6 }));
      if (strips.length % 40 === 0) await new Promise((r) => setTimeout(r));  // keep the screen responsive
    }
    const { lon0, lat0, A, B, D, E } = mapAffine();
    const rotated = Math.abs(B) > Math.abs(A) * 1e-6 || Math.abs(D) > Math.abs(E) * 1e-6;
    const tags = [
      [256, 4, W], [257, 4, H], [258, 3, [8, 8, 8]], [259, 3, 8], [262, 3, 2], [273, 4, strips.map(() => 0)],
      [277, 3, 3], [278, 4, rowsPerStrip], [279, 4, strips.map((s) => s.length)], [284, 3, 1], [317, 3, 2],
      ...(rotated
        ? [[34264, 12, [A, B, 0, lon0, D, E, 0, lat0, 0, 0, 0, 0, 0, 0, 0, 1]]]
        : [[33550, 12, [A, -E, 0]], [33922, 12, [0, 0, 0, lon0, lat0, 0]]]),
      // GeoKeys: geographic model, pixel-is-area, EPSG:4326 WGS 84, degrees
      [34735, 3, [1, 1, 0, 5, 1024, 0, 1, 2, 1025, 0, 1, 1, 2048, 0, 1, 4326, 2049, 34737, 7, 0, 2054, 0, 1, 9102]],
      [34737, 2, [...'WGS 84|'].map((ch) => ch.charCodeAt(0)).concat(0)],
    ].map(([tag, type, v]) => ({ tag, type, vals: Array.isArray(v) ? v : [v] })).sort((a, b) => a.tag - b.tag);
    const size = { 2: 1, 3: 2, 4: 4, 12: 8 };
    let off = 8;
    const stripOff = strips.map((s) => { const o = off; off += s.length + (s.length & 1); return o; });
    tags.find((t) => t.tag === 273).vals = stripOff;
    for (const t of tags) { const n = t.vals.length * size[t.type]; if (n > 4) { t.off = off; off += n + (n & 1); } }
    const ifd = off; off += 2 + tags.length * 12 + 4;
    const buf = new ArrayBuffer(off), dv = new DataView(buf), u8 = new Uint8Array(buf);
    u8[0] = u8[1] = 0x49; dv.setUint16(2, 42, true); dv.setUint32(4, ifd, true);
    strips.forEach((s, i) => u8.set(s, stripOff[i]));
    const put = (p, type, v) => type === 3 ? dv.setUint16(p, v, true) : type === 4 ? dv.setUint32(p, v, true) : type === 12 ? dv.setFloat64(p, v, true) : dv.setUint8(p, v);
    dv.setUint16(ifd, tags.length, true);
    tags.forEach((t, i) => {
      const p = ifd + 2 + i * 12;
      dv.setUint16(p, t.tag, true); dv.setUint16(p + 2, t.type, true); dv.setUint32(p + 4, t.vals.length, true);
      const base = t.off ?? p + 8;
      t.vals.forEach((v, j) => put(base + j * size[t.type], t.type, v));
      if (t.off != null) dv.setUint32(p + 8, t.off, true);
    });
    dv.setUint32(ifd + 2 + tags.length * 12, 0, true);
    toast('GeoTIFF ready', 800);
    await offerFile(new File([buf], `${fileBase()}.tif`, { type: 'image/tiff' }), 'GeoTIFF ready',
      `<b>${esc(S.map.name)}</b> as a GeoTIFF (WGS 84), ${W} × ${H} px.`);
  } catch (e) { console.error(e); toast('Export failed: ' + (e.message || e)); }
}

// ---- GeoPDF (ISO 32000 geospatial: /VP viewport with a /Measure /GEO dictionary) ----
async function exportGeoPdf() {
  toast('Preparing GeoPDF…', 60000);
  try {
    const W = S.map.width, H = S.map.height, g = S.geo;
    const jpg = new Uint8Array(await (await canvasBlob(mapCanvas(), 'image/jpeg', 0.92)).arrayBuffer());
    const k = Math.min(1, 14400 / Math.max(W, H));          // PDF pages max out at 200 inches
    const Pw = +(W * k).toFixed(2), Ph = +(H * k).toFixed(2);
    // LPTS (unit square of the viewport, y up) and the matching lat/lon (GPTS, lat lon order)
    const corners = [[0, 0, 0, H], [0, 1, 0, 0], [1, 1, W, 0], [1, 0, W, H]];
    const gpts = corners.map(([, , x, y]) => g.toLL(x, y).map((v) => v.toFixed(8)).join(' ')).join(' ');
    const lpts = corners.map(([u, v]) => `${u} ${v}`).join(' ');
    const wkt = 'GEOGCS["WGS 84",DATUM["WGS_1984",SPHEROID["WGS 84",6378137,298.257223563]],PRIMEM["Greenwich",0],UNIT["degree",0.0174532925199433]]';
    const content = `q ${Pw} 0 0 ${Ph} 0 0 cm /Im0 Do Q`;
    const pdfStr = (t) => '(' + t.replace(/[\\()]/g, '\\$&').replace(/[^\x20-\x7e]/g, '') + ')';
    const enc = (t) => new TextEncoder().encode(t);
    const objs = [
      `<< /Type /Catalog /Pages 2 0 R >>`,
      `<< /Type /Pages /Kids [3 0 R] /Count 1 >>`,
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${Pw} ${Ph}] /Contents 4 0 R /Resources << /XObject << /Im0 5 0 R >> >> ` +
        `/VP [<< /Type /Viewport /BBox [0 0 ${Pw} ${Ph}] /Name ${pdfStr(S.map.name)} /Measure 6 0 R >>] >>`,
      [enc(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`)],
      [enc(`<< /Type /XObject /Subtype /Image /Width ${W} /Height ${H} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpg.length} >>\nstream\n`), jpg, enc('\nendstream')],
      `<< /Type /Measure /Subtype /GEO /Bounds [0 0 0 1 1 1 1 0] /GPTS [${gpts}] /LPTS [${lpts}] /GCS 7 0 R /PDU [/MI /SQMI /DEG] >>`,
      `<< /Type /GEOGCS /EPSG 4326 /WKT ${pdfStr(wkt)} >>`,
      `<< /Title ${pdfStr(S.map.name)} /Producer (SledNav) >>`,
    ];
    const parts = [enc('%PDF-1.7\n%\xe2\xe3\xcf\xd3\n')];
    let len = parts[0].length;
    const offs = [];
    objs.forEach((o, i) => {
      offs.push(len);
      for (const p of [enc(`${i + 1} 0 obj\n`), ...(Array.isArray(o) ? o : [enc(o)]), enc('\nendobj\n')]) { parts.push(p); len += p.length; }
    });
    const xref = `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n` + offs.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('') +
      `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R /Info ${objs.length} 0 R >>\nstartxref\n${len}\n%%EOF\n`;
    parts.push(enc(xref));
    toast('GeoPDF ready', 800);
    await offerFile(new File(parts, `${fileBase()}.pdf`, { type: 'application/pdf' }), 'GeoPDF ready',
      `<b>${esc(S.map.name)}</b> as a GeoPDF (WGS 84).`);
  } catch (e) { console.error(e); toast('Export failed: ' + (e.message || e)); }
}

// The whole map as one full-size picture, with pins, rides, lines and the truck spot drawn on it
async function exportMapPicture() {
  toast('Preparing picture…', 60000);
  try {
    const W = S.map.width, H = S.map.height, g = S.geo;
    const cv = document.createElement('canvas');
    cv.width = W; cv.height = H;
    const c = cv.getContext('2d');
    c.fillStyle = '#fff'; c.fillRect(0, 0, W, H);
    c.drawImage(S.img, 0, 0);
    if (g) {
      const k = Math.max(W, H) / 1000;                 // mark size in proportion to the picture
      const P = ([lat, lon]) => g.toPx(lat, lon);
      c.lineJoin = c.lineCap = 'round';
      for (const f of S.map.features.filter((f) => f.type !== 'pin' && f.coords.length > 1)) {
        const pts = f.coords.map(P);
        for (const [w, col] of [[5 * k, '#ffffffcc'], [3 * k, f.color]]) {
          c.beginPath(); pts.forEach(([x, y], i) => (i ? c.lineTo(x, y) : c.moveTo(x, y)));
          c.lineWidth = w; c.strokeStyle = col; c.stroke();
        }
      }
      const tag = (x, y, text) => {
        c.font = `600 ${Math.round(12 * k)}px system-ui, sans-serif`; c.textBaseline = 'middle';
        c.lineWidth = 3 * k; c.strokeStyle = '#fff'; c.strokeText(text, x, y);
        c.fillStyle = '#1d1f1c'; c.fillText(text, x, y);
      };
      for (const f of S.map.features.filter((f) => f.type === 'pin')) {
        const [x, y] = P(f.coords[0]);
        c.beginPath(); c.arc(x, y, 7 * k, 0, 7); c.fillStyle = f.color; c.fill();
        c.lineWidth = 2.5 * k; c.strokeStyle = '#fff'; c.stroke();
        tag(x + 10 * k, y, f.name);
      }
      const truck = getTruck();
      if (truck && truckImg.complete) {
        const [x, y] = P([truck.lat, truck.lon]);
        if (x >= 0 && y >= 0 && x <= W && y <= H) {
          c.beginPath(); c.arc(x, y, 16 * k, 0, 7); c.fillStyle = '#fff'; c.fill();
          c.drawImage(truckImg, x - 14 * k, y - 14 * k, 28 * k, 28 * k);
          tag(x + 19 * k, y, 'Truck');
        }
      }
    }
    const blob = await canvasBlob(cv, 'image/jpeg', 0.92);
    toast('Picture ready', 800);
    const what = g ? featureSummary(S.map.features) : '';
    await offerFile(new File([blob], `${fileBase()}.jpg`, { type: 'image/jpeg' }), 'Map picture',
      `<b>${esc(S.map.name)}</b>, ${W} × ${H} px${what ? `, with your ${what}` : ''}.`);
  } catch (e) { console.error(e); toast('Export failed: ' + (e.message || e)); }
}
const fileBase = () => S.map.name.replace(/[^\w-]+/g, '_');

function kmlPlacemarks() {
  const x = (s) => esc(s);
  const abgr = (hex) => 'ff' + hex.slice(5, 7) + hex.slice(3, 5) + hex.slice(1, 3);
  return S.map.features.map((f) => {
    const style = `<Style><IconStyle><color>${abgr(f.color)}</color></IconStyle><LineStyle><color>${abgr(f.color)}</color><width>3</width></LineStyle></Style>`;
    const coords = f.coords.map(([lat, lon]) => `${lon},${lat}`).join(' ');
    // Rides with timestamps go out as gx:Track, so they come back in as rides (and Google Earth shows the times)
    const geom = f.type === 'pin' ? `<Point><coordinates>${coords}</coordinates></Point>`
      : f.type === 'track' && f.times?.length === f.coords.length
        ? `<gx:Track>${f.times.map((t) => `<when>${t}</when>`).join('')}${f.coords.map(([lat, lon]) => `<gx:coord>${lon} ${lat} 0</gx:coord>`).join('')}</gx:Track>`
        : `<LineString><tessellate>1</tessellate><coordinates>${coords}</coordinates></LineString>`;
    return `  <Placemark><name>${x(f.name)}</name>${f.note ? `<description>${x(f.note)}</description>` : ''}${style}${geom}</Placemark>`;
  }).join('\n');
}
function exportKml() {
  const kml = `<?xml version="1.0" encoding="UTF-8"?>\n<kml xmlns="http://www.opengis.net/kml/2.2" xmlns:gx="http://www.google.com/kml/ext/2.2">\n<Document><name>${esc(S.map.name)}</name>\n${kmlPlacemarks()}\n</Document>\n</kml>\n`;
  download(`${fileBase()}.kml`, kml, 'application/vnd.google-earth.kml+xml');
}

function exportGpx() {
  const fs = S.map.features;
  const x = (s) => esc(s);
  const wpts = fs.filter((f) => f.type === 'pin').map((f) =>
    `  <wpt lat="${f.coords[0][0]}" lon="${f.coords[0][1]}"><name>${x(f.name)}</name>${f.note ? `<desc>${x(f.note)}</desc>` : ''}<time>${new Date(f.created).toISOString()}</time></wpt>`).join('\n');
  const trks = fs.filter((f) => f.type !== 'pin').map((f) =>
    `  <trk><name>${x(f.name)}</name><trkseg>\n${f.coords.map((c, i) => `    <trkpt lat="${c[0]}" lon="${c[1]}">${f.times?.[i] ? `<time>${f.times[i]}</time>` : ''}</trkpt>`).join('\n')}\n  </trkseg></trk>`).join('\n');
  const gpx = `<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="SledNav" xmlns="http://www.topografix.com/GPX/1/1">\n<metadata><name>${x(S.map.name)}</name></metadata>\n${wpts}\n${trks}\n</gpx>\n`;
  download(`${fileBase()}.gpx`, gpx, 'application/gpx+xml');
}

// ================================================================
// Truck pin (global: shows on every map)
// ================================================================
const TRUCK_KEY = 'slednav:truck';
const getTruck = () => JSON.parse(localStorage.getItem(TRUCK_KEY) || 'null');
async function truckButton() {
  const truck = getTruck();
  if (!truck) {
    if (!S.pos) return toast('Waiting for GPS fix…');
    localStorage.setItem(TRUCK_KEY, JSON.stringify({ lat: S.pos.lat, lon: S.pos.lon, t: Date.now() }));
    S.dirty = true;
    return toast('Truck spot saved here. Tap Truck again to navigate back.', 3500);
  }
  const away = S.pos ? ` · ${fmtDist(haversine([S.pos.lat, S.pos.lon], [truck.lat, truck.lon]))} away` : '';
  const r = await dialog({
    title: 'Truck',
    html: `<p><small>Saved ${new Date(truck.t).toLocaleString()}${away}</small></p>`,
    buttons: [{ label: 'Remove', value: 'del', cls: 'danger' }, { label: 'Move truck spot here', value: 'move' }, { label: 'Cancel', value: 'no' }, { label: 'Navigate back', value: 'nav', cls: 'primary' }],
  });
  if (r.button === 'nav') startNav({ name: 'Truck', lat: truck.lat, lon: truck.lon, truck: true });
  if (r.button === 'move') {
    if (!S.pos) return toast('Waiting for GPS fix…');
    localStorage.setItem(TRUCK_KEY, JSON.stringify({ lat: S.pos.lat, lon: S.pos.lon, t: Date.now() }));
    toast('Truck spot moved to your location');
  }
  if (r.button === 'del' && await confirmDlg('Remove truck spot?', 'Remove the saved truck location?', 'Remove')) {
    localStorage.removeItem(TRUCK_KEY);
    if (S.nav?.truck) stopNav();
  }
  S.dirty = true;
}

// ================================================================
// Meet-up pins: shared by text link, no server. Shown on every map.
// Link: <app url>#pin=<lat>,<lon>,<url-encoded name>  (the #fragment never reaches any server)
// ================================================================
const MEETUP_KEY = 'slednav:meetups';
const MEETUP_COLOR = '#7b2ff7';
const getMeetups = () => JSON.parse(localStorage.getItem(MEETUP_KEY) || '[]');
const setMeetups = (list) => { localStorage.setItem(MEETUP_KEY, JSON.stringify(list)); S.dirty = true; };
const isStandalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const appUrl = () => location.origin + location.pathname;
const meetupLink = (m) => `${appUrl()}#pin=${m.lat.toFixed(5)},${m.lon.toFixed(5)},${encodeURIComponent(m.name)}`;

/** Find a meet-up in a link, a pasted message, or plain "lat, lon" text. */
function parseMeetup(text) {
  if (!text) return null;
  let lat, lon, name = 'Meet-up';
  const link = text.match(/#pin=(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)(?:,([^\s]*))?/);
  if (link) {
    lat = +link[1]; lon = +link[2];
    if (link[3]) { try { name = decodeURIComponent(link[3]).trim() || name; } catch { /* keep default */ } }
  } else {
    const ll = text.match(/(-?\d{1,2}\.\d{3,})\s*,\s*(-?\d{1,3}\.\d{3,})/);
    if (!ll) return null;
    lat = +ll[1]; lon = +ll[2];
    const first = text.match(/Meet up:\s*(.+)/i);
    if (first) name = first[1].trim();
  }
  if (!(Math.abs(lat) <= 90 && Math.abs(lon) <= 180)) return null;
  return { name: name.slice(0, 60), lat, lon };
}

function addMeetup(m) {
  const list = getMeetups();
  const dup = list.find((x) => x.name === m.name && haversine([x.lat, x.lon], [m.lat, m.lon]) < 5);
  if (dup) return dup;
  const item = { id: uid(), name: m.name, lat: m.lat, lon: m.lon, t: Date.now() };
  setMeetups([item, ...list]);
  return item;
}

// ---- Automatic map switching: ride off the edge of one map and the next one that covers you opens ----
let lastSwitchCheck = 0, switching = false;
function insideFrac(m, g, lat, lon) {
  // How far inside the map the point is: 0 at an edge, 0.5 at the centre, negative when outside
  const [x, y] = g.toPx(lat, lon);
  return Math.min(x / m.width, y / m.height, 1 - x / m.width, 1 - y / m.height);
}
async function autoSwitchMap() {
  if (!S.map || !S.geo || !S.pos) return;
  if (insideFrac(S.map, S.geo, S.pos.lat, S.pos.lon) >= 0) { S.wasOnMap = true; return; } // still on this map
  if (!settings.autoSwitch || switching || S.mode !== 'view') return;
  if (!S.wasOnMap) return;   // you opened a map you're not on (just looking): leave it alone
  if (Date.now() - lastSwitchCheck < 5000) return;
  lastSwitchCheck = Date.now();
  switching = true;
  try {
    let best = null, bestF = 0;
    for (const m of await store.allMaps()) {
      if (m.id === S.map.id) continue;
      const g = buildGeo(m.geoPoints);
      if (!g) continue;
      const fr = insideFrac(m, g, S.pos.lat, S.pos.lon);
      if (fr > bestF) { best = m; bestF = fr; }                          // the map you're most inside
    }
    if (best) await switchToMap(best);
  } finally { switching = false; }
}
async function switchToMap(m) {
  const old = S.map, track = S.track, follow = S.follow;
  // Keep the same zoom in real-world terms
  const mPerPx = 1 / (S.geo.pxPerMeter(S.pos.lat, S.pos.lon) * S.view.s);
  if (track) old.features = old.features.filter((f) => f !== track);  // the ride moves with you
  await store.putMap(old);
  S.track = null;                                                     // so openMap doesn't touch it
  await openMap(m, { quiet: true });
  if (track) { S.track = track; m.features.push(track); await save(); renderFeatures(); }
  const g = S.geo;
  // Same real-world zoom, but never smaller than "whole map on screen" (maps can differ a lot in scale)
  S.view.s = Math.max(1 / (g.pxPerMeter(S.pos.lat, S.pos.lon) * mPerPx), S.view.s);
  centerOn(...g.toPx(S.pos.lat, S.pos.lon));
  S.wasOnMap = true;
  S.follow = follow; $('btnLocate').classList.toggle('on', !!follow);
  navigator.vibrate?.([30, 60, 30]);
  toast(`Switched to ${m.name}`, 3500);
}

/** Most recent imported map whose area contains the point (the open map wins if it does). */
async function findCoveringMap(lat, lon) {
  const inside = (m) => {
    const g = buildGeo(m.geoPoints);
    if (!g) return false;
    const [x, y] = g.toPx(lat, lon);
    return x >= 0 && y >= 0 && x <= m.width && y <= m.height;
  };
  if (S.map && inside(S.map)) return S.map;
  return (await store.allMaps()).sort((a, b) => b.created - a.created).find(inside) || null;
}

async function goToMeetup(m, navigate) {
  const map = BASE.on ? S.map : await findCoveringMap(m.lat, m.lon);     // the basemap covers everywhere
  if (!map) return toast('None of your maps cover this spot yet', 3500);
  if (S.map?.id !== map.id) { if (S.map) await closeMap(); await openMap(map); }
  S.follow = false; $('btnLocate').classList.remove('on');
  centerOn(...S.geo.toPx(m.lat, m.lon));
  if (navigate) startNav({ name: m.name, lat: m.lat, lon: m.lon });
}

async function shareMeetup(m) {
  const grid = toMgrs(m.lat, m.lon);
  const text = `Meet up: ${m.name}\n${m.lat.toFixed(5)}, ${m.lon.toFixed(5)}${grid ? ` (grid ${grid})` : ''}\nOpen in SledNav: ${meetupLink(m)}`;
  if (navigator.share) {
    try { await navigator.share({ title: `Meet up: ${m.name}`, text }); return; }
    catch (e) { if (e.name === 'AbortError') return; }
  }
  const r = await dialog({
    title: 'Share meet-up',
    html: `<p><small>Send this to your group. When they tap the link it opens in SledNav.</small></p><p style="white-space:pre-wrap;user-select:all">${esc(text)}</p>`,
    buttons: [{ label: 'Close', value: 'no' }, { label: 'Copy', value: 'copy' }, { label: 'Text it', value: 'sms', cls: 'primary' }],
  });
  if (r.button === 'copy') { try { await navigator.clipboard.writeText(text); toast('Copied'); } catch { toast('Copy failed'); } }
  if (r.button === 'sms') location.href = `sms:${isIOS ? '&' : '?'}body=${encodeURIComponent(text)}`;
}

/** Meet-up menu: share my spot / the crosshair spot, or add one a friend sent. */
async function meetupMenu() {
  const hasMap = !!S.geo;
  const btns = [{ label: 'Cancel', value: 'no' }, { label: 'Paste from a friend', value: 'paste' }];
  if (hasMap) btns.push({ label: 'Crosshair spot', value: 'center' });
  if (S.pos) btns.push({ label: 'My location', value: 'gps', cls: 'primary' });
  const r = await dialog({
    title: '👥 Meet-up',
    html: '<p><small>Share a spot with your group by text, or add one someone sent you. Shared spots show on every map.</small></p>',
    fields: [{ name: 'name', label: 'Name for the spot you share', value: 'Meet here' }],
    buttons: btns,
  });
  if (r.button === 'paste') return pasteMeetup();
  if (r.button !== 'gps' && r.button !== 'center') return;
  const [lat, lon] = r.button === 'gps' ? [S.pos.lat, S.pos.lon] : S.geo.toLL(...center());
  const m = addMeetup({ name: r.values.name.trim() || 'Meet here', lat, lon });
  shareMeetup(m);
}

async function pasteMeetup() {
  let clip = '';
  try { clip = (await navigator.clipboard.readText()) || ''; } catch { /* permission denied or unsupported */ }
  const r = await dialog({
    title: 'Add a meet-up',
    html: '<p><small>Paste the message or link a friend sent you.</small></p>',
    fields: [{ name: 'text', label: 'Message or link', type: 'textarea', value: parseMeetup(clip) ? clip : '' }],
    buttons: [{ label: 'Cancel', value: 'no' }, { label: 'Add', value: 'ok', cls: 'primary' }],
  });
  if (r.button !== 'ok') return;
  const m = parseMeetup(r.values.text);
  if (!m) return toast('No meet-up spot found in that text', 3500);
  receiveMeetup(m);
}

async function receiveMeetup(m) {
  const item = addMeetup(m);
  const map = await findCoveringMap(item.lat, item.lon);
  const away = S.pos ? ` · ${fmtDist(haversine([S.pos.lat, S.pos.lon], [item.lat, item.lon]))} away` : '';
  const safariNote = isIOS && !isStandalone()
    ? '<p><small>This opened in Safari. If SledNav is on your Home Screen, tap <b>Copy</b>, open SledNav, then More → Meet-up → Paste from a friend.</small></p>' : '';
  const btns = [{ label: 'Close', value: 'no' }];
  if (isIOS && !isStandalone()) btns.push({ label: 'Copy', value: 'copy' });
  if (map) btns.push({ label: 'Show on map', value: 'show' }, { label: 'Navigate', value: 'nav', cls: 'primary' });
  const r = await dialog({
    title: '👥 Meet-up pin received',
    html: `<p style="font-size:1.1rem"><b>${esc(item.name)}</b><br><small>${fmtLL(item.lat, item.lon)}${away}</small></p>
      <p>${map ? `It's on your map <b>${esc(map.name)}</b>.` : 'None of your maps cover this spot yet. It\'s saved and will show on any map you import that covers it.'}</p>${safariNote}`,
    buttons: btns,
  });
  if (r.button === 'copy') { try { await navigator.clipboard.writeText(meetupLink(item)); toast('Copied. Paste it in SledNav.'); } catch { toast('Copy failed'); } }
  if (r.button === 'show' || r.button === 'nav') goToMeetup(item, r.button === 'nav');
  renderFeatures();
}

async function meetupDialog(m) {
  const away = S.pos ? ` · ${fmtDist(haversine([S.pos.lat, S.pos.lon], [m.lat, m.lon]))} away` : '';
  const r = await dialog({
    title: `👥 ${m.name}`,
    html: `<p><small>Meet-up · ${fmtLL(m.lat, m.lon)}${away}<br>Added ${new Date(m.t).toLocaleString()}</small></p>`,
    buttons: [{ label: 'Remove', value: 'del', cls: 'danger' }, { label: 'Share', value: 'share' }, { label: 'Close', value: 'no' }, { label: 'Navigate', value: 'nav', cls: 'primary' }],
  });
  if (r.button === 'nav') { $('drawer').classList.remove('open'); goToMeetup(m, true); }
  if (r.button === 'share') shareMeetup(m);
  if (r.button === 'del') {
    setMeetups(getMeetups().filter((x) => x.id !== m.id));
    if (S.nav && S.nav.lat === m.lat && S.nav.lon === m.lon) stopNav();
    renderFeatures();
  }
}

/** Opened from a shared link? */
function checkIncomingLink() {
  const m = location.hash.startsWith('#pin=') ? parseMeetup(location.hash) : null;
  if (!m) return;
  history.replaceState(null, '', appUrl()); // so a reload doesn't add it again
  receiveMeetup(m);
}

// ================================================================
// Navigate to a point
// ================================================================
let compassOn = false, navThrottle = 0;
async function enableCompass() {
  if (compassOn) return;
  try {
    if (typeof DeviceOrientationEvent !== 'undefined' && DeviceOrientationEvent.requestPermission) {
      if ((await DeviceOrientationEvent.requestPermission()) !== 'granted') return;
    }
  } catch { return; }
  const handler = (e) => {
    const h = e.webkitCompassHeading ?? (e.absolute && e.alpha != null ? (360 - e.alpha) % 360 : null);
    if (h == null) return;
    if (S.compass == null || Math.abs(((h - S.compass + 540) % 360) - 180) > 2) S.dirty = true; // redraw the sled when you turn
    S.compass = h;
    const now = Date.now();
    if (now - navThrottle > 200) { navThrottle = now; updateNav(); if (S.map) $('dHead').textContent = cardinal(myHeading()); }
  };
  window.addEventListener('deviceorientationabsolute', handler);
  window.addEventListener('deviceorientation', handler);
  compassOn = true;
}
function startNav(target) {
  S.nav = target;
  enableCompass(); // must run from a tap so iOS can ask for compass permission
  updateNav(); S.dirty = true;
}
function stopNav() { S.nav = null; updateNav(); S.dirty = true; }
function updateNav() {
  const panel = $('navPanel');
  panel.classList.toggle('hidden', !S.nav);
  if (!S.nav) return;
  $('navName').textContent = S.nav.name;
  if (!S.pos) { $('navDist').textContent = '…'; $('navBearing').textContent = 'Waiting for GPS'; return; }
  const here = [S.pos.lat, S.pos.lon], there = [S.nav.lat, S.nav.lon];
  const d = haversine(here, there), b = bearing(here, there);
  if (d < 25) { toast(`Arrived at ${S.nav.name}`, 4000); return stopNav(); }
  // Point the arrow relative to where you're facing: travel direction when moving, else the compass
  const facing = (S.speed ?? 0) > 2 && S.course != null ? S.course : S.compass;
  const rel = facing != null ? b - facing : b;
  $('navArrow').style.transform = `rotate(${rel - 90}deg)`;
  $('navDist').textContent = fmtDist(d);
  $('navBearing').textContent = `${cardinal(b)} ${Math.round(b)}°` + (facing == null ? ' · arrow is north-up' : '');
}

// ================================================================
// Fuel range estimate
// ================================================================
const FUEL_KEY = 'slednav:fuelUsed';
const fuelUsed = () => +localStorage.getItem(FUEL_KEY) || 0;
const addFuelUsed = (m) => settings.fuelRange && localStorage.setItem(FUEL_KEY, fuelUsed() + m);
function checkFuel() {
  const el = $('fuel');
  el.classList.toggle('hidden', !settings.fuelRange);
  if (!settings.fuelRange) return;
  const left = Math.max(0, settings.fuelRange - fuelUsed());
  const pct = (left / settings.fuelRange) * 100;
  $('fuelFill').style.width = pct + '%';
  // Distance home: truck if saved, else ride start. Trails wind, so allow 30% extra plus a 15% reserve.
  const truck = getTruck();
  const home = truck ? [truck.lat, truck.lon] : S.track?.coords[0];
  const back = home && S.pos ? haversine([S.pos.lat, S.pos.lon], home) * 1.3 : null;
  const low = back != null ? left < back + settings.fuelRange * 0.15 : pct < 25;
  $('fuelText').textContent = `⛽ ~${fmtDist(left)} left` + (back != null ? ` · ${truck ? 'truck' : 'start'} ~${fmtDist(back)}` : '');
  el.classList.toggle('low', low);
  if (low) showBanner(`⛽ Fuel: turn back soon. About ${fmtDist(left)} left` + (back != null ? `, ${fmtDist(back)} to get back.` : '.'), true);
  if (low && !S.fuelLow) navigator.vibrate?.([300, 150, 300]);
  if (!low && S.fuelLow) showBanner(null);
  S.fuelLow = low;
}
async function fuelButton() {
  if (await confirmDlg('Filled up?', 'Reset the fuel estimate to a full tank?', 'Full tank')) {
    localStorage.setItem(FUEL_KEY, 0); checkFuel(); toast('⛽ Fuel reset to full');
  }
}
function showBanner(text, alert = false) {
  const b = $('banner');
  b.classList.toggle('hidden', !text);
  b.classList.toggle('alert', alert);
  if (text) b.textContent = text;
}

// ================================================================
// Ride dashboard
// ================================================================
function updateDash() {
  $('dSpeed').textContent = S.pos ? fmtSpeed(S.speed) : '–';
  $('dSpeedU').textContent = speedUnit();
  const st = S.track?.stats;
  $('dDist').textContent = st ? fmtDist(st.dist) : '–';
  $('dTime').textContent = st ? fmtDuration((Date.now() - st.start) / 1000) : '–';
  // Travel direction when moving, else the way the phone faces (compass), else the last direction travelled
  const h = (S.speed ?? 0) > 2 && S.course != null ? S.course : (S.compass ?? S.course);
  $('dHead').textContent = h != null ? cardinal(h) : '–';
  $('dElev').textContent = fmtElev(S.pos?.alt);
  checkFuel();
}

// ================================================================
// Emergency screen
// ================================================================
let sosTimer = null;
function sosMessage() {
  const p = S.pos;
  if (!p) return null;
  const ll = `${p.lat.toFixed(5)}, ${p.lon.toFixed(5)}`;
  return `EMERGENCY - SledNav location: ${ll} (±${Math.round(p.acc)} m). Grid ${toMgrs(p.lat, p.lon) || 'n/a'}. Map: https://maps.google.com/?q=${p.lat.toFixed(5)},${p.lon.toFixed(5)}`;
}
function renderSos() {
  const p = S.pos;
  $('sosWait').classList.toggle('hidden', !!p);
  $('sosData').classList.toggle('hidden', !p);
  const text = $('sosText');
  if (settings.contactPhone) {
    text.textContent = `💬 Text location to ${settings.contactName || settings.contactPhone}`;
    const msg = sosMessage();
    text.href = msg ? `sms:${settings.contactPhone.replace(/[^\d+]/g, '')}${isIOS ? '&' : '?'}body=${encodeURIComponent(msg)}` : '#';
  } else {
    text.textContent = '💬 Set an emergency contact';
    text.href = '#';
  }
  if (!p) return;
  $('sosDD').textContent = `${p.lat.toFixed(5)}, ${p.lon.toFixed(5)}`;
  $('sosDMS').textContent = fmtDms(p.lat, p.lon);
  $('sosGrid').textContent = toMgrs(p.lat, p.lon) || 'n/a';
  const age = S.lastFix ? Math.max(0, Math.round((Date.now() - S.lastFix.t) / 1000)) : 0;
  $('sosMeta').textContent = `Accuracy ±${fmtDist(p.acc)}` + (p.alt != null ? ` · Elevation ${fmtElev(p.alt)}` : '') + ` · Fix ${age}s ago`;
  const truck = getTruck();
  $('sosTruck').textContent = truck
    ? `Truck: ${fmtDist(haversine([p.lat, p.lon], [truck.lat, truck.lon]))} ${cardinal(bearing([p.lat, p.lon], [truck.lat, truck.lon]))} of you`
    : '';
}
function openSos() {
  S.sosOpen = true;
  $('sos').classList.remove('hidden');
  startGps();
  renderSos();
  sosTimer = setInterval(renderSos, 1000);
}
function closeSos() {
  S.sosOpen = false;
  $('sos').classList.add('hidden');
  clearInterval(sosTimer);
  if (!S.map) stopGps();
}

// ================================================================
// Touch lock (glove / pocket protection)
// ================================================================
function lockScreen() {
  $('lock').classList.remove('hidden');
  document.body.classList.add('locked');
  $('drawer').classList.remove('open');
  if (S.pos && S.geo) { S.follow = true; $('btnLocate').classList.add('on'); centerOn(...S.geo.toPx(S.pos.lat, S.pos.lon)); }
}
function wireUnlock() {
  const btn = $('unlock'), fill = $('unlockFill');
  let timer = null;
  const cancel = () => { clearTimeout(timer); fill.style.transition = 'none'; fill.style.width = '0'; };
  btn.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    fill.style.transition = 'width 1s linear'; fill.style.width = '100%';
    timer = setTimeout(() => { cancel(); $('lock').classList.add('hidden'); document.body.classList.remove('locked'); toast('Unlocked'); }, 1000);
  });
  ['pointerup', 'pointerleave', 'pointercancel'].forEach((ev) => btn.addEventListener(ev, cancel));
  btn.addEventListener('contextmenu', (e) => e.preventDefault());
}

// ================================================================
// Settings & themes
// ================================================================
function applyTheme() {
  // Swap only the theme class: the body also carries state such as on-basemap
  document.body.classList.remove(...[...document.body.classList].filter((c) => c.startsWith('theme-')));
  document.body.classList.add(`theme-${settings.theme}`);
  document.querySelector('meta[name=theme-color]').content = settings.theme === 'day' ? '#14213d' : '#000000';
  S.dirty = true;
}
async function openSettings() {
  const u = isMetric() ? 'km' : 'mi';
  const range = settings.fuelRange ? Math.round(settings.fuelRange / (isMetric() ? 1000 : 1609.344)) : '';
  const seg = (name, opts, cur) => `<div class="seg">${opts.map(([v, l]) => `<label><input type="radio" name="${name}" value="${v}" ${v === cur ? 'checked' : ''}><span>${l}</span></label>`).join('')}</div>`;
  const r = await dialog({
    title: 'Settings',
    html: `<label>Display</label>${seg('theme', [['day', '☀︎ Day'], ['sun', '◐ Bright sun'], ['night', '☾ Night']], settings.theme)}
      <label>Switch maps automatically when you ride off the edge</label>${seg('autoswitch', [['on', 'On'], ['off', 'Off']], settings.autoSwitch ? 'on' : 'off')}
      <label>Outline my trail maps on the basemap</label>${seg('outlines', [['on', 'On'], ['off', 'Off']], settings.baseOutlines ? 'on' : 'off')}
      <label>My location marker</label>${seg('marker', [['sled', 'Snowmobile'], ['dot', 'Blue dot']], settings.marker)}
      <label>Units</label>${seg('units', [['imperial', 'mi · mph · ft'], ['metric', 'km · km/h · m']], settings.units)}`,
    fields: [
      { name: 'fuel', label: `Full-tank range (${u}). Leave empty to turn off fuel tracking.`, type: 'number', value: range },
      { name: 'cname', label: 'Emergency contact name', value: settings.contactName },
      { name: 'cphone', label: 'Emergency contact phone (gets your location by text)', type: 'tel', value: settings.contactPhone },
    ],
    buttons: [{ label: 'Cancel', value: 'no' }, { label: 'Save', value: 'ok', cls: 'primary' }],
  });
  if (r.button !== 'ok') return;
  const v = r.values;
  settings.theme = v.theme || settings.theme;
  settings.units = v.units || settings.units;
  settings.marker = v.marker || settings.marker;
  if (v.autoswitch) settings.autoSwitch = v.autoswitch === 'on';
  if (v.outlines) settings.baseOutlines = v.outlines === 'on';
  const newRange = parseFloat(v.fuel) > 0 ? parseFloat(v.fuel) * (settings.units === 'metric' ? 1000 : 1609.344) : 0;
  if (newRange && !settings.fuelRange) localStorage.setItem(FUEL_KEY, 0); // turning it on = assume a full tank
  settings.fuelRange = newRange;
  settings.contactName = v.cname.trim();
  settings.contactPhone = v.cphone.trim();
  saveSettings();
  applyTheme(); updateDash(); updateNav(); S.dirty = true;
  if (BASE.on) store.allMaps().then(baseDrawMaps);
  if (S.sosOpen) renderSos();
  toast('Settings saved');
}

// ================================================================
// "More" menu
// ================================================================
async function moreMenu() {
  const items = [
    ['measure', '📏', 'Measure'], ['backup', '💾', 'Backup'], ['lock', '🔒', 'Lock touch'], ['fit', '⤢', 'Whole map'],
    ['import', '⬆', 'Import trails'], ['export', '⬇', 'Export'],
    ['calibrate', '🎯', 'Calibrate'], ['settings', '⚙', 'Settings'],
  ].filter(([v]) => !(BASE.on && (v === 'fit' || v === 'calibrate')));
  const r = await dialog({
    title: 'More',
    html: `<div class="menu">${items.map(([v, i, l]) => `<button value="${v}"><span>${i}</span>${l}</button>`).join('')}</div>`,
    buttons: [{ label: 'Close', value: 'no' }],
  });
  switch (r.button) {
    case 'measure': setMode('measure'); break;
    case 'backup': backupMenu(); break;
    case 'lock': lockScreen(); break;
    case 'fit': S.follow = false; $('btnLocate').classList.remove('on'); fitView(); break;
    case 'import': renderFeatures(); $('drawer').classList.add('open'); break;
    case 'export': exportFeatures(); break;
    case 'settings': openSettings(); break;
    case 'calibrate': calibrateButton(); break;
  }
}
async function calibrateButton() {
  if (S.mode === 'calibrate') return setMode('view');
  if (S.geo) {
    const ok = await confirmDlg('Recalibrate map?', S.map.geoSource === 'manual'
      ? 'Replace the existing calibration with new control points?'
      : 'This map already has a georeference from the file. Replace it with your own control points?', 'Recalibrate');
    if (!ok) return;
  }
  setMode('calibrate');
}

// ================================================================
// Backup & restore: one .zip with every map image, map data (pins, rides,
// calibration), settings, Truck spot, meet-ups and the fuel count.
// ================================================================
const BACKUP_KEY = 'slednav:lastBackup';
const BACKUP_LOCAL_KEYS = [SETTINGS_KEY, TRUCK_KEY, MEETUP_KEY, FUEL_KEY];
const BACKUP_VERSION = 1;

// Ask the browser not to clear SledNav's maps when space runs low (iPhone, Chrome, Edge). No prompt is shown.
const STORAGE = { persisted: false };
async function keepStorage() {
  try {
    if (!navigator.storage?.persist) return;
    STORAGE.persisted = (await navigator.storage.persisted()) || (await navigator.storage.persist());
  } catch { /* not supported */ }
}
function renderBackupStatus(mapCount) {
  const last = +localStorage.getItem(BACKUP_KEY) || 0;
  const days = last ? Math.floor((Date.now() - last) / 86400000) : null;
  const when = last == null || !last ? 'never' : days === 0 ? 'today' : days === 1 ? 'yesterday' : `${days} days ago`;
  const changed = +localStorage.getItem(CHANGED_KEY) || 0;
  const unsaved = mapCount > 0 && changed > last;
  const stale = mapCount > 0 && (!last || days >= 14 || unsaved);
  const why = !last ? 'Maps, pins and rides live only on this phone until you back them up.'
    : unsaved ? 'You\'ve added or changed maps, pins or rides since then. Back up so you don\'t lose them.'
    : 'It\'s been a while. Back up so a lost or reset phone doesn\'t cost you your maps.';
  const row = $('backupRow');
  row.classList.toggle('stale', stale);
  // Always below the maps, so the maps come first
  $('mapList').after(row);
  row.innerHTML = `<span>💾 Last backup: <b>${when}</b>${stale ? `<br><small>${why}</small>` : ''}${
    STORAGE.persisted ? '<br><small>🔒 Storage protected on this device</small>' : ''}</span>
    <button id="bkSave" class="primary">Back up</button><button id="bkLoad">Restore</button>`;
  $('bkSave').onclick = backupFlow;
  $('bkLoad').onclick = () => $('restoreInput').click();
}

async function backupMenu() {
  const last = +localStorage.getItem(BACKUP_KEY) || 0;
  const r = await dialog({
    title: '💾 Backup',
    html: `<p>Save all your maps, pins, rides, settings, Truck spot and meet-ups to one file. Restore it on this or another phone.</p>
      <p><small>Last backup: ${last ? new Date(last).toLocaleString() : 'never'}</small></p>`,
    buttons: [{ label: 'Close', value: 'no' }, { label: 'Restore', value: 'load' }, { label: 'Back up now', value: 'save', cls: 'primary' }],
  });
  if (r.button === 'save') backupFlow();
  if (r.button === 'load') $('restoreInput').click(); // still inside the tap, so the file picker may open
}

async function createBackup() {
  const { zipSync, strToU8 } = await import(FFLATE_URL);
  const files = {};
  const maps = [];
  for (const m of await store.allMaps()) {
    if (isBase(m)) { if (m.features?.length) maps.push({ ...m, image: null }); continue; }  // basemap: pins and rides only
    const blob = await store.getImage(m.id);
    if (!blob) continue;
    const type = blob.type || 'image/jpeg';
    const path = `images/${m.id}.${type === 'image/png' ? 'png' : type === 'image/webp' ? 'webp' : 'jpg'}`;
    files[path] = [new Uint8Array(await blob.arrayBuffer()), { level: 0 }]; // images are already compressed
    maps.push({ ...m, image: path, imageType: type });
  }
  const local = {};
  for (const k of BACKUP_LOCAL_KEYS) { const v = localStorage.getItem(k); if (v != null) local[k] = v; }
  const manifest = { app: 'SledNav', version: BACKUP_VERSION, created: new Date().toISOString(), maps, local };
  files['backup.json'] = strToU8(JSON.stringify(manifest));
  const d = new Date(); // local date, not UTC
  const name = `SledNav-backup-${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}.zip`;
  return {
    file: new File([zipSync(files)], name, { type: 'application/zip' }),
    maps: maps.filter((m) => !isBase(m)).length,
    items: maps.reduce((s, m) => s + (m.features?.length || 0), 0),
  };
}

async function backupFlow() {
  toast('Preparing backup…', 60000);
  let b;
  try { b = await createBackup(); } catch (e) { console.error(e); return toast('Backup failed: ' + (e.message || e)); }
  toast('Backup ready', 800);
  const mb = (b.file.size / 1048576).toFixed(1);
  const useShare = isIOS && navigator.canShare?.({ files: [b.file] });
  // A second tap ("Save") is needed: the share sheet only opens straight from a tap.
  const r = await dialog({
    title: 'Backup ready',
    html: `<p><b>${b.maps}</b> map${b.maps === 1 ? '' : 's'}, <b>${b.items}</b> pins and rides, plus settings, Truck spot and meet-ups. <b>${mb} MB</b>.</p>
      <p><small>${useShare
        ? 'Tap Save, then choose <b>Save to Files</b> (iCloud Drive keeps it safe if the phone is lost), or AirDrop or email it to yourself.'
        : 'Keep it somewhere off this device, such as iCloud Drive, Google Drive, a computer or email.'}</small></p>`,
    buttons: [{ label: 'Cancel', value: 'no' }, { label: 'Save', value: 'save', cls: 'primary' }],
  });
  if (r.button !== 'save') return;
  if (useShare) {
    try { await navigator.share({ files: [b.file], title: 'SledNav backup' }); }
    catch (e) { if (e.name === 'AbortError') return; downloadBlob(b.file, b.file.name); }
  } else downloadBlob(b.file, b.file.name);
  localStorage.setItem(BACKUP_KEY, Date.now());
  if (!S.map) renderLibrary();
  toast('Backup saved');
}

async function restoreFile(file) {
  let man, files;
  try {
    const { unzipSync, strFromU8 } = await import(FFLATE_URL);
    files = unzipSync(new Uint8Array(await file.arrayBuffer()));
    man = JSON.parse(strFromU8(files['backup.json'] || new Uint8Array()));
    if (man.app !== 'SledNav' || !Array.isArray(man.maps)) throw new Error('not a SledNav backup');
    if (man.version > BACKUP_VERSION) throw new Error('made by a newer SledNav. Update the app first');
  } catch (e) {
    return toast(`Can't restore: ${/SledNav|newer/.test(e.message) ? e.message : 'this isn\'t a SledNav backup file'}`, 4000);
  }
  const current = await store.allMaps();
  const have = new Set(current.map((m) => m.id));
  const fresh = man.maps.filter((m) => !have.has(m.id)).length;
  const items = man.maps.reduce((s, m) => s + (m.features?.length || 0), 0);
  const r = await dialog({
    title: 'Restore backup',
    html: `<p>Backup from <b>${esc(new Date(man.created).toLocaleString())}</b>: ${man.maps.length} map${man.maps.length === 1 ? '' : 's'}, ${items} pins and rides.</p>
      <p><small><b>Merge</b> adds the ${fresh} map${fresh === 1 ? '' : 's'} you don't have and any missing meet-ups, and keeps everything already on this phone.<br>
      <b>Replace all</b> deletes this phone's ${current.length} map${current.length === 1 ? '' : 's'} and settings and restores the backup exactly.</small></p>`,
    buttons: [{ label: 'Cancel', value: 'no' }, { label: 'Replace all', value: 'replace', cls: 'danger' }, { label: 'Merge', value: 'merge', cls: 'primary' }],
  });
  if (r.button === 'replace') {
    if (current.length && !(await confirmDlg('Replace everything?', `This deletes the ${current.length} map${current.length === 1 ? '' : 's'} on this phone, with their pins and rides, and can't be undone.`, 'Replace all'))) return;
  } else if (r.button !== 'merge') return;
  toast('Restoring…', 60000);
  try {
    const res = await applyRestore(man, files, r.button === 'replace');
    toast(`Restored ${res.added} map${res.added === 1 ? '' : 's'}` + (res.skipped ? ` (${res.skipped} already here)` : ''), 3500);
  } catch (e) {
    console.error(e);
    toast('Restore failed: ' + (e.message || e), 4000);
  }
  applyTheme();
  if (S.map) await closeMap(); else renderLibrary();
}

async function applyRestore(man, files, replace) {
  if (replace) for (const m of await store.allMaps()) await store.deleteMap(m.id);
  const have = new Set((await store.allMaps()).map((m) => m.id));
  let added = 0, skipped = 0;
  for (const m of man.maps) {
    if (isBase(m)) {                                  // basemap pins and rides: add the ones this phone doesn't have
      const cur = (await store.allMaps()).find(isBase);
      const feats = Array.isArray(m.features) ? m.features : [];
      if (cur) { const ids = new Set(cur.features.map((f) => f.id)); cur.features.push(...feats.filter((f) => !ids.has(f.id))); await store.putMap(cur); }
      else { const { image, imageType, ...meta } = m; await store.putMap({ ...meta, width: WORLD, height: WORLD, features: feats }); }
      continue;
    }
    const bytes = files[m.image];
    if (typeof m.id !== 'string' || !bytes || !(m.width > 0 && m.height > 0)) { skipped++; continue; }
    if (have.has(m.id)) { skipped++; continue; }
    const { image, imageType, ...meta } = m;
    await store.putImage(m.id, new Blob([bytes], { type: /^image\/(png|jpeg|webp)$/.test(imageType) ? imageType : 'image/jpeg' }));
    await store.putMap({ ...meta, features: Array.isArray(meta.features) ? meta.features : [] });
    added++;
  }
  const local = man.local && typeof man.local === 'object' ? man.local : {};
  const val = (k) => (typeof local[k] === 'string' ? local[k] : null);
  if (replace) {
    for (const k of BACKUP_LOCAL_KEYS) {
      if (val(k) != null) localStorage.setItem(k, val(k)); else localStorage.removeItem(k);
    }
  } else {
    // Merge: keep this phone's settings / Truck spot / fuel; fill them in only if missing. Union the meet-ups.
    for (const k of [SETTINGS_KEY, TRUCK_KEY, FUEL_KEY]) if (localStorage.getItem(k) == null && val(k) != null) localStorage.setItem(k, val(k));
    try {
      const incoming = JSON.parse(val(MEETUP_KEY) || '[]');
      if (Array.isArray(incoming)) {
        const mine = getMeetups();
        const ids = new Set(mine.map((x) => x.id));
        setMeetups([...mine, ...incoming.filter((x) => x && !ids.has(x.id) && Math.abs(x.lat) <= 90 && Math.abs(x.lon) <= 180)]);
      }
    } catch { /* ignore bad meet-up data */ }
  }
  // Reload settings into the live object
  try { Object.assign(settings, JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}')); } catch { /* keep current */ }
  return { added, skipped };
}

// Low battery warnings (where the browser exposes battery level; iPhone Safari does not)
async function watchBattery() {
  const b = await navigator.getBattery?.().catch(() => null);
  if (!b) return;
  let warned = 1;
  const check = () => {
    if (b.charging) { warned = 1; return; }
    for (const lvl of [0.2, 0.1]) {
      if (b.level <= lvl && warned > lvl) { warned = lvl; toast(`🔋 Battery ${Math.round(b.level * 100)}%. Cold drains it fast; keep the phone warm.`, 5000); }
    }
  };
  b.addEventListener('levelchange', check); b.addEventListener('chargingchange', check); check();
}

// ================================================================
// Wiring
// ================================================================
function wire() {
  // iOS greys out files whose type it can't map from `accept` (.kmz, .gpx, .kml…), so let it show everything.
  if (isIOS) { $('fileInput').removeAttribute('accept'); $('featInput').removeAttribute('accept'); $('restoreInput').removeAttribute('accept'); }
  $('restoreInput').onchange = (e) => { const f = e.target.files[0]; e.target.value = ''; if (f) restoreFile(f); };
  $('fileInput').onchange = (e) => { const f = e.target.files[0]; e.target.value = ''; if (f) handleImport(f); };
  $('btnSettings').onclick = openSettings;
  $('btnMeetLib').onclick = meetupMenu;
  window.addEventListener('hashchange', checkIncomingLink);
  $('btnSosLib').onclick = openSos;
  $('btnSos').onclick = openSos;
  $('lockSos').onclick = openSos;
  $('sosClose').onclick = closeSos;
  $('sosCopy').onclick = async () => {
    const msg = sosMessage();
    if (!msg) return toast('No GPS fix yet');
    try { await navigator.clipboard.writeText(msg); toast('Copied. Paste it into a message.'); } catch { toast('Copy failed'); }
  };
  $('sosText').onclick = (e) => {
    if (!settings.contactPhone) { e.preventDefault(); openSettings(); }
    else if (!S.pos) { e.preventDefault(); toast('No GPS fix yet'); }
  };
  $('btnTruck').onclick = truckButton;
  $('btnTruck').querySelector('span').innerHTML = truckSvg('currentColor', 'var(--bar)');
  $('btnMore').onclick = moreMenu;
  $('btnLock').onclick = lockScreen;
  $('navStop').onclick = stopNav;
  $('fuel').onclick = fuelButton;
  wireUnlock();
  setInterval(() => { if (S.map && S.track) updateDash(); }, 1000);

  $('btnBack').onclick = closeMap;
  $('btnFeatures').onclick = () => { renderFeatures(); $('drawer').classList.add('open'); };
  $('drawerClose').onclick = () => $('drawer').classList.remove('open');
  $('btnLocate').onclick = () => {
    enableCompass(); // from a tap, so iPhone can ask; lets the sled point the way you face when stopped
    if (!S.pos) {
      S.gpsRetry = S.gpsErr === 1 || S.gpsErr === 2; // if it fails again, explain how to fix it
      startGps();
      return toast('Waiting for your location…');
    }
    if (!S.geo) return toast('This map isn\'t calibrated yet, so it can\'t show your location. Tap More → Calibrate.', 5000);
    S.follow = true; $('btnLocate').classList.add('on');
    centerOn(...S.geo.toPx(S.pos.lat, S.pos.lon));
  };
  const zoomCenter = (f) => { const r = canvas.getBoundingClientRect(); zoomAt(f, r.width / 2, r.height / 2); };
  $('btnZoomIn').onclick = () => zoomCenter(1.6);
  $('btnZoomOut').onclick = () => zoomCenter(1 / 1.6);

  $('btnPin').onclick = addPin;
  $('btnTrack').onclick = () => { enableCompass(); toggleTrack(); };
  // Tapping the heading turns on the compass (iPhone asks once), so it shows which way you face when stopped
  $('dHead').parentElement.onclick = () => enableCompass();
  // Phones that don't need to ask permission get the compass straight away
  if (typeof DeviceOrientationEvent !== 'undefined' && !DeviceOrientationEvent.requestPermission) enableCompass();
  $('btnMeet').onclick = meetupMenu;
  $('btnBasemap').onclick = openBasemap;
  $('featInput').onchange = (e) => { const f = e.target.files[0]; e.target.value = ''; if (f) importFeatures(f); };

  $('mUndo').onclick = () => { S.measure.pop(); updateMeasure(); S.dirty = true; };
  $('mClear').onclick = () => { S.measure = []; updateMeasure(); S.dirty = true; };
  $('mDone').onclick = () => setMode('view');
  $('mSave').onclick = async () => {
    S.map.features.push({ id: uid(), type: 'line', name: `Line ${fmtDist(pathLength(S.measure))}`, color: COLORS[4], coords: [...S.measure], created: Date.now() });
    await save(); toast('Line saved'); setMode('view');
  };

  $('calUndo').onclick = () => { if (S.calPend) S.calPend = null; else S.calPoints.pop(); updateCal(); refMarkers(); S.dirty = true; };
  $('calType').onclick = () => addCalPoint();
  $('calText').onclick = (e) => {
    const b = e.target.closest('[data-rm]');
    if (!b) return;
    S.calPoints.splice(+b.dataset.rm, 1);
    updateCal(); refMarkers(); S.dirty = true;
  };
  $('calCancel').onclick = () => setMode('view');
  $('calDone').onclick = async () => {
    S.map.geoPoints = S.calPoints.map((p) => ({ ...p }));
    S.map.geoSource = 'manual';
    S.geo = buildGeo(S.map.geoPoints);
    await save(); setMode('view'); toast('Map calibrated ✓');
  };

  window.addEventListener('resize', () => S.map && resize());
  // The map area also changes size without the window changing (calibrate split screen, the calibrate
  // panel growing as points are added, dashboard showing). Re-measure every time, or taps land off target.
  if ('ResizeObserver' in window) new ResizeObserver(() => { if (S.map) resize(); }).observe(canvas);
  document.addEventListener('visibilitychange', async () => {
    if (document.visibilityState === 'visible' && S.track && !wakeLock) {
      try { wakeLock = await navigator.wakeLock?.request('screen'); } catch { /* ignore */ }
    }
  });
}

// ================================================================
// Boot
// ================================================================
(async () => {
  await store.open();
  applyTheme();
  wire();
  watchBattery();
  await renderLibrary();
  requestAnimationFrame(draw);
  checkIncomingLink();
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
  keepStorage().then(() => { if (!S.map) renderLibrary(); });
})();
