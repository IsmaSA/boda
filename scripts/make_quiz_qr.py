#!/usr/bin/env python3
"""QR code for the wedding quiz.

Writes:
  site/quiz/qr.svg              shown on the projector in the waiting screen
  print/quiz/qr-concurso.svg    vector, for printing at any size
  print/quiz/qr-concurso.png    4000 x 4000 px (34 cm at 300 dpi)

Then reads the PNG back with OpenCV's QR detector to prove it scans to the URL.

  python3 scripts/make_quiz_qr.py [URL]

qrcode 8.x, opencv-python-headless 4.x/5.x.
"""
import sys
from pathlib import Path

import cv2
import numpy as np
import qrcode
from qrcode.constants import ERROR_CORRECT_Q

ROOT = Path(__file__).resolve().parent.parent
URL = sys.argv[1] if len(sys.argv) > 1 else "https://ismasa.github.io/boda/quiz/"
DARK = "#1d2619"   # near-black olive: full contrast for any phone camera
LIGHT = "#ffffff"
QUIET = 4          # modules of white margin (the standard minimum)

qr = qrcode.QRCode(error_correction=ERROR_CORRECT_Q, border=0)  # Q: survives ~25 % damage (stains, folds)
qr.add_data(URL)
qr.make(fit=True)
m = qr.get_matrix()
n = len(m)
size = n + 2 * QUIET

# one path, one square per dark module, merged per row for a small file
parts = []
for y, row in enumerate(m):
    x = 0
    while x < n:
        if row[x]:
            start = x
            while x < n and row[x]:
                x += 1
            parts.append(f"M{start + QUIET} {y + QUIET}h{x - start}v1h-{x - start}z")
        else:
            x += 1
svg = (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {size} {size}" shape-rendering="crispEdges">'
       f'<title>{URL}</title><rect width="{size}" height="{size}" fill="{LIGHT}"/>'
       f'<path fill="{DARK}" d="{"".join(parts)}"/></svg>\n')

out_web = ROOT / "site/quiz/qr.svg"
out_dir = ROOT / "print/quiz"
out_dir.mkdir(parents=True, exist_ok=True)
out_web.write_text(svg)
(out_dir / "qr-concurso.svg").write_text(svg)

# 4000 px raster, exact module boundaries
px = 4000
scale = px // size
img = np.full((size * scale, size * scale), 255, np.uint8)
for y, row in enumerate(m):
    for x, v in enumerate(row):
        if v:
            img[(y + QUIET) * scale:(y + QUIET + 1) * scale, (x + QUIET) * scale:(x + QUIET + 1) * scale] = 0x1d
pad = px - img.shape[0]
img = cv2.copyMakeBorder(img, pad // 2, pad - pad // 2, pad // 2, pad - pad // 2, cv2.BORDER_CONSTANT, value=255)
png = out_dir / "qr-concurso.png"
cv2.imwrite(str(png), img)

# Prove it scans the way a phone sees it: at camera-like sizes, blurred, and
# photographed at an angle on a table with uneven light. (OpenCV's own detector
# cannot handle the full 4000 px image, so it is checked downscaled.)
det = cv2.QRCodeDetector()
def small(s):
    return cv2.resize(img, (s, s), interpolation=cv2.INTER_AREA)
def tilted():
    s = small(900)
    canvas = np.full((1200, 1200), 200, np.uint8)
    src = np.float32([[0, 0], [900, 0], [900, 900], [0, 900]])
    dst = np.float32([[230, 160], [990, 260], [940, 1050], [190, 960]])   # ~15° tilt, perspective
    warped = cv2.warpPerspective(s, cv2.getPerspectiveTransform(src, dst), (1200, 1200), borderValue=200)
    grad = np.tile(np.linspace(0.75, 1.05, 1200), (1200, 1)).astype(np.float32)  # uneven light
    out = np.clip(warped.astype(np.float32) * grad, 0, 255).astype(np.uint8)
    return cv2.GaussianBlur(out, (5, 5), 0)
cases = [("2000 px", small(2000)), ("600 px", small(600)), ("200 px, blurred", cv2.GaussianBlur(small(200), (3, 3), 0)), ("photo at an angle", tilted())]
for label, test in cases:
    text, _, _ = det.detectAndDecode(cv2.cvtColor(test, cv2.COLOR_GRAY2BGR))
    assert text == URL, f"QR at {label} decoded as {text!r}"
    print(f"✓ QR ({label}) reads: {text}")
print(f"version {qr.version}, {n}×{n} modules, error correction Q → {out_web.relative_to(ROOT)}, {png.relative_to(ROOT)}")
