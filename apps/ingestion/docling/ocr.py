"""OCR one requested page in the network-isolated Docling image."""
from hashlib import sha256
from io import BytesIO
import json
import subprocess
import sys

import pypdfium2 as pdfium


def read_page(data, page, layout):
    if not data.startswith(b"%PDF-") or len(data) > 8 * 1024 * 1024:
        raise ValueError("invalid PDF")
    pdf = pdfium.PdfDocument(data)
    if not 1 <= page <= len(pdf) <= 100 or layout not in ("paragraph", "table"):
        raise ValueError("invalid request")
    sheet = pdf[page - 1]
    width, height = sheet.get_size()
    if min(width, height) <= 0 or max(width, height) > 4000:
        raise ValueError("invalid page dimensions")
    image = sheet.render(scale=min(3, 3600 / max(width, height))).to_pil().convert("L")
    blank = image.getextrema()[0] >= 250
    text = ""
    if not blank:
        buf = BytesIO()
        image.save(buf, format="PNG")
        mode = "6" if layout == "table" else "3"
        out = subprocess.run(
            ["tesseract", "stdin", "stdout", "-l", "chi_sim+chi_tra+eng", "--psm", mode],
            input=buf.getvalue(), stdout=subprocess.PIPE, check=True, timeout=35,
        )
        text = out.stdout.decode("utf8").strip()
    return {"digest": sha256(data).hexdigest(), "page": page, "blank": blank, "text": text}


if __name__ == "__main__":
    json.dump(read_page(sys.stdin.buffer.read(8 * 1024 * 1024 + 1),
                        int(sys.argv[1]), sys.argv[2]), sys.stdout, ensure_ascii=False)
