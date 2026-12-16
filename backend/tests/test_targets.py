from unittest.mock import AsyncMock

import pytest

from gard.digests import chunk_hash
from gard.ingestion.indexes import Documents
from gard.runtime import Fault
from gard.targets import lot_targets


def test_db_owns_unique_pair():
    pairs = [
        lot_targets("gard_python_" + label)
        for label in ("ingestion", "integration", "rehearsal", "daily")
    ]
    assert len({s for pair in pairs for s in pair}) == 8
    assert pairs[-1] == ("gard_python_daily_lots_stage_v1", "gard_python_daily_lots_read")
    assert pairs[0] == ("gard_python_lots_stage_v1", "gard_python_lots_read")
    with pytest.raises(ValueError):
        lot_targets("gard_python")


def test_daily_database_and_cookie_do_not_overlap(monkeypatch):
    from gard.api.common import visitor_cookie
    from gard.db import online

    monkeypatch.setenv("GARD_DATABASE", "gard_python_daily")
    with pytest.raises(ValueError, match="Dedicated"):
        online.settings()
    monkeypatch.setenv("GARD_DAILY", "1")
    monkeypatch.setenv("GARD_ISOLATED_COOKIE", "1")
    assert visitor_cookie() == "gard_daily_visitor"
    monkeypatch.setattr(online, "DAILY", True)
    monkeypatch.setattr(online, "TARGET", "gard_python_daily")
    monkeypatch.setattr(online, "target_config", dict)
    assert online.settings()["dbname"] == "gard_python_daily"
    for name in ("gard_python_integration", "gard_python_rehearsal", "gard_agent", "gard_python"):
        monkeypatch.setenv("GARD_DATABASE", name)
        with pytest.raises(ValueError, match="Dedicated"):
            online.settings()


async def test_other_database_cannot_verify_or_remove():
    docs = Documents(None)
    row = {
        "metadata": {"owner": "gard-python", "index": "gard_python_rehearsal_lots_stage_v1"},
        "ref": {},
        "kind": "lot",
    }
    for fn in (docs.verify, docs.remove):
        with pytest.raises(ValueError, match="Wrong database"):
            await fn(row)


def chunk(key, text):
    return {"id": key, "document_id": "d", "dataset_id": "s", "content": text}


@pytest.mark.parametrize("after", ["prior", "partial", "removed", "new", "conflict", "missing"])
async def test_reconcile_pair(after):
    docs = Documents(None)
    docs.owned = AsyncMock(return_value=("demo", "s"))
    pieces = [chunk("a", "one"), chunk("b", "two"), chunk("c", "three")]
    target = {
        "datasetId": "s",
        "documentId": "d",
        "locations": [{"chunkId": c["id"], "hash": chunk_hash(c["content"])} for c in pieces],
    }
    state = {
        "prior": pieces[:],
        "partial": pieces[1:],
        "removed": pieces[2:],
        "new": [pieces[2], chunk("n", "joined")],
        "conflict": [pieces[2], chunk("n", "unexpected")],
        "missing": pieces[:2],
    }[after]
    docs.read = AsyncMock(side_effect=lambda *_: state[:])

    async def remote(method, url, body):
        if method == "DELETE":
            assert set(body["chunk_ids"]) <= {"a", "b"}
            state[:] = [c for c in state if c["id"] not in body["chunk_ids"]]
        if method == "POST":
            assert body["content"] == "joined"
            added = chunk("n", "joined")
            state.append(added)
            return {"chunk": added}

    docs.request = AsyncMock(side_effect=remote)
    blocks = [{"text": "joined", "location": "page:1"}, {"text": "three", "location": "page:2"}]
    if after in {"conflict", "missing"}:
        with pytest.raises(Fault, match="UNVERIFIED_RETRIEVAL"):
            await docs.replace("fake", target, ["a", "b"], blocks)
        docs.request.assert_not_awaited()
    else:
        receipt = await docs.replace("fake", target, ["a", "b"], blocks)
        calls = docs.request.await_count
        assert await docs.replace("fake", target, ["a", "b"], blocks) == receipt
        assert docs.request.await_count == calls
        assert {row["id"] for row in state} == {"n", "c"}
