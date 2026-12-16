"""Published benchmark, real PostgreSQL catalogue and synthetic ES/TEI transports."""

import json
import math
import os
from unittest.mock import AsyncMock

import httpx
import pytest

from gard import evaluate as ev
from gard.agents import lot_search as lots
from gard.db.online import open_pool
from gard.digests import document_id, lot_fingerprint
from gard.runtime import Fault


def test_node_gold_and_binary_ndcg():
    manifest, gold = ev.benchmark()
    assert len(manifest) == 35 and len(gold) == 16
    assert any(len(q["relevant"]) > 1 for q in gold)
    for q in gold:
        assert ev.quality(q["relevant"], q["relevant"]) == {"recall": 1, "ndcg": 1}
    assert ev.quality(["x", "a", "a", "b"], ["a", "b"], 2) == {
        "recall": 0.5,
        "ndcg": 1 / math.log2(3) / (1 + 1 / math.log2(3)),
    }
    assert ev.quality(["a", "a", "b"], ["a", "b"], 3) == {"recall": 1, "ndcg": 1}
    for invalid in ([], ["x", "x"]):
        with pytest.raises(ValueError):
            ev.quality(["x"], invalid)
    assert ev.fusion(["a", "b"], ["b", "c"]) == ["b", "a", "c"]


def samples(monkeypatch):
    reviewed, gold = ev.benchmark()
    hits, heads = {}, []
    for i, (key, ref) in enumerate(reviewed.items(), 1):
        row = {k: v for k, v in ref.items() if k not in {"evidence", "sha256"}}
        row["passages"] = [
            {"kind": ev.PASSAGES[k], "quote": v} for k, v in ref.get("evidence", {}).items()
        ]
        fp = lot_fingerprint(row, {"model": lots.MODEL, "dimensions": 1024})
        fp.pop("artwork")
        if "sha256" in ref:
            ref["sha256"] = fp["contentHash"]
        row.update(**fp, embeddingModel=lots.MODEL, vector=[1.0] + [0.0] * 1023)
        heads.append(
            {
                "source_key": "lot:" + key,
                "catalogue_key": str(row["sessionId"]) + ":" + str(row["itemCode"]),
                "ref": lots.reference(row),
            }
        )
        hits[document_id(row)] = {
            "_source": row,
            "_id": document_id(row),
            "_index": lots.INDEX,
            "_score": 1 / i,
        }

    async def search(index, body):
        assert index == lots.INDEX and body["size"] == 35
        return list(hits.values())

    monkeypatch.setattr(lots, "_search", AsyncMock(side_effect=search))
    monkeypatch.setattr(lots, "embed", AsyncMock(return_value=[1.0] + [0.0] * 1023))
    monkeypatch.setattr(ev.catalogue, "published", AsyncMock(return_value=heads))
    monkeypatch.setattr(ev, "benchmark", lambda: (reviewed, gold))
    return reviewed, gold, hits


@pytest.fixture
async def pool():
    if os.getenv("GARD_DATABASE") != "gard_python_api":
        pytest.skip("isolated API database only")
    async with open_pool() as db:
        yield db


async def test_full_gold_runs_real_tool_and_four_comparisons(pool, monkeypatch):
    _, gold, _ = samples(monkeypatch)
    monkeypatch.setattr(ev, "rerank", AsyncMock(return_value=list(range(10))))
    async with ev.ReadOnly(pool).connection() as db:
        assert (await (await db.execute("SHOW transaction_read_only")).fetchone())[
            "transaction_read_only"
        ] == "on"
    report = await ev.evaluate(pool, comparisons=True)
    assert not report["errors"]
    assert report["queries"] == 16 and report["items"] == 35
    assert lots._search.await_count == 1 + 16 * 3
    assert ev.rerank.await_count == 16
    assert lots.embed.await_count == report["documentVectors"] + 16
    assert report["features"]["typedReplayHits"] == report["features"]["evidenceHits"] == 5
    assert report["features"]["extractionHits"] == 0
    assert report["features"]["themeGold"] == 0
    assert set(report["means"]) == {"online", *ev.COMPARISONS}
    assert all(
        0 < values["recall"] < 1 and 0 < values["ndcg"] < 1 for values in report["means"].values()
    )
    assert report["means"]["hybrid"] == report["means"]["reranked"]
    assert gold[0]["query"] not in json.dumps(report, ensure_ascii=False)
    assert gold[0]["relevant"][0] not in json.dumps(report)


async def test_tool_failure_is_redacted_and_never_becomes_a_miss(pool, monkeypatch):
    _, gold, _ = samples(monkeypatch)

    async def embed(q):
        if q == gold[1]["query"]:
            raise Fault("private note / text")
        return [1.0] + [0.0] * 1023

    monkeypatch.setattr(lots, "embed", AsyncMock(side_effect=embed))
    report = await ev.evaluate(pool)
    assert lots.embed.await_count == 16
    assert report["errors"] == [{"case": 2, "code": "EVALUATION_FAILED"}]
    assert report["means"] == {"online": None}
    assert 2 not in report["incompleteRecall"]["online"]
    assert "private" not in json.dumps(report)


async def test_missing_head_and_changed_checksum_fail_closed(pool, monkeypatch):
    reviewed, _, _ = samples(monkeypatch)
    batch = next(v for v in reviewed.values() if "sha256" in v)
    batch["sha256"] = "0" * 64
    with pytest.raises(Fault, match="FIXTURE_MISMATCH"):
        await ev.evaluate(pool)
    ev.catalogue.published.return_value.pop()
    with pytest.raises(Fault, match="MISSING_RELEASE"):
        await ev.evaluate(pool)
    assert not lots.embed.await_count


async def test_rerank_rejects_duplicate_indices(monkeypatch):
    result = httpx.Response(
        200,
        request=httpx.Request("POST", "https://example.invalid/"),
        json=[{"index": 0, "score": 0.75}, {"index": 0, "score": 0.5}],
    )
    monkeypatch.setattr(httpx.AsyncClient, "post", AsyncMock(return_value=result))
    with pytest.raises(Fault, match="RERANK_OUTPUT"):
        await ev.rerank("a", ["x", "y"])
