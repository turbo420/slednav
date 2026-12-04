# FieldMap

An offline map app for the field. Import a georeferenced PDF (or any map image), and FieldMap shows
where you are on it using your device's GPS, with no cell signal needed.

## Features

- **Map library**: import PDFs or images (JPG/PNG/WebP). Maps are stored on the device in IndexedDB.
- **Automatic georeferencing** of GeoPDFs that use the ISO 32000 `/VP` → `/Measure /GEO` (`GPTS`/`LPTS`)
  structure, which is what ArcGIS, QGIS, USGS/USFS and most GIS exporters write.
- **GeoTIFF maps** (`.tif`/`.tiff`): geographic (lat/lon), Web Mercator and UTM (WGS84, NAD83, NAD27)
  work offline. Other EPSG projections are looked up once from epsg.io, then remembered. Overviews
  are used when present. Single-band data such as elevation is shown as a grayscale stretch.
- **KMZ map overlays**: a `GroundOverlay` with a `LatLonBox` (including rotation) or `gx:LatLonQuad`
  becomes a map. KMZs split into many tiles (e.g. Garmin Custom Maps) are stitched into one image.
  Any placemarks in the KMZ are imported too.
- **Import KML / KMZ / GPX pins and lines** onto an open map (Pins & tracks → Import): points,
  lines, polygons, `gx:Track`, and GPX waypoints, tracks and routes, keeping KML style colors.
- **Manual calibration** for any other map: tap 3 or more known points and type their lat/lon, or use your
  current GPS position. The app shows the fit error.
- **Live GPS**: blue dot, accuracy circle, heading cone, follow mode, and an "off this map" warning.
- **Pins** with name, note and color, placed at your location or at the crosshair.
- **Track recording** with a screen wake lock. Points are filtered by accuracy and minimum spacing.
- **Measure** distance and area, and save the result as a line.
- **GPX or KML export** of pins, tracks and lines. **Metric/imperial** toggle.
- **Works offline**: a service worker caches the app and the PDF renderer, so once a map is imported
  everything works with no network.

## Run locally

```powershell
python -m http.server 8080
```

Open http://localhost:8080. To make a test map:

```powershell
python tools\make_sample_geopdf.py samples\sample-geo.pdf
python tools\make_samples.py samples
```

The second script writes a UTM GeoTIFF, a two-tile KMZ, a KML and a GPX file.

## Use it on a phone

GPS and offline install need **HTTPS**. Host the folder on any static host (GitHub Pages, Netlify,
Cloudflare Pages), open it on the phone, then choose "Add to Home Screen" / "Install app".

## Limits and next steps

- Only page 1 of a multi-page PDF is imported.
- The map-to-coordinate transform is a best-fit affine. That's accurate for typical quad- or
  trail-sized maps, but large regional maps in strongly curved projections will drift a little.
  A projective/polynomial fit, or reading the PDF's projection (proj4), would fix that.
- GeoTIFFs in a user-defined projection (no EPSG code) fall back to manual calibration. Older TerraGo-only (`/LGIDict`) GeoPDFs fall back to manual calibration.
- Maps are rendered once to a ≤4096 px image, so extreme zoom is limited. Tiling at import time
  would allow sharper deep zoom.
