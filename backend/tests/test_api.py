"""Run only on the dedicated API database. All visitor IDs are synthetic."""

import asyncio
import json
import os
import re
from datetime import datetime
from pathlib import Path
from uuid import uuid4

import httpx
import pytest
from gard.repositories.dispatch import Dispatch, event

from gard.api import create_app
from gard.api.conversations import redact

pytestmark = pytest.mark.skipif(
    os.environ.get("GARD_DATABASE") != "gard_python_api",
    reason="requires the isolated API test database",
)
ORIGIN = "http://127.0.0.1:5174"


@pytest.fixture
async def api(monkeypatch):
    monkeypatch.setenv("GARD_WEB_ORIGIN", ORIGIN)
    monkeypatch.setenv("DEEPSEEK_API_KEY", "local-model-fixture")
    app = create_app(idle_seconds=0.025)
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url=ORIGIN, headers={"Origin": ORIGIN}
        ) as client,
    ):
        yield client, app.state.pool


def fresh(content="模拟内容"):
    return {"content": content, "clientMessageId": str(uuid4())}


async def new_chat(client):
    assert (await client.post("/api/visitor-session", json={})).status_code == 201
    payload = {"clientConversationId": str(uuid4())}
    results = await asyncio.gather(
        *(client.post("/api/conversations", json=payload) for _ in range(2))
    )
    assert sorted(r.status_code for r in results) == [200, 201]
    assert results[0].json()["data"] == results[1].json()["data"]
    changed = await client.post("/api/conversations", json={**payload, "title": "改动"})
    assert changed.status_code == 409
    return "/api/conversations/" + results[0].json()["data"]["id"]


async def test_sessions_and_validation(api):
    client, _ = api
    assert (await client.get("/health/live")).json() == {"status": "ok", "service": "gard-api"}
    assert (await client.get("/health/ready")).status_code == 200
    assert (await client.get("/api/conversations")).status_code == 401
    denied = await client.post(
        "/api/visitor-session", json={}, headers={"Origin": "https://example.invalid"}
    )
    assert denied.status_code == 403 and not denied.cookies
    assert (await client.post("/api/visitor-session", json={"user": True})).status_code == 400
    session = await client.post(
        "/api/visitor-session", json={}, headers={"Origin": "http://localhost:5174"}
    )
    assert session.status_code == 201
    assert all(
        item in session.headers["set-cookie"]
        for item in ("HttpOnly", "Max-Age=2592000", "SameSite=Lax", "Path=/")
    )
    reuse = await client.post("/api/visitor-session", json={})
    assert reuse.status_code == 200 and reuse.json() == session.json() and not reuse.cookies
    for param in ("?pageSize=51", "?page=1&page=2", "?other=1"):
        assert (await client.get("/api/conversations" + param)).status_code == 400
    for _ in range(17):
        assert (await client.post("/api/visitor-session", json={})).status_code == 200
    assert (await client.post("/api/visitor-session", json={})).status_code == 429


def frames(reply):
    assert reply.status_code == 200 and reply.headers["content-type"].startswith(
        "text/event-stream"
    )
    assert reply.headers["cache-control"] == "no-store"
    packets = [item for item in reply.text.split("\n\n") if item.startswith("id: ")]
    result = []
    for packet in packets:
        sequence, kind, body = packet.splitlines()
        assert kind == "event: run-event"
        result.append((int(sequence[4:]), json.loads(body[6:])))
    return result


async def test_concurrent_enqueue_and_replay(api):
    client, pool = api
    path = await new_chat(client)
    first = fresh("取消")
    queued = await asyncio.gather(*(client.post(path + "/messages", json=first) for _ in range(3)))
    assert sorted(r.status_code for r in queued) == [200, 200, 202]
    assert len({r.json()["runId"] for r in queued}) == 1
    run = "/api/runs/" + queued[0].json()["runId"]
    assert (await client.post(path + "/messages", json=fresh())).status_code == 409
    assert (
        await client.post(path + "/messages", json={**first, "content": "冲突"})
    ).status_code == 409
    assert (await client.post(run + "/cancel", json={})).json()["data"]["status"] == "cancelled"
    assert (await client.post(run + "/cancel", json={})).json()["data"]["lastEventSequence"] == 1

    second = await client.post(path + "/messages", json=fresh())
    rid = second.json()["runId"]
    base = "/api/runs/" + rid
    async with pool.connection() as db, db.transaction():
        await db.execute("UPDATE app.workflow_runs SET status='running' WHERE id=%s", (rid,))
        await event(db, rid, "run.started")
        await event(db, rid, "answer.preview", "前次")
        await event(db, rid, "run.started")
        await event(db, rid, "answer.preview", "本次")
    snapshot = (await client.get(path + "/runs")).json()
    assert snapshot["eventCursor"] == 5 and [p["message"] for p in snapshot["previews"]] == ["本次"]
    async with asyncio.timeout(5):
        streaming = asyncio.create_task(
            client.get(base + "/events?after=0", headers={"Last-Event-ID": "1"})
        )
        await asyncio.sleep(0.05)
        await client.post(base + "/cancel", json={})
        resumed = frames(await streaming)
    complete = frames(await client.get(base + "/events"))
    assert resumed == complete[1:] and len(complete) == 5
    assert [cursor for cursor, _ in complete] == [r["seq"] for _, r in complete]
    chat = await client.get(path + "/events")
    events = frames(chat)
    assert chat.text.endswith("event: idle\ndata: {}\n\n") and len(events) == 6
    assert events[1][1]["seq"] == 1 and events[1][1]["conversationSeq"] == 2
    assert frames(await client.get(path + "/events?after=2")) == events[2:]
    assert (await client.get(base + "/events?after=6")).json()["error"][
        "code"
    ] == "INVALID_EVENT_CURSOR"
    assert (await client.get(path + "/events?after=7")).json()["error"]["code"] == "INVALID_CURSOR"
    assert (await client.get(path + "/messages?limit=1")).json()["nextBeforeSequence"] == 2
    assert (await client.get(path + "/messages?beforeSequence=2")).json()["data"][0][
        "sequence"
    ] == 1
    assert (await client.get(path)).json()["data"]["messageCount"] == 2
    assert (await client.get("/api/conversations")).json()["total"] == 1

    client.cookies.clear()
    await new_chat(client)
    for suffix in (
        path,
        path + "/messages",
        path + "/runs",
        path + "/events",
        base,
        base + "/events",
    ):
        assert (await client.get(suffix)).status_code == 404


def test_redact_contacts_for_model_history():
    safe = redact("gd-2026-cn006-008-024 2026-12-16 139-0000-0000, qa@example.invalid")
    assert "gd-2026-cn006-008-024" in safe and "2026-12-16" in safe
    assert "139" not in safe and "example" not in safe


async def test_worker_advisory_readiness(api, monkeypatch):
    client, pool = api
    monkeypatch.setenv("GARD_MODEL_IN_WORKER", "1")
    monkeypatch.delenv("DEEPSEEK_API_KEY")
    assert (await client.get("/health/ready")).status_code == 503
    async with pool.connection() as db, db.transaction():
        await db.execute("SELECT pg_advisory_xact_lock_shared(193805,1)")
        assert (await client.get("/health/ready")).status_code == 200
    assert (await client.get("/health/ready")).status_code == 503


async def test_catalogue(api):
    client, _ = api
    listing = (await client.get("/api/auction-events")).json()
    assert listing["total"] == 1
    parent = listing["data"][0]
    assert parent["sessionCount"] == 44
    event = (await client.get("/api/auction-events/" + parent["id"])).json()
    assert len(event["sessions"]) == 44
    sample = "gd-2026-cn006-008-024"
    detail = (await client.get("/api/auction-sessions/" + sample)).json()
    assert detail["event"]["id"] == parent["id"]
    assert detail["data"]["eventId"] == parent["id"]
    filtered = (
        await client.get(
            "/api/auction-sessions",
            params={
                "category": "painting",
                "eventId": parent["id"],
                "dateFrom": "2026-11-01",
                "dateTo": "2026-11-30",
                "pageSize": 50,
            },
        )
    ).json()
    assert sample in [s["id"] for s in filtered["data"]]
    assert all(s["category"] == "painting" for s in filtered["data"])
    empty = await client.get("/api/auction-sessions", params={"q": "%"})
    assert (
        empty.json()["total"] == 0 and empty.json()["meta"]["isDemo"] == listing["meta"]["isDemo"]
    )
    invalid = await client.get("/api/auction-sessions", params={"dateFrom": "2026-11-31"})
    assert invalid.status_code == 400 and invalid.json()["error"]["code"] == "INVALID_QUERY"
    recommended = (
        await client.get("/api/auction-recommendations?category=painting&limit=2")
    ).json()
    assert len(recommended["data"]) == 2 and all(x["reasons"] for x in recommended["data"])


def compare(actual, expected, links):
    """Only replace generated identifiers. Clocks are real, but timestamps must be UTC."""
    if isinstance(expected, dict):
        assert actual.keys() == expected.keys()
        for field, target in expected.items():
            compare(actual[field], target, links)
    elif isinstance(expected, list):
        assert len(actual) == len(expected)
        for item, target in zip(actual, expected, strict=True):
            compare(item, target, links)
    elif isinstance(expected, str) and expected.startswith("00000000-0000-4000-8000-"):
        assert re.fullmatch("[a-f0-9-]{36}", actual)
        if expected not in links:
            assert actual not in links.values()
            links[expected] = actual
        assert links[expected] == actual
    elif isinstance(expected, str) and re.match(r"^20\d\d-\d\d-\d\dT", expected):
        assert datetime.fromisoformat(actual).tzinfo and actual.endswith("Z")
    else:
        assert actual == expected


async def mock_delivery(pool, run):
    queue = Dispatch(pool)
    parent = await queue.claim_run()
    assert parent and parent["runId"] == run
    args = dict.fromkeys(["q", "city", "category", "status", "dateFrom", "dateTo"])
    plan = [
        {
            "schemaVersion": 2,
            "taskId": key,
            "type": "knowledge",
            "question": "模拟问题" + key,
            "dependsOn": ["A"] if key == "C" else [],
            "arguments": {**args, "recommend": False},
        }
        for key in "ABC"
    ]
    assert await queue.dispatch(parent, plan)
    first, second = await queue.claim_task(), await queue.claim_task()
    for key in "ACB":
        task = first if key == "A" else second if key == "B" else await queue.claim_task()
        assert await queue.complete(
            task,
            {
                "schemaVersion": 2,
                "taskId": key,
                "outcome": "insufficient_evidence",
                "data": {"kind": "policy", "coverage": []},
                "answer": f"模拟答复{key}，暂无有效资料。",
                "sources": [],
            },
        )


async def test_node_trajectory(api):
    client, pool = api
    golden = json.loads(
        (Path(__file__).parents[1] / "baseline/replay/node.json").read_text(encoding="utf8")
    )
    links = {}
    for index, step in enumerate(golden["http"]):
        path = step["path"]
        for node, local in links.items():
            path = path.replace(node, local)
        if index == 9:
            await mock_delivery(pool, links[golden["http"][6]["response"]["runId"]])
        if "body" in step:
            actual = await client.post(path, json=step["body"], headers={"Origin": step["origin"]})
        else:
            actual = await client.get(path)
        assert actual.status_code == step["status"]
        compare(actual.json(), step["response"], links)
    run = "/api/runs/" + links[golden["http"][6]["response"]["runId"]] + "/events"
    chat = "/api/conversations/" + links[golden["http"][3]["response"]["data"]["id"]] + "/events"
    for name, url, headers in (
        ("run", run, {}),
        ("chat", chat, {}),
        ("runResume", run + "?after=6", {}),
        ("chatResume", chat + "?after=0", {"Last-Event-ID": "7"}),
    ):
        actual = frames(await client.get(url, headers=headers))
        compare(
            [{"event": "run-event", "id": i, "data": data} for i, data in actual],
            golden[name]["events"],
            links,
        )
