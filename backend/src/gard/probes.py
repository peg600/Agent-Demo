"""Only the read alias and the document/chunk retrieval endpoints are reachable."""

import math
import re
import struct
from collections import Counter
from datetime import datetime
from urllib.parse import parse_qs, urlsplit

import httpx

from .db.connections import check
from .digests import chunk_hash, document_id, lot_fingerprint

ALIAS = "auction_lots_read"
INDEX = "auction_lots_stage_v1"
QUESTION = "竞买人如何办理竞买登记？"


def valid_vector(values):
    if not isinstance(values, list) or not 2 <= len(values) <= 2048:
        return False
    if not all(type(n) in (int, float) for n in values):
        return False
    # Match Number.isFinite(Math.fround(v)) and the nonzero float32 requirement.
    try:
        packed = struct.pack(f"<{len(values)}f", *values)
    except (OverflowError, struct.error):
        return False
    rounded = struct.unpack(f"<{len(values)}f", packed)
    return all(map(math.isfinite, rounded)) and any(rounded)


def verify_lot(hit, version, sessions):
    item = hit["_source"]
    check(
        hit["_index"] == INDEX and hit["_id"] == document_id(version["ref"]) == document_id(item),
        "Lot ID/index mismatch",
    )
    event, session, code = item["eventId"], item["sessionId"], item["itemCode"]
    check(
        sessions.get(session) == event and version["catalogue_key"] == f"{session}:{code}",
        "Unknown catalogue mapping",
    )
    url = urlsplit(item["sourceUrl"])
    check(
        url.scheme == "https"
        and url.netloc == "www.cguardian.com"
        and url.path == "/auctions/item-detail"
        and not url.fragment
        and parse_qs(url.query, keep_blank_values=True)
        == {"categoryId": [session.upper()], "auctionId": [event.upper()], "itemCode": [str(code)]},
        "Bad catalogue URL",
    )
    vector, model = item["vector"], item["embeddingModel"]
    check((vector is None) == (model is None), "Incomplete embedding metadata")
    embedding = None
    if vector is not None:
        check(
            isinstance(model, str) and bool(model.strip()) and valid_vector(vector),
            "Invalid lot vector",
        )
        embedding = {"model": model, "dimensions": len(vector)}
    expected = lot_fingerprint(item, embedding)
    for field in ("contentHash", "recordVersion", "catalogueText", "embeddingKey"):
        check(item[field] == expected[field], f"ES {field} differs")
    return item


def lots(client, versions, sessions):
    refs = {document_id(v["ref"]): v for v in versions}
    check(len(refs) == len(versions) > 0, "Unexpected lot set")
    response = client.post(
        "/" + ALIAS + "/_search", json={"query": {"ids": {"values": list(refs)}}, "size": len(refs)}
    )
    response.raise_for_status()
    results = response.json()
    check(not results["timed_out"] and not results["_shards"]["failed"], "Partial ES response")
    hits = results["hits"]["hits"]
    check(
        len(hits) == len(refs) and {h["_id"] for h in hits} == set(refs), "Missing or duplicate lot"
    )
    items = [verify_lot(h, refs[h["_id"]], sessions) for h in hits]
    matches = [
        x for x in items if x["sessionId"] == "gd-2026-cn006-008-024" and x["itemCode"] == 2608
    ]
    check(len(matches) == 1, "Ambiguous or missing lot 2608")
    item = matches[0]
    check(
        (item["lotId"], item["artistName"], item["title"]) == ("1126060272", "齐白石", "有余图")
        and "绘游鱼四尾" in item["catalogueText"],
        "Lot 2608 failed ground truth",
    )
    models = Counter((x["embeddingModel"], len(x["vector"] or [])) for x in items)
    return {
        "alias": ALIAS,
        "index": INDEX,
        "lots": len(items),
        "sessions": len({x["sessionId"] for x in items}),
        "embeddings": [[model, dim, n] for (model, dim), n in models.items()],
        "sample": {k: item[k] for k in ("lotId", "artistName", "title", "itemCode", "sourceUrl")},
    }


def chunks(response):
    response.raise_for_status()
    data = response.json()
    check(data["code"] == 0, "RAGFlow service error")
    return data["data"]["chunks"]


def validate_chunk(chunk, ref, locations):
    check(
        chunk["dataset_id"] == ref["datasetId"]
        and chunk["document_id"] == ref["documentId"]
        and chunk.get("available", True) is True
        and chunk["id"] in locations
        and chunk_hash(chunk["content"]) == locations[chunk["id"]],
        "Invalid RAGFlow chunk or hash",
    )


def general(ref):
    scope = ref.get("scope")
    return (
        scope is None
        or scope.get("kind") == "unknown"
        or (scope.get("kind") == "general" and not scope.get("role") and not scope.get("channel"))
    )


def verify_hit(hit, eligible):
    score = hit.get("similarity")
    key = (hit["dataset_id"], hit["document_id"])
    check(
        key in eligible
        and type(score) in (int, float)
        and math.isfinite(score)
        and score >= 0.2
        and bool(hit["content"].strip()),
        "Ineligible rule hit",
    )
    validate_chunk(hit, *eligible[key])


def documents(client, versions):
    allowed = {}
    for version in versions:
        ref = version["ref"]
        ds, doc = ref["datasetId"], ref["documentId"]
        check(
            ref["approved"] is True
            and all(re.fullmatch("[a-zA-Z0-9_-]{1,100}", v) for v in (ds, doc))
            and (ds, doc) not in allowed,
            "Invalid document",
        )
        for field, column in (("effectiveAt", "effective_at"), ("expiresAt", "expires_at")):
            check(
                datetime.fromisoformat(ref[field]) == datetime.fromisoformat(version[column]),
                "Document window differs from release",
            )
        mapped = version["metadata"]["locations"]
        expected = {x["chunkId"]: x["hash"] for x in mapped}
        check(len(mapped) == len(expected) > 0, "Repeated or missing locations")
        actual = chunks(
            client.get(f"/api/v1/datasets/{ds}/documents/{doc}/chunks", params={"page_size": 100})
        )
        check(
            len(actual) == len(expected) and {x["id"] for x in actual} == set(expected),
            "Chunk set differs",
        )
        for chunk in actual:
            validate_chunk(chunk, ref, expected)
        allowed[ds, doc] = ref, expected
    check(bool(allowed), "No eligible document")
    eligible = {key: value for key, value in allowed.items() if general(value[0])}
    check(bool(eligible), "No general rules for this question")
    datasets = sorted({ds for ds, _ in eligible})
    hits = chunks(
        client.post(
            "/api/v1/retrieval",
            json={
                "question": QUESTION,
                "dataset_ids": datasets,
                "document_ids": [doc for _, doc in eligible],
                "page": 1,
                "page_size": 10,
                "similarity_threshold": 0.2,
                "keywords_similarity_weight": 0.7,
                "highlight": False,
                "include_knowledge_compilation": False,
            },
        )
    )
    check(bool(hits), "No matching rule")
    for hit in hits:
        verify_hit(hit, eligible)
    top = hits[0]
    ref, locations = eligible[top["dataset_id"], top["document_id"]]
    return {
        "datasets": len(datasets),
        "documents": len(allowed),
        "chunks": sum(len(loc) for _, loc in allowed.values()),
        "hits": len(hits),
        "citation": {
            "question": QUESTION,
            "title": ref["title"],
            "url": ref["url"],
            "version": ref["version"],
            "chunkHash": locations[top["id"]],
        },
    }


def inspect_indexes(versions, sessions, credentials):
    token = credentials.get("rag")
    check(
        isinstance(token, str)
        and token.isascii()
        and token.isprintable()
        and token
        and " " not in token,
        "Invalid RAGFlow configuration",
    )
    with httpx.Client(
        base_url="http://gard-local-es01-1:9200",
        trust_env=False,
        timeout=10,
        auth=(credentials["esUser"], credentials["esPassword"]),
    ) as es:
        catalogue = lots(es, [v for v in versions if v["kind"] == "lot"], sessions)
    with httpx.Client(
        base_url="http://gard-local-ragflow-cpu-1",
        trust_env=False,
        timeout=20,
        headers={"Authorization": "Bearer " + token},
    ) as rag:
        rules = documents(rag, [v for v in versions if v["kind"] == "document"])
    return {"es": catalogue, "rules": rules}
