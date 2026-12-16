"""Check real Node replay payloads and independently constructed Python examples."""

import json
from copy import deepcopy
from pathlib import Path

import pytest

from gard import schemas as s

REPLAY = json.loads(
    (Path(__file__).resolve().parents[1] / "baseline/replay/node.json").read_text(encoding="utf8")
)
UUID = "00000000-0000-4000-8000-000000000001"
BASE = {"requestId": UUID, "interruptId": "draft", "expectedVersion": 2}
EMPTY = dict.fromkeys(["q", "city", "category", "status", "dateFrom", "dateTo"]) | {
    "recommend": False
}
A = {"taskId": "A", "type": "auction", "dependsOn": [], "question": "查专场", "arguments": EMPTY}
B = {
    "taskId": "B",
    "type": "knowledge",
    "dependsOn": ["A"],
    "question": "这些专场的保证金",
    "arguments": EMPTY,
}
C = {
    "taskId": "C",
    "type": "consultation",
    "dependsOn": ["B"],
    "question": "帮我预约咨询",
    "arguments": EMPTY,
}
SCOPE = {
    "eventId": "demo-event",
    "sessionId": "demo-session",
    "title": "书画专场",
    "sourceUrl": None,
}
SOURCE = {
    "id": "c1",
    "documentId": "d1",
    "title": "通用规则",
    "version": "v1",
    "url": None,
    "excerpt": "按规定登记",
}
BINDING = {"fromTask": "A", "select": "sessionScopes", "as": "scope"}
ANSWER = {
    "taskId": "A",
    "schemaVersion": 2,
    "outcome": "answered",
    "answer": "范围",
    "sources": [],
    "data": {"kind": "session_list", "mode": "detail", "sessions": [SCOPE], "total": 1},
}
POLICY = {
    "taskId": "B",
    "schemaVersion": 2,
    "outcome": "insufficient_evidence",
    "answer": "缺少依据",
    "sources": [],
    "data": {"kind": "policy", "coverage": [{"scope": SCOPE, "sourceIds": []}]},
}
RESPONSE_MODELS = [
    s.ApiError,
    s.ApiError,
    s.VisitorSessionResponse,
    s.CreateConversationResponse,
    s.SendMessageResponse,
    s.WorkflowRunResponse,
    s.SendMessageResponse,
    s.SendMessageResponse,
    s.ApiError,
    s.ApiError,
    s.ApiError,
    s.WorkflowRunsResponse,
    s.MessageListResponse,
]


def wire_samples():
    def example(model, value):
        return [model.__name__, model.model_validate(value).wire()]

    for model, request in zip(RESPONSE_MODELS, REPLAY["http"], strict=True):
        yield example(model, request["response"])
        if request["method"] == "POST" and request["path"] == "/api/conversations":
            yield example(s.CreateConversation, request["body"])
        if request["method"] == "POST" and request["path"].endswith("/messages"):
            yield example(s.SendMessage, request["body"])
    for name in ("run", "runResume", "chat", "chatResume"):
        for item in REPLAY[name]["events"]:
            model = s.ConversationEvent if name.startswith("chat") else s.RunEvent
            yield example(model, item["data"])
    for mode in ("read_only", "standard"):
        tasks = s.compile_plan({"tasks": [A, B]}, "查专场和保证金", mode=mode)
        yield ["ReadPlan" if mode == "read_only" else "StandardPlan", {"tasks": tasks}]
    yield [
        "StandardPlan",
        {"tasks": s.compile_plan({"tasks": [A, B, C]}, "保证金查不到就帮我预约")},
    ]
    yield example(s.DomainAnswer, ANSWER)
    yield example(s.DomainAnswer, POLICY)
    yield example(s.ResumeForm, BASE | {"action": "confirm", "confirmed": True})
    yield example(
        s.ResumeForm, BASE | {"action": "update", "fields": {"contact": None, "consent": False}}
    )
    yield example(
        s.ClarificationChoiceRequest,
        {"runId": UUID, "taskId": "query", "version": 1, "choiceId": UUID},
    )
    yield example(
        s.AuctionSessionsQuery,
        {"page": 2, "pageSize": 12, "sort": "startAsc", "category": "painting"},
    )
    yield example(s.SendMessage, {"clientMessageId": UUID, "content": "  𠮷🐟  "})
    yield example(s.LotQuery, {"itemCode": 2608, "limit": 5, "exclude": []})


def test_node_http_and_both_cursor_domains():
    for model, request in zip(RESPONSE_MODELS, REPLAY["http"], strict=True):
        assert (
            model.model_validate_json(json.dumps(request["response"])).wire() == request["response"]
        )
    for name in ("run", "runResume", "chat", "chatResume"):
        model = s.ConversationEvent if name.startswith("chat") else s.RunEvent
        for event in REPLAY[name]["events"]:
            payload = model.model_validate(event["data"])
            assert payload.wire() == event["data"]
            assert event["id"] == (
                payload.conversation_seq if name.startswith("chat") else payload.seq
            )
    with pytest.raises(ValueError):
        s.RunEvent.model_validate(REPLAY["chat"]["events"][0]["data"])
    with pytest.raises(ValueError):
        s.ConversationEvent.model_validate(REPLAY["run"]["events"][0]["data"])
    assert list(wire_samples())


@pytest.mark.parametrize("mode", ["read_only", "standard"])
def test_p1_01_derive_only_direct_bindings_and_project_public_fields(mode):
    tasks = s.compile_plan({"tasks": [B, A]}, "查专场和保证金", mode=mode, order="dependency")
    assert [t["taskId"] for t in tasks] == ["A", "B"]
    assert [t["schemaVersion"] for t in tasks] == [2, 2]
    assert tasks[1]["bindings"] == [BINDING]
    sessions = [SCOPE | {"sessionId": f"demo-{i}"} for i in range(5)]
    result = ANSWER | {
        "outcome": "partial",
        "data": {"kind": "session_list", "mode": "list", "sessions": sessions, "total": 6},
    }
    projected = s.project_session_scopes([BINDING, BINDING], {"A": result})
    assert projected == {"sessions": sessions, "lots": [], "truncated": True, "ambiguous": False}
    assert not s.matches_policy_scopes(POLICY["data"], [BINDING], {"A": result})
    assert s.matches_policy_scopes(POLICY["data"], [BINDING], {"A": ANSWER})
    none = ANSWER | {
        "outcome": "no_match",
        "data": {"kind": "session_list", "mode": "list", "sessions": [], "total": 0},
    }
    assert s.matches_policy_scopes(
        {"kind": "policy", "coverage": [], "selection": "no_match"}, [BINDING], {"A": none}
    )
    with pytest.raises(ValueError):
        s.project_session_scopes([BINDING], {"A": ANSWER | {"taskId": "spoof"}})


@pytest.mark.parametrize("mode", ["read_only", "standard"])
def test_p1_02_reject_capability_injection_cycles_and_mixed_versions(mode):
    x, y = s.compile_plan({"tasks": [A, B]}, "查专场和保证金", mode=mode)
    for bad in (
        [x | {"taskId": "__proto__"}],
        [x, x],
        [x | {"dependsOn": ["B"]}, y],
        [x | {"dependsOn": ["missing"]}],
        [x | {"arguments": EMPTY | {"index": "unsafe"}}],
        [x | {"bindings": [BINDING]}],
        [x, y | {"bindings": []}],
        [x, B],
        [x, y | {"bindings": [BINDING | {"fromTask": "other"}]}],
        [x, y | {"bindings": [BINDING | {"select": "contacts"}]}],
        [x, y | {"bindings": [BINDING | {"path": "author"}]}],
        [x | {"visibility": "internal"}],
        [x | {"schemaVersion": "2"}],
        [x | {"schemaVersion": 2.0}],
        [x | {"arguments": EMPTY | {"recommend": 1}}],
        [x | {"selectedLot": {"lotId": "1", "recordVersion": "0" * 64}}],
        [x | {"type": "synthesis", "combine": {"catalogue": "unknown", "channel": "online"}}],
        [x | {"arguments": EMPTY | {"dateFrom": "2026-12-01", "dateTo": "2026-01-01"}}],
        [x, y | {"dependsOn": ["A", "A"]}],
        [x | {"arguments": EMPTY | {"intent": "events"}}, y],
    ):
        with pytest.raises(ValueError):
            s.validate_plan({"tasks": bad}, mode=mode, allow_legacy=True)
    for field in (
        "schemaVersion",
        "selectedSession",
        "bindings",
        "runWhen",
        "combine",
        "scopeLookup",
    ):
        with pytest.raises(ValueError):
            s.compile_plan({"tasks": [A | {field: "model-injected"}]}, "x", mode=mode)
    with pytest.raises(ValueError):
        s.compile_plan({"tasks": [A, B]}, "x", mode=mode, maximum=1)


def test_p1_03_legacy_read_only_never_confers_a_scope():
    old = {"answer": "旧回答", "sources": []}
    assert s.validate_answer(old, allow_legacy=True) == old
    assert s.validate_plan({"tasks": [A, B]}, allow_legacy=True) == [A, B]
    with pytest.raises(ValueError):
        s.validate_plan({"tasks": [A, B]})
    with pytest.raises(ValueError):
        s.validate_answer(old)
    with pytest.raises(ValueError):
        s.validate_answer(old | {"schemaVersion": 3}, allow_legacy=True)
    with pytest.raises(ValueError):
        s.project_session_scopes([BINDING], {"A": old})


def test_p2_01_only_a_verified_gap_triggers_a_conditional_draft():
    tasks = s.compile_plan(
        {"tasks": [A | {"arguments": EMPTY | {"intent": "session_detail"}}, B, C]},
        "保证金查不到就帮我预约",
    )
    assert tasks[-1]["dependsOn"] == ["B", "A"]
    assert s.condition_met(tasks[-1], POLICY)
    assert not s.condition_met(tasks[-1], POLICY | {"taskId": "other"})
    assert not s.condition_met(
        tasks[-1],
        POLICY
        | {
            "outcome": "no_match",
            "data": {"kind": "policy", "selection": "no_match", "coverage": []},
        },
    )
    assert not s.condition_met(tasks[-1], None)
    assert s.consultation_intent("请帮我预约咨询") == "explicit"
    for question in [
        "查不到也不要预约",
        "预约流程是什么",
        "如果有名额就预约",
        "举例请帮我预约",
        "没有答案就帮我预约",
    ]:
        with pytest.raises(ValueError):
            s.compile_plan({"tasks": [C | {"dependsOn": []}]}, question)
    with pytest.raises(ValueError):
        s.compile_plan({"tasks": [C | {"dependsOn": []}]}, "请帮我预约咨询", mode="read_only")


@pytest.mark.parametrize(
    "changes",
    [
        {"expectedVersion": "2"},
        {"expectedVersion": True},
        {"confirmed": 1},
        {"confirmed": "true"},
        {"confirmed": False},
        {"fields": {"contact": "123"}},
        {"action": "update"},
        {"text": None},
    ],
)
def test_strict_confirmation(changes):
    with pytest.raises(ValueError):
        s.ResumeForm.model_validate(BASE | {"action": "confirm", "confirmed": True} | changes)


def test_wire_defaults_query_strictness_and_offsets():
    value = BASE | {"action": "update", "fields": {"contact": None, "consent": False}}
    assert s.ResumeForm.model_validate(value).wire() == value
    assert s.RunEventsQuery.model_validate({"after": "42"}).after == 42
    for after in ["1.0", True, "-1", "2147483648", 1.0]:
        with pytest.raises(ValueError):
            s.RunEventsQuery.model_validate({"after": after})
    assert s.SendMessage.model_validate(
        {"clientMessageId": UUID, "content": "🐟" * 2000}
    ).content.endswith("🐟")
    for message in [
        {"client_message_id": UUID, "content": "x"},
        {"clientMessageId": UUID, "content": "🐟" * 2001},
    ]:
        with pytest.raises(ValueError):
            s.SendMessage.model_validate(message)
    for item in (
        {"dateFrom": "2026-02-29"},
        {"page": "01", "unknown": True},
        {"category": "bogus"},
        {"sort": None},
    ):
        with pytest.raises(ValueError):
            s.AuctionSessionsQuery.model_validate(item)


def test_evidence_identity_and_coverage():
    assert s.validate_answer(ANSWER, task_id="A") == ANSWER
    ok = deepcopy(POLICY)
    ok.update(outcome="answered", sources=[SOURCE])
    ok["data"]["coverage"][0]["sourceIds"] = ["c1"]
    assert s.validate_answer(ok) == ok
    for value in [
        ANSWER | {"sources": [SOURCE]},
        ANSWER | {"outcome": "no_match"},
        ok | {"sources": []},
        ok | {"sources": [SOURCE, SOURCE]},
        POLICY | {"outcome": "answered"},
        POLICY | {"extra": "x"},
    ]:
        with pytest.raises(ValueError):
            s.validate_answer(value, allow_legacy=True)
    with pytest.raises(ValueError):
        s.validate_answer(ANSWER, task_id="B")
    ok["data"]["coverage"][0]["scope"]["title"] = "篡改"
    assert not s.matches_policy_scopes(ok["data"], [BINDING], {"A": ANSWER})


def test_lot_document_positions_and_source_identity():
    node = json.loads(
        (Path(__file__).resolve().parents[1] / "baseline/node.json").read_text(encoding="utf8")
    )
    sample = node["lots"][1]
    doc = {**sample["item"], **sample["expected"], "embeddingModel": "test", "vector": [1, 0, 1]}
    doc.pop("artwork")
    assert s.LotDocument.model_validate(doc).extraction.features[0].quote == "🐟两尾鱼"
    for modified in (
        {"sourceUrl": "https://example.org"},
        {"itemCode": "2608"},
        {"vector": [True, 0, 1]},
        {"creationYear": None},
    ):
        with pytest.raises(ValueError):
            s.LotDocument.model_validate(doc | modified)
    doc["extraction"]["features"][0]["start"] += 1
    with pytest.raises(ValueError):
        s.LotDocument.model_validate(doc)


if __name__ == "__main__":
    print(json.dumps(list(wire_samples()), ensure_ascii=False))
