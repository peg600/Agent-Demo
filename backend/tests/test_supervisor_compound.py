import asyncio
import json
from pathlib import Path
from time import monotonic
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from gard.agents import compound, supervisor
from gard.runtime import Fault, Owner, Runtime

CASES = json.loads(
    (Path(__file__).parents[1] / "acceptance/supervisor_cases.json").read_text(encoding="utf-8")
)


def runtime(**kwargs):
    return Runtime(
        "supervisor",
        Owner(kind="planning", run_id="fixture"),
        reserve=AsyncMock(return_value=True),
        model=SimpleNamespace(generate=AsyncMock(**kwargs)),
        deadline=monotonic() + 15,
    )


def claim(q, mode="standard"):
    return {"input": q, "executionMode": mode, "history": []}


@pytest.mark.parametrize("case", [c for c in CASES if c["term"]], ids=lambda c: c["id"])
@pytest.mark.parametrize("mode", ["standard", "read_only"])
async def test_compound_exact_constraints(case, mode, monkeypatch):
    monkeypatch.setenv("GARD_SUPERVISOR_VARIANT", "B")
    r = runtime(return_value={"kind": "one_artist"})
    auction, rule, *rest = await supervisor.plan(claim(case["question"], mode), r)
    assert rule["dependsOn"] == [auction["taskId"]]
    assert rule["bindings"] == [
        {"fromTask": auction["taskId"], "as": "scope", "select": "sessionScopes"}
    ]
    assert case["term"] in rule["question"] and "提货" not in rule["question"]
    assert len(rest) == int(case["pickup"])
    if rest:
        assert rest[0]["type"] == "knowledge" and "提货" in rest[0]["question"]
        assert not rest[0]["dependsOn"] and not rest[0].get("bindings")
        original, condition = rest[0]["question"].rstrip("？").split("？")
        assert original in case["question"] and "如可代领" in condition
        assert "授权材料" in condition and "证件" in condition
        assert case["term"] not in rest[0]["question"]
    if isinstance(case["selector"], str):
        assert auction["arguments"]["lot"] == {"mode": "recommend", "artistName": case["selector"]}
        r.model.generate.assert_awaited_once()
        assert r.model.generate.await_args.args[0] == "recommendation_subject"
        assert r.model.generate.await_args.kwargs["max_tokens"] == 48
    else:
        assert auction["arguments"]["lot"] == {"mode": "detail", "itemCode": case["selector"]}
        r.model.generate.assert_not_called()


@pytest.mark.parametrize(
    "value", [{"kind": "uncertain"}, {"kind": "one_artist", "artistName": "伪造"}]
)
async def test_ambiguous_choice_retains_only_independent_clause(value, monkeypatch):
    monkeypatch.setenv("GARD_SUPERVISOR_VARIANT", "B")
    r = runtime(return_value=value)
    one, two = await supervisor.plan(claim(CASES[0]["question"]), r)
    assert one["type"] == "clarify" and two["type"] == "knowledge" and not two["dependsOn"]
    assert "提货" in two["question"] and "伪造" not in str([one, two])


async def test_short_stage_has_its_own_budget(monkeypatch):
    monkeypatch.setenv("GARD_SUPERVISOR_VARIANT", "B")
    timeout = asyncio.timeout
    monkeypatch.setattr(compound.asyncio, "timeout", lambda _: timeout(0.005))

    async def slow(*args, **kwargs):
        await asyncio.sleep(1)

    r = runtime(side_effect=slow)
    result = await supervisor.plan(claim(CASES[0]["question"]), r)
    assert [p["type"] for p in result] == ["clarify", "knowledge"]
    assert r.model.generate.await_count == 1


@pytest.mark.parametrize("variant", [None, "A", "unexpected"])
async def test_control_is_default(variant, monkeypatch):
    if variant is None:
        monkeypatch.delenv("GARD_SUPERVISOR_VARIANT", raising=False)
    else:
        monkeypatch.setenv("GARD_SUPERVISOR_VARIANT", variant)
    r = runtime(side_effect=Fault("MODEL_UNAVAILABLE"))
    with pytest.raises(Fault):
        await supervisor.plan(claim(CASES[0]["question"]), r)
    assert r.model.generate.await_args.args[0] == "customer_plan_v2"


@pytest.mark.parametrize("count", ["两张", "一套", "三组", "几幅", "半张"])
async def test_count_cannot_be_the_artist_even_with_a_bad_classifier(count, monkeypatch):
    monkeypatch.setenv("GARD_SUPERVISOR_VARIANT", "B")
    r = runtime(return_value={"kind": "one_artist"})
    tasks = await supervisor.plan(claim(f"推荐{count}齐白石作品，查对应佣金。"), r)
    assert all(t["type"] == "clarify" for t in tasks)
    assert all(c.args[0] == "customer_plan_v2" for c in r.model.generate.await_args_list)


@pytest.mark.parametrize("defect", ["missing_scope", "missing_pickup", "bound_pickup", "repaired"])
async def test_other_cannot_lose_known_constraints(defect, monkeypatch):
    monkeypatch.setenv("GARD_SUPERVISOR_VARIANT", "B")
    text = "推荐山水作品，查对应佣金，另外一般能否委托提货？"

    def proposal(issue):
        items = [
            supervisor.task(
                "auction", "推荐山水作品", lot={"mode": "recommend", "similarityText": "山水"}
            ),
            supervisor.task("knowledge", "佣金", "B", [] if issue == "missing_scope" else ["A"]),
        ]
        if issue != "missing_pickup":
            items.append(
                supervisor.task(
                    "knowledge", "委托提货", "C", ["A"] if issue == "bound_pickup" else []
                )
            )
        return {"tasks": items}

    r = runtime(side_effect=[{"kind": "other"}, proposal("missing_scope"), proposal(defect)])
    tasks = await supervisor.plan(claim(text), r)
    assert r.model.generate.await_count == 3
    if defect == "repaired":
        assert tasks[1]["bindings"][0]["fromTask"] == tasks[0]["taskId"]
    else:
        assert [t["type"] for t in tasks] == ["clarify", "knowledge"]
    assert "提货" in tasks[-1]["question"] and not tasks[-1]["dependsOn"]


async def test_other_subject_uses_full_planner(monkeypatch):
    monkeypatch.setenv("GARD_SUPERVISOR_VARIANT", "B")
    r = runtime(side_effect=[{"kind": "other"}, Fault("MODEL_UNAVAILABLE")])
    with pytest.raises(Fault):
        await supervisor.plan(claim("推荐山水作品，查对应佣金。"), r)
    assert [call.args[0] for call in r.model.generate.await_args_list] == [
        "recommendation_subject",
        "customer_plan_v2",
    ]


@pytest.mark.parametrize("term", ["对应保证金", "相应的佣金"])
@pytest.mark.parametrize("repaired", [False, True])
async def test_unmatched_filter_cannot_disable_binding(term, repaired, monkeypatch):
    monkeypatch.setenv("GARD_SUPERVISOR_VARIANT", "B")
    question = f"推荐两件齐白石作品，查{term}，另外一般能否委托提货？"

    def proposal(bound):
        return {
            "tasks": [
                supervisor.task(
                    "auction",
                    "推荐两件齐白石作品",
                    lot={"mode": "recommend", "artistName": "齐白石", "limit": 2},
                ),
                supervisor.task(
                    "knowledge",
                    "保证金" if "保证金" in term else "佣金",
                    "B",
                    ["A"] if bound else [],
                ),
                supervisor.task("knowledge", "一般能否委托提货", "C"),
            ]
        }

    model = runtime(side_effect=[proposal(False), proposal(repaired)])
    tasks = await supervisor.plan(claim(question), model)
    assert model.model.generate.await_count == 2
    if repaired:
        assert tasks[0]["arguments"]["lot"]["limit"] == 2
        assert tasks[1]["bindings"][0]["fromTask"] == tasks[0]["taskId"]
    else:
        assert [t["type"] for t in tasks] == ["clarify", "knowledge"]
    assert "提货" in tasks[-1]["question"] and not tasks[-1]["dependsOn"]


async def test_history_stays_on_original_path(monkeypatch):
    monkeypatch.setenv("GARD_SUPERVISOR_VARIANT", "B")
    q = {**claim(CASES[0]["question"]), "history": [{"role": "user", "content": "只看近现代"}]}
    r = runtime(side_effect=Fault("MODEL_UNAVAILABLE"))
    with pytest.raises(Fault):
        await supervisor.plan(q, r)
    assert r.model.generate.await_args.args[0] == "customer_plan_v2"
