"""Run only in the Python ingestion database. Inject faults at the external commit boundaries."""

import asyncio
import json
import os
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock
from uuid import uuid4

import pytest
from psycopg.types.json import Jsonb

from gard.db.online import open_pool
from gard.digests import action_hash, digest, lot_fingerprint
from gard.ingestion import features, indexes, worker
from gard.ingestion.release import one
from gard.ingestion.store import Store
from gard.runtime import Fault

pytestmark = pytest.mark.skipif(
    os.getenv("GARD_DATABASE") != "gard_python_ingestion",
    reason="Dedicated Python ingestion test database required",
)

FIRST = "买受人办理提货时应携带身份证原件。"
SECOND = "办理时间为每周一。"
THIRD = "请提前预约。"
GOLD = {
    "kind": "paraphrase",
    "query": "领取要带哪种证件？",
    "evidence": ["应携带身份证原件"],
    "answer": "身份证原件",
}
AUTO = {
    "kind": "paraphrase",
    "query": "每周哪天办理？",
    "evidence": ["办理时间为每周一"],
    "answer": "每周一",
}
NEGATIVE = {"kind": "unanswerable", "query": "有停车场吗？", "evidence": [], "answer": ""}


class LostReply(Exception):
    pass


class Model:
    def __init__(self):
        self.calls = []

    async def generate(self, name, schema, system, data, **options):
        self.calls.append(name)
        if name == "offline_questions":
            return {"questions": [AUTO, NEGATIVE]}
        if name == "check_missing_evidence":
            return {"verdicts": ["absent"]}
        if name == "agent_decision":
            assert data["allowed"] == ["merge_context"]
            return {"type": "call_tool", "name": "merge_context", "input": {}}
        if name == "ingestion_confirm":
            return {"type": "finish", "result": "merge_context"}
        if name == "extract_lot_features":
            return {
                "action": "extract",
                "features": [
                    {"part": 0, "kind": "quantity", "value": "四尾", "quote": "绘游鱼四尾"}
                ],
            }
        assert name in {"offline_answers_human", "offline_answers_generated"}
        answers = []
        for example in data:
            q = next(q for q in (GOLD, AUTO, NEGATIVE) if q["query"] == example["query"])
            ok = q["answer"] and any(q["answer"] in s for s in example["passages"])
            answers.append(
                {
                    "index": example["index"],
                    "answer": q["answer"] if ok else "",
                    "quote": q["evidence"][0] if ok else "",
                }
            )
        return {"evaluations": answers}


class Remote(indexes.Documents):
    """The actual replace/write/match implementation runs against a fault-injected transport."""

    def __init__(self, fail):
        super().__init__(None)
        self.fail = fail
        self.chunks = {}
        self.writes = []
        self.index_calls = 0
        self.replace_calls = 0
        self.searches = []
        self.dataset = uuid4().hex
        self.item = None

    def interrupt(self, phase):
        if phase == self.fail:
            self.fail = None
            raise LostReply(phase)

    async def owned(self, item_id):
        assert item_id == self.item
        return "test", self.dataset

    async def index(self, item_id, blocks, remember, recorded=None):
        self.index_calls += 1
        self.item = item_id
        assert await remember(self.dataset)
        return await self.write({"datasetId": self.dataset, "documentId": "doc"}, blocks)

    async def request(self, method, url, data=None):
        assert url.startswith("/" + self.dataset + "/documents/doc/chunks")
        if method == "GET":
            return {"chunks": list(self.chunks.values())}
        if method == "DELETE":
            for key in data["chunk_ids"]:
                self.chunks.pop(key)
                self.interrupt("partial_delete")
            self.interrupt("deleted")
            return {}
        assert method == "POST"
        key = uuid4().hex
        self.chunks[key] = {
            "id": key,
            "content": data["content"],
            "document_id": "doc",
            "dataset_id": self.dataset,
        }
        self.writes.append(data["content"])
        if data["content"] == FIRST + "\n" + SECOND:
            self.interrupt("written")
        return {"chunk": self.chunks[key]}

    async def replace(self, *args):
        self.replace_calls += 1
        self.interrupt("intent")
        return await super().replace(*args)

    async def search(self, target, question):
        await self.match(target)
        if self.replace_calls:
            self.interrupt("retest")
        self.searches.append(question)
        return [
            {"id": key, "text": row["content"]}
            for key, row in self.chunks.items()
            if SECOND in row["content"]
        ]

    async def verify(self, row):
        await self.match({**row["ref"], "locations": row["metadata"]["locations"]})
        self.interrupt("verified")
        return True


@pytest.fixture
async def recovery(tmp_path, monkeypatch):
    nonce = uuid4().hex
    strategy = "recovery-" + nonce
    monkeypatch.setattr(worker, "INBOX", tmp_path)
    model = Model()
    monkeypatch.setattr(worker, "DeepSeek", lambda: model)
    source = {
        "file": "rules.txt",
        "key": "demo-" + nonce,
        "title": "测试须知",
        "url": None,
        "scope": {"kind": "general"},
        "template": "rules",
        "effectiveAt": "2026-01-01T00:00:00Z",
        "expiresAt": "2030-01-01T00:00:00Z",
        "gold": [GOLD],
    }
    (tmp_path / "rules.txt").write_text(f"{FIRST}\f{SECOND}\f{THIRD}", encoding="utf8")
    (tmp_path / "manifest.json").write_text(json.dumps([source]), encoding="utf8")
    async with open_pool() as pool, pool.connection() as db:
        assert (await one(db, "SELECT current_database() AS name"))[
            "name"
        ] == "gard_python_ingestion"
        store = Store(pool, strategy)
        try:
            yield store, db, model
        finally:
            async with db.transaction():
                rows = await (
                    await db.execute(
                        """SELECT i.id,i.source_key FROM app.ingestion_items i
                        JOIN app.ingestion_jobs j ON j.id=i.job_id WHERE j.strategy=%s""",
                        (strategy,),
                    )
                ).fetchall()
                items = [r["id"] for r in rows]
                keys = [r["source_key"] for r in rows]
                for table in ("actions", "steps", "files", "items"):
                    key = "id" if table == "items" else "item_id"
                    await db.execute(
                        f"DELETE FROM app.ingestion_{table} WHERE {key}=ANY(%s::uuid[])", (items,)
                    )
                await db.execute("DELETE FROM app.ingestion_jobs WHERE strategy=%s", (strategy,))
                await db.execute(
                    "DELETE FROM app.release_versions WHERE source_key=ANY(%s)", (keys,)
                )
                await db.execute("DELETE FROM app.release_heads WHERE source_key=ANY(%s)", (keys,))


async def expire(db, claim):
    await db.execute(
        "UPDATE app.ingestion_items SET lease_until=clock_timestamp() WHERE id=%s",
        (claim["itemId"],),
    )


@pytest.mark.parametrize(
    "phase",
    [
        "questions",
        "assessed",
        "intent",
        "partial_delete",
        "deleted",
        "written",
        "retest",
        "verified",
    ],
)
async def test_quality_checkpoint_owns_replacement_on_new_attempt(recovery, phase):
    store, db, model = recovery
    job = await worker.enqueue(store, "documents", "manifest.json")
    first = await store.claim(job)
    remote = Remote(phase)
    persist = store.quality

    async def crash_on_commit(claim, snapshot=None):
        saved = await persist(claim, snapshot)
        if snapshot:
            remote.interrupt(snapshot["phase"])
        return saved

    store.quality = crash_on_commit
    with pytest.raises(LostReply, match=phase):
        await worker.process(store, first, remote)
    prior = await store.quality(first)
    assert prior["questions"] == [GOLD, AUTO, NEGATIVE]
    if phase in {"questions", "assessed"}:
        assert prior["phase"] == phase and prior["intent"] is None
    else:
        assert prior["intent"]["before"] == prior["target"]["digest"] != prior["intent"]["after"]
    if phase != "questions":
        assert prior["reports"][0]["human"]["hits"] == 0
    await expire(db, first)
    restarted = Store(store.pool, store.strategy)
    second = await restarted.claim(job)
    with pytest.raises(Fault, match="CANCELLED"):
        await store.quality(first, prior)
    assert await worker.process(restarted, second, remote)
    item = (await store.status(job))["items"][0]
    assert item["status"] == "staged" and item["releaseId"]
    before, after = item["report"]["reports"]
    assert before["setHash"] == after["setHash"] == prior["setHash"]
    assert before["target"] != after["target"] and after["human"]["hits"] == 1
    replay = phase not in {"questions", "assessed", "verified"}
    assert remote.index_calls == 1 and remote.replace_calls == (2 if replay else 1)
    assert remote.writes == [FIRST, SECOND, THIRD, FIRST + "\n" + SECOND]
    assert remote.searches[:3] == remote.searches[3:]
    assert model.calls.count("offline_questions") == model.calls.count("agent_decision") == 1
    assert model.calls.count("offline_answers_human") == 2


async def test_reject_corrupted_quality_snapshot_before_external_writes(recovery):
    store, db, _ = recovery
    job = await worker.enqueue(store, "documents", "manifest.json")
    first = await store.claim(job)
    remote = Remote("written")
    with pytest.raises(LostReply):
        await worker.process(store, first, remote)
    await db.execute(
        """UPDATE app.ingestion_steps SET output=jsonb_set(output,'{value,snapshot,phase}','"complete"')
        WHERE stage='quality' AND item_id=%s""",
        (first["itemId"],),
    )
    await expire(db, first)
    second = await store.claim(job)
    with pytest.raises(ValueError, match="Damaged recovery artifact"):
        await worker.process(store, second, remote)
    assert remote.replace_calls == remote.index_calls == 1


def row():
    sample = json.loads(
        (Path(__file__).resolve().parents[1] / "ingestion-samples/lots.json").read_text(
            encoding="utf8"
        )
    )[0]
    return sample | {
        "lotId": "9" + str(uuid4().int)[:22],
        "passages": [{"kind": "description", "quote": "绘游鱼四尾。"}],
    }


def lot_input(item):
    return {
        "sourceKey": "lot:" + item["lotId"],
        "input": {"kind": "lot", "row": item},
        "contentHash": worker.lot_version(item),
    }


async def index_lot(item, vectorize):
    stamp = lot_fingerprint(item, indexes.MODEL)
    return {"lotId": item["lotId"], "recordVersion": stamp["recordVersion"]}


async def test_metadata_only_reuses_vector_but_rechecks_version(monkeypatch):
    docs = {}

    async def remote(action, **kw):
        if action == "put":
            docs[kw["id"]] = kw["item"]
            return True
        if action == "cached":
            return {
                "hits": {
                    "hits": [
                        {"_source": v, "_id": k}
                        for k, v in docs.items()
                        if v["embeddingKey"] == kw["key"]
                    ]
                }
            }
        assert action == "get"
        return (
            {"found": False}
            if kw["id"] not in docs
            else {"_id": kw["id"], "_index": indexes.INDEX, "_source": docs[kw["id"]]}
        )

    monkeypatch.setattr(indexes, "es", remote)
    vector = AsyncMock(return_value=[0.001] * 1024)
    original = row()
    first = await indexes.stage_lot(original, vector)
    assert await indexes.stage_lot(original, vector) == first
    second = await indexes.stage_lot(original | {"artistName": "更正姓名"}, vector)
    assert second != first and len(docs) == 2 and vector.await_count == 1
    await indexes.stage_lot(original | {"title": "更正题名"}, vector)
    assert len(docs) == 3 and vector.await_count == 2


async def test_distinct_jobs_reuse_verified_lot_result_and_version_inputs(recovery, monkeypatch):
    store, db, model = recovery
    monkeypatch.setattr(indexes, "stage_lot", index_lot)
    item = row()
    original = lot_input(item)
    job = await store.enqueue([original])
    other = await store.enqueue([original, lot_input(row())])
    a, b = await store.claim(job), await store.claim(other)
    assert a["itemId"] != b["itemId"] and a["sourceKey"] == b["sourceKey"]
    assert all(await asyncio.gather(worker.process(store, a, None), worker.process(store, b, None)))
    assert model.calls == ["extract_lot_features"]
    items = [(await store.status(key))["items"][0] for key in (job, other)]
    assert items[0]["releaseId"] == items[1]["releaseId"]
    count = await one(
        db,
        """SELECT COUNT(*) AS n,COUNT(DISTINCT input_hash) AS hashes
        FROM app.ingestion_steps WHERE item_id=ANY(%s::uuid[]) AND stage='lot_extract' AND status='completed'""",
        ([a["itemId"], b["itemId"]],),
    )
    assert count == {"n": 2, "hashes": 1}
    monkeypatch.setitem(indexes.MODEL, "model", "changed-embedding")
    changed = await store.enqueue([lot_input(item)])
    assert changed != job
    assert await worker.process(store, await store.claim(changed), None)
    assert model.calls == ["extract_lot_features"]
    template = item | {"passages": [{"kind": "depiction", "quote": "游鱼四尾。"}]}
    fixed = worker.lot_version(template)
    template_job = await store.enqueue([lot_input(template)])
    assert await worker.process(store, await store.claim(template_job), None)
    assert model.calls == ["extract_lot_features"]
    monkeypatch.setenv("DEEPSEEK_CHAT_MODEL", "changed-extractor")
    assert fixed == worker.lot_version(template)
    assert await store.enqueue([lot_input(template)]) == template_job
    with_model = await store.enqueue([lot_input(item)])
    assert with_model != changed
    assert await worker.process(store, await store.claim(with_model), None)
    assert len(model.calls) == 2
    monkeypatch.setattr(features, "VERSION", "lot-evidence-test-v3")
    assert fixed != worker.lot_version(template)
    with_strategy = await store.enqueue([lot_input(item)])
    assert with_strategy != with_model
    assert await worker.process(store, await store.claim(with_strategy), None)
    assert len(model.calls) == 3


async def test_corrupt_cross_item_quote_is_rechecked_against_current_source(recovery, monkeypatch):
    store, db, model = recovery
    monkeypatch.setattr(indexes, "stage_lot", index_lot)
    original = lot_input(row())
    prior = await store.claim(await store.enqueue([original]))
    assert await worker.process(store, prior, None)
    saved = await one(
        db,
        "SELECT output FROM app.ingestion_steps WHERE item_id=%s AND stage='lot_extract'",
        (prior["itemId"],),
    )
    value = saved["output"]["value"]
    claim = value["extraction"]["features"][0]
    claim.update(quote="绘游鱼五尾", value="五尾")
    await db.execute(
        """UPDATE app.ingestion_steps SET output=%s WHERE item_id=%s AND stage='lot_extract'""",
        (Jsonb({"hash": action_hash(value), "value": value}), prior["itemId"]),
    )
    other = await store.claim(await store.enqueue([original, lot_input(row())]))
    with pytest.raises(ValueError, match="Feature quote mismatch"):
        await worker.process(store, other, None)
    assert len(model.calls) == 1


async def test_cleanup_scans_past_one_hundred_missing_dataset_ids(recovery):
    store, db, _ = recovery
    records = [
        {"sourceKey": "file:python-" + digest(uuid4().hex), "input": {"kind": "document"}}
        for _ in range(101)
    ]
    job = await store.enqueue(records)
    assert await store.cancel(job)
    item = (await store.status(job))["items"][-1]["itemId"]
    await db.execute(
        "UPDATE app.ingestion_files SET dataset_id='last_test_dataset' WHERE item_id=%s", (item,)
    )
    await db.execute(
        "UPDATE app.ingestion_items SET updated_at=clock_timestamp() WHERE id=%s", (item,)
    )
    remove = AsyncMock(return_value=True)
    recover = AsyncMock(return_value=None)
    assert await store.dispose_cancelled(remove, recover) == 1
    remove.assert_awaited_once_with(item, "last_test_dataset")
    assert recover.await_count == 100


async def test_pause_marker_finishes_current_lease_and_blocks_next_claim(recovery):
    store, _db, _ = recovery
    job = await store.enqueue(
        [
            {
                "sourceKey": "invalid:" + uuid4().hex,
                "input": {"kind": "invalid", "issue": {"row": n}},
            }
            for n in (1, 2)
        ]
    )
    flag = worker.INBOX / ".pause-gard_python_ingestion"
    flag.write_text("paused\n", encoding="utf8")
    assert await worker.work(store, None, job) == 0
    flag.write_text("running\n", encoding="utf8")
    original = store.claim

    async def claim(identifier):
        result = await original(identifier)
        flag.write_text("paused", encoding="utf8")
        return result

    store.claim = claim
    assert await worker.work(store, None, job) == 1
    assert (await store.status(job))["queued"] == 1


async def test_daemon_waits_for_resume_before_claiming(tmp_path, monkeypatch):
    marker = tmp_path / ".pause-gard_python_ingestion"
    marker.write_text("paused", encoding="utf8")
    monkeypatch.setattr(worker, "INBOX", tmp_path)
    store = SimpleNamespace(claim=AsyncMock(side_effect=asyncio.CancelledError))

    async def resume(seconds):
        assert seconds == 1
        store.claim.assert_not_awaited()
        marker.write_text("running", encoding="utf8")

    monkeypatch.setattr(worker, "asyncio", SimpleNamespace(sleep=resume))
    with pytest.raises(asyncio.CancelledError):
        await worker.work(store, None, daemon=True)
    store.claim.assert_awaited_once_with(None)
