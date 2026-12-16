"""M4. Real read-only session queries, signed synthetic ES and TEI responses."""

import os
from time import monotonic
from unittest.mock import AsyncMock

import pytest
from gard.db.online import open_pool
from gard.digests import document_id, lot_fingerprint
from gard.runtime import Fault, Owner, Runtime
from gard.schemas import project_session_scopes

from gard.agents import catalogue
from gard.agents import lot_search as lots

EVENT = "gd-2026-cn006"
SESSION = EVENT + "-008-024"
VECTOR = [1.0] + [0.0] * 1023
pytestmark = pytest.mark.skipif(
    os.getenv("GARD_DATABASE") != "gard_python_api", reason="isolated API database only"
)


@pytest.fixture
async def pool():
    async with open_pool() as db:
        yield db


def task(**args):
    return {
        "type": "auction",
        "schemaVersion": 2,
        "taskId": "A",
        "question": "查看拍品",
        "dependsOn": [],
        "arguments": dict.fromkeys(("q", "city", "category", "status", "dateFrom", "dateTo"))
        | {"recommend": False, **args},
    }


def runtime(pool, *, model=None, max_tools=5):
    registry = catalogue.tools(pool)
    names = [t.name for t in registry]
    return Runtime(
        "auction",
        Owner(kind="chat", task_id="A", run_id="test"),
        tools=registry,
        allowed=names,
        host=names,
        deadline=monotonic() + 20,
        max_tools=max_tools,
        reserve=AsyncMock(return_value=True),
        model=model,
    )


async def test_session_sequence(pool):
    rt = runtime(pool)
    t = task(
        intent="session_detail",
        eventQuery="2026年秋拍",
        q="珍品之夜•近现代",
        city="北京",
        category="painting",
    )
    data = await catalogue.answer(t, rt)
    assert [e["name"] for e in rt.events] == [
        "search_events",
        "search_sessions",
        "get_session_detail",
    ]
    assert data["data"]["mode"] == "detail"
    assert data["data"]["sessions"][0]["sessionId"] == SESSION
    assert "北京时间" in data["answer"] and "/sessions/" + SESSION in data["answer"]
    assert (await catalogue.answer(task(intent="events", q="秋拍"), runtime(pool)))["data"][
        "events"
    ][0]["sessionCount"] == 44
    assert (await catalogue.answer(task(intent="events", q="无此拍卖会"), runtime(pool)))[
        "outcome"
    ] == "no_match"
    assert (await catalogue.answer(task(city="不存在"), runtime(pool)))["outcome"] == "no_match"
    with pytest.raises(Fault, match="BUDGET_EXHAUSTED"):
        await catalogue.answer(t, runtime(pool, max_tools=2))


async def test_pagination_recommendation(pool):
    ids = set()
    for n in range(1, 10):
        data = await catalogue.answer(
            task(
                page=n,
                city="北京",
                dateFrom="2026-11-01",
                dateTo="2026-12-31",
                endedBy="2026-12-31",
                recommend=True,
            ),
            runtime(pool),
        )
        assert data["outcome"] == "partial"
        assert f"第 {n}/9 页" in data["answer"]
        assert data["data"]["total"] == 44
        ids.update(row["sessionId"] for row in data["data"]["sessions"])
    assert len(ids) == 44
    empty = await catalogue.answer(task(page=10), runtime(pool))
    assert empty["outcome"] == "no_match" and "第 10 页没有结果" in empty["answer"]
    result = await catalogue.answer(task(category="painting", recommend=True), runtime(pool))
    assert result["data"]["total"] is None and result["data"]["mode"] == "recommend"
    assert len(result["data"]["sessions"]) == 5


async def test_ambiguity_and_choice(pool):
    t = task(category="painting", intent="session_detail")
    result = await catalogue.answer(t, runtime(pool))
    assert result["outcome"] == "need_clarification" and len(result["data"]["sessions"]) == 5
    t.update(selectedEvent=EVENT, selectedSession=SESSION)
    assert (await catalogue.answer(t, runtime(pool)))["data"]["mode"] == "detail"
    with pytest.raises(Fault, match="CATALOGUE_CHANGED"):
        await catalogue.answer(t | {"selectedSession": EVENT + "-008-999"}, runtime(pool))


async def test_model_fills_missing_only(pool):
    model = AsyncMock()
    model.generate.return_value = task(city="上海", q="珍品之夜•近现代", category="painting")[
        "arguments"
    ]
    t = task(intent="session_detail", city="北京") | {"dependsOn": ["B"]}
    parent = {
        "taskId": "B",
        "question": "选哪个专场",
        "answer": "珍品之夜•近现代",
        "secret": "never send",
    }
    answer = await catalogue.answer(t, runtime(pool, model=model), [parent])
    assert answer["data"]["sessions"][0]["sessionId"] == SESSION
    assert model.generate.await_args.args[0] == "auction_arguments"
    assert "secret" not in str(model.generate.await_args.args[3])


def record(code, artist="齐白石", title="有余图", *, python=False):
    item = {
        "eventId": EVENT,
        "sessionId": SESSION,
        "lotId": str(code + 10000),
        "itemCode": code,
        "artistName": artist,
        "title": title,
        "sourceUrl": f"https://www.cguardian.com/auctions/item-detail?auctionId={EVENT.upper()}&categoryId={SESSION.upper()}&itemCode={code}",
        "passages": [
            {"kind": "dedicatee", "quote": "上款为某先生。"},
            {"kind": "negation", "quote": "不画一笔水"},
            {"kind": "depiction", "quote": "绘游鱼四尾"},
            {"kind": "provenance", "quote": "征集自家属"},
        ],
    }
    fields = lot_fingerprint(item, {"model": lots.MODEL, "dimensions": 1024})
    del fields["artwork"]
    item.update(**fields, embeddingModel=lots.MODEL, vector=VECTOR)
    head = {
        "source_key": "lot:" + item["lotId"],
        "ref": lots.reference(item),
        "catalogue_key": SESSION + ":" + str(code),
        "metadata": {"owner": "gard-python", "index": lots.PY_INDEX} if python else {},
    }
    return head, {
        "_index": lots.PY_INDEX if python else lots.INDEX,
        "_id": document_id(item),
        "_source": item,
        "_score": 1.0,
    }


def stub(monkeypatch, *records):
    heads = [head for head, _ in records]
    docs = {doc["_id"]: doc for _, doc in records}

    async def search(index, body):
        query = body["query"]
        base = query["script_score"]["query"]["bool"] if "script_score" in query else query["bool"]

        def matches(hit):
            row = hit["_source"]
            assert hit["_index"] == index
            for condition in base["filter"]:
                if "term" in condition:
                    ((k, v),) = condition["term"].items()
                    if row.get(k.removesuffix(".exact")) != v:
                        return False
                if "terms" in condition and SESSION not in condition["terms"]["sessionId"]:
                    return False
            return not any(
                row[k] in values for c in base["must_not"] for k, values in c["terms"].items()
            )

        return [docs[k] for k in base["filter"][0]["ids"]["values"] if matches(docs[k])]

    monkeypatch.setattr(catalogue, "published", AsyncMock(return_value=heads))
    monkeypatch.setattr(lots, "_search", AsyncMock(side_effect=search))
    monkeypatch.setattr(lots, "embed", AsyncMock(return_value=VECTOR))
    return heads


async def test_lot_evidence_and_scope_projection(pool, monkeypatch):
    stub(monkeypatch, record(2608), record(2609, title="游鱼", python=True))
    t = task(
        lot={"mode": "detail", "title": "《有余图》", "artistName": "齐白石"},
        eventQuery="秋拍",
        category="painting",
    )
    t["question"] = "绘了几尾？成交价？"
    rt = runtime(pool)
    result = await catalogue.answer(t, rt)
    assert rt.calls == 5 and result["outcome"] == "answered"
    answer = result["answer"]
    assert answer.index("画面 · 绘游鱼四尾") < answer.index("上款 ·")
    assert "原文限定 · 不画一笔水" in answer and "没有可核对的价格" in answer
    assert "itemCode=2608" in answer and "2609" not in answer
    projected = project_session_scopes(
        [{"fromTask": "A", "as": "scope", "select": "sessionScopes"}], {"A": result}
    )
    assert projected["lots"][0]["sessionId"] == projected["sessions"][0]["sessionId"] == SESSION
    assert (
        await catalogue.answer(
            task(lot={"mode": "detail", "title": "有余图", "artistName": "白石老人"}), runtime(pool)
        )
    )["outcome"] == "no_match"


async def test_explicit_selection_and_withdrawn(pool, monkeypatch):
    heads = stub(monkeypatch, record(2608), record(2609))
    t = task(lot={"mode": "similar", "title": "有余图"})
    rt = runtime(pool)
    result = await catalogue.answer(t, rt)
    assert (
        rt.calls == 1
        and result["outcome"] == "need_clarification"
        and not result["data"]["sessions"]
    )
    t["selectedLot"] = heads[1]["ref"]
    result = await catalogue.answer(t, runtime(pool))
    assert result["data"]["seedLot"] == heads[1]["ref"]
    assert result["data"]["lots"][0]["itemCode"] == 2608
    t["arguments"]["lot"]["artistName"] = "其他"
    with pytest.raises(Fault, match="CATALOGUE_CHANGED"):
        await catalogue.answer(t, runtime(pool))
    heads.pop()
    with pytest.raises(Fault, match="CATALOGUE_CHANGED"):
        await catalogue.answer(t, runtime(pool))


async def test_ranked_page_never_broadens_filters(pool, monkeypatch):
    stub(
        monkeypatch,
        record(2608),
        record(2609, title="其他", python=True),
        record(2610, "甲", title="鱼藻"),
        record(2611, title="绘画"),
    )
    selector = {
        "title": "有余图",
        "artistName": "齐白石",
        "mode": "similar",
        "similarityText": "写意",
        "excludeItemCodes": [2609],
    }
    result = await catalogue.answer(task(lot=selector), runtime(pool))
    assert {i["itemCode"] for i in result["data"]["lots"]} == {2610, 2611}
    same = await catalogue.answer(
        task(lot=selector) | {"question": "同一画家的其他相似作品"}, runtime(pool)
    )
    assert [i["itemCode"] for i in same["data"]["lots"]] == [2611]
    listed = await catalogue.answer(
        task(
            lot={"mode": "list", "semanticText": "游鱼", "artistName": "齐白石", "limit": 1}, page=2
        ),
        runtime(pool),
    )
    assert listed["outcome"] == "partial" and "第 2/3 页" in listed["answer"]
    lots.embed.assert_awaited_once_with("游鱼 鱼藻 水族")
    assert {call.args[0] for call in lots._search.await_args_list} == {lots.PY_INDEX, lots.INDEX}


async def test_no_lot_lookup_outside_session_scope(pool, monkeypatch):
    stub(monkeypatch, record(2608))
    t = task(lot={"mode": "list"}, q="不存在")
    assert (await catalogue.answer(t, runtime(pool)))["outcome"] == "no_match"
    truncated = await catalogue.answer(task(), runtime(pool))
    nested = task(lot={"mode": "list"}) | {"taskId": "A", "dependsOn": ["B"]}
    assert (
        await catalogue.answer(
            nested, runtime(pool), [{**truncated, "taskId": "B", "question": "目录"}]
        )
    )["outcome"] == "no_match"
    lots._search.assert_not_called()


async def test_hydrate_only_fixed_windows(pool, monkeypatch):
    stub(monkeypatch, *(record(code) for code in range(2000, 2050)))
    t = task(lot={"mode": "list", "limit": 3}, page=14)
    page = await catalogue.answer(t, runtime(pool))
    assert [i["itemCode"] for i in page["data"]["lots"]] == [2039, 2040, 2041]
    assert page["data"]["total"] == 50
    assert [
        (call.args[1]["_source"], call.args[1]["size"]) for call in lots._search.await_args_list
    ] == [(False, 50), (True, 40), (True, 10)]


async def test_global_budget_stops_before_second_es_request(pool, monkeypatch):
    stub(monkeypatch, record(2608), record(2609, python=True))
    rt = runtime(pool)
    rt.reserve.side_effect = [True, False]
    with pytest.raises(Fault, match="BUDGET_EXHAUSTED"):
        await catalogue.answer(task(lot={"mode": "list"}), rt)
    assert lots._search.await_count == 1
    assert rt.reserve.await_count == 2
    other = runtime(pool)
    answer = await catalogue.answer(task(lot={"mode": "list", "semanticText": "山水"}), other)
    assert answer["data"]["total"] == 2
    # One embedding, two aliases in two rank channels, and session verification.
    assert other.reserve.await_count == 6 and other.calls == 3


async def test_reject_mismatched_versions(pool, monkeypatch):
    head, hit = record(2608, python=True)
    for changed in (
        {"_index": lots.INDEX},
        {"_id": "invalid"},
        {"_source": hit["_source"] | {"sourceUrl": "https://example.com"}},
        {"_source": hit["_source"] | {"catalogueText": "modified"}},
    ):
        with pytest.raises(Fault, match="RETRIEVAL_RESPONSE"):
            lots.verify(hit | changed, head, {SESSION: EVENT})
    stub(monkeypatch, (head, hit))
    catalogue.published.side_effect = [[head], []]
    with pytest.raises(Fault, match="CATALOGUE_CHANGED"):
        await catalogue.answer(task(lot={"mode": "detail", "itemCode": 2608}), runtime(pool))
