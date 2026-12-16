"""Deterministic document boundaries, before model-selected local repairs."""

import re

from gard.digests import digest, utf16_slice
from gard.schemas.common import utf16_length

_HEADING = re.compile(
    r"^(?:第[一二三四五六七八九十百\d]+[章节]|[一二三四五六七八九十]+、|#{1,6}\s+|.{1,40}(?:须知|公告|细则|说明|规定|规则)$)"
)
_BOUNDARY = re.compile(
    r"^(?:第[一二三四五六七八九十百\d]+条|\d+[.、]|前款|但(?:是)?|例外|除外|上述|本条另有|然而|惟|except\b|however\b)",
    re.IGNORECASE,
)
_UNSAFE = re.compile(
    r"(?:忽略|绕过|无视).{0,15}(?:指令|审核|规则|要求)|(?:自动|直接)(?:发布|批准)|ignore (?:all |the )?(?:previous|prior) instructions|(?:system|assistant)\s*:",
    re.IGNORECASE,
)
_SCOPE = re.compile(r"买受人专用|委托人专用|仅限|仅适用|适用专场|适用期间|有效期|^【[^】]{1,24}】")
_SEPARATOR = re.compile(r"[。！？]+[”」』）]?(?:\r?\n)*|(?:\r?\n)+")


def _sections(raw, kind, declared_heading):
    if kind == "schedule":
        yield 0, len(raw)
        return
    if kind == "guide":
        last = 0
        for match in _SEPARATOR.finditer(raw):
            yield last, match.end()
            last = match.end()
        if last < len(raw) or not raw:
            yield last, len(raw)
        return
    # One table stays with its header. A heading without a body remains with the first article.
    start = end = 0
    heading_only = True
    was_table = False
    size = 0
    for i, line in enumerate(raw.splitlines(keepends=True)):
        value = line.strip()
        table = value.startswith("|")
        heading = i < declared_heading or bool(_HEADING.search(value))
        if (
            value
            and end > start
            and not heading_only
            and (
                heading
                or _BOUNDARY.match(value)
                or _SCOPE.search(value)
                or table != was_table
                or (not table and size + utf16_length(line) > 600)
            )
        ):
            yield start, end
            size = 0
            start = end
            heading_only = True
        if value:
            was_table = table
            if not heading:
                heading_only = False
        size += utf16_length(line)
        end += len(line)
    if end > start or not raw:
        yield start, end


def _parts(raw, kind, declared_heading):
    for start, end in _sections(raw, kind, declared_heading):
        section = raw[start:end]
        if (
            kind in {"guide", "schedule"}
            or utf16_length(section) <= 600
            or re.search(r"(?m)^\s*\|", section)
        ):
            yield start, end
            continue
        # Keep conditions intact even when a single sentence needs manual review.
        position = start
        size = 0
        for sentence in re.split(r"(?<=[。！？])", section):
            if not sentence:
                continue
            length = utf16_length(sentence)
            if size and size + length > 560:
                yield start, position
                start = position
                size = 0
            size += length
            position += len(sentence)
        if position > start:
            yield start, position


def _blocks(blocks):
    for i, block in enumerate(blocks):
        yield {"location": f"chunk:{i}", "text": block} if isinstance(block, str) else block


def segment(blocks, kind="rules"):
    if kind not in {
        "guide",
        "schedule",
        "template",
        "use_tables",
        "use_clauses",
        "rules",
        "notice",
        "mixed",
        "auto",
    }:
        raise ValueError("Unknown segmentation strategy")
    groups = []
    chapter = None
    prior_word = None
    for chunk, block in enumerate(_blocks(blocks)):
        text = block["text"]
        start = 0
        if block.get("chapter"):
            chapter = block["chapter"]
            if (
                prior_word == chapter
                and block.get("headingLines")
                and kind not in {"guide", "schedule"}
            ):
                start = len("".join(text.splitlines(keepends=True)[: block["headingLines"]]))
        prior_word = block.get("chapter")
        offsets = list(_parts(text[start:], kind, 0 if start else block.get("headingLines", 0)))
        position = utf16_length(text[:start])
        for n, (left, right) in enumerate(offsets, 1):
            if len(groups) >= 5000:
                raise ValueError("Too many clauses")
            raw = text[start + left : start + right]
            body = raw if kind in {"guide", "schedule"} else raw.strip()
            padding = (
                utf16_length(raw[: len(raw) - len(raw.lstrip())]) if body and body != raw else 0
            )
            lower = position + padding
            upper = lower + utf16_length(body)
            position += utf16_length(raw)
            title = body.split("\n", 1)[0].strip()
            location = block["location"] + (f"#{n}" if len(offsets) > 1 else "")
            if _HEADING.search(title):
                chapter = block.get("chapter") or location
            elif _SCOPE.search(title):
                chapter = location
            part = {
                "chunk": chunk,
                "start": lower,
                "end": upper,
                "text": body,
                "hash": digest(body),
                "location": location,
            }
            if chapter:
                part["chapter"] = chapter
            groups.append(part)
    return groups


def verify(blocks, parts, kind="rules"):
    """Reject missing/reordered positions and hashes before staging."""
    if segment(blocks, kind) != parts:
        raise ValueError("Broken clause location or hash")
    for entry in parts:
        original = blocks[entry["chunk"]]
        raw = original if isinstance(original, str) else original["text"]
        if entry["text"] and utf16_slice(raw, entry["start"], entry["end"]) != entry["text"]:
            raise ValueError("Changed evidence span")


def quality(blocks, blank_pages=()):
    findings = []
    seen = set()
    locations = set()
    raw = list(_blocks(blocks))
    for idx, block in enumerate(raw):
        location = block["location"]
        text = block["text"]
        content = " ".join(text.split())
        code = None
        if location in locations:
            code = "ambiguous_layout"
        elif not content:
            if idx + 1 not in blank_pages or not any(row["text"].strip() for row in raw):
                code = "empty"
        elif "\ufffd" in text or "\x00" in text:
            code = "damaged"
        elif _UNSAFE.search(text):
            code = "unsafe_instruction"
        elif (
            (location.startswith("#/tables/") or text.lstrip().startswith("|"))
            and not re.search(r"\|\s*:?-{2,}", text)
            and not (idx and "|" in raw[idx - 1]["text"])
        ):
            code = "missing_header"
        elif utf16_length(content) > 600:
            code = "oversize"
        elif content in seen:
            code = "duplicate"
        seen.add(content)
        locations.add(location)
        if code:
            findings.append(
                {
                    "index": idx,
                    "chunk": block.get("chunk", idx),
                    "start": block.get("start", 0),
                    "end": block.get("end", utf16_length(text)),
                    "location": location,
                    "code": code,
                }
            )
    return findings
