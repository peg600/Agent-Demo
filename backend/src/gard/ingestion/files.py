"""Restricted inbox, signed-off source identity and byte-only parser boundary."""

import base64
import csv
import io
import json
import os
import re
import stat
import sys
import threading
import zipfile
from datetime import datetime
from hashlib import sha256
from pathlib import Path, PurePosixPath
from typing import Annotated, Literal
from urllib.parse import urlsplit

from pydantic import Field, TypeAdapter, ValidationError, model_validator

from gard.digests import digest
from gard.schemas import KnowledgeScope, LotRow, WireModel
from gard.schemas.common import HttpUrl, Instant, OptionalField, text, utf16_length

MAX_BYTES = 8 * 1024 * 1024
LOT_BYTES = 16 * 1024 * 1024
_BRIDGE = threading.Lock()


def read_file(inbox: Path, name: str, limit: int = MAX_BYTES) -> bytes:
    """Open one regular inbox entry, never a user-supplied path or link."""
    if (
        not isinstance(name, str)
        or not re.fullmatch(r"[\w. -]{1,120}", name)
        or name.startswith(".")
        or name.endswith((".", " "))
        or re.match(r"^(?:con|nul|prn|aux|com\d|lpt\d)(?:\.|$)", name, re.IGNORECASE)
    ):
        raise ValueError("Invalid inbox filename")
    folder = Path(inbox).resolve(strict=True)
    path = folder / name
    before = path.lstat()
    if (
        not stat.S_ISREG(before.st_mode)
        or before.st_nlink != 1
        or path.resolve(strict=True).parent != folder
    ):
        raise ValueError("Expected unlinked regular file")
    flags = (
        os.O_RDONLY
        | getattr(os, "O_NOFOLLOW", 0)
        | getattr(os, "O_BINARY", 0)
        | getattr(os, "O_NONBLOCK", 0)
    )
    with os.fdopen(os.open(path, flags), "rb") as stream:
        current = os.fstat(stream.fileno())
        if (
            not os.path.samestat(before, current)
            or not stat.S_ISREG(current.st_mode)
            or current.st_nlink != 1
            or not 0 < current.st_size <= min(limit, LOT_BYTES)
        ):
            raise ValueError("Invalid inbox file")
        data = stream.read(current.st_size + 1)
        if (
            len(data) != current.st_size
            or current.st_mtime_ns != os.fstat(stream.fileno()).st_mtime_ns
        ):
            raise ValueError("Source changed while reading")
        return data


class Gold(WireModel):
    kind: Literal["paraphrase", "exception", "cross_reference", "negation", "unanswerable"]
    query: text(180, 3, trim=True)
    evidence: list[text(160, 2, trim=True)] = Field(max_length=3)
    answer: text(160, 0, trim=True)


class DocumentSource(WireModel):
    file: str = Field(pattern=r"(?i)^[-\w .]{1,115}\.(?:pdf|docx|txt|md)$", max_length=120)
    key: str = Field(pattern=r"^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,127}$")
    title: text(300, trim=True)
    url: HttpUrl | None
    scope: KnowledgeScope
    effective_at: Instant
    expires_at: Instant
    template: OptionalField[Literal["rules", "notice", "auto", "mixed"]] = None
    blank_pages: OptionalField[list[Annotated[int, Field(ge=1, le=100)]]] = Field(
        default=None, max_length=100
    )
    gold: OptionalField[list[Gold]] = Field(default=None, min_length=1, max_length=20)

    @model_validator(mode="after")
    def source(self):
        if self.url is not None:
            parts = urlsplit(self.url)
            if parts.scheme != "https" or parts.username is not None:
                raise ValueError("Invalid source URL")
        if datetime.fromisoformat(self.effective_at) >= datetime.fromisoformat(self.expires_at):
            raise ValueError("Empty effective window")
        if self.scope.kind == "unknown":
            raise ValueError("Source scope is required")
        if self.scope.kind == "session" and not self.scope.session_id.startswith(
            self.scope.event_id + "-"
        ):
            raise ValueError("Session outside auction")
        if self.blank_pages and (
            not self.file.lower().endswith(".pdf")
            or len(set(self.blank_pages)) != len(self.blank_pages)
        ):
            raise ValueError("Invalid declared blank pages")
        return self


def _unique(items):
    result = {}
    for key, value in items:
        if key in result:
            raise ValueError("Repeated JSON key")
        result[key] = value
    return result


def read_manifest(inbox, name):
    if not name.lower().endswith(".json"):
        raise ValueError("Expected JSON manifest")
    raw = json.loads(read_file(inbox, name, 200000).decode("utf-8-sig"), object_pairs_hook=_unique)
    if not isinstance(raw, list) or not 1 <= len(raw) <= 100:
        raise ValueError("Invalid file batch")
    try:
        entries = [DocumentSource.model_validate(row).wire() for row in raw]
    except ValidationError:
        raise ValueError("Invalid manifest entry") from None
    if len({entry["key"] for entry in entries}) != len(entries):
        raise ValueError("Repeated source key")
    for entry in entries:
        read_file(inbox, entry["file"])
    return entries


def source_digest(source, data, model=None):
    model = model or os.getenv("DEEPSEEK_CHAT_MODEL", "").strip() or "deepseek-flash"
    fields = (
        "file",
        "key",
        "title",
        "url",
        "scope",
        "template",
        "blankPages",
        "gold",
        "effectiveAt",
        "expiresAt",
    )
    entry = DocumentSource.model_validate(source).wire()
    # The original Zod schema emits scope IDs before the optional audience fields.
    order = ("kind", "eventId", "sessionId", "lotId", "role", "channel")
    entry["scope"] = {k: entry["scope"][k] for k in order if k in entry["scope"]}
    return digest(
        [
            "docling-2.158.0-graph-v2",
            model,
            {k: entry[k] for k in fields if k in entry},
            sha256(data).hexdigest(),
        ]
    )


class LotInputError(ValueError):
    def __init__(self, issues):
        self.issues = issues
        super().__init__("Invalid catalogue rows: " + ",".join(str(i["row"]) for i in issues[:10]))


def _csv(raw):
    required = {"eventId", "sessionId", "lotId", "itemCode", "artistName", "title", "sourceUrl"}
    labels = {
        "题识": "inscription",
        "题款": "inscription",
        "钤印": "seal",
        "印文": "seal",
        "上款": "dedicatee",
        "来源": "provenance",
        "说明": "description",
        "画面": "depiction",
    }
    # csv.reader accepts quotes inside unquoted values. Reject those explicitly.
    state = "start"
    for char in raw:
        if state == "quoted":
            if char == '"':
                state = "after"
        elif char == '"' and state in ("after", "start"):
            state = "quoted"
        elif char in ",\r\n":
            state = "start"
        elif char == '"' or state == "after":
            raise ValueError("Malformed CSV quoting")
        else:
            state = "plain"
    if state == "quoted":
        raise ValueError("Unclosed CSV field")
    reader = csv.reader(io.StringIO(raw, newline=""), strict=True)
    header = next((record for record in reader if record), [])
    if not required <= set(header) <= required | {"creationYear", "catalogue"} or len(
        set(header)
    ) != len(header):
        raise ValueError("Invalid CSV header")
    rows = []
    for record in reader:
        if not record:
            continue
        if len(rows) >= 1000:
            raise ValueError("Too many lots")
        if len(record) != len(header):
            rows.append(None)
            continue
        item = dict(zip(header, record, strict=True))
        if item.get("creationYear") == "":
            del item["creationYear"]
        for number in ("creationYear", "itemCode"):
            value = item.get(number, "")
            if re.fullmatch("[1-9][0-9]{0,15}", value):
                item[number] = int(value)
        passages = []
        for quote in item.pop("catalogue", "").splitlines():
            if not quote.strip():
                continue
            heading = re.match(r"^\s*(题识|题款|钤印|印文|上款|来源|说明|画面)\s*[:：]", quote)
            passages.append(
                {"kind": labels[heading[1]] if heading else "description", "quote": quote}
            )
        rows.append({**item, "passages": passages})
    return rows


def parse_lots(data: bytes | str, suffix: str, sessions=None, *, allow_partial=False):
    """Reject conflicting identities on every affected row. Collapse exact duplicates."""
    raw = data.encode() if isinstance(data, str) else data
    if not 0 < len(raw) <= LOT_BYTES:
        raise ValueError("Invalid lot file size")
    value = raw.decode("utf-8-sig")
    kind = suffix.lower().lstrip(".")
    if kind == "csv":
        try:
            rows = _csv(value)
        except csv.Error:
            raise ValueError("Invalid CSV") from None
    elif kind == "json":
        rows = json.loads(value, object_pairs_hook=_unique)
    else:
        raise ValueError("Expected CSV or JSON")
    if not isinstance(rows, list) or not 1 <= len(rows) <= 1000:
        raise ValueError("Bad lot batch size")
    valid = {}
    issues = {}
    index = {}
    for number, row in enumerate(rows, 1):
        try:
            item = LotRow.model_validate(row).wire()
        except ValidationError:
            issues[number] = "shape"
            continue
        if sessions is not None and sessions.get(item["sessionId"]) != item["eventId"]:
            issues[number] = "association"
            continue
        keys = (item["lotId"], (item["sessionId"], item["itemCode"]))
        fingerprint = digest(item)
        for k in keys:
            index.setdefault(k, {}).setdefault(fingerprint, []).append(number)
        valid[number] = item
    for versions in index.values():
        if len(versions) > 1:
            for group in versions.values():
                issues.update((n, "conflict") for n in group)
    diagnostics = [{"row": n, "reason": issues[n]} for n in sorted(issues)]
    if diagnostics and not allow_partial:
        raise LotInputError(diagnostics)
    unique = {item["lotId"]: item for n, item in valid.items() if n not in issues}
    result = list(unique.values())
    return (result, diagnostics) if allow_partial else result


def _bridge(op, data, **extra):
    if os.environ.get("GARD_DOCLING_BRIDGE") != "1" or sys.stdout.isatty():
        raise ValueError("Host parser channel unavailable")
    packet = {"op": op, "data": base64.b64encode(data).decode("ascii"), **extra}
    with _BRIDGE:
        print(json.dumps(packet, separators=(",", ":")), flush=True)
        line = sys.stdin.readline(8 * 1024 * 1024 + 1)
    if not line.endswith("\n") or len(line) > 8 * 1024 * 1024:
        raise ValueError("Invalid parser reply")
    response = json.loads(line)
    if response.get("ok") is not True:
        raise ValueError("Document parser unavailable")
    return response["result"]


def bridge_parse(data):
    return _bridge("parse", data)


def bridge_ocr(data, page, layout):
    if (
        not data.startswith(b"%PDF-")
        or len(data) > MAX_BYTES
        or type(page) is not int
        or not 1 <= page <= 100
        or layout not in ("paragraph", "table")
    ):
        raise ValueError("Invalid OCR target")
    result = _bridge("ocr", data, page=page, layout=layout)
    if (
        set(result) != {"digest", "page", "text", "blank"}
        or result["digest"] != sha256(data).hexdigest()
        or type(result["page"]) is not int
        or result["page"] != page
        or type(result["blank"]) is not bool
        or not isinstance(result["text"], str)
        or utf16_length(result["text"]) > 100000
        or (result["blank"] and result["text"].strip())
    ):
        raise ValueError("Mismatched OCR result")
    return result


def _word(data):
    try:
        with zipfile.ZipFile(io.BytesIO(data)) as package:
            names = package.namelist()
            if (
                len(names) > 2000
                or len(set(names)) != len(names)
                or "word/document.xml" not in names
                or sum(info.file_size for info in package.infolist()) > 32 * 1024 * 1024
                or any(
                    info.flag_bits & 1
                    or "\\" in info.filename
                    or PurePosixPath(info.filename).is_absolute()
                    or ".." in PurePosixPath(info.filename).parts
                    for info in package.infolist()
                )
            ):
                raise ValueError("Invalid Word package")
    except zipfile.BadZipFile:
        raise ValueError("Malformed Word package") from None


def parse_document(data: bytes, suffix: str, parser=bridge_parse):
    if not isinstance(data, bytes) or not 0 < len(data) <= MAX_BYTES:
        raise ValueError("Invalid document size")
    kind = suffix.lower().lstrip(".")
    sha = sha256(data).hexdigest()
    if kind in ("txt", "md"):
        raw = data.decode("utf-8-sig")
        if "\x00" in raw or raw.startswith(("%PDF-", "PK\x03\x04")):
            raise ValueError("Mismatched text input")
        parts = raw.split("\f")
        document = {
            "digest": sha,
            "format": kind,
            "blocks": [{"text": part, "location": f"page:{i}"} for i, part in enumerate(parts, 1)],
        }
    else:
        if kind == "docx" and data.startswith(b"PK\x03\x04"):
            _word(data)
        elif kind != "pdf" or not data.startswith(b"%PDF-"):
            raise ValueError("Unexpected document type")
        document = parser(data)
    if (
        not isinstance(document, dict)
        or set(document) != {"format", "blocks", "digest"}
        or document["format"] != kind
        or document["digest"] != sha
        or not isinstance(document["blocks"], list)
        or not 1 <= len(document["blocks"]) <= 100
    ):
        raise ValueError("Invalid document identity or block count")
    seen = set()
    for i, block in enumerate(document["blocks"], 1):
        if (
            not isinstance(block, dict)
            or set(block) - {"location", "text", "chapter", "headingLines"}
            or not isinstance(block.get("location"), str)
            or not isinstance(block.get("text"), str)
            or utf16_length(block["text"]) > 100000
        ):
            raise ValueError("Invalid document block")
        location = block["location"]
        if location in seen or not (
            re.fullmatch(r"#/(?:texts|tables)/[0-9]+", location)
            if kind == "docx"
            else location == f"page:{i}"
        ):
            raise ValueError("Invalid document location")
        seen.add(location)
        if "chapter" in block and (
            not isinstance(block["chapter"], str) or not 1 <= utf16_length(block["chapter"]) <= 300
        ):
            raise ValueError("Invalid chapter")
        if "headingLines" in block and (
            type(block["headingLines"]) is not int or not 1 <= block["headingLines"] <= 100
        ):
            raise ValueError("Invalid heading count")
    return document


_HINTS = (
    ("role", "buyer", r"买受人|买家|竞买人"),
    ("role", "seller", r"委托人|卖方|卖家"),
    ("channel", "online", r"线上|网上|网络|在线"),
    ("channel", "onsite", r"现场|线下"),
    ("channel", "phone", r"电话"),
    ("channel", "written", r"书面"),
    ("channel", "instant", r"即刻拍"),
    ("channel", "simulcast", r"同步拍"),
)
_RESTRICTIONS = re.compile(
    r"(?:仅限|只限|仅适用于?|只适用于?|专用于|适用(?:对象|渠道|专场|拍卖会)[：:]?)[^，。；！？\n]{1,80}|(?:委托人|卖方|买受人)专用"
)
_IDS = re.compile(r"gd-\d{4}-[a-z]+\d+(?:-\d+-\d+)?", re.IGNORECASE)
_LOT = re.compile(r"(?:拍品编号|lot[_ ]?id)\s*[：:#]?\s*([1-9]\d{0,18})(?!\d)", re.IGNORECASE)


def scope_evidence(blocks):
    """Only cite explicit spans; no inferred session identifiers from free text."""
    results = []
    for block in blocks:
        raw = block["text"]
        evidence = []
        for match in _IDS.finditer(raw):
            evidence.append(
                (
                    match.start(),
                    "sessionId" if match[0].count("-") > 2 else "eventId",
                    match[0].lower(),
                    match[0],
                )
            )
        for match in _LOT.finditer(raw):
            evidence.append((match.start(), "lotId", match[1], match[0]))
        for match in _RESTRICTIONS.finditer(raw):
            for field, key, pattern in _HINTS:
                for span in re.finditer(pattern, match[0]):
                    evidence.append((match.start() + span.start(), field, key, span[0]))
        previous = start = 0
        for offset, field, value, quote in sorted(evidence):
            start += utf16_length(raw[previous:offset])
            results.append(
                {
                    "field": field,
                    "value": value,
                    "location": block["location"],
                    "start": start,
                    "end": start + utf16_length(quote),
                    "quote": quote,
                    "source": "explicit",
                }
            )
            previous = offset
    return results


def _wrong_range(scope, raw):
    if re.search(r"(?:lot[_ ]?id|拍品编号)[,，\t].*(?:作者|标题|title)", raw, re.IGNORECASE):
        return True
    for restriction in _RESTRICTIONS.finditer(re.sub(r"\s+", "", raw)):
        clause = restriction[0].lower()
        for key, pattern in (("sessionId", "专场|拍场"), ("eventId", "拍卖会|春拍|秋拍")):
            if re.search(pattern, clause) and (not scope.get(key) or scope[key] not in clause):
                return True
        for field, value, pattern in _HINTS:
            if re.search(pattern, clause) and scope.get(field) != value:
                return True
        if re.search(r"拍品|图录号|lot(?:id|\d)", clause):
            lot = _LOT.search(clause)
            if not lot or scope.get("lotId") != lot[1] or re.search(r"\d[、至—-]\d", clause):
                return True
    return False


def check_scope(scope, blocks):
    if isinstance(scope, WireModel):
        scope = scope.wire()
    try:
        parsed = TypeAdapter(KnowledgeScope).validate_python(scope)
        mismatch = parsed.kind == "session" and not parsed.session_id.startswith(
            parsed.event_id + "-"
        )
    except ValidationError:
        mismatch = True
    conflicts = []
    for idx, block in enumerate(blocks):
        if (
            mismatch
            or _wrong_range(scope, block["text"])
            or any(scope.get(e["field"]) != e["value"] for e in scope_evidence([block]))
        ):
            conflicts.append(
                {
                    "index": idx,
                    "chunk": idx,
                    "start": 0,
                    "end": utf16_length(block["text"]),
                    "location": block["location"],
                    "code": "scope_conflict",
                }
            )
    return conflicts
