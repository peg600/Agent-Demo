"""Exercise the real graph, strict runtime and HTTP validation with synthetic releases."""

import asyncio
import json
from contextlib import asynccontextmanager
from datetime import datetime
from time import monotonic
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest

from gard.agents import faq, policy
from gard.agents.synthesis import NeedsDependency, eligibility_task
from gard.digests import chunk_hash
from gard.runtime import Fault, Owner, Runtime
from gard.schemas import matches_policy_scopes

EVENT = "gd-2026-au001"
SESSION = EVENT + "-001-001"
SCOPE = {"kind": "session", "eventId": EVENT, "sessionId": SESSION}


def catalogue(n=1, lots=0, ambiguous=False):
    sessions = [
        {
            "eventId": EVENT,
            "sessionId": f"{EVENT}-001-{i:03}",
            "sourceUrl": None,
            "title": f"专场{i}",
        }
        for i in range(1, n + 1)
    ]
    data = {"kind": "session_list", "mode": "list", "total": lots or n, "sessions": sessions}
    if ambiguous:
        data.update(ambiguous=True)
    if lots:
        data["lots"] = [
            {
                "lotId": str(i),
                "eventId": EVENT,
                "sessionId": SESSION,
                "itemCode": i,
                "title": f"拍品{i}",
                "artistName": "作者",
                "recordVersion": "a" * 64,
                "sourceUrl": f"https://www.cguardian.com/auctions/item-detail?auctionId={EVENT.upper()}&categoryId={SESSION.upper()}&itemCode={i}",
            }
            for i in range(1, lots + 1)
        ]
    return {
        "schemaVersion": 2,
        "taskId": "A",
        "question": "哪场？",
        "answer": "虚构金额999999元",
        "sources": [],
        "data": data,
        "outcome": "need_clarification" if ambiguous else ("answered" if n else "no_match"),
    }


def task(q="这些专场的保证金是多少？", scoped=True):
    row = {"taskId": "P", "schemaVersion": 2, "type": "knowledge", "question": q, "dependsOn": []}
    if scoped:
        row.update(
            dependsOn=["A"],
            bindings=[dict(fromTask="A", select="sessionScopes", **{"as": "scope"})],
        )
    return row


@pytest.fixture
def fixture(monkeypatch):
    state = SimpleNamespace(rows=[], hits=[], calls=[], model=AsyncMock(), rank=None, delay=False)
    state.model.generate.return_value = {"mode": "combine", "selected": [1], "followUp": "none"}

    def add(doc, *bodies, scope=SCOPE, chapter=None, dataset="ds"):
        ref = {
            "documentId": doc,
            "datasetId": dataset,
            "title": "竞买须知",
            "version": "v1",
            "url": None,
            "scope": scope,
            "approved": True,
            "effectiveAt": "2025-01-01T00:00:00Z",
            "expiresAt": "2030-01-01T00:00:00Z",
        }
        locs = []
        for i, body in enumerate(bodies):
            key = f"{doc}-{i}"
            hit = {
                "id": key,
                "dataset_id": dataset,
                "document_id": doc,
                "content": body,
                "similarity": 0.9,
            }
            state.hits.append(hit)
            locs.append({"chunkId": key, "hash": chunk_hash(body), "chapter": chapter})
        state.rows.append(
            {
                "id": "release-" + doc,
                "ref": ref,
                "locations": locs,
                "effective_at": datetime.fromisoformat(ref["effectiveAt"]),
                "expires_at": datetime.fromisoformat(ref["expiresAt"]),
            }
        )

    state.add = add

    @asynccontextmanager
    async def connection():
        db = AsyncMock()
        db.execute.return_value.fetchall.return_value = state.rows
        yield db

    state.pool = SimpleNamespace(connection=connection)
    state.search = lambda body: state.hits

    async def handle(request):
        if state.delay:
            await asyncio.sleep(5)
        if request.url.host == "gard-local-tei-rerank-1":
            assert "authorization" not in request.headers and request.url.path == "/rerank"
            body = json.loads(request.content)
            assert body["truncate"] and not body["raw_scores"]
            return httpx.Response(
                200,
                json=state.rank
                if state.rank is not None
                else [{"index": i, "score": 0.95} for i in range(len(body["texts"]))],
            )
        assert request.url.host == "gard-local-ragflow-cpu-1"
        assert request.headers["authorization"] == "Bearer fixture"
        if request.method == "GET":
            assert request.url.params["page_size"] == "100"
            hits = state.hits
        else:
            body = json.loads(request.content)
            state.calls.append(body)
            hits = state.search(body)
            if isinstance(hits, int):
                return httpx.Response(hits)
        return httpx.Response(200, json={"code": 0, "data": {"chunks": hits}})

    client = httpx.AsyncClient
    monkeypatch.setenv("RAGFLOW_API_KEY", "fixture")
    monkeypatch.setattr(
        httpx, "AsyncClient", lambda **kw: client(transport=httpx.MockTransport(handle), **kw)
    )

    def runtime(seconds=30, grant=True):
        tools = policy.tools(state.pool)
        names = tuple(t.name for t in tools)
        return Runtime(
            "policy",
            Owner(kind="chat", run_id="r", task_id="P"),
            reserve=AsyncMock(return_value=grant),
            model=state.model,
            deadline=monotonic() + seconds,
            tools=tools,
            host=names,
            allowed=names,
        )

    state.runtime = runtime

    async def run(query=None, dep=None, **kw):
        row = query or task()
        deps = [dep or catalogue()] if row.get("bindings") else []
        state.active = runtime(**kw)
        result = await policy.answer(row, state.active, deps)
        assert matches_policy_scopes(
            result["data"],
            row.get("bindings", []),
            {"A": {k: v for k, v in deps[0].items() if k != "question"}} if deps else {},
        )
        assert "999999" not in result["answer"]
        return result

    state.run = run
    return state


async def test_scope_pre_and_post_filter_and_rewrite(fixture):
    f = fixture
    f.add("unscoped", "保证金999元。", scope={"kind": "unknown"})
    f.add("wrong", "保证金999元。", scope=SCOPE | {"sessionId": EVENT + "-001-002"})
    f.add("event", "保证金999元。", scope={"kind": "event", "eventId": EVENT})
    f.add("seller", "保证金999元。", scope=SCOPE | {"role": "seller"})
    f.add("phone", "保证金999元。", scope=SCOPE | {"channel": "phone"})
    f.add("specific", "保证金999元。", scope=SCOPE | {"lotId": "3"})
    f.add("ok", "竞买保证金为500元。", scope=SCOPE | {"role": "buyer", "channel": "online"})
    f.search = lambda body: f.hits if "缴纳标准" in body["question"] else f.hits[:-1]
    result = await f.run(task("买家网络竞投保证金是多少？"))
    assert len(f.calls) == 2 and all(x["document_ids"] == ["ok"] for x in f.calls)
    assert f.calls[1]["question"].startswith(f.calls[0]["question"])
    assert (
        result["outcome"] == "answered"
        and "500元" in result["answer"]
        and "999元" not in result["answer"]
    )
    assert not f.model.generate.await_count


async def test_empty_ambiguous_and_unauthorized_do_not_read(fixture):
    f = fixture
    assert (await f.run(dep=catalogue(0)))["outcome"] == "no_match"
    assert (await f.run(dep=catalogue(2, ambiguous=True)))["outcome"] == "need_clarification"
    with pytest.raises(Fault, match="INVALID_PLAN"):
        await f.run(task(scoped=False))
    with pytest.raises(NeedsDependency):
        await f.run(task(scoped=False) | {"scopeLookup": {"q": "专场", "eventQuery": None}})
    with pytest.raises(Fault, match="INVALID_PLAN"):
        await f.runtime().call("get_policy_document", {"target": 0, "id": "fake"})
    assert not f.calls


async def test_supplement_fairness_deadline_and_lease(fixture):
    f = fixture
    for i in range(1, 4):
        f.add(str(i), "其他内容。", scope=SCOPE | {"sessionId": f"{EVENT}-001-{i:03}"})
    f.search = lambda _: []
    assert (await f.run(dep=catalogue(3)))["outcome"] == "insufficient_evidence"
    assert [x["document_ids"][0] for x in f.calls] == list("12312")
    assert (await f.run(seconds=3))["outcome"] == "insufficient_evidence"
    assert len(f.calls) == 6
    with pytest.raises(Fault, match="BUDGET_EXHAUSTED"):
        await f.run(grant=False)
    with pytest.raises(Fault, match="TIMEOUT"):
        await f.run(seconds=-1)


async def test_verified_adjacent_context_and_unrelated_address(fixture):
    f = fixture
    f.add("a", "保证金按上述标准缴纳，仅限当日场次。", "保证金为700元。")
    f.search = lambda _: f.hits[:1]
    result = await f.run()
    assert "700元" in result["answer"] and "仅限当日" in result["answer"]
    assert [x["id"] for x in result["sources"]] == ["a-0", "a-1"]
    assert f.model.generate.call_args.args[0] == "policy_evidence_layout"
    f.rows.clear()
    f.hits.clear()
    f.add("b", "按前款条件，保证金为700元。", "地址为演示中心。")
    assert (await f.run())["outcome"] == "insufficient_evidence"


async def test_atomic_chapter_exception_and_swapped_entry(fixture):
    f = fixture
    f.add("a", "保证金700元。", "地点为演示中心。", "夜场除外，须另行确认。", chapter="第三章")
    f.search = lambda _: f.hits[:1]
    result = await f.run()
    assert "夜场除外" in result["answer"] and len(result["sources"]) == 3
    assert "get_policy_document" in [event["name"] for event in f.active.events]
    assert (await f.run(seconds=2))["outcome"] == "insufficient_evidence"
    f.hits[-1]["document_id"] = "swapped"
    with pytest.raises(Fault, match="RETRIEVAL_RESPONSE"):
        await f.run()
    f.hits[-1]["document_id"] = "a"
    f.hits[-1]["content"] = "篡改"
    with pytest.raises(Fault, match="RETRIEVAL_RESPONSE"):
        await f.run()


async def test_overlong_chapter_suppressed(fixture):
    f = fixture
    f.add("a", "保证金700元。", "不" * 2000, "可" * 2000, "省" * 2000, chapter="上")
    f.search = lambda _: f.hits[:1]
    assert (await f.run())["outcome"] == "insufficient_evidence"


@pytest.mark.parametrize(("second", "outcome"), [("2万元", "answered"), ("30,000元", "partial")])
async def test_conflict_not_hidden_by_model_or_reranker(fixture, second, outcome):
    f = fixture
    f.add("first", "保证金为20,000元。")
    f.add("other", f"保证金为{second}。")
    f.rank = [{"index": 1, "score": 0.4}, {"index": 0, "score": 0.35}]
    f.model.generate.side_effect = [{"ids": ["first-0"]}, {"mode": "combine", "selected": [1]}]
    result = await f.run()
    assert result["outcome"] == outcome
    assert bool(result["data"].get("conflict")) == (outcome == "partial")
    assert len(result["sources"]) == 2 and second in result["answer"]
    assert [c.args[0] for c in f.model.generate.call_args_list] == [
        "knowledge_ranking",
        "policy_evidence_layout",
    ]


@pytest.mark.parametrize(
    ("question", "body"),
    [
        ("委托他人代领拍品需要什么材料？", "提货须出示证件。"),
        ("保证金是多少？", "保证金另计，佣金为1500元。"),
        ("保证金多久到账？", "超付的拍品款会在三日内退回。"),
        ("保证金多久到账？", "保证金可退。"),
    ],
)
async def test_missing_evidence_never_creates_promises(fixture, question, body):
    f = fixture
    f.add("a", body, scope={"kind": "general"})
    result = await f.run(task(question, False))
    assert result["outcome"] == "insufficient_evidence" and not result["sources"]
    assert not f.model.generate.await_count


async def test_low_time_skips_optional_calls(fixture):
    f = fixture
    f.add(
        "a",
        "若委托他人代领，须提交双方签署的提货授权书和代理人证件。",
        "请在官网查阅提货授权书。",
        scope={"kind": "unknown"},
    )
    result = await f.run(task("委托他人代领拍品需要什么材料？", False), seconds=3)
    assert "提货授权书和代理人证件" in result["answer"]
    assert not f.model.generate.await_count and f.active.calls == 1


async def test_general_model_citation_guard_and_revocation(fixture):
    f = fixture
    f.add("preview", "预展用于查看拍品。", scope={"kind": "general"})
    f.rank = [{"index": 7, "score": 1}]
    query = task("什么是拍卖预展？", False)
    f.model.generate.return_value = {"answer": "预展用于查看拍品。", "citationIds": ["preview-0"]}
    assert (await f.run(query))["outcome"] == "answered"
    assert any(event["status"] == "RERANK_OUTPUT" for event in f.active.events)
    f.model.generate.return_value = {"answer": "预展用于查看拍品。", "citationIds": ["wrong"]}
    assert (await f.run(query))["outcome"] == "insufficient_evidence"
    f.model.generate.return_value = {"answer": "退还保证金1000元。", "citationIds": ["preview-0"]}
    assert "1000元" not in (await f.run(query))["answer"]

    async def revoke(*args, **kw):
        f.rows.clear()
        return {"answer": "预展用于查看拍品。", "citationIds": ["preview-0"]}

    f.model.generate.side_effect = revoke
    with pytest.raises(Fault, match="KNOWLEDGE_SOURCES"):
        await f.run(query)


async def test_remote_uses_concrete_channel_and_item_exceptions(fixture):
    f = fixture
    f.add("online", "本专场允许网络竞投。", scope=SCOPE | {"channel": "online"})
    f.add("except", "该拍品不接受网络竞投。", scope=SCOPE | {"channel": "online", "lotId": "2"})
    f.add("phone", "该拍品接受电话竞投。", scope=SCOPE | {"channel": "phone", "lotId": "2"})
    f.add("unrelated", "该拍品接受电话竞投。", scope=SCOPE | {"channel": "phone", "lotId": "3"})
    result = await f.run(eligibility_task("P", "A", "remote"), dep=catalogue(lots=2))
    assert result["data"]["coverage"][0]["lotSources"] == [
        {"lotId": "1", "eligibilityChannel": "online", "sourceIds": ["online-0"]},
        {"lotId": "2", "eligibilityChannel": "phone", "sourceIds": ["phone-0"]},
    ]
    assert [call["document_ids"] for call in f.calls] == [["online", "except"], ["phone"]]
    assert not f.model.generate.await_count


async def test_lot_terms_are_never_session_wide(fixture):
    f = fixture
    f.add("one", "保证金为100元。", scope=SCOPE | {"lotId": "1"})
    f.add("two", "保证金为300元。", scope=SCOPE | {"lotId": "2"})
    result = await f.run(dep=catalogue(lots=3))
    coverage = result["data"]["coverage"][0]
    assert result["outcome"] == "partial" and not result["data"].get("conflict")
    assert [row["sourceIds"] for row in coverage["lotSources"]] == [["one-0"], ["two-0"], []]
    assert coverage["missingLotIds"] == ["3"]


async def test_batch_budget_and_outage(fixture):
    f = fixture
    for i in range(21):
        f.add(f"doc{i}", "保证金300元。", dataset=f"ds{i}")
    f.search = lambda body: [h for h in f.hits if h["dataset_id"] in body["dataset_ids"]][:1]
    assert (await f.run())["outcome"] == "answered"
    assert len(f.calls) == 2 and f.active.events[0]["name"] == "retrieval_batch"
    f.search = lambda _: 503
    with pytest.raises(Fault, match="RETRIEVAL_UNAVAILABLE") as err:
        await f.run()
    assert err.value.retryable
    f.delay = True
    pending = asyncio.create_task(f.run())
    await asyncio.sleep(0.03)
    pending.cancel()
    with pytest.raises(asyncio.CancelledError):
        await pending


@pytest.fixture
def reviewed(tmp_path, monkeypatch, fixture):
    root = tmp_path / "knowledge"
    root.mkdir()
    path = root / "reviewed.json"
    monkeypatch.setattr(faq, "ROOT", root)
    monkeypatch.setenv("KNOWLEDGE_FAQ_PATH", "knowledge/reviewed.json")
    entry = {
        "questions": ["什么是拍卖预展？", "预展说明"],
        "answer": "经审核的预展说明。",
        "details": "可在预展期间查看拍品。",
        "approved": True,
        "effectiveAt": "2020-01-01T00:00:00Z",
        "expiresAt": "2099-01-01T00:00:00Z",
        "source": {
            "id": "guide-0",
            "documentId": "guide",
            "title": "竞买须知",
            "url": None,
            "version": "v1",
            "excerpt": "预展用于查看拍品。",
        },
    }
    fixture.add("guide", entry["source"]["excerpt"], scope={"kind": "general"})

    def save(*entries):
        path.write_text(json.dumps({"entries": entries}), encoding="utf-8")

    save(entry)
    return SimpleNamespace(path=path, entry=entry, save=save)


def test_reviewed_independent_scope_and_approval_window(reviewed):
    independent = faq.is_simple_knowledge_question
    assert independent("请问在哪里查看拍卖图录？") and independent("拍卖预展是什么意思？")
    for q in ("怎么看？", "最近有哪些拍卖预展", "保证金怎么退？", "图录在哪里看，帮我预约"):
        assert not independent(q)
    now = datetime.fromisoformat("2026-01-01T00:00:00Z")
    entry = reviewed.entry
    assert faq.match(" 什么是拍卖预展?！ ", now).wire() == entry
    assert not faq.match("什么是拍卖预展？另外帮我预约", now)
    for entries in (
        [entry, entry],
        [entry | {"approved": False}],
        [entry | {"effectiveAt": "2028-01-01T00:00:00Z"}],
        [entry | {"expiresAt": "2026-01-01T00:00:00Z"}],
        [entry | {"extra": "invalid"}],
        [entry | {"source": entry["source"] | {"url": "javascript:invalid"}}],
        [entry | {"answer": "a" * 1801}],
        [entry | {"questions": [""]}],
    ):
        reviewed.save(*entries)
        assert not faq.match("预展说明", now)


def test_reviewed_file_never_escapes_mount(reviewed, tmp_path, monkeypatch):
    now = datetime.fromisoformat("2026-01-01T00:00:00Z")
    outside = tmp_path / "outside.json"
    outside.write_bytes(reviewed.path.read_bytes())
    alias = reviewed.path.parent / "alias"
    alias.symlink_to(tmp_path, target_is_directory=True)
    for path in (
        outside,
        alias / outside.name,
        reviewed.path.parent / ".." / outside.name,
        reviewed.path.parent,
    ):
        monkeypatch.setenv("KNOWLEDGE_FAQ_PATH", str(path))
        assert not faq.match("预展说明", now)
    monkeypatch.setenv("KNOWLEDGE_FAQ_PATH", str(reviewed.path))
    reviewed.path.write_text(
        " " * faq.MAX_BYTES + outside.read_text(encoding="utf-8"), encoding="utf-8"
    )
    assert not faq.match("预展说明", now)
    reviewed.path.unlink()
    reviewed.path.symlink_to(outside)
    assert not faq.match("预展说明", now)


async def test_reviewed_only_after_runtime_grant_and_on_exact_question(
    reviewed, fixture, monkeypatch
):
    f = fixture
    query = task(" 什么是拍卖预展？ ", False)
    with pytest.raises(Fault, match="BUDGET_EXHAUSTED"):
        await f.run(query, grant=False)
    assert not f.calls
    result = await f.run(query)
    assert result["answer"] == "经审核的预展说明。\n\n可在预展期间查看拍品。"
    assert result["sources"] == [reviewed.entry["source"]]
    f.active.reserve.assert_awaited_once_with("tool")
    assert [event["name"] for event in f.active.events] == ["reviewed_faq"]
    assert not f.calls and not f.model.generate.await_count
    f.search = lambda _: []
    await f.run()
    assert not any(event["name"] == "reviewed_faq" for event in f.active.events)
    monkeypatch.delenv("KNOWLEDGE_FAQ_PATH")
    assert (await f.run(query))["outcome"] == "insufficient_evidence"
    assert [event["name"] for event in f.active.events] == ["search_policies"]


async def test_reviewed_revalidates_scope_version_original_and_database(
    reviewed, fixture, monkeypatch
):
    f = fixture
    query = task("预展说明", False)
    f.search = lambda _: []
    for patch in (
        {"excerpt": "伪造原文"},
        {"id": "other"},
        {"title": "别的规则"},
        {"version": "别的版本"},
        {"documentId": "another"},
        {"url": "https://example.org"},
    ):
        reviewed.save(reviewed.entry | {"source": reviewed.entry["source"] | patch})
        assert (await f.run(query))["outcome"] == "insufficient_evidence"
        assert [e["name"] for e in f.active.events] == ["reviewed_faq", "search_policies"]
    reviewed.save(reviewed.entry)
    for scope in (
        SCOPE,
        {"kind": "general", "channel": "online"},
        {"kind": "general", "role": "buyer"},
    ):
        f.rows[0]["ref"]["scope"] = scope
        assert (await f.run(query))["outcome"] == "insufficient_evidence"
    reviewed.save(reviewed.entry | {"questions": ["竞买人预展说明"]})
    assert (await f.run(task("竞买人预展说明", False)))["outcome"] == "answered"
    reviewed.save(reviewed.entry)
    f.rows[0]["ref"]["scope"] = {"kind": "general"}
    published = await policy._manifest(f.pool)
    monkeypatch.setattr(policy, "_manifest", AsyncMock(side_effect=[published, {}]))
    with pytest.raises(Fault, match="KNOWLEDGE_SOURCES"):
        await f.run(query)
    monkeypatch.setattr(
        policy, "_manifest", AsyncMock(side_effect=RuntimeError("database offline"))
    )
    with pytest.raises(RuntimeError, match="database offline"):
        await f.run(query)
