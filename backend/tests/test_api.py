"""Run only on the dedicated API database. All visitor IDs are synthetic."""

import asyncio
import json
import os
import re
from datetime import datetime
from pathlib import Path
from time import perf_counter
from uuid import uuid4

import httpx
import pytest

from gard import api as probes
from gard.api import create_app
from gard.privacy import redact
from gard.repositories.dispatch import Dispatch, event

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


@pytest.mark.parametrize(
    ("table", "column"),
    [
        ("release_versions", "expires_at"),
        ("workflow_tasks", "choice_version"),
        ("workflow_runs", "runtime_tool_calls"),
        ("auctions", "subjects"),
        ("checkpoint_writes", "task_path"),
        ("checkpoint_blobs", "version"),
    ],
)
async def test_readiness_detects_missing_columns_independently(api, monkeypatch, table, column):
    client, _ = api
    is_saver = table.startswith("checkpoint")
    tables = probes.CHECKPOINT_TABLES if is_saver else probes.BUSINESS_TABLES
    privileges, fields = tables[table]
    assert column in fields.split()
    monkeypatch.setitem(tables, table, (privileges, fields.replace(column, "absent_field")))
    result = await client.get("/health/ready")
    assert result.status_code == 503 and "absent_field" not in result.text
    checks = result.json()["checks"]
    assert checks["database"] == checks["checkpointDatabase"] == "ok"
    assert checks["databaseSchema"] == ("ok" if is_saver else "missing")
    assert checks["checkpointSchema"] == ("missing" if is_saver else "ok")


async def test_readiness_rejects_incompatible_indexes_and_saver_version(api, monkeypatch):
    client, _ = api
    key = "workflow_runs_active_conversation_idx"
    # Same name, wrong unique predicate. No DDL is applied to the test database.
    monkeypatch.setitem(
        probes.BUSINESS_INDEXES, key, probes.BUSINESS_INDEXES[key].split(" WHERE")[0]
    )
    monkeypatch.setattr(probes.AsyncPostgresSaver, "MIGRATIONS", [])
    result = await client.get("/health/ready")
    checks = result.json()["checks"]
    assert result.status_code == 503
    assert checks["databaseSchema"] == checks["checkpointSchema"] == "missing"


async def test_readiness_checks_all_grants_and_redacts_errors(api, monkeypatch):
    client, _ = api
    read = probes.many

    async def restricted(db, sql, args=()):
        rows = await read(db, sql, args)
        for row in rows:
            if row.get("name") == "messages":
                row["insert"] = False
        return rows

    monkeypatch.setattr(probes, "many", restricted)
    result = await client.get("/health/ready")
    assert result.status_code == 503 and result.json()["checks"]["databaseSchema"] == "unavailable"

    async def absent_saver(db):
        await db.execute("SELECT missing_column FROM workflow.checkpoint_writes LIMIT 0")

    monkeypatch.setattr(probes, "checkpoints", absent_saver)
    result = await client.get("/health/ready")
    assert result.status_code == 503 and "missing_column" not in result.text
    assert result.json()["checks"]["checkpointSchema"] == "missing"


async def test_worker_advisory_readiness(api, monkeypatch):
    client, pool = api
    monkeypatch.setenv("GARD_MODEL_IN_WORKER", "1")
    monkeypatch.delenv("DEEPSEEK_API_KEY")
    assert (await client.get("/health/ready")).status_code == 503
    async with pool.connection() as db, db.transaction():
        await db.execute("SELECT pg_advisory_xact_lock_shared(193805,2)")
        await db.execute("SELECT pg_advisory_xact_lock(193805,1)")
        assert (await client.get("/health/ready")).json()["checks"]["modelConfig"] == "unavailable"
    async with pool.connection() as db, db.transaction():
        await db.execute("SELECT pg_advisory_xact_lock_shared(193805,1)")
        assert (await client.get("/health/ready")).status_code == 200
    assert (await client.get("/health/ready")).status_code == 503


async def test_manifest_cannot_fall_back_after_real_pool_shutdown():
    from psycopg_pool import PoolClosed

    from gard.agents import policy
    from gard.db.online import open_pool

    async with open_pool() as pool:
        assert await policy._manifest(pool)
    with pytest.raises(PoolClosed):
        await policy._manifest(pool)


async def test_catalogue(api):
    client, _ = api
    listing = (await client.get("/api/auction-events")).json()
    assert listing["total"] == 1
    parent = listing["data"][0]
    assert parent["sessionCount"] == 44
    event = (await client.get("/api/auction-events/" + parent["id"])).json()
    assert len(event["sessions"]) == 44
    ids = []
    for page in range(1, 10):
        data = (
            await client.get(
                "/api/auction-sessions",
                params={"eventId": parent["id"], "page": page, "pageSize": 5},
            )
        ).json()
        assert (
            data["total"] == 44
            and data["page"] == page
            and len(data["data"]) == (5 if page < 9 else 4)
        )
        ids.extend(s["id"] for s in data["data"])
    assert len(set(ids)) == 44 and set(ids) == {s["id"] for s in event["sessions"]}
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
    async with pool.connection() as db, db.transaction():
        await db.execute(
            """SELECT id FROM app.workflow_runs WHERE id<>%s AND status IN ('queued','running','waiting_input')
                        FOR UPDATE SKIP LOCKED""",
            (run,),
        )
        await deliver_current_run(pool, run)


async def deliver_current_run(pool, run):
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
    assert await queue.claim_task() is None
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
    for _ in range(6 if os.getenv("GARD_MEASURE_REPLAY") else 1):
        await replay(api)


async def replay(api):
    client, pool = api
    client.cookies.clear()
    golden = json.loads(
        (Path(__file__).parents[1] / "baseline/replay/node.json").read_text(encoding="utf8")
    )
    links = {}
    accepted_ms = None
    for index, step in enumerate(golden["http"]):
        path = step["path"]
        for node, local in links.items():
            path = path.replace(node, local)
        if index == 9:
            start = perf_counter()
            await mock_delivery(pool, links[golden["http"][6]["response"]["runId"]])
            if os.getenv("GARD_MEASURE_REPLAY"):
                print(
                    {
                        "acceptedMs": accepted_ms,
                        "dispatchMs": round(1000 * (perf_counter() - start)),
                    }
                )
        start = perf_counter()
        if "body" in step:
            actual = await client.post(path, json=step["body"], headers={"Origin": step["origin"]})
        else:
            actual = await client.get(path)
        if index == 6:
            accepted_ms = round(1000 * (perf_counter() - start))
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


async def workflow(client, pool, path, *, draft=False, choice=False, failed=False):
    from datetime import UTC

    from psycopg.types.json import Jsonb

    from gard.repositories import choices

    sent = await client.post(path + "/messages", json=fresh("请帮我预约参拍咨询"))
    assert sent.status_code == 202
    rid = sent.json()["runId"]
    cid = path.rsplit("/", 1)[1]
    status = "failed" if failed else "waiting_input" if draft else "completed"
    args = dict.fromkeys(("q", "city", "category", "status", "dateFrom", "dateTo")) | {
        "recommend": False
    }
    async with pool.connection() as db, db.transaction():
        await db.execute(
            """UPDATE app.workflow_runs SET status=%s,interrupt_id=%s,
               response_deadline_at=NULL,error_code=%s WHERE id=%s""",
            (
                status,
                "form-token" if draft else None,
                "FORM_RECOVERY_PAUSED" if failed and draft else None,
                rid,
            ),
        )
        if draft:
            fields = dict.fromkeys(("name", "contact", "auctionSessionId", "question", "consent"))
            await db.execute(
                """INSERT INTO app.form_drafts(id,run_id,conversation_id,fields,updated_at)
                  VALUES (%s,%s,%s,%s,now())""",
                (uuid4(), rid, cid, Jsonb(fields)),
            )
            plan = {
                "schemaVersion": 2,
                "taskId": "F",
                "type": "consultation",
                "dependsOn": [],
                "question": "请帮我预约参拍咨询",
                "arguments": args,
            }
            await db.execute(
                """INSERT INTO app.workflow_tasks
                  (run_id,task_id,display_order,plan,checkpoint_id,status) VALUES (%s,'F',1,%s,%s,%s)""",
                (rid, Jsonb(plan), uuid4(), "failed" if failed else "waiting_input"),
            )
        if choice or not draft:
            plan = {
                "schemaVersion": 2,
                "taskId": "A",
                "type": "auction",
                "dependsOn": [],
                "question": "书画专场详情",
                "arguments": args | {"intent": "session_detail", "category": "painting"},
            }
            result = payload = None
            if choice:
                rows = await (
                    await db.execute("""SELECT id AS "sessionId",event_id AS "eventId",title,
                    source_url AS "sourceUrl" FROM app.auctions WHERE category='painting' ORDER BY id LIMIT 2""")
                ).fetchall()
                result = {
                    "schemaVersion": 2,
                    "taskId": "A",
                    "outcome": "need_clarification",
                    "sources": [],
                    "data": {
                        "kind": "session_list",
                        "sessions": rows,
                        "mode": "list",
                        "ambiguous": True,
                        "total": 2,
                    },
                    "answer": "请选择拍场",
                }
                payload = choices.create(
                    rid,
                    {"task_id": "A", "plan": plan, "choice_version": 0},
                    result,
                    [],
                    datetime.now(UTC),
                )
            await db.execute(
                """INSERT INTO app.workflow_tasks
              (run_id,task_id,display_order,plan,checkpoint_id,status,result,clarification,choice_version)
              VALUES (%s,'A',0,%s,%s,%s,%s,%s,1)""",
                (
                    rid,
                    Jsonb(plan),
                    uuid4(),
                    "succeeded" if choice else "failed",
                    Jsonb(result) if result else None,
                    Jsonb(payload) if payload else None,
                ),
            )
    return "/api/runs/" + rid


def command(**patch):
    return {
        "interruptId": "form-token",
        "requestId": str(uuid4()),
        "expectedVersion": 1,
        "action": "update",
        "fields": {"name": "测试访客"},
        **patch,
    }


async def test_form_resume_and_cancel(api):
    client, pool = api
    path = await new_chat(client)
    run = await workflow(client, pool, path, draft=True)
    draft = (await client.get(run + "/form")).json()["data"]
    assert draft["status"] == "collecting" and "consent" in draft["missing"]
    target = run + "/resume"
    invalid = command(expectedVersion=2)
    assert (await client.post(target, json=invalid)).json()["error"][
        "code"
    ] == "FORM_VERSION_CONFLICT"
    invalid = command(interruptId="stale")
    assert (await client.post(target, json=invalid)).json()["error"][
        "code"
    ] == "FORM_INTERRUPT_CONFLICT"
    assert (await client.post(target, json=command(action="confirm"))).status_code == 400
    confirm = command(action="confirm", confirmed=True)
    del confirm["fields"]
    assert (await client.post(target, json=confirm)).status_code == 422
    value = command()
    replies = await asyncio.gather(*(client.post(target, json=value) for _ in range(2)))
    assert sorted(r.status_code for r in replies) == [200, 202]
    assert sorted(r.json()["duplicate"] for r in replies) == [False, True]
    assert (await client.post(target, json=value | {"fields": {"name": "其他"}})).status_code == 409
    assert (await client.get(path + "/messages")).json()["data"][-1]["sequence"] == 2
    assert (await client.post(run + "/cancel", json={})).status_code == 200
    assert (await client.get(run + "/form")).json()["data"]["status"] == "cancelled"


@pytest.mark.parametrize("pending", [False, True])
async def test_form_retry_fences(api, pending):
    client, pool = api
    path = await new_chat(client)
    run = await workflow(client, pool, path, draft=True, failed=True)
    if pending:
        from psycopg.types.json import Jsonb

        async with pool.connection() as db:
            await db.execute(
                "UPDATE app.workflow_runs SET pending_resume=%s WHERE id=%s",
                (Jsonb(command()), run.rsplit("/", 1)[1]),
            )
    assert (await client.get(run)).json()["data"]["retryableForm"]
    request = {"expectedSequence": 0, "requestId": str(uuid4())}
    assert (await client.post(run + "/cancel", json={})).status_code == 409
    assert (
        await client.post(run + "/retry-form", json=request | {"expectedSequence": 5})
    ).status_code == 409
    for _ in range(2):
        reply = await client.post(run + "/retry-form", json=request)
        assert (reply.status_code, reply.json()["data"]["status"]) == (
            (202, "queued") if pending else (200, "running")
        )
    assert (await client.post(run + "/cancel", json={"expectedFormSequence": 0})).status_code == 409
    await client.post(run + "/cancel", json={})


async def test_question_retry_idempotency(api):
    client, pool = api
    path = await new_chat(client)
    run = await workflow(client, pool, path, failed=True)
    endpoint = run + "/retry-question"
    value = {"requestId": str(uuid4()), "taskId": "A"}
    assert (await client.post(endpoint, json=value | {"taskId": "B"})).status_code == 409
    result = await asyncio.gather(*(client.post(endpoint, json=value) for _ in range(2)))
    assert all(r.status_code == 202 and r.json()["data"]["status"] == "running" for r in result)
    conflict = await client.post(endpoint, json=value | {"taskId": "B"})
    assert conflict.json()["error"]["code"] == "QUESTION_RETRY_CONFLICT"
    await client.post(run + "/cancel", json={})
    assert (await client.post(endpoint, json=value)).json()["data"]["status"] == "cancelled"
    assert [e["type"] for _, e in frames(await client.get(run + "/events"))].count(
        "run.started"
    ) == 1


async def test_choices_and_form_are_independent(api):
    client, pool = api
    path = await new_chat(client)
    run = await workflow(client, pool, path, draft=True, choice=True)
    endpoint = path + "/clarifications"
    [current] = (await client.get(endpoint)).json()["data"]
    payload = {k: current[k] for k in ("runId", "taskId", "version")} | {
        "choiceId": current["choices"][1]["id"]
    }
    free = await client.post(path + "/messages", json=fresh("我选第二个"))
    assert free.status_code == 409 and free.json()["error"]["code"] == "CHOICE_TARGET_REQUIRED"
    assert (await client.post(endpoint, json=payload | {"eventId": "unsafe"})).status_code == 400
    assert (
        await client.post(endpoint, json=payload | {"choiceId": str(uuid4())})
    ).status_code == 409
    response = await client.post(endpoint, json=payload)
    assert response.status_code == 202 and response.json() == {"runId": current["runId"]}
    assert (await client.post(endpoint, json=payload)).json()["error"][
        "code"
    ] == "CLARIFICATION_EXPIRED"
    assert (await client.get(endpoint)).json() == {"data": []}
    assert (await client.get(run)).json()["data"]["status"] == "waiting_input"
    assert (await client.get(run + "/form")).json()["data"]["version"] == 1
    await client.post(run + "/cancel", json={})


async def test_chat_resume_and_mixed_question(api, monkeypatch):
    from gard.agents import forms

    client, pool = api
    path = await new_chat(client)
    run = await workflow(client, pool, path, draft=True)
    question = "请问秋拍在哪举行？"
    intent = fresh("确认提交")
    reply = await client.post(path + "/messages", json=intent)
    assert reply.status_code == 201 and reply.json()["processing"] == "clarified"
    assert (await client.post(path + "/messages", json=intent)).json()["duplicate"]
    assert (await client.get(run + "/form")).json()["data"]["status"] == "collecting"

    async def mixed(text, context):
        return {
            "kind": "resume",
            "runId": context["runId"],
            "interruptId": context["interruptId"],
            "expectedVersion": context["expectedVersion"],
            "fields": {"contact": "abc"} if "abc" in text else {"name": "甲"},
            "question": question,
        }

    monkeypatch.setattr(forms, "get_chat_route", mixed)
    retry = await client.post(path + "/messages", json=fresh("联系方式是abc，" + question))
    assert retry.status_code == 202 and retry.json()["runId"] != run.rsplit("/", 1)[1]
    async with pool.connection() as db:
        row = await (
            await db.execute(
                "SELECT execution_mode,input,history FROM app.workflow_runs WHERE id=%s",
                (retry.json()["runId"],),
            )
        ).fetchone()
        assert row["execution_mode"] == "read_only" and row["input"] == question
    assert "未保存" in (await client.get(path + "/messages")).json()["data"][-1]["content"]
    await client.post("/api/runs/" + retry.json()["runId"] + "/cancel", json={})
    accepted = await client.post(path + "/messages", json=fresh("我叫甲，" + question))
    assert accepted.status_code == 202 and accepted.json()["runId"] == run.rsplit("/", 1)[1]
    async with pool.connection() as db:
        row = await (
            await db.execute(
                """SELECT pending_resume,chat_follow_up FROM app.workflow_runs r
           JOIN app.messages m ON r.id=m.run_id WHERE r.id=%s AND chat_follow_up IS NOT NULL""",
                (accepted.json()["runId"],),
            )
        ).fetchone()
        assert (
            row["pending_resume"]["fields"] == {"name": "甲"} and row["chat_follow_up"] == question
        )
    await client.post(run + "/cancel", json={})


async def test_session_expiry_and_foreign_form(api):
    client, pool = api
    path = await new_chat(client)
    run = await workflow(client, pool, path, draft=True)
    token = client.cookies["gard_visitor"]
    client.cookies.clear()
    await client.post("/api/visitor-session", json={})
    assert (await client.get(run + "/form")).status_code == 404
    assert (await client.post(run + "/resume", json=command())).status_code == 404
    assert (await client.get(path + "/clarifications")).status_code == 404
    client.cookies.clear()
    client.cookies.set("gard_visitor", token)
    assert (await client.post(run + "/cancel", json={})).status_code == 200
    async with pool.connection() as db:
        await db.execute(
            """UPDATE app.visitor_sessions SET created_at=clock_timestamp()-interval '2 minutes',
                     expires_at=clock_timestamp()-interval '1 minute'
          WHERE visitor_id=(SELECT visitor_id FROM app.conversations WHERE id=%s)""",
            (path.rsplit("/", 1)[1],),
        )
    for url in (run + "/form", run + "/events", path + "/events", path + "/messages"):
        assert (await client.get(url)).status_code == 401


async def test_sse_multi_page_and_last_event_id(api):
    client, pool = api
    path = await new_chat(client)
    rid = (await client.post(path + "/messages", json=fresh())).json()["runId"]
    run = "/api/runs/" + rid
    async with pool.connection() as db, db.transaction():
        for i in range(102):
            await event(db, rid, "answer.delta", f"片段{i}")
    assert (await client.post(run + "/cancel", json={})).status_code == 200
    for endpoint in (run + "/events", path + "/events"):
        packets = frames(await client.get(endpoint))
        assert [cursor for cursor, _ in packets] == list(range(1, 104))
        assert (
            frames(await client.get(endpoint + "?after=1", headers={"Last-Event-ID": "99"}))
            == packets[99:]
        )
        invalid = await client.get(
            endpoint, headers=[("Last-Event-ID", "1"), ("Last-Event-ID", "2")]
        )
        assert invalid.status_code == 400


async def test_cookie_isolation_on_same_host(api, monkeypatch):
    client, _ = api
    node_chat = await new_chat(client)
    original = client.cookies["gard_visitor"]
    monkeypatch.setenv("GARD_ISOLATED_COOKIE", "1")
    assert (await client.get(node_chat)).status_code == 401
    python_chat = await new_chat(client)
    assert client.cookies["gard_python_visitor"] != original
    assert client.cookies["gard_visitor"] == original
    assert (await client.get(node_chat)).status_code == 404
    assert (await client.get(python_chat)).status_code == 200
    monkeypatch.delenv("GARD_ISOLATED_COOKIE")
    assert (await client.get(node_chat)).status_code == 200
    assert (await client.get(python_chat)).status_code == 404


@pytest.mark.parametrize("kind", ["ask", "resume", "invalid_mixed"])
async def test_routing_uses_original_deadline(api, monkeypatch, kind):
    from datetime import UTC, timedelta

    from gard.agents import forms

    client, pool = api
    path = await new_chat(client)
    form = await workflow(client, pool, path, draft=True)
    question = "问一下拍卖会日期"
    started = []

    async def slow_route(text, context):
        started.append(datetime.now(UTC))
        await asyncio.sleep(0.12)
        if kind == "ask":
            return {"kind": "ask", "question": question}
        return {
            "kind": "resume",
            **context,
            "question": question,
            "fields": {"name": "甲"} if kind == "resume" else {"contact": "abc"},
        }

    monkeypatch.setattr(forms, "get_chat_route", slow_route)
    before = datetime.now(UTC)
    reply = await client.post(path + "/messages", json=fresh(question))
    assert reply.status_code == 202
    rid = reply.json()["runId"]
    async with pool.connection() as db:
        row = await (
            await db.execute(
                """SELECT r.response_deadline_at AS deadline,
            t.response_deadline_at AS task_deadline FROM app.workflow_runs r LEFT JOIN app.workflow_tasks t
            ON t.run_id=r.id WHERE r.id=%s""",
                (rid,),
            )
        ).fetchone()
        assert (
            before + timedelta(seconds=15) <= row["deadline"] <= started[0] + timedelta(seconds=15)
        )
        if kind == "resume":
            assert row["task_deadline"] == row["deadline"]
    await client.post("/api/runs/" + rid + "/cancel", json={})
    await client.post(form + "/cancel", json={})


async def test_form_data_not_in_model_history(api):
    from gard.privacy import model_history

    client, pool = api
    path = await new_chat(client)
    cid = path.rsplit("/", 1)[1]
    safe = "请问秋拍在哪举行？"
    first = (
        await client.post(path + "/messages", json=fresh("我叫访客甲，复杂联系方式是abc，" + safe))
    ).json()["runId"]
    await client.post("/api/runs/" + first + "/cancel", json={})
    rid = (await workflow(client, pool, path, draft=True)).rsplit("/", 1)[1]
    async with pool.connection() as db, db.transaction(force_rollback=True):
        for number, (body, follow_up, output_key) in enumerate(
            (
                ("无法识别的未标注字段", None, "final"),
                ("预约续填私密原文", None, "resume"),
                ("我叫访客乙，" + safe, safe, "final"),
                ("另附联系电话", "姓名：访客丙，" + safe, "final"),
                ("无效联系方式", "请发邮件 qa@example.invalid", "final"),
            ),
            3,
        ):
            await db.execute(
                """INSERT INTO app.messages
                (id,conversation_id,client_message_id,role,content,sequence,created_at,run_id,chat_follow_up,output_key)
                VALUES (%s,%s,%s,'user',%s,%s,now(),%s,%s,%s)""",
                (uuid4(), cid, uuid4(), body, number, rid, follow_up, output_key),
            )
        history = await model_history(db, cid, 8)
        assert len(history) == 2 and history[-1] == {"role": "user", "content": safe}
        assert safe.replace("？", "?") in history[0]["content"]
        assert not any(s in str(history) for s in ("访客", "abc", "example", "私密", "未标注"))
    await client.post("/api/runs/" + rid + "/cancel", json={})
