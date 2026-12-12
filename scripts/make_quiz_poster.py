#!/usr/bin/env python3
"""Printable sign and table cards for the wedding quiz.

Writes:
  print/quiz/cartel-concurso-A4.pdf      one A4 poster (QR 11 cm)
  print/quiz/tarjetas-mesa-A4.pdf        four A6 table cards on one A4 sheet (QR 5.5 cm), cut along the marks

Then rasterises both PDFs at 150 dpi and checks every QR on them scans to the quiz URL.

  python3 scripts/make_quiz_poster.py        (run scripts/make_quiz_qr.py first)

Playwright 1.x (Chromium), poppler-utils (pdftoppm), opencv-python-headless.
"""
import re
import subprocess
import tempfile
from pathlib import Path

import cv2
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "print/quiz"
FONTS = (ROOT / "site/assets/fonts").as_uri()
QR = (OUT / "qr-concurso.svg").read_text()
URL = "https://ismasa.github.io/boda/quiz/"
SHORT = "ismasa.github.io/boda/quiz"

BASE_CSS = f"""
@font-face {{ font-family: 'Fraunces'; src: url('{FONTS}/fraunces-var.woff2') format('woff2'); font-weight: 100 900; }}
@font-face {{ font-family: 'Fraunces Amp'; src: url('{FONTS}/fraunces-amp-italic.woff2') format('woff2'); font-style: italic; font-weight: 100 900; unicode-range: U+0026; }}
@font-face {{ font-family: 'Instrument Sans'; src: url('{FONTS}/instrument-sans-var.woff2') format('woff2'); font-weight: 400 700; }}
* {{ box-sizing: border-box; margin: 0; padding: 0; }}
html, body {{ background: #f4eee2; color: #262a21; font-family: 'Instrument Sans', sans-serif; -webkit-print-color-adjust: exact; print-color-adjust: exact; }}
.mono {{ font-family: 'Fraunces', serif; letter-spacing: .02em; }}
.amp {{ font-family: 'Fraunces Amp', 'Fraunces', serif; font-style: italic; color: #a4844c; margin: 0 .04em; }}
.qr svg {{ display: block; width: 100%; height: 100%; }}
.title {{ font-family: 'Fraunces', serif; font-weight: 600; line-height: .98; letter-spacing: -.01em;
         font-variation-settings: 'opsz' 144, 'SOFT' 100, 'WONK' 1; }}
.shapes {{ display: flex; gap: 2.2mm; }}
.shapes i {{ display: block; width: 5mm; height: 5mm; }}
"""
SHAPES = """<div class="shapes" aria-hidden="true">
  <i><svg viewBox="0 0 24 24"><polygon points="12,2.5 22,20.5 2,20.5" fill="#b8452f"/></svg></i>
  <i><svg viewBox="0 0 24 24"><polygon points="12,1.5 22.5,12 12,22.5 1.5,12" fill="#2c6a8a"/></svg></i>
  <i><svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="10" fill="#9a6b12"/></svg></i>
  <i><svg viewBox="0 0 24 24"><rect x="2.5" y="2.5" width="19" height="19" rx="1.5" fill="#4f6f2c"/></svg></i>
</div>"""

POSTER = f"""<!doctype html><html lang="es"><head><meta charset="utf-8"><style>{BASE_CSS}
@page {{ size: A4; margin: 0; }}
.page {{ width: 210mm; height: 297mm; padding: 16mm 17mm 14mm; display: flex; flex-direction: column; }}
.top {{ display: flex; justify-content: space-between; align-items: center; }}
.top .mono {{ font-size: 9mm; }}
.title {{ font-size: 17.2mm; margin-top: 13mm; }}
.sub {{ margin-top: 6mm; font-family: 'Fraunces', serif; font-size: 7.4mm; line-height: 1.25; color: #55624b; font-variation-settings: 'opsz' 36, 'SOFT' 100; }}
.mid {{ margin-top: auto; display: grid; grid-template-columns: 112mm 1fr; gap: 9mm; align-items: center; }}
.qr {{ width: 112mm; height: 112mm; background: #fff; border-radius: 5mm; padding: 4mm; }}
ol {{ list-style: none; display: grid; gap: 6mm; counter-reset: s; }}
ol li {{ counter-increment: s; display: grid; grid-template-columns: 10mm 1fr; gap: 2mm; font-size: 5.2mm; line-height: 1.3; }}
ol li::before {{ content: counter(s); font-family: 'Fraunces', serif; font-weight: 600; font-size: 8.5mm; line-height: 1; color: #a4844c; }}
ol b {{ display: block; font-size: 5.6mm; }}
.foot {{ margin-top: 10mm; display: flex; justify-content: space-between; align-items: baseline; border-top: .3mm solid rgba(38,42,33,.25); padding-top: 4mm; font-size: 4.2mm; color: #4a5043; }}
.foot b {{ color: #262a21; font-size: 4.8mm; }}
</style></head><body><div class="page">
  <div class="top"><span class="mono">I<span class="amp">&amp;</span>S</span>{SHAPES}</div>
  <h1 class="title">ESCANEA, PARTICIPA Y DEMUESTRA CUÁNTO SABES DE LOS NOVIOS</h1>
  <p class="sub">El concurso de la boda de Ismael y Sara. Se juega desde el móvil: sin descargar nada y sin registrarse.</p>
  <div class="mid">
    <div class="qr">{QR}</div>
    <ol>
      <li><span><b>Escanea el código</b>con la cámara del móvil.</span></li>
      <li><span><b>Escribe tu nombre</b>o un apodo.</span></li>
      <li><span><b>Responde rápido</b>cuando salgan las preguntas: cuanto antes aciertes, más puntos.</span></li>
    </ol>
  </div>
  <div class="foot"><span>¿No te funciona la cámara? Entra en</span><b>{SHORT}</b></div>
</div></body></html>"""

CARD = f"""<div class="card">
  <div class="ctop"><span class="mono">I<span class="amp">&amp;</span>S</span>{SHAPES}</div>
  <h2 class="title">¿Cuánto sabéis de los novios?</h2>
  <p class="csub">¡Demostrad cuánto conocéis a Ismael y Sara!</p>
  <div class="cmid"><div class="qr">{QR}</div>
    <p class="how"><b>Escanea, escribe tu nombre y juega.</b> Cuanto antes aciertes, más puntos.</p></div>
  <p class="url">{SHORT}</p>
</div>"""

CARDS = f"""<!doctype html><html lang="es"><head><meta charset="utf-8"><style>{BASE_CSS}
@page {{ size: A4; margin: 0; }}
.sheet {{ width: 210mm; height: 297mm; display: grid; grid-template-columns: 1fr 1fr; grid-template-rows: 1fr 1fr; position: relative; }}
.sheet::before, .sheet::after {{ content: ''; position: absolute; background: rgba(38,42,33,.35); }}
.sheet::before {{ left: 105mm; top: 0; bottom: 0; width: .2mm; }}
.sheet::after {{ top: 148.5mm; left: 0; right: 0; height: .2mm; }}
.card {{ padding: 10mm 10mm 9mm; display: flex; flex-direction: column; }}
.ctop {{ display: flex; justify-content: space-between; align-items: center; }}
.ctop .mono {{ font-size: 6mm; }}
.ctop .shapes i {{ width: 3.6mm; height: 3.6mm; }}
.card .title {{ font-size: 9.6mm; margin-top: 6mm; }}
.csub {{ margin-top: 3mm; font-family: 'Fraunces', serif; font-size: 5mm; line-height: 1.25; color: #55624b; font-variation-settings: 'opsz' 36, 'SOFT' 100; }}
.cmid {{ margin-top: auto; display: grid; grid-template-columns: 55mm 1fr; gap: 5mm; align-items: end; }}
.card .qr {{ width: 55mm; height: 55mm; background: #fff; border-radius: 3mm; padding: 2mm; }}
.how {{ font-size: 3.9mm; line-height: 1.35; }}
.how b {{ display: block; font-size: 4.2mm; margin-bottom: 1.5mm; }}
.url {{ margin-top: 4mm; font-size: 3.4mm; color: #4a5043; }}
</style></head><body><div class="sheet">{CARD * 4}</div></body></html>"""


def main():
    OUT.mkdir(parents=True, exist_ok=True)
    targets = [("cartel-concurso-A4", POSTER, 1), ("tarjetas-mesa-A4", CARDS, 4)]
    with sync_playwright() as p, tempfile.TemporaryDirectory() as tmp:
        browser = p.chromium.launch()
        for name, html, n_qr in targets:
            src = Path(tmp) / f"{name}.html"
            src.write_text(html)
            page = browser.new_page()
            page.goto(src.as_uri())
            page.evaluate("document.fonts.ready")
            page.wait_for_timeout(300)
            pdf = OUT / f"{name}.pdf"
            page.pdf(path=str(pdf), format="A4", print_background=True, margin={"top": "0", "right": "0", "bottom": "0", "left": "0"})
            page.close()
            # check: rasterise the PDF and read every QR on it
            png_base = Path(tmp) / name
            subprocess.run(["pdftoppm", "-r", "150", "-png", "-singlefile", str(pdf), str(png_base)], check=True)
            img = cv2.imread(str(png_base) + ".png")
            ok, decoded, _, _ = cv2.QRCodeDetector().detectAndDecodeMulti(img)
            found = [d for d in (decoded or []) if d]
            assert ok and len(found) == n_qr and all(d == URL for d in found), f"{name}: QR read {found}"
            pages = subprocess.run(["pdfinfo", str(pdf)], capture_output=True, text=True).stdout
            assert re.search(r"^Pages:\s+1$", pages, re.M), pages
            print(f"✓ {pdf.relative_to(ROOT)}: 1 page A4, {len(found)} QR → {URL}")
        browser.close()


if __name__ == "__main__":
    main()
