"""The benchmark must not turn missing evidence into a faster, successful request."""

import json
from pathlib import Path
from types import SimpleNamespace

import pytest


@pytest.fixture
def ab(monkeypatch):
    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[1] / "acceptance"))
    import supervisor_ab
    import supervisor_report

    return SimpleNamespace(run=supervisor_ab, stats=supervisor_report)


def test_missing_or_duplicate_pairs_are_rejected(ab):
    rows = [
        {
            "case": c["id"],
            "round": i,
            "arm": a,
            "order": o,
            "terminalSeen": True,
            "checks": {"completed": False, "noAmount": True},
            "pass": False,
        }
        for i, c, o in ab.run.schedule()
        for a in o
    ]
    ab.stats.validate(rows)
    legacy = {k: v for k, v in rows[0].items() if k != "terminalSeen"}
    unscored = {**rows[0], "checks": {"completed": False}}
    for invalid in [
        rows[:-1],
        rows[::-1],
        rows[:-1] + rows[:1],
        [legacy, *rows[1:]],
        [unscored, *rows[1:]],
    ]:
        with pytest.raises(ValueError):
            ab.stats.validate(invalid)
    assert ab.stats.quantiles([None, 12, 13, 99, 100]) == {"n": 4, "p50": 13, "p95": 100}
    assert ab.stats.quantiles([None]) == {"n": 0, "p50": None, "p95": None}


def test_measured_and_incomplete_model_attempts_are_separate(ab):
    bad = {"agent": "supervisor", "input_tokens": None, "output_tokens": None}
    good = {**bad, "input_tokens": 202, "output_tokens": 7}
    base = {"pass": False, "code": "RUN_TIMEOUT", "checks": {"completed": False}}
    summary = ab.stats.arm_summary([{**base, "attempts": [good, bad]}, {**base, "attempts": None}])
    assert summary["supervisor"] == {
        "unknownLogs": 1,
        "calls": 2,
        "withUsage": 1,
        "input": 202,
        "output": 7,
    }
    assert summary["endMs"]["n"] == 0


def test_control_answers_require_actual_results(ab):
    sessions = {"id": "control-sessions", "term": None}
    plan = {
        "type": "auction",
        "arguments": {"city": "北京", "category": "painting", "eventQuery": "2026年春季拍卖会"},
    }
    flags = ab.run.checks(sessions, [{"plan": plan}], "未查到书画专场", [])
    assert not flags["sessions"]
    detail = {"id": "control-fallback", "term": None}
    flags = ab.run.checks(detail, [{"plan": plan}], "图录2608《有余图》游鱼四尾，未查到署款", [])
    assert flags["fish"] and not flags["inscription"]


def test_citation_requires_same_version_and_excerpt(ab):
    words = ("提货授权书", "代理人证件")
    answer = "提货授权书及代理人证件"
    source = {"version": "v1", "documentId": "doc", "excerpt": answer}
    result = {"answer": answer, "sources": [source]}
    assert ab.run.pickup_cited(result, answer, [source], words)
    for key in source:
        assert not ab.run.pickup_cited(result, answer, [{**source, key: "wrong"}], words)


@pytest.mark.parametrize("tail", ["保证金5000元", "佣金 16.5%", "另交五千元", "比例百分之五"])
def test_unrelated_rates_in_final_message_fail(ab, tail):
    case = ab.run.FIXTURES[0]
    assert not ab.run.checks(case, [], "无法确认适用规则。" + tail, [])["noAmount"]


def test_later_get_cannot_backdate_an_early_sse_disconnect(ab, monkeypatch):
    class Disconnected:
        chat = "chat"

        def __init__(self, port):
            pass

        def ask(self, *args, **kwargs):
            return {
                "run": "id",
                "types": ["run.started"],
                "status": "completed",
                "code": None,
                "endMs": 1,
            }

        def call(self, *args):
            return {"data": []}

    monkeypatch.setattr(ab.run, "Visitor", Disconnected)
    monkeypatch.setattr(
        ab.run, "read_run", lambda *args: {"tasks": [], "draft": False, "models": 0}
    )
    monkeypatch.setattr(ab.run, "calls", lambda *args: [])
    row = ab.run.execute("a", ab.run.FIXTURES[0])
    assert not row["checks"]["completed"] and not row["terminalSeen"] and row["endMs"] is None


def test_collection_failure_keeps_all_rows_and_warmups(ab, monkeypatch, tmp_path):
    warms = []

    class Visitor:
        def __init__(self, port):
            warms.append(port)

        def ask(self, *args, **kwargs):
            return {"types": ["run.completed"], "match": True, "status": "completed"}

    def failed(*args):
        raise OSError("sensitive details")

    monkeypatch.setattr(ab.run, "Visitor", Visitor)
    monkeypatch.setattr(ab.run, "psql", lambda *args: "2")
    monkeypatch.setattr(ab.run, "run", lambda *args: args[2].split("-")[2].upper())
    monkeypatch.setattr(ab.run, "execute", failed)
    file = tmp_path / "test.jsonl"
    ab.run.run_trial(file)
    assert warms == [3011, 3012, 3011, 3012]
    text = file.read_text()
    assert "sensitive" not in text
    rows = [json.loads(line) for line in text.splitlines()]
    report = ab.stats.report(rows)
    assert report["target"]["pairs"]["neither"] == 16
    assert report["controls"]["a"]["total"] == 4
    assert report["target"]["a"]["endMs"]["p50"] is None
