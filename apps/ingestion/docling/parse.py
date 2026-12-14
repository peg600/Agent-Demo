"""Text-layer PDF and DOCX preflight for the isolated ingestion worker.

Read bytes, never resolve a path or fetch a URL from document content. Keep
page numbers for PDFs and Docling node references for reflowable Word files.
"""

from hashlib import sha256
from io import BytesIO
import json
import sys
from zipfile import ZipFile

from docling.datamodel.base_models import DocumentStream, InputFormat
from docling.document_converter import DocumentConverter
from docling_core.types.doc import TableItem, TextItem
from docling_parse.pdf_parser import DoclingPdfParser

MAX_BYTES = 8 * 1024 * 1024


def pdf_blocks(data):
    parser = DoclingPdfParser(loglevel="fatal")
    pdf = parser.load(path_or_stream=BytesIO(data))
    try:
        if not 1 <= pdf.number_of_pages() <= 100:
            raise ValueError("page limit")
        for number, page in pdf.iterate_pages():
            text = "\n".join(line.text for line in page.textline_cells)
            # Keep empty pages visible to quality checks. Never infer OCR success.
            yield {"location": f"page:{number}", "text": text.strip()}
    finally:
        pdf.unload()


def word_blocks(data):
    with ZipFile(BytesIO(data)) as archive:
        entries = archive.infolist()
        if (len(entries) > 2000 or "word/document.xml" not in archive.namelist()
                or sum(entry.file_size for entry in entries) > 32 * 1024 * 1024):
            raise ValueError("invalid Word package")
    stream = DocumentStream(name="source.docx", stream=BytesIO(data))
    output = DocumentConverter(allowed_formats=[InputFormat.DOCX]).convert(stream)
    if output.status.value != "success":
        raise ValueError("incomplete conversion")
    doc = output.document
    headings = {}
    for item, _ in doc.iterate_items():
        if isinstance(item, TableItem):
            text = item.export_to_markdown(doc=doc)
        elif isinstance(item, TextItem):
            if item.label.value in {"title", "section_header"}:
                level = getattr(item, "level", 0)
                headings = {k: v for k, v in headings.items() if k < level}
                headings[level] = (item.self_ref, item.text.strip())
                continue
            text = item.text
        else:
            continue
        # Preserve the actual hierarchy even when a title has no numbered
        # prefix. Identically named sibling sections have distinct node IDs.
        parents = [(ref, title) for ref, title in headings.values() if title]
        prefix = "\n".join(title for _, title in parents)
        block = {"location": item.self_ref, "text": "\n".join([prefix, text]).strip()}
        if prefix:
            block["chapter"] = "/".join(ref for ref, _ in parents)
            block["headingLines"] = len(prefix.split("\n"))
        yield block


def parse(data):
    if not 0 < len(data) <= MAX_BYTES:
        raise ValueError("input size")
    if data.startswith(b"%PDF-"):
        kind, blocks = "pdf", pdf_blocks(data)
    elif data.startswith(b"PK\x03\x04"):
        kind, blocks = "docx", word_blocks(data)
    else:
        raise ValueError("unsupported format")
    return {"format": kind, "digest": sha256(data).hexdigest(), "blocks": list(blocks)}


if __name__ == "__main__":
    json.dump(parse(sys.stdin.buffer.read(MAX_BYTES + 1)), sys.stdout, ensure_ascii=False)
