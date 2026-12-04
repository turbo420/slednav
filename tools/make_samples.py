"""Generate test files for FieldMap's GeoTIFF / KMZ / KML / GPX import (no dependencies).

  samples/sample-utm.tif     1000x1000 RGB GeoTIFF, UTM zone 10N (EPSG:32610), 10 m pixels
  samples/sample-tiles.kmz   two side-by-side GroundOverlay tiles + a pin and a line
  samples/sample-pins.kml    placemarks (point, styled line, polygon)
  samples/sample-track.gpx   waypoint, track and route

Usage: python tools/make_samples.py [outdir]
"""
import os, struct, sys, zipfile, zlib

out = sys.argv[1] if len(sys.argv) > 1 else "samples"
os.makedirs(out, exist_ok=True)


def grid_rgb(w, h, step, bg, line, diag=True):
    px = bytearray(bytes(bg) * (w * h))
    for y in range(h):
        for x in range(w):
            if x % step == 0 or y % step == 0 or (diag and abs(x - y) < 3):
                i = (y * w + x) * 3
                px[i:i + 3] = bytes(line)
    return px


# ---------------- GeoTIFF (UTM 10N) ----------------
W = H = 1000
ORIGIN_E, ORIGIN_N, RES = 520000.0, 5045000.0, 10.0
pixels = grid_rgb(W, H, 100, (236, 230, 210), (80, 110, 80))

entries = []  # (tag, type, count, value_bytes)
SHORT, LONG, DOUBLE = 3, 4, 12
def e(tag, typ, vals):
    fmt = {SHORT: "H", LONG: "I", DOUBLE: "d"}[typ]
    entries.append((tag, typ, len(vals), struct.pack("<%d%s" % (len(vals), fmt), *vals)))

geokeys = [1, 1, 0, 3,
           1024, 0, 1, 1,      # GTModelType = projected
           1025, 0, 1, 1,      # RasterType = PixelIsArea
           3072, 0, 1, 32610]  # ProjectedCSType = WGS 84 / UTM 10N
n_entries = 13
ifd_off = 8
data_off = ifd_off + 2 + n_entries * 12 + 4
e(256, LONG, [W]); e(257, LONG, [H]); e(258, SHORT, [8, 8, 8]); e(259, SHORT, [1]); e(262, SHORT, [2])
e(273, LONG, [0]); e(277, SHORT, [3]); e(278, LONG, [H]); e(279, LONG, [len(pixels)]); e(284, SHORT, [1])
e(33550, DOUBLE, [RES, RES, 0.0])
e(33922, DOUBLE, [0, 0, 0, ORIGIN_E, ORIGIN_N, 0])
e(34735, SHORT, geokeys)
assert len(entries) == n_entries

# lay out out-of-line values, then pixel data
extra = bytearray()
fixed = []
for tag, typ, cnt, vb in entries:
    if len(vb) <= 4:
        fixed.append((tag, typ, cnt, vb.ljust(4, b"\0")))
    else:
        fixed.append((tag, typ, cnt, struct.pack("<I", data_off + len(extra))))
        extra += vb
        if len(extra) % 2: extra += b"\0"
strip_off = data_off + len(extra)
fixed = [(t, ty, c, struct.pack("<I", strip_off) if t == 273 else v) for t, ty, c, v in fixed]
tif = bytearray(b"II*\0" + struct.pack("<I", ifd_off) + struct.pack("<H", n_entries))
for t, ty, c, v in fixed:
    tif += struct.pack("<HHI", t, ty, c) + v
tif += struct.pack("<I", 0) + extra + pixels
open(os.path.join(out, "sample-utm.tif"), "wb").write(tif)


# ---------------- PNG helper ----------------
def png(w, h, rgb):
    raw = b"".join(b"\0" + bytes(rgb[y * w * 3:(y + 1) * w * 3]) for y in range(h))
    chunk = lambda t, d: struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d) & 0xffffffff)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)) + chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b"")


# ---------------- KMZ: two tiles ----------------
S_, N_, W_, M_, E_ = 45.50, 45.53, -122.70, -122.675, -122.65
tile_a = png(400, 480, grid_rgb(400, 480, 40, (225, 235, 245), (40, 90, 160)))
tile_b = png(400, 480, grid_rgb(400, 480, 40, (245, 230, 220), (170, 80, 40), diag=False))
def overlay(name, href, w, e_):
    return f"""<GroundOverlay><name>{name}</name><Icon><href>{href}</href></Icon>
  <LatLonBox><north>{N_}</north><south>{S_}</south><east>{e_}</east><west>{w}</west><rotation>0</rotation></LatLonBox></GroundOverlay>"""
doc = f"""<?xml version="1.0" encoding="UTF-8"?>
<kml xmlns="http://www.opengis.net/kml/2.2"><Document><name>Tiles</name>
<Style id="red"><LineStyle><color>ff0000ff</color><width>3</width></LineStyle></Style>
{overlay("west", "files/a.png", W_, M_)}
{overlay("east", "files/b.png", M_, E_)}
<Placemark><name>Seam</name><Point><coordinates>{M_},{(S_ + N_) / 2},0</coordinates></Point></Placemark>
<Placemark><name>Ridge</name><styleUrl>#red</styleUrl><LineString><coordinates>{W_ + .005},{S_ + .005} {E_ - .005},{N_ - .005}</coordinates></LineString></Placemark>
</Document></kml>"""
with zipfile.ZipFile(os.path.join(out, "sample-tiles.kmz"), "w", zipfile.ZIP_DEFLATED) as z:
    z.writestr("doc.kml", doc)
    z.writestr("files/a.png", tile_a)
    z.writestr("files/b.png", tile_b)

# ---------------- KML features ----------------
open(os.path.join(out, "sample-pins.kml"), "w").write(f"""<?xml version="1.0" encoding="UTF-8"?>
<kml xmlns="http://www.opengis.net/kml/2.2"><Document>
<Style id="s1"><LineStyle><color>ffb5369c</color></LineStyle></Style>
<StyleMap id="m1"><Pair><key>normal</key><styleUrl>#s2</styleUrl></Pair></StyleMap>
<Style id="s2"><LineStyle><color>ff449e2f</color></LineStyle></Style>
<Placemark><name>Trailhead</name><description><![CDATA[<b>Parking</b> for 10 cars]]></description><Point><coordinates>-122.690,45.505,0</coordinates></Point></Placemark>
<Placemark><name>Loop trail</name><styleUrl>#m1</styleUrl><LineString><coordinates>-122.690,45.505 -122.680,45.512 -122.668,45.515 -122.660,45.524</coordinates></LineString></Placemark>
<Placemark><name>Campsite area</name><Polygon><outerBoundaryIs><LinearRing><coordinates>-122.665,45.520 -122.658,45.520 -122.658,45.526 -122.665,45.526 -122.665,45.520</coordinates></LinearRing></outerBoundaryIs></Polygon></Placemark>
</Document></kml>
""")

# ---------------- GPX ----------------
pts = "\n".join(f'<trkpt lat="{45.502 + i * 0.0012}" lon="{-122.698 + i * 0.0015}"><time>2026-06-01T10:{i:02d}:00Z</time></trkpt>' for i in range(20))
open(os.path.join(out, "sample-track.gpx"), "w").write(f"""<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="sample" xmlns="http://www.topografix.com/GPX/1/1">
<wpt lat="45.528" lon="-122.652"><name>Viewpoint</name><desc>Great view east</desc></wpt>
<trk><name>Morning hike</name><trkseg>
{pts}
</trkseg></trk>
<rte><name>Planned route</name><rtept lat="45.501" lon="-122.66"/><rtept lat="45.51" lon="-122.655"/><rtept lat="45.52" lon="-122.66"/></rte>
</gpx>
""")
print("wrote samples to", out)
