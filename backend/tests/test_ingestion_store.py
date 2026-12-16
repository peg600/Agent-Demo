"""Run in the independent ingestion database with mockable index boundaries."""

import asyncio
import os
import sys
from hashlib import sha256
from time import monotonic
from uuid import uuid4

import pytest
from psycopg.types.json import Jsonb

from gard.db.online import open_pool
from gard.ingestion.release import Releases, one
from gard.ingestion.store import Store
from gard.runtime import Fault, Owner, Runtime

pytestmark = pytest.mark.skipif(
    os.getenv("GARD_DATABASE") != "gard_python_ingestion",
    reason="Requires isolated ingestion suite",
)

CAT = {"sessionId": "gd-2026-cn006-008-024", "itemCode": 900000 + uuid4().int % 999999}


def sample(key):
    return {"sourceKey": key, "input": {"name": "fixture"}}


def lot(key, version="a"):
    return {"lotId": key[4:], "recordVersion": version * 64}


async def ok(_):
    return True


@pytest.fixture
async def batch():
    nonce = uuid4().hex
    key = "lot:9" + str(int(nonce, 16))[:22]
    doc = "file:python-" + sha256(nonce.encode()).hexdigest()
    strategy = "python-test-" + nonce
    async with open_pool() as pool, pool.connection() as db:
        assert (await one(db, "SELECT current_database() AS name"))[
            "name"
        ] == "gard_python_ingestion"
        try:
            yield Store(pool, strategy=strategy), Releases(pool), db, key, doc
        finally:
            # Only this fixture's random strategy and two fresh synthetic sources.
            async with db.transaction():
                for table in ("actions", "steps", "files"):
                    await db.execute(
                        "DELETE FROM app.ingestion_"
                        + table
                        + """ WHERE item_id IN
                        (SELECT i.id FROM app.ingestion_items i JOIN app.ingestion_jobs j ON j.id=i.job_id
                        WHERE j.strategy=%s)""",
                        (strategy,),
                    )
                await db.execute(
                    "DELETE FROM app.ingestion_items WHERE job_id IN (SELECT id FROM app.ingestion_jobs WHERE strategy=%s)",
                    (strategy,),
                )
                await db.execute("DELETE FROM app.ingestion_jobs WHERE strategy=%s", (strategy,))
                await db.execute(
                    "DELETE FROM app.release_versions WHERE source_key IN (%s,%s)", (key, doc)
                )
                await db.execute(
                    "DELETE FROM app.release_heads WHERE source_key IN (%s,%s)", (key, doc)
                )


async def expire(db, c):
    await db.execute(
        "UPDATE app.ingestion_items SET lease_until=clock_timestamp() WHERE id=%s", (c["itemId"],)
    )


async def test_process_heartbeat_then_crash_and_takeover(batch):
    store, _, _, key, _ = batch
    job = await store.enqueue([sample(key)])
    # Real process, queue, lease, and step cache. Hold just the external work.
    program = """
import asyncio,sys
from gard.db.online import open_pool
from gard.ingestion import worker
from gard.ingestion.store import Store

class Observed(Store):
    async def renew(self,claim):
        ok=await super().renew(claim)
        assert ok
        print("renewed",flush=True)
        return ok

async def blocked(store,claim,documents):
    await store.stage(claim,"segment",{"v":1},lambda:asyncio.sleep(0,result=[{"text":"done"}]))
    await asyncio.Event().wait()

async def main():
    print("loaded",flush=True)
    worker.process=blocked
    async with open_pool() as pool:
        await worker.work(Observed(pool,strategy=sys.argv[1],lease_seconds=3),None,sys.argv[2])
asyncio.run(main())
"""
    p = await asyncio.create_subprocess_exec(
        sys.executable,
        "-B",
        "-c",
        program,
        store.strategy,
        str(job),
        stdout=asyncio.subprocess.PIPE,
    )
    try:
        # A cold import of LangGraph from a Windows Docker bind mount can be slow.
        assert await asyncio.wait_for(p.stdout.readline(), 90) == b"loaded\n"
        for _ in range(4):
            assert await asyncio.wait_for(p.stdout.readline(), 8) == b"renewed\n"
        assert await store.claim(job) is None
    finally:
        if p.returncode is None:
            p.kill()
        await p.wait()
    for _ in range(40):
        await asyncio.sleep(0.15)
        takeover = await store.claim(job)
        if takeover:
            break
    assert takeover and takeover["attempt"] == 2
    assert await store.stage(
        takeover, "segment", {"v": 1}, lambda: pytest.fail("duplicate step")
    ) == [{"text": "done"}]


async def test_enqueue_claim_recovery_and_partial_retry(batch):
    store, _, db, key, doc = batch
    assert await store.health() == {"ready": True}
    payload = [sample(key), sample(doc)]
    a, b = await asyncio.gather(store.enqueue(payload), store.enqueue(payload))
    assert a == b
    with pytest.raises(ValueError, match="conflict"):
        await store.enqueue(
            [sample(key)],
            (await one(db, "SELECT request_key FROM app.ingestion_jobs WHERE id=%s", (a,)))[
                "request_key"
            ],
        )
    first, second = await asyncio.gather(store.claim(a), store.claim(a))
    assert first["itemId"] != second["itemId"] and await store.claim(a) is None
    assert await store.finish(second, "needs_review", report={"issues": ["manual"]})
    calls = 0

    async def compute():
        nonlocal calls
        calls += 1
        return [{"text": "verified"}]

    assert await store.stage(first, "segment", {"v": 1}, compute) == [{"text": "verified"}]
    await expire(db, first)
    new = await store.claim(a)
    assert (
        new["attempt"] == 2 and not await store.renew(first) and not await store.fail(first, "OLD")
    )
    assert (
        await store.stage(new, "segment", {"v": 1}, compute) == [{"text": "verified"}]
        and calls == 1
    )
    assert await store.fail(new, "NETWORK")
    assert (await store.status(a))["state"] == "partial"
    assert not await store.retry(a, second["itemId"])
    assert await store.retry(a, first["itemId"])
    retry = await store.claim(a)
    await store.stage(retry, "segment", {"v": 2}, compute)
    assert calls == 2
    await expire(db, retry)
    assert await store.claim(a) is None
    assert (await store.status(a))["failed"] == 1
    assert await store.retry(a)
    assert (await store.claim(a))["attempt"] == 4


async def test_journal_reuse_tamper_and_cross_attempt_budget(batch):
    store, _, db, key, _ = batch
    store.limits["model"] = 1
    job = await store.enqueue([sample(key)])
    c = await store.claim(job)
    counter = 0

    async def model():
        nonlocal counter
        counter += 1
        return {"kind": "rule"}

    result = await store.perform(c, "model", "classify", {"a": 1, "b": None}, model)
    assert (
        await store.perform(c, "model", "classify", {"b": None, "a": 1}, model) == result
        and counter == 1
    )
    await expire(db, c)
    c = await store.claim(job)
    with pytest.raises(Fault, match="BUDGET"):
        await store.perform(c, "model", "classify", {"a": 2}, model)
    await db.execute(
        "UPDATE app.ingestion_actions SET artifact='{}' WHERE item_id=%s", (c["itemId"],)
    )
    with pytest.raises(ValueError, match="Damaged"):
        await store.perform(c, "model", "classify", {"a": 1, "b": None}, model)
    assert await store.cancel(job)
    assert not await store.renew(c)
    assert not await store.retry(job)


async def test_runtime_journal_counters_and_budget(batch):
    store, _, _, key, _ = batch
    store.limits["tool"] = 1
    job = await store.enqueue([sample(key)])
    c = await store.claim(job)
    rt = Runtime(
        "ingestion",
        Owner(kind="ingestion", job_id=job, item_id=c["itemId"], step_id="test"),
        deadline=monotonic() + 10,
        journal=store.journal(c),
    )

    async def infer(event):
        event.update(input_tokens=5, output_tokens=2)
        return 3

    assert await rt.attempt("model", "classify", infer) == 3
    assert await rt.attempt("tool", "search", infer) == 3
    with pytest.raises(Fault, match="BUDGET"):
        await rt.attempt("tool", "search", infer)
    log = await store.actions(job)
    assert [row["result"] for row in log] == ["ok", "ok"]
    assert log[0]["inputTokens"] == 5 and log[0]["outputTokens"] == 2
    assert "artifact" not in log[0]


async def test_stage_approval_publication_and_ownership(batch):
    store, releases, db, key, _ = batch
    job = await store.enqueue([sample(key)])
    c = await store.claim(job)
    ref = lot(key)

    async def write_after_cache_miss():
        return await store.stage(c, "lot_embed", "fixture", lambda: ok(ref))

    assert await store.stage(c, "lot_stage", ref, write_after_cache_miss) is True
    candidate = {"kind": "lot", "ref": ref, "catalogue": CAT}
    with pytest.raises(ValueError, match="Quality"):
        await store.finish(c, candidate=candidate, report={"passed": False})
    assert await store.finish(c, candidate=candidate, report={"passed": True})
    item = (await store.status(job))["items"][0]
    assert item["releaseStatus"] == "verified" and item["report"]["passed"]
    first = item["releaseId"]
    with pytest.raises(ValueError, match="Approval"):
        await releases.publish(first, ok)
    await releases.approve(first)

    async def bad(_):
        return False

    with pytest.raises(ValueError, match="verification"):
        await releases.publish(first, bad)
    assert (await releases.publish(first, ok))["status"] == "published"
    assert (await releases.stage_lot(ref, CAT))["id"] == first
    second = (await releases.stage_lot(lot(key, "b"), CAT))["id"]
    rival = (await releases.stage_lot(lot(key, "c"), CAT))["id"]
    await releases.approve(second)
    await releases.approve(rival)

    async def race(_):
        await releases.publish(second, ok)

    with pytest.raises(ValueError, match="Stale"):
        await releases.publish(rival, race)
    assert not await releases.withdraw(first)
    assert (await releases.get(first))["status"] == "superseded"
    assert await releases.withdraw(second)
    removed = []

    async def remove(row):
        removed.append(row["id"])

    assert await releases.cleanup("lot", remove, source_key=key) == 3
    assert set(removed) == {first, second, rival}
    assert await releases.cleanup("lot", remove, source_key=key) == 0
    await db.execute("UPDATE app.release_versions SET metadata='{}' WHERE id=%s", (first,))
    with pytest.raises(ValueError, match="read-only"):
        await releases.stage_lot(ref, CAT)
    with pytest.raises(ValueError, match="Not a Python"):
        await releases.withdraw(first)


async def test_failed_replacement_keeps_head_and_shared_ref(batch):
    _, releases, db, key, _ = batch
    first = (await releases.stage_lot(lot(key), CAT))["id"]
    await releases.approve(first)
    await releases.publish(first, ok)
    expired = (await releases.stage_lot(lot(key), CAT, expires_at="2000-01-01T00:00:00Z"))["id"]
    await releases.approve(expired)
    with pytest.raises(ValueError, match="window"):
        await releases.publish(expired, ok)
    assert (await releases.get(first))["status"] == "published"
    second = (await releases.stage_lot(lot(key), CAT, metadata={"correction": True}))["id"]
    await releases.approve(second)
    await releases.publish(second, ok)

    async def never(_):
        raise AssertionError("Shared release must not be removed")

    assert await releases.cleanup("lot", never, source_key=key) == 2
    await db.execute(
        "UPDATE app.release_versions SET metadata=%s WHERE id=%s",
        (Jsonb({"owner": "gard-python", "correction": False}), second),
    )
    with pytest.raises(ValueError, match="digest"):
        await releases.withdraw(second)


async def test_remember_late_cancelled_and_document_revision(batch):
    store, releases, db, _, key = batch
    job = await store.enqueue([sample(key)])
    c = await store.claim(job)
    ds = uuid4().hex
    assert await store.cancel(job)
    assert not await store.remember(c, ds)
    seen = []

    async def dispose(item, dataset):
        seen.append((item, dataset))

    assert await store.dispose_cancelled(dispose) == 1
    assert seen == [(c["itemId"], ds)]
    base = await store.enqueue([sample(key)], request_key=uuid4().hex)
    review = await store.claim(base)
    await store.finish(review, "needs_review", report={"issues": ["blank"]})
    with pytest.raises(ValueError, match="Revision"):
        await store.enqueue([sample(key)], supersedes=review["itemId"])
    revision = await store.enqueue(
        [{"sourceKey": key, "input": {"name": "corrected"}}], supersedes=review["itemId"]
    )
    new = await store.claim(revision)
    ds = uuid4().hex
    ref = {
        "documentId": uuid4().hex,
        "datasetId": ds,
        "url": None,
        "title": "fixture",
        "version": "v1",
        "approved": True,
        "effectiveAt": "2000-01-01T00:00:00Z",
        "expiresAt": "2100-01-01T00:00:00Z",
    }
    candidate = {
        "kind": "document",
        "ref": ref,
        "metadata": {"locations": [{"chunkId": "chunk", "hash": "b" * 64}]},
    }
    with pytest.raises(ValueError, match="Wrong dataset"):
        await store.finish(new, candidate=candidate, report={"passed": True})
    assert await store.remember(new, ds)
    assert await store.finish(new, candidate=candidate, report={"passed": True})
    identifier = (await store.status(revision))["items"][0]["releaseId"]
    assert (await releases.get(identifier))["kind"] == "document"
    await releases.approve(identifier)
    scope = {"kind": "session", "eventId": "gd-2026-cn006", "sessionId": CAT["sessionId"]}
    for change in [
        {"kind": "general", "role": "buyer"},
        {"kind": "general", "channel": "online"},
        scope,
        scope | {"lotId": "1126060272"},
    ]:
        await db.execute(
            "UPDATE app.release_versions SET ref=jsonb_set(ref,'{scope}',%s) WHERE id=%s",
            (Jsonb(change), identifier),
        )
        with pytest.raises(ValueError, match="digest"):
            await releases.publish(identifier, ok)
    assert (await one(db, "SELECT current_id FROM app.release_heads WHERE source_key=%s", (key,)))[
        "current_id"
    ] is None


async def test_three_outcomes_in_one_job(batch):
    store, _, _, key, document = batch
    job = await store.enqueue([sample(key), sample(document), sample("invalid:" + uuid4().hex)])
    staged, problem, error = [await store.claim(job) for _ in range(3)]
    assert await store.finish(
        staged,
        candidate={"kind": "lot", "ref": lot(key), "catalogue": CAT},
        report={"passed": True},
    )
    assert await store.finish(problem, "needs_review", report={"issues": ["manual"]})
    assert await store.fail(error, "TEMPORARY")
    summary = await store.status(job)
    assert summary["state"] == "partial" and summary["total"] == 3
    assert summary["failed"] == summary["staged"] == summary["needsReview"] == 1
    assert await store.retry(job)
    assert (await store.claim(job))["itemId"] == error["itemId"]


async def test_cancel_inflight_and_reconcile_orphan(batch):
    store, releases, _, key, _ = batch
    job = await store.enqueue([sample(key)])
    c = await store.claim(job)
    entered = asyncio.Event()
    resume = asyncio.Event()

    async def delayed():
        entered.set()
        await resume.wait()
        return "late"

    task = asyncio.create_task(store.stage(c, "lot_stage", lot(key), delayed))
    await asyncio.wait_for(entered.wait(), 2)
    assert await store.cancel(job)
    resume.set()
    with pytest.raises(Fault, match="CANCELLED"):
        await task
    removed = []

    async def cleanup(ref):
        removed.append(ref)
        return True

    assert await releases.cleanup_lot_orphans(cleanup, source_key=key) == 1
    assert removed == [lot(key)]
    assert (await store.status(job))["state"] == "cancelled"
