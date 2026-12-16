"""Read only the active PostgreSQL release heads through their own ES read aliases."""

import math
import os
import unicodedata
from collections import defaultdict
from contextlib import contextmanager
from contextvars import ContextVar
from typing import Annotated

import httpx
from pydantic import Field

from gard.digests import document_id, lot_fingerprint
from gard.probes import ALIAS, INDEX, valid_vector
from gard.runtime import Fault, Tool
from gard.schemas import AuctionId, LotDocument, LotPassage, LotQuery, LotRef, LotSummary, WireModel
from gard.schemas.lots import Search
from gard.targets import lot_targets

PY_INDEX, PY_ALIAS = lot_targets(os.getenv("GARD_DATABASE", "gard_python_qa"))
MODEL = "Qwen/Qwen3-Embedding-0.6B"
WINDOW = 40
FIELDS = ("eventId", "sessionId", "title", "artistName", "itemCode", "creationYear")
VECTOR = Annotated[list[float], Field(min_length=1024, max_length=1024)]


class SearchInput(WireModel):
    query: LotQuery
    sessions: list[AuctionId] | None = Field(default=None, max_length=50)
    vector: VECTOR | None = None


class SimilarInput(SearchInput):
    ref: LotRef


class LotPage(WireModel):
    items: list[LotSummary] = Field(max_length=6)
    total: int = Field(ge=0, le=5000)


class Detail(LotSummary):
    passages: list[LotPassage] = Field(max_length=256)


def summary(doc):
    return {key: doc[key] for key in ("lotId", "recordVersion", "sourceUrl", *FIELDS) if key in doc}


def reference(doc):
    return {key: doc[key] for key in ("lotId", "recordVersion")}


def detail(doc):
    passages = doc["passages"]
    facts = []
    for feature in doc.get("extraction", {}).get("features", []):
        if len(facts) >= min(10, 256 - len(passages)):
            break
        if feature["basis"] != "fact":
            continue
        kind = feature["kind"]
        evidence = {"kind": "depiction" if kind == "quantity" else kind, "quote": feature["quote"]}
        if evidence not in passages and evidence not in facts:
            facts.append(evidence)
    return {**summary(doc), "passages": facts + passages}


def changed():
    return Fault("CATALOGUE_CHANGED", retryable=True)


def require(ok):
    if not ok:
        raise Fault("RETRIEVAL_RESPONSE")


def _index(version):
    metadata = version.get("metadata") or {}
    if metadata.get("owner") == "gard-python":
        require(metadata.get("index") == PY_INDEX)
        return PY_INDEX
    return INDEX


def active(rows):
    if len(rows) > 5000:
        raise Fault("CATALOGUE_LIMIT")
    versions = {}
    lots = set()
    catalogue = set()
    for row in rows:
        ref = LotRef.model_validate(row["ref"]).wire()
        require(ref["lotId"] not in lots and row["catalogue_key"] not in catalogue)
        require(row["source_key"] == "lot:" + ref["lotId"])
        _index(row)
        versions[document_id(ref)] = row
        catalogue.add(row["catalogue_key"])
        lots.add(ref["lotId"])
    return versions


def verify(hit, version, sessions):
    """Recompute the Node fingerprint after validating field-level quote offsets."""
    try:
        item = LotDocument.model_validate(hit["_source"]).wire()
        require(hit["_index"] == _index(version))
        require(hit["_id"] == document_id(version["ref"]) == document_id(item))
        require(sessions.get(item["sessionId"]) == item["eventId"])
        require(version["catalogue_key"] == f"{item['sessionId']}:{item['itemCode']}")
        embedding = None
        if item["vector"] is not None:
            require(len(item["vector"]) == 1024 and item["embeddingModel"] == MODEL)
            embedding = {"model": MODEL, "dimensions": 1024}
        expected = lot_fingerprint(item, embedding)
        require(
            all(
                expected[k] == item[k]
                for k in ("catalogueText", "embeddingKey", "contentHash", "recordVersion")
            )
        )
        return item
    except (KeyError, TypeError, ValueError):
        raise Fault("RETRIEVAL_RESPONSE") from None


async def embed(text):
    try:
        async with httpx.AsyncClient(trust_env=False, timeout=9) as client:
            response = await client.post(
                "http://gard-local-tei-1/embed", json={"inputs": text, "truncate": False}
            )
            response.raise_for_status()
            (vector,) = response.json()
            require(valid_vector(vector) and len(vector) == 1024)
            return vector
    except (httpx.HTTPError, TypeError, ValueError):
        raise Fault("EMBEDDING_UNAVAILABLE", retryable=True) from None


async def _search(index, body):
    if index == PY_INDEX:
        options = {"headers": {"Authorization": "ApiKey " + os.environ["PYTHON_ES_API_KEY"]}}
        alias = PY_ALIAS
    elif index == INDEX:
        options = {"auth": (os.environ["LOT_ES_USER"], os.environ["LOT_ES_PASSWORD"])}
        alias = ALIAS
    else:
        raise Fault("RETRIEVAL_RESPONSE")
    async with httpx.AsyncClient(trust_env=False, timeout=6, **options) as client:
        response = await client.post(
            "http://gard-local-es01-1:9200/" + alias + "/_search", json=body
        )
        response.raise_for_status()
        data = response.json()
    hits = data["hits"]["hits"]
    total = data["hits"]["total"]
    require(data["timed_out"] is False and data["_shards"]["failed"] == 0)
    require(total["relation"] == "eq" and len(hits) == total["value"] <= body["size"])
    return hits


async def check_aliases(pool, published):
    versions = active(await published(pool, "lot"))
    if not versions:
        raise Fault("EMPTY_CATALOGUE")
    probes = {}
    for key, version in versions.items():
        probes.setdefault(_index(version), key)
    for index, key in probes.items():
        hits = await _search(
            index,
            {
                "size": 1,
                "query": {"ids": {"values": [key]}},
                "track_total_hits": True,
                "_source": False,
            },
        )
        require(len(hits) == 1 and hits[0]["_id"] == key and hits[0]["_index"] == index)


def allowed(item, query, sessions=None):
    return (
        all(k not in query or item.get(k) == query[k] for k in FIELDS)
        and item["lotId"] not in query.get("exclude", [])
        and item["itemCode"] not in query.get("excludeItemCodes", [])
        and (sessions is None or item["sessionId"] in sessions)
        and (
            "text" not in query
            or any(
                query["text"] in line
                for line in [item["title"], *(p["quote"] for p in item["passages"])]
            )
        )
    )


def _probe(ids, q, sessions, vector, terms):
    filters = [{"ids": {"values": ids}}]
    if sessions is not None:
        filters.append({"terms": {"sessionId": sessions}})
    for key in FIELDS:
        if key in q:
            filters.append({"term": {"title.exact" if key == "title" else key: q[key]}})
    excluded = [
        {"terms": {field: q[key]}}
        for field, key in (("lotId", "exclude"), ("itemCode", "excludeItemCodes"))
        if q.get(key)
    ]
    must = []
    if q.get("text"):
        # Exact substring is checked again against each original quote.
        pattern = q["text"].replace("\\", "\\\\").replace("*", "\\*").replace("?", "\\?")
        must.append(
            {
                "bool": {
                    "should": [
                        {"wildcard": {"title.exact": "*" + pattern + "*"}},
                        {"match_phrase": {"catalogueText": q["text"]}},
                    ]
                }
            }
        )
    if terms:
        must.append({"multi_match": {"query": terms, "fields": ["title^3", "catalogueText"]}})
    base = {"bool": {"filter": filters, "must_not": excluded, "must": must}}
    if vector is None:
        return base
    filters.extend([{"term": {"embeddingModel": MODEL}}, {"exists": {"field": "vector"}}])
    return {
        "script_score": {
            "query": base,
            "script": {
                "source": "cosineSimilarity(params.v, 'vector') + 1.0",
                "params": {"v": vector},
            },
        }
    }


def _hint(item, text):
    if not text:
        return 0

    def norm(value):
        return unicodedata.normalize("NFKC", value).lower()

    return (
        0.001
        if any(
            f["basis"] == "inference" and norm(f["value"]) in norm(text)
            for f in item.get("extraction", {}).get("features", [])
        )
        else 0
    )


_reserve = ContextVar("lot_search_reserve", default=None)


@contextmanager
def search_budget(reserve):
    """Keep the caller's lease callback out of the tool payload and the graph state."""
    token = _reserve.set(reserve)
    try:
        yield
    finally:
        _reserve.reset(token)


class Snapshot:
    def __init__(self, versions, sessions):
        self.versions = versions
        self.sessions = sessions
        self.docs = {}
        self.first_request = True

    async def fetch(self, ids, q, sessions=None, vector=None, terms=None, *, hydrate=True):
        ranks = {}
        by_index = defaultdict(list)
        for key in ids:
            by_index[_index(self.versions[key])].append(key)
        for index, keys in by_index.items():
            query = _probe(keys, q, sessions, vector, terms)
            body = {
                "size": len(keys),
                "query": query,
                "track_total_hits": True,
                "sort": ["_score", {"lotId": "asc"}],
                "_source": hydrate,
            }
            allowed_ids = set(keys)
            # Runtime.call reserves the first request. Each extra alias, ranking
            # channel and hydration window must acquire a fresh global grant.
            if not self.first_request:
                reserve = _reserve.get()
                if not reserve or not await reserve("tool"):
                    raise Fault("BUDGET_EXHAUSTED")
            self.first_request = False
            for hit in await _search(index, body):
                key = hit["_id"]
                score = hit["_score"]
                require(key in allowed_ids and key not in ranks and hit["_index"] == index)
                require(type(score) in (int, float) and math.isfinite(score))
                if hydrate:
                    doc = verify(hit, self.versions[key], self.sessions)
                    require(allowed(doc, q, sessions))
                    require(vector is None or doc["vector"] is not None)
                    self.docs[key] = doc
                ranks[key] = score
        return sorted(ranks, key=lambda key: (-ranks[key], key))

    async def read(self, ref):
        key = document_id(ref)
        if key not in self.versions or not await self.fetch([key], {}):
            raise changed()
        return self.docs[key]

    async def page(self, args):
        q = args.query.wire()
        seed = isinstance(args, SimilarInput)
        vector = args.vector
        if seed:
            require(not q.get("semanticText") and vector is None)
            doc = await self.read(args.ref.wire())
            vector = doc["vector"]
            require(vector is not None)
            q["exclude"] = [*q["exclude"], doc["lotId"]]
        else:
            require(not q.get("similarityText"))
            require(bool(q.get("semanticText")) == (vector is not None))
        require(vector is None or valid_vector(vector))
        terms = q.get("similarityText") or q.get("semanticText")
        require(q["limit"] <= 6)
        # Fuse rank positions rather than ES scores with different scales.
        scores = defaultdict(float)
        choices = [(vector, None)] if vector is not None else []
        if not seed or terms:
            choices.append((None, terms))
        for vec, text in choices:
            ordered = await self.fetch(
                self.versions, q, args.sessions, vec, text, hydrate=len(self.versions) <= WINDOW
            )
            for i, key in enumerate(ordered):
                scores[key] += 1 / (61 + i)
        ranked = sorted(scores, key=lambda key: (-scores[key], key))
        offset = q.get("offset", 0)
        first = offset // WINDOW * WINDOW
        results = []
        # A model tag may only break ties within a fixed window, never add a match.
        for at in range(first, min(offset + q["limit"], len(ranked)), WINDOW):
            window = ranked[at : at + WINDOW]
            if len(self.versions) > WINDOW:
                hydrated = await self.fetch(window, {})
                require(set(hydrated) == set(window))
            require(all(allowed(self.docs[key], q, args.sessions) for key in window))
            window.sort(key=lambda k: -(scores[k] + _hint(self.docs[k], terms)))
            results.extend(summary(self.docs[k]) for k in window)
        start = offset - first
        return {"items": results[start : start + q["limit"]], "total": len(ranked)}


def tools(pool, published):
    async def query(args):
        try:
            before = active(await published(pool, "lot"))
            async with pool.connection() as db:
                rows = await (
                    await db.execute("""SELECT a.id,a.event_id FROM app.auctions a
                    JOIN app.auction_events e ON e.id=a.event_id WHERE NOT a.is_demo AND NOT e.is_demo""")
                ).fetchall()
            snapshot = Snapshot(before, {s["id"]: s["event_id"] for s in rows})
            result = (
                detail(await snapshot.read(args.wire()))
                if isinstance(args, LotRef)
                else await snapshot.page(args)
            )
            after = active(await published(pool, "lot"))
            if before.keys() != after.keys():
                raise changed()
            return result
        except httpx.HTTPError:
            raise Fault("RETRIEVAL_UNAVAILABLE", retryable=True) from None
        except (KeyError, TypeError, ValueError):
            raise Fault("RETRIEVAL_RESPONSE") from None

    return (
        Tool("search_lots", ("auction",), SearchInput, LotPage, query),
        Tool("get_lot_detail", ("auction",), LotRef, Detail, query),
        Tool("find_similar_lots", ("auction",), SimilarInput, LotPage, query),
        Tool("embed_lot_query", ("auction",), Search, VECTOR, embed),
    )
