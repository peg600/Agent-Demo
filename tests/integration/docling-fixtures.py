"""Synthetic local test documents. None of the amounts is an auction result or a real term."""

from pathlib import Path
import json
import runpy

from docx import Document
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.cidfonts import UnicodeCIDFont
from reportlab.pdfgen.canvas import Canvas

out = Path("/tmp")
pdfmetrics.registerFont(UnicodeCIDFont("STSong-Light"))
pdf = Canvas(str(out / "terms.pdf"), invariant=1)
for line in [
    "联调演示，中国当代书画专场竞买保证金为人民币12345元。",
    "联调演示，本专场须在拍卖前办理竞买登记。",
]:
    pdf.setFont("STSong-Light", 14)
    pdf.drawString(45, 752, line)
    pdf.showPage()
pdf.save()

word = Document()
word.add_heading("联调演示", 1)
word.add_paragraph("联调演示，中国古代书画专场竞买保证金为人民币67890元。")
table = word.add_table(rows=2, cols=2)
for row, pair in zip(table.rows, [("办理事项", "材料"), ("现场领取", "提货单")]):
    for cell, value in zip(row.cells, pair):
        cell.text = value
word.save(out / "terms.docx")

blank = Canvas(str(out / "empty.pdf"), invariant=1)
blank.showPage()
blank.save()

parse = runpy.run_path("/opt/gard/parse.py")["parse"]

# Preflight limits must reject the input before document conversion.
from io import BytesIO
from zipfile import ZipFile, ZIP_DEFLATED

def expect_invalid(data, reason):
    try:
        parse(data)
    except ValueError as error:
        assert reason in str(error)
        return
    raise AssertionError("unexpectedly accepted " + reason)

expect_invalid(b"not a word file", "unsupported format")
expect_invalid(b"%PDF-" + b"x" * (8 * 1024 * 1024), "input size")
pages = BytesIO()
long_pdf = Canvas(pages, invariant=1)
for _ in range(101):
    long_pdf.showPage()
long_pdf.save()
expect_invalid(pages.getvalue(), "page limit")
for entries, size in [(2000, 1), (0, 32 * 1024 * 1024 + 1)]:
    source = BytesIO()
    with ZipFile(source, "w", ZIP_DEFLATED) as archive:
        archive.writestr("word/document.xml", b"x" * size)
        for number in range(entries):
            archive.writestr("word/%s.xml" % number, b"")
    expect_invalid(source.getvalue(), "invalid Word package")
print(json.dumps([parse((out / name).read_bytes()) for name in
                  ("terms.pdf", "terms.docx", "empty.pdf")]))
