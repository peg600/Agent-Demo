"""Optional, read-only reviewed answers. A file is never a publication authority."""

import os
import re
import stat
import unicodedata
from contextlib import ExitStack
from datetime import datetime
from pathlib import Path

from pydantic import Field, model_validator

from gard.schemas import AnswerSource, WireModel
from gard.schemas.common import Instant, OptionalField, text, utf16_length

ROOT = Path("/project/knowledge")
MAX_BYTES = 256_000


class Lookup(WireModel):
    question: text(200)


class ReviewedSource(AnswerSource):
    title: text(300, trim=True)
    version: text(100, trim=True)
    excerpt: text(2000, trim=True)


class Entry(WireModel):
    questions: list[text(200, trim=True)] = Field(min_length=1, max_length=20)
    answer: text(1800, trim=True)
    details: OptionalField[text(1800, trim=True)] = None
    approved: bool
    effective_at: Instant
    expires_at: Instant
    source: ReviewedSource

    @model_validator(mode="after")
    def ordered(self):
        if datetime.fromisoformat(self.effective_at) >= datetime.fromisoformat(self.expires_at):
            raise ValueError("Empty FAQ approval window")
        return self

    def active(self, now):
        return self.approved and datetime.fromisoformat(
            self.effective_at
        ) <= now < datetime.fromisoformat(self.expires_at)


class Catalogue(WireModel):
    entries: list[Entry] = Field(max_length=500)


def normalize(value):
    return unicodedata.normalize("NFKC", value).strip().rstrip("?!.。").strip().lower()


_CATALOGUE = r"(?:拍卖目录|拍卖图录|拍场目录|拍品目录|图录|拍品详情)"
_LOOKUP = r"(?:在哪(?:里|儿)?(?:可以|能)?|哪里(?:可以|能)?|如何|怎么|怎样)(?:查看|浏览|查询|看)"
_SIMPLE = re.compile(
    rf"(?:请问)?(?:{_LOOKUP}{_CATALOGUE}|{_CATALOGUE}{_LOOKUP}|"
    r"什么是(?:拍卖图录|拍卖预展)|(?:拍卖图录|拍卖预展)(?:是什么|是什么意思))"
)


def is_simple_knowledge_question(question: str) -> bool:
    return utf16_length(question) <= 50 and bool(_SIMPLE.fullmatch(normalize(question)))


def enabled():
    return bool(os.getenv("KNOWLEDGE_FAQ_PATH", "").strip())


def _read(path: Path) -> bytes:
    # Anchor every component to an open directory descriptor. Neither a symlink
    # nor a concurrent replacement of a directory may redirect the open.
    if not path.is_absolute():
        path = (ROOT.parent if path.parts[:1] == ("knowledge",) else ROOT) / path
    parts = path.relative_to(ROOT).parts
    if not parts or ".." in parts:
        raise ValueError("Invalid FAQ path")
    flags = os.O_RDONLY | os.O_NOFOLLOW
    with ExitStack() as files:
        folder = os.open(ROOT, flags | os.O_DIRECTORY)
        files.callback(os.close, folder)
        for part in parts[:-1]:
            folder = os.open(part, flags | os.O_DIRECTORY, dir_fd=folder)
            files.callback(os.close, folder)
        fd = os.open(parts[-1], flags | os.O_NONBLOCK, dir_fd=folder)
        files.callback(os.close, fd)
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or not 1 <= info.st_size <= MAX_BYTES:
            raise ValueError("Invalid FAQ file")
        data = os.read(fd, info.st_size + 1)
        if len(data) != info.st_size:
            raise ValueError("FAQ changed during read")
        return data


def match(question: str, now: datetime) -> Entry | None:
    path = os.getenv("KNOWLEDGE_FAQ_PATH", "").strip()
    key = normalize(question)
    if not path or not key or utf16_length(question) > 200:
        return None
    try:
        entries = Catalogue.model_validate_json(_read(Path(path))).entries
    except (ValueError, OSError):
        return None
    matches = [
        e for e in entries if e.active(now) and any(normalize(q) == key for q in e.questions)
    ]
    return matches[0] if len(matches) == 1 else None
