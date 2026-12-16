"""Wire compatibility with the v1 Node lot, release and action contracts."""

import json
import re
from datetime import UTC, datetime
from hashlib import sha256

import rfc8785

from .db.connections import check

# ECMAScript WhiteSpace + LineTerminator. Python strip() also removes e.g. U+0085.
SPACE = "\u0009\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"
ZS = re.compile("[ \u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]+")
STRATEGY = "guardian-passages-v1"


def normalize(text):
    return ZS.sub(" ", text.replace("\r\n", "\n").replace("\r", "\n")).strip(SPACE)


def utf16_slice(text: str, start: int, end: int) -> str:
    raw = text.encode("utf-16-le")
    check(
        type(start) is int and type(end) is int and 0 <= start < end <= len(raw) // 2,
        "Bad UTF-16 interval",
    )
    # Strict decoding rejects a high/low surrogate split at either boundary.
    return raw[2 * start : 2 * end].decode("utf-16-le")


def stringify(value, *, canonical=False):
    """Preserve schema order unless explicitly sorting. JS always emits array indices first."""

    def emit(item):
        if isinstance(item, dict):
            indices, names = [], []
            for key in item:
                if re.fullmatch(r"0|[1-9][0-9]{0,9}", key) and int(key) < 2**32 - 1:
                    indices.append(key)
                else:
                    names.append(key)
            if canonical:
                names.sort(key=lambda key: key.encode("utf-16-be"))
            keys = sorted(indices, key=int) + names
            return "{" + ",".join(emit(k) + ":" + emit(item[k]) for k in keys) + "}"
        if isinstance(item, list):
            return "[" + ",".join(map(emit, item)) + "]"
        if type(item) in (int, float):
            return rfc8785.dumps(float(item)).decode("ascii")
        return json.dumps(item, ensure_ascii=False, allow_nan=False)

    return emit(value)


def digest(value, *, canonical=False):
    return sha256(stringify(value, canonical=canonical).encode()).hexdigest()


def action_hash(value):
    return digest(stringify(value, canonical=True))


def chunk_hash(text):
    return digest(text.strip(SPACE))


def release_hash(row):
    def iso(field):
        return (
            datetime.fromisoformat(row[field])
            .astimezone(UTC)
            .isoformat(timespec="milliseconds")
            .replace("+00:00", "Z")
        )

    return digest(
        {
            "kind": row["kind"],
            "sourceKey": row["source_key"],
            "ref": row["ref"],
            "metadata": row["metadata"],
            "catalogueKey": row["catalogue_key"],
            "effectiveAt": iso("effective_at"),
            "expiresAt": iso("expires_at"),
            "revision": row["revision"],
            "priorId": row["prior_id"],
        },
        canonical=True,
    )


def document_id(ref):
    return ref["lotId"] + "-" + ref["recordVersion"]


def lot_fingerprint(row, embedding):
    fields = {
        k: row[k] for k in ("eventId", "sessionId", "lotId", "itemCode", "artistName", "title")
    }
    for key in ("artistName", "title"):
        fields[key] = fields[key].strip(SPACE)
    if "creationYear" in row:
        fields["creationYear"] = row["creationYear"]
    fields["sourceUrl"] = row["sourceUrl"]
    passages = fields["passages"] = [{k: p[k] for k in ("kind", "quote")} for p in row["passages"]]
    content = digest(fields)
    model = [embedding["model"], embedding["dimensions"]] if embedding else None
    version = [content, STRATEGY, model]
    facts = []
    if "extraction" in row:
        ext = row["extraction"]
        features = []
        for feature in ext["features"]:
            f = {
                k: feature[k]
                for k in ("kind", "value", "passage", "start", "end", "quote", "basis")
            }
            check(
                type(f["passage"]) is int and 0 <= f["passage"] < len(passages), "Unknown passage"
            )
            original = passages[f["passage"]]["quote"]
            check(
                utf16_slice(original, f["start"], f["end"]) == f["quote"], "Feature quote mismatch"
            )
            inference = f["kind"] in {"theme", "style"}
            check(
                f["basis"] == ("inference" if inference else "fact")
                and (inference or f["value"] in f["quote"]),
                "Unsupported feature",
            )
            if not inference and f["kind"] in {"depiction", "quantity", "negation"}:
                facts.append(f["quote"])
            features.append(f)
        version.append(
            {
                "strategy": ext["strategy"].strip(SPACE),
                "model": ext["model"].strip(SPACE) if ext["model"] is not None else None,
                "features": features,
            }
        )
    quotes = list(dict.fromkeys(facts)) or [
        p["quote"] for p in passages if p["kind"] in {"description", "depiction"}
    ]
    artwork = "\n".join(map(normalize, [row["title"], *quotes]))
    return {
        "contentHash": content,
        "recordVersion": digest(version),
        "catalogueText": "\n".join(normalize(p["quote"]) for p in passages),
        "artwork": artwork,
        "embeddingKey": digest([artwork, STRATEGY, model]) if embedding else None,
    }
