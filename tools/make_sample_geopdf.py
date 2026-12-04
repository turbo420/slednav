"""Generate a small georeferenced test PDF (ISO 32000 /VP + /Measure /GEO).

The measure dictionary is stored compressed inside an object stream and
referenced indirectly, the way most GIS exporters write it, so this
exercises FieldMap's harder detection path.

Usage: python tools/make_sample_geopdf.py [out.pdf] [lat_south lon_west lat_north lon_east]
"""
import sys, zlib

out = sys.argv[1] if len(sys.argv) > 1 else "sample-geo.pdf"
S, W, N, E = (map(float, sys.argv[2:6]) if len(sys.argv) >= 6 else (45.500, -122.700, 45.530, -122.650))

PW, PH = 612, 792                 # page size (points)
BX0, BY0, BX1, BY1 = 36, 36, 576, 756  # map frame (the viewport BBox)

# --- page content: frame, grid with coordinate labels, a "trail" ---
c = ["0.96 0.94 0.89 rg %d %d %d %d re f" % (BX0, BY0, BX1 - BX0, BY1 - BY0)]
c.append("0.6 0.65 0.6 RG 0.5 w")
for i in range(11):
    x = BX0 + i * (BX1 - BX0) / 10
    y = BY0 + i * (BY1 - BY0) / 10
    c.append(f"{x:.2f} {BY0} m {x:.2f} {BY1} l S {BX0} {y:.2f} m {BX1} {y:.2f} l S")
c.append("BT /F1 7 Tf 0.2 0.2 0.2 rg")
for i in range(0, 11, 2):
    x = BX0 + i * (BX1 - BX0) / 10
    y = BY0 + i * (BY1 - BY0) / 10
    c.append(f"1 0 0 1 {x + 2:.2f} {BY0 + 3} Tm ({W + (E - W) * i / 10:.4f}) Tj")
    c.append(f"1 0 0 1 {BX0 + 3} {y + 2:.2f} Tm ({S + (N - S) * i / 10:.4f}) Tj")
c.append("ET")
c.append("0.31 0.48 0.29 RG 4 w 100 150 m 220 260 l 300 240 l 420 420 l 500 640 l S")
c.append("0 0 0 RG 2 w %d %d %d %d re S" % (BX0, BY0, BX1 - BX0, BY1 - BY0))
c.append("BT /F1 18 Tf 0.12 0.23 0.18 rg 1 0 0 1 60 770 Tm (FieldMap sample GeoPDF) Tj ET")
content = zlib.compress("\n".join(c).encode())

# GPTS: lat lon pairs; LPTS: matching unit-square positions in the BBox
gpts = f"{S} {W} {N} {W} {N} {E} {S} {E}"
lpts = "0 0 0 1 1 1 1 0"
measure = f"<< /Type /Measure /Subtype /GEO /Bounds [0 0 0 1 1 1 1 0] /GPTS [{gpts}] /LPTS [{lpts}] /GCS 7 0 R >>"
gcs = '<< /Type /GEOGCS /EPSG 4326 >>'
objstm_body = f"{measure}\n{gcs}\n"
header = f"6 0 7 {len(measure) + 1} "
objstm = zlib.compress((header + objstm_body).encode())

objs = {
    1: "<< /Type /Catalog /Pages 2 0 R >>",
    2: "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    3: (f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {PW} {PH}] /Contents 4 0 R "
        f"/Resources << /Font << /F1 << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> >> >> "
        f"/VP [<< /Type /Viewport /BBox [{BX0} {BY0} {BX1} {BY1}] /Name (Map) /Measure 6 0 R >>] >>"),
    4: (b"<< /Length %d /Filter /FlateDecode >>\nstream\n" % len(content)) + content + b"\nendstream",
    5: (b"<< /Type /ObjStm /N 2 /First %d /Length %d /Filter /FlateDecode >>\nstream\n" % (len(header), len(objstm))) + objstm + b"\nendstream",
}

pdf = bytearray(b"%PDF-1.7\n%\xe2\xe3\xcf\xd3\n")
offsets = {}
for n in sorted(objs):
    offsets[n] = len(pdf)
    body = objs[n] if isinstance(objs[n], bytes) else objs[n].encode()
    pdf += b"%d 0 obj\n" % n + body + b"\nendobj\n"

# cross-reference stream (needed so readers can find objects 6 and 7 in the ObjStm)
xref_num = 8
offsets[xref_num] = len(pdf)
rows = [b"\x00\x00\x00\x00\xff\xff"]
for n in range(1, 8):
    if n in offsets:
        rows.append(b"\x01" + offsets[n].to_bytes(4, "big") + b"\x00")
    else:  # in object stream 5
        rows.append(b"\x02" + (5).to_bytes(4, "big") + bytes([n - 6]))
rows.append(b"\x01" + offsets[xref_num].to_bytes(4, "big") + b"\x00")
xdata = zlib.compress(b"".join(rows))
pdf += (b"%d 0 obj\n<< /Type /XRef /Size 9 /W [1 4 1] /Root 1 0 R /Length %d /Filter /FlateDecode >>\nstream\n"
        % (xref_num, len(xdata))) + xdata + b"\nendstream\nendobj\n"
pdf += b"startxref\n%d\n%%%%EOF\n" % offsets[xref_num]

open(out, "wb").write(pdf)
print(f"wrote {out}  bounds S{S} W{W} N{N} E{E}")
