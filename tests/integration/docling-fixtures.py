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
print(json.dumps([parse((out / name).read_bytes()) for name in
                  ("terms.pdf", "terms.docx", "empty.pdf")]))
