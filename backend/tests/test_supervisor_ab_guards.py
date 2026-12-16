"""Black-box safety checks for the candidate Supervisor, without a database or real model."""

from time import monotonic
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest

from gard.agents import continuation, supervisor
from gard.runtime import Fault, Owner, Runtime


@pytest.fixture(autouse=True)
def candidate(monkeypatch):
    monkeypatch.setenv("GARD_SUPERVISOR_VARIANT", "B")


def planner(*tasks):
    generate = (
        AsyncMock(return_value={"tasks": list(tasks)})
        if tasks
        else AsyncMock(side_effect=Fault("MODEL_UNAVAILABLE"))
    )
    return Runtime(
        "supervisor",
        Owner(kind="planning", run_id="synthetic"),
        reserve=AsyncMock(return_value=True),
        model=SimpleNamespace(generate=generate),
        deadline=monotonic() + 15,
    )


def claim(text, mode="standard"):
    return {"input": text, "executionMode": mode, "history": []}


@pytest.mark.parametrize(
    "question",
    [
        "推荐非齐白石作品，查对应保证金。",
        "推荐齐白石和徐悲鸿作品，查对应佣金。",
        "推荐上次那位作品，查对应保证金。",
        "推荐齐白石作品，不要查对应保证金。",
        "推荐齐白石作品，查对应保证金，另外请勿预约咨询。",
        "推荐齐白石作品，查对应保证金，另外这个专场能否委托提货？",
        "推荐齐白石作品，查对应保证金，另外一般能否委托提货并帮我预约？",
        "推荐齐白石作品，查对应保证金，另外如果能委托提货才帮我预约。",
        "查图录2608或2609详情，查对应佣金。",
        "查图录2608详情，查对应保证金，另查上一件的佣金。",
    ],
)
async def test_ambiguous_or_conditional_clauses_cannot_be_swallowed(question):
    # A failed model is deliberate. No verified choice or unambiguous template is available.
    runtime = planner()
    try:
        tasks = await supervisor.plan(claim(question), runtime)
    except Fault as exc:
        assert exc.code == "MODEL_UNAVAILABLE"
        runtime.model.generate.assert_awaited()
    else:
        assert tasks and all(t["type"] == "clarify" for t in tasks)


@pytest.mark.parametrize(
    ("question", "field", "value"),
    [
        ("推荐两件齐白石作品，查对应保证金。", "limit", 2),
        ("推荐齐白石作品，排除图录2608，查对应佣金。", "excludeItemCodes", [2608]),
        ("推荐齐白石1950年作品，查对应保证金。", "creationYear", 1950),
    ],
)
async def test_filters_must_survive_any_direct_plan(question, field, value):
    runtime = planner()
    try:
        tasks = await supervisor.plan(claim(question), runtime)
    except Fault as exc:
        assert exc.code == "MODEL_UNAVAILABLE"
        runtime.model.generate.assert_awaited()
        return
    if len(tasks) == 1 and tasks[0]["type"] == "clarify":
        return
    auction, rule = tasks
    lot = auction["arguments"]["lot"]
    assert lot["artistName"] == "齐白石" and lot[field] == value
    assert rule["type"] == "knowledge" and rule["dependsOn"] == [auction["taskId"]]
    assert rule["bindings"] == [
        {"fromTask": auction["taskId"], "select": "sessionScopes", "as": "scope"}
    ]


async def test_stale_cross_turn_reference_cannot_be_resolved_from_free_text(monkeypatch):
    previous = AsyncMock(return_value=None)
    monkeypatch.setattr(continuation, "_previous", previous)
    pool = MagicMock()
    pool.connection.return_value.__aenter__.return_value = MagicMock()
    request = claim("第二件的保证金是多少？")
    request["history"] = [{"role": "assistant", "content": "第二件是图录2608。"}]
    runtime = planner()
    (only,) = await supervisor.plan(request, runtime, pool)
    previous.assert_awaited_once()
    assert only["type"] == "clarify"
    assert not only.get("selectedLot") and not only.get("selectedSession")
    runtime.model.generate.assert_not_awaited()


def conditional_proposal():
    return planner(
        supervisor.task(
            "auction", "推荐齐白石作品", "A", lot={"mode": "recommend", "artistName": "齐白石"}
        ),
        supervisor.task("knowledge", "对应保证金", "B", ["A"]),
        supervisor.task("consultation", "预约咨询", "C", ["B"]),
    )


async def test_only_explicit_missing_evidence_can_trigger_the_conditional_draft():
    text = "推荐齐白石作品，查对应保证金，如果查不到才帮我预约咨询。"
    auction, policy, draft = await supervisor.plan(claim(text), conditional_proposal())
    assert policy["bindings"][0]["fromTask"] == auction["taskId"]
    assert draft["type"] == "consultation"
    assert draft["runWhen"] == {"task": policy["taskId"], "outcomes": ["insufficient_evidence"]}


@pytest.mark.parametrize(
    ("text", "mode"),
    [
        ("推荐齐白石作品，查对应保证金，如果查不到才帮我预约咨询。", "read_only"),
        ("推荐齐白石作品，查对应保证金，不要帮我预约咨询。", "standard"),
        ("推荐齐白石作品，查对应保证金，另外预约咨询流程是什么？", "standard"),
    ],
)
async def test_untrusted_proposal_cannot_authorize_a_draft(text, mode):
    tasks = await supervisor.plan(claim(text, mode), conditional_proposal())
    assert tasks and all(t["type"] != "consultation" for t in tasks)


@pytest.mark.parametrize("mode", ["standard", "read_only"])
async def test_existing_direct_route_is_unchanged(mode):
    runtime = planner()
    (only,) = await supervisor.plan(claim("图录2608《有余图》画了几条鱼？", mode), runtime)
    assert only["arguments"]["lot"] == {"mode": "detail", "title": "有余图", "itemCode": 2608}
    runtime.model.generate.assert_not_awaited()
