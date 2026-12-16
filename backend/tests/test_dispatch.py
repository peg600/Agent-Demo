"""Run with ./backend/check.ps1 -Suite dispatch -Cases tests/test_dispatch.py."""

import asyncio
import json
import os
from pathlib import Path
from uuid import uuid4

import pytest
from gard.db.online import open_pool
from gard.repositories.dispatch import Dispatch, cancel

pytestmark = pytest.mark.skipif(
    os.environ.get("GARD_DATABASE") != "gard_python_dispatch",
    reason="Requires an exclusive Python dispatch fixture database",
)
GOLD = json.loads(
    (Path(__file__).resolve().parents[1] / "baseline/replay/node.json").read_text(encoding="utf-8")
)


def plans(ids="ABC"):
    return [
        {
            "schemaVersion": 2,
            "taskId": task_id,
            "dependsOn": ["A"] if task_id == "C" else [],
            "type": "knowledge",
            "question": "模拟问题" + task_id,
            "arguments": {
                "q": None,
                "city": None,
                "category": None,
                "status": None,
                "dateFrom": None,
                "dateTo": None,
                "recommend": False,
            },
        }
        for task_id in ids
    ]


def answer(task_id):
    return {
        "schemaVersion": 2,
        "taskId": task_id,
        "outcome": "insufficient_evidence",
        "data": {"kind": "policy", "coverage": []},
        "answer": "模拟答复" + task_id + "，暂无有效资料。",
        "sources": [],
    }


@pytest.fixture
async def queue():
    visitor, conversation, message, run = uuid4(), uuid4(), uuid4(), uuid4()
    async with open_pool() as pool, pool.connection() as db:
        assert (await (await db.execute("SELECT current_database() AS name")).fetchone())[
            "name"
        ] == "gard_python_dispatch"
        async with db.transaction():
            await db.execute("INSERT INTO app.visitors VALUES (%s,now())", (visitor,))
            await db.execute(
                """INSERT INTO app.conversations
                (id,visitor_id,client_conversation_id,title,created_at,updated_at,message_count,next_sequence)
                VALUES (%s,%s,%s,'模拟对话',now(),now(),1,2)""",
                (conversation, visitor, uuid4()),
            )
            await db.execute(
                """INSERT INTO app.messages (id,conversation_id,role,content,sequence,created_at)
                VALUES (%s,%s,'user','模拟问题',1,now())""",
                (message, conversation),
            )
            await db.execute(
                """INSERT INTO app.workflow_runs
                (id,conversation_id,user_message_id,input,created_at,updated_at,response_deadline_at)
                VALUES (%s,%s,%s,'模拟问题',now(),now(),now()+interval '15 seconds')""",
                (run, conversation, message),
            )
            await db.execute("UPDATE app.messages SET run_id=%s WHERE id=%s", (run, message))
        try:
            yield Dispatch(pool), db, run
        finally:
            # Foreign keys cascade only this test's freshly created conversation.
            await db.execute("DELETE FROM app.visitors WHERE id=%s", (visitor,))


async def test_m0_three_branches_stream(queue):
    dispatch, db, run = queue
    planning = await dispatch.claim_run()
    assert planning["runId"] == str(run)
    assert await dispatch.dispatch(planning, plans())
    assert not await dispatch.dispatch(planning, plans())
    a, b = await dispatch.claim_task(), await dispatch.claim_task()
    assert await dispatch.claim_task() is None
    assert await dispatch.complete(a, answer("A"))
    c = await dispatch.claim_task()
    assert [dep["taskId"] for dep in c["dependencies"]] == ["A"]
    assert await dispatch.complete(c, answer("C"))
    assert await dispatch.complete(b, answer("B"))
    assert not await dispatch.complete(c, answer("C"))
    events = await (
        await db.execute(
            """SELECT seq,type,task_id AS "taskId",message,conversation_seq
        FROM app.run_events WHERE run_id=%s ORDER BY seq""",
            (run,),
        )
    ).fetchall()
    assert [e.pop("conversation_seq") for e in events] == list(range(1, len(events) + 1))
    assert events == [
        {k: e["data"][k] for k in ("seq", "type", "taskId", "message")}
        for e in GOLD["run"]["events"]
    ]
    history = await (
        await db.execute(
            """SELECT sequence,content FROM app.messages WHERE role='assistant'
        AND run_id=%s""",
            (run,),
        )
    ).fetchall()
    assert history == [{"sequence": 2, "content": events[-2]["message"]}]


async def test_fence_run_and_task_recovery(queue):
    dispatch, db, run = queue
    old = await dispatch.claim_run()
    assert await dispatch.heartbeat(old)
    await db.execute("UPDATE app.workflow_runs SET lease_until=now() WHERE id=%s", (run,))
    next_run = await dispatch.claim_run()
    assert next_run["attempt"] == 2
    assert not await dispatch.heartbeat(old)
    assert not await dispatch.reserve(old, "model")
    assert not await dispatch.dispatch(old, plans("A"))
    assert not await dispatch.fail(old, "OLD")
    assert await dispatch.dispatch(next_run, plans("A"))
    stale = await dispatch.claim_task()
    await db.execute("UPDATE app.workflow_tasks SET lease_until=now() WHERE run_id=%s", (run,))
    reclaimed = await dispatch.claim_task()
    assert reclaimed["checkpointId"] == stale["checkpointId"] and reclaimed["attempt"] == 2
    assert not await dispatch.reserve(stale, "tool")
    assert not await dispatch.heartbeat(stale)
    assert not await dispatch.fail(stale, "OLD")
    assert not await dispatch.complete(stale, answer("A"))
    with pytest.raises(ValueError):
        await dispatch.complete(reclaimed, answer("B"))
    assert await dispatch.complete(reclaimed, answer("A"))


async def test_competing_claims_and_last_quota(queue):
    dispatch, db, run = queue
    other = Dispatch(dispatch.pool)
    rivals = await asyncio.gather(dispatch.claim_run(), other.claim_run())
    assert rivals.count(None) == 1
    assert await dispatch.dispatch(next(r for r in rivals if r), plans("ABD"))
    tasks = [t for t in await asyncio.gather(dispatch.claim_task(), other.claim_task()) if t]
    if len(tasks) == 1:
        tasks.append(await other.claim_task())
    a, b = tasks
    assert {a["task"]["taskId"], b["task"]["taskId"]} == {"A", "B"}
    assert await dispatch.claim_task() is None
    await db.execute(
        """UPDATE app.workflow_runs SET runtime_tool_calls=23,
        runtime_model_calls=15 WHERE id=%s""",
        (run,),
    )
    for kind in ("model", "tool"):
        assert sum(await asyncio.gather(dispatch.reserve(a, kind), other.reserve(b, kind))) == 1
    async with db.transaction():
        assert await cancel(db, run)
    assert not await dispatch.heartbeat(a)
    assert not await dispatch.reserve(b, "model")
    assert not await dispatch.complete(a, answer("A"))
    assert await dispatch.claim_task() is None


async def test_cancellation_keeps_only_delivered_answer(queue):
    dispatch, db, run = queue
    assert await dispatch.dispatch(await dispatch.claim_run(), plans())
    a, b = await dispatch.claim_task(), await dispatch.claim_task()
    assert await dispatch.complete(b, answer("B"))
    async with db.transaction():
        assert await cancel(db, run)
    assert not await dispatch.complete(a, answer("A"))
    result = await (
        await db.execute(
            "SELECT content FROM app.messages WHERE run_id=%s AND role='assistant'", (run,)
        )
    ).fetchone()
    assert "模拟答复B" in result["content"] and "模拟答复A" not in result["content"]


async def test_lease_budget_exhaustion_and_blocked_descendant(queue):
    dispatch, db, run = queue
    assert await dispatch.dispatch(await dispatch.claim_run(), plans("AC"))
    await db.execute("UPDATE app.workflow_runs SET task_tool_calls=7 WHERE id=%s", (run,))
    a = await dispatch.claim_task()
    assert await dispatch.fail(a, "NETWORK", retryable=True)
    assert await dispatch.claim_task() is None
    assert await (
        await db.execute("SELECT task_tool_calls,status FROM app.workflow_runs WHERE id=%s", (run,))
    ).fetchone() == {"task_tool_calls": 8, "status": "failed"}
    assert await (
        await db.execute(
            "SELECT status FROM app.workflow_tasks WHERE run_id=%s ORDER BY display_order", (run,)
        )
    ).fetchall() == [{"status": "failed"}, {"status": "blocked"}]


async def test_expired_token_even_after_waiting_for_parent_lock(queue):
    dispatch, db, run = queue
    claimed = await dispatch.claim_run()
    async with db.transaction():
        await db.execute(
            "UPDATE app.workflow_runs SET lease_until=clock_timestamp()+interval '50 milliseconds' WHERE id=%s",
            (run,),
        )
        pending = asyncio.create_task(dispatch.reserve(claimed, "tool"))
        await asyncio.sleep(0.1)
    assert not await pending
    await db.execute("UPDATE app.workflow_runs SET response_deadline_at=now() WHERE id=%s", (run,))
    assert await dispatch.expire() == 1
    assert await dispatch.expire() == 0
    assert (
        await (
            await db.execute("SELECT error_code FROM app.workflow_runs WHERE id=%s", (run,))
        ).fetchone()
    )["error_code"] == "RUN_TIMEOUT"
