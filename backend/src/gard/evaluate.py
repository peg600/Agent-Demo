"""Read-only I7-04 benchmark on the published, reviewed autumn catalogue.

python -m gard.evaluate [--compare]. Only the aggregate report leaves the process.
"""

import argparse
import asyncio
import json
import math
from collections import Counter, defaultdict
from contextlib import asynccontextmanager
from pathlib import Path
from time import monotonic

import httpx
from pydantic import TypeAdapter

from gard.agents import catalogue
from gard.agents import lot_search as lots
from gard.agents.policy import Score
from gard.db.online import open_pool
from gard.digests import lot_fingerprint
from gard.ingestion.features import extract_lot
from gard.runtime import Fault, Owner, Runtime

FIXTURES = Path("/project/tests/fixtures/guardian-autumn-2026")
K = 5
COMPARISONS = ("whole", "hybrid", "withBackground", "reranked")
PASSAGES = {
    "dedicatee": "dedicatee",
    "provenance": "provenance",
    "fish": "depiction",
    "negation": "negation",
    "age": "age",
}


def quality(order, relevant, k=K):
    """Same binary NDCG, unique-ID cutoff and recall denominator as lot-eval.mjs."""
    truth = set(relevant)
    if not truth or len(truth) != len(relevant) or type(k) is not int or k < 1:
        raise ValueError("Invalid benchmark")
    top = list(dict.fromkeys(order))[:k]

    def dcg(ids):
        return sum(1 / math.log2(i + 2) for i, value in enumerate(ids) if value in truth)

    return {
        "recall": len(truth.intersection(top)) / len(truth),
        "ndcg": dcg(top) / dcg(relevant[:k]),
    }


def benchmark(root=FIXTURES):
    def read(file):
        return json.loads((root / file).read_text(encoding="utf-8"))

    manifest = {}
    for file, count in (("lots.json", 5), ("painting-30.json", 30)):
        batch = read(file)
        if len(batch["lots"]) != count:
            raise Fault("INVALID_FIXTURE")
        for row in batch["lots"]:
            if row["lotId"] in manifest or (count == 30 and not row.get("sha256")):
                raise Fault("INVALID_FIXTURE")
            manifest[row["lotId"]] = {"eventId": batch["eventId"], **row}
    labels = [r["evidence"] for r in manifest.values() if "evidence" in r]
    if len(labels) != 1 or labels[0].keys() != PASSAGES.keys() or not all(labels[0].values()):
        raise Fault("INVALID_FIXTURE")
    gold = read("lot-retrieval-gold.json")
    if len(gold) != 16 or len({q["query"].strip() for q in gold}) != len(gold):
        raise Fault("INVALID_FIXTURE")
    for q in gold:
        ids = q["relevant"]
        if (
            not q["query"].strip()
            or not ids
            or len(set(ids)) != len(ids)
            or not set(ids) <= manifest.keys()
        ):
            raise Fault("INVALID_FIXTURE")
    return manifest, gold


class ReadOnly:
    def __init__(self, pool):
        self.pool = pool

    @asynccontextmanager
    async def connection(self):
        async with self.pool.connection() as db, db.transaction():
            await db.execute("SET TRANSACTION READ ONLY")
            yield db


async def replay_annotations(row, evidence):
    # Only replay exactly the five hand-reviewed columns; never treat a free
    # description as trusted input or reclassify a published legacy document.
    columns = [{"kind": PASSAGES[label], "quote": quote} for label, quote in evidence.items()]
    if not all(p in row["passages"] for p in columns):
        return []
    raw = {
        name: row[name]
        for name in (
            "eventId",
            "sessionId",
            "lotId",
            "itemCode",
            "title",
            "artistName",
            "sourceUrl",
        )
    }
    rt = Runtime(
        "ingestion",
        Owner(kind="ingestion", job_id="lot-evaluation", step_id="typed"),
        reserve=allowance,
        deadline=monotonic() + 5,
    )
    result = await extract_lot(rt, {**raw, "passages": columns}, trusted=True)
    if result["review"] or rt.events or result["extraction"]["model"] is not None:
        raise Fault("TYPED_REPLAY_FAILED")
    return result["extraction"]["features"]


def matched(features, kind, quote):
    # The independently reviewed values for person and quantity come from
    # apps/ingestion/src/lot-features.test.ts. A matching quote alone is insufficient.
    expected = {
        "dedicatee": "孙定国",
        "quantity": "四尾",
        "provenance": "直接征集自孙定国先生家属",
    }.get(kind, quote)
    return any(
        f["kind"] == kind
        and f["basis"] == "fact"
        and quote in f["quote"]
        and f["value"] in quote
        and expected in f["value"]
        for f in features
    )


async def features(manifest, docs):
    """Separate fixture annotations, validated extraction spans and ungraded themes."""
    counts = Counter()
    labels = {}
    for row in docs.values():
        ref = manifest[row["lotId"]]
        identity = ("eventId", "sessionId", "lotId", "itemCode", "title", "artistName", "sourceUrl")
        if any(row[key] != ref[key] for key in identity) or (
            "sha256" in ref and row["contentHash"] != ref["sha256"]
        ):
            raise Fault("FIXTURE_MISMATCH")
        items = row.get("extraction", {}).get("features", [])
        counts["documentsWithExtraction"] += int("extraction" in row)
        counts["verifiedFactSpans"] += sum(f["basis"] == "fact" for f in items)
        counts["themeInferences"] += sum(f["kind"] == "theme" for f in items)
        counts["styleInferences"] += sum(f["kind"] == "style" for f in items)
        if "evidence" not in ref:
            continue
        replay = await replay_annotations(row, ref["evidence"])
        for label, quote in ref["evidence"].items():
            kind = PASSAGES[label]
            fact = "quantity" if label == "fish" else kind
            # A pre-annotated passage is evidence, not proof a model extracted it.
            labels[fact] = {
                "annotated": any(
                    p["kind"] == kind and quote in p["quote"] for p in row["passages"]
                ),
                "extracted": matched(items, fact, quote),
                "typedReplay": matched(replay, fact, quote),
            }
    return {
        **counts,
        "labels": labels,
        "gold": len(labels),
        "evidenceHits": sum(v["annotated"] or v["extracted"] for v in labels.values()),
        "typedReplayHits": sum(v["typedReplay"] for v in labels.values()),
        "extractionHits": sum(v["extracted"] for v in labels.values()),
        "themeGold": 0,
    }


async def allowance(kind):
    return kind == "tool"


async def corpus(pool, manifest):
    # Restrict the pool's current heads to the reviewed 35. Unrelated later
    # publications must neither change the denominator nor crowd out the gold.
    async def reviewed(pool, kind):
        rows = await catalogue.published(pool, kind)
        return [r for r in rows if r["ref"]["lotId"] in manifest]

    versions = lots.active(await reviewed(pool, "lot"))
    if len(versions) != len(manifest):
        raise Fault("MISSING_RELEASE")

    async def current(pool, kind):
        rows = await reviewed(pool, kind)
        if lots.active(rows).keys() != versions.keys():
            raise lots.changed()
        return rows

    async with pool.connection() as db:
        sessions = await (
            await db.execute("""SELECT a.id,a.event_id FROM app.auctions a
            JOIN app.auction_events e ON e.id=a.event_id
            WHERE NOT a.is_demo AND NOT e.is_demo AND a.category='painting'""")
        ).fetchall()
    snapshot = lots.Snapshot(versions, {s["id"]: s["event_id"] for s in sessions})
    with lots.search_budget(allowance):
        await snapshot.fetch(versions, {})
    if snapshot.docs.keys() != versions.keys() or any(
        r["vector"] is None for r in snapshot.docs.values()
    ):
        raise Fault("INCOMPLETE_CORPUS")
    return snapshot, current


async def search(registry, number, query):
    allowed = ("embed_lot_query", "search_lots")
    rt = Runtime(
        "auction",
        Owner(kind="chat", run_id="lot-evaluation", task_id=str(number)),
        tools=registry,
        allowed=allowed,
        host=allowed,
        reserve=allowance,
        deadline=monotonic() + 30,
    )
    with lots.search_budget(rt.reserve):
        vector = await rt.call("embed_lot_query", query)
        page = await rt.call(
            "search_lots", {"query": {"semanticText": query, "limit": K}, "vector": vector}
        )
    return [v.lot_id for v in page.items], vector


def fusion(*channels):
    scores = defaultdict(float)
    for channel in channels:
        for i, k in enumerate(channel):
            scores[k] += 1 / (61 + i)
    return sorted(scores, key=lambda k: (-scores[k], k))


async def rerank(query, texts):
    try:
        async with httpx.AsyncClient(trust_env=False, timeout=25) as client:
            result = await client.post(
                "http://gard-local-tei-rerank-1/rerank",
                json={"query": query, "texts": texts, "truncate": True, "raw_scores": False},
            )
            result.raise_for_status()
            scores = TypeAdapter(list[Score]).validate_python(result.json())
        if sorted(s.index for s in scores) != list(range(len(texts))):
            raise Fault("RERANK_OUTPUT")
        return [s.index for s in sorted(scores, key=lambda s: -s.score)]
    except httpx.HTTPError:
        raise Fault("RERANK_UNAVAILABLE") from None
    except ValueError:
        raise Fault("RERANK_OUTPUT") from None


async def comparison_vectors(snapshot):
    cache = {}
    models = {"full": {}, "artwork": {}, "background": {}}
    full = {}
    for row in snapshot.docs.values():
        key = row["lotId"]
        full[key] = "\n".join([row["artistName"], row["title"], row["catalogueText"]])
        # Reproduce the Node benchmark's pre-extraction artwork vector.
        art = lot_fingerprint({k: v for k, v in row.items() if k != "extraction"}, None)["artwork"]
        background = "\n".join(
            p["quote"]
            for p in row["passages"]
            if p["kind"] in {"inscription", "dedicatee", "seal", "provenance"}
        )
        for kind, text in (("full", full[key]), ("artwork", art), ("background", background)):
            if not text:
                continue
            if text not in cache:
                cache[text] = await lots.embed(text)
            models[kind][key] = cache[text]
    return full, models, len(cache)


async def compare(snapshot, query, vector, full, models):
    def ranked(kind):
        def distance(key):
            other = models[kind][key]
            cosine = math.sumprod(vector, other) / (math.hypot(*vector) * math.hypot(*other))
            return -cosine, key

        return sorted(models[kind], key=distance)

    # Use the active aliases read-only. A private scratch index would change BM25
    # statistics and require write privileges that an evaluation must not have.
    with lots.search_budget(allowance):
        matches = await snapshot.fetch(snapshot.versions, {}, terms=query, hydrate=False)
    lexical = [snapshot.docs[k]["lotId"] for k in matches]
    artwork = ranked("artwork")
    hybrid = fusion(artwork, lexical)
    candidates = hybrid[:10]
    indices = await rerank(query, [full[key] for key in candidates])
    return {
        "whole": ranked("full"),
        "hybrid": hybrid,
        "withBackground": fusion(artwork, lexical, ranked("background")),
        "reranked": [candidates[i] for i in indices],
    }


def error_code(exc):
    if isinstance(exc, Fault) and exc.code in {
        "INVALID_FIXTURE",
        "FIXTURE_MISMATCH",
        "TYPED_REPLAY_FAILED",
        "MISSING_RELEASE",
        "INCOMPLETE_CORPUS",
        "CATALOGUE_CHANGED",
        "RETRIEVAL_RESPONSE",
        "RETRIEVAL_UNAVAILABLE",
        "EMBEDDING_UNAVAILABLE",
        "RERANK_UNAVAILABLE",
        "RERANK_OUTPUT",
        "TIMEOUT",
        "BUDGET_EXHAUSTED",
    }:
        return exc.code
    if isinstance(exc, httpx.HTTPError):
        return "RETRIEVAL_UNAVAILABLE"
    return "EVALUATION_FAILED"


async def evaluate(pool, *, comparisons=False):
    manifest, gold = benchmark()
    pool = ReadOnly(pool)
    snapshot, current = await corpus(pool, manifest)
    registry = lots.tools(pool, current)
    report = {
        "k": K,
        "items": len(snapshot.docs),
        "queries": len(gold),
        "features": await features(manifest, snapshot.docs),
    }
    scores = {"online": []}
    errors = []
    if comparisons:
        scores.update({name: [] for name in COMPARISONS})
        full, models, count = await comparison_vectors(snapshot)
        report.update(documentVectors=count, backgroundItems=len(models["background"]))
    for i, case in enumerate(gold, 1):
        query = case["query"]
        try:
            order, vector = await search(registry, i, query)
            scores["online"].append((i, quality(order, case["relevant"])))
            if comparisons:
                for name, order in (await compare(snapshot, query, vector, full, models)).items():
                    scores[name].append((i, quality(order, case["relevant"])))
        except Exception as exc:  # noqa: BLE001 - isolate and redact each retrieval failure
            errors.append({"case": i, "code": error_code(exc)})
    await current(pool, "lot")
    # Never count a failed request as a miss or average over a reduced subset.
    report["means"] = {
        name: {m: sum(v[m] for _, v in entries) / len(gold) for m in ("recall", "ndcg")}
        if len(entries) == len(gold)
        else None
        for name, entries in scores.items()
    }
    report["incompleteRecall"] = {
        name: [i for i, v in entries if v["recall"] < 1] for name, entries in scores.items()
    }
    report["errors"] = errors
    return report


async def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--compare", action="store_true", help="also run the four retrieval comparisons"
    )
    args = parser.parse_args()
    try:
        async with open_pool() as pool:
            report = await evaluate(pool, comparisons=args.compare)
    except Exception as exc:  # noqa: BLE001 - never print SQL, credentials or input text
        report = {"errors": [{"code": error_code(exc)}]}
    print(json.dumps(report, allow_nan=False))
    return int(bool(report["errors"]))


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
