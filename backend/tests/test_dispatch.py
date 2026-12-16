"""Run with ./backend/check.ps1 -Suite dispatch -Cases tests/test_dispatch.py."""

import asyncio
import json
import os
from pathlib import Path
from time import monotonic
from uuid import uuid4

import pytest
from psycopg.types.json import Jsonb

from gard.agents import faq, policy
from gard.agents.synthesis import build_synthesis, render_synthesis, session_request
from gard.db.online import open_pool
from gard.digests import chunk_hash
from gard.repositories import choices
from gard.repositories.dispatch import Dispatch, cancel, legacy_window, permit_v2, retry
from gard.runtime import Fault, Owner, Runtime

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


async def one(db, sql, *args):
    return await (await db.execute(sql, args)).fetchone()


async def parent(db, run):
    return await one(db, "SELECT * FROM app.workflow_runs WHERE id=%s", run)


async def branch(db, run, task_id):
    return await one(
        db, "SELECT * FROM app.workflow_tasks WHERE run_id=%s AND task_id=%s", run, task_id
    )


def locator(task_id="A"):
    task = plans(task_id)[0]
    task.update(type="auction", dependsOn=[])
    task["arguments"].update(intent="session_detail", q="模拟")
    return task


def scope_plan(task_id="P"):
    return plans(task_id)[0] | {"scopeLookup": {"q": "模拟", "eventQuery": None}}


def found(task_id, sessions=()):
    count = len(sessions)
    data = {"kind": "session_list", "mode": "list", "total": count, "sessions": list(sessions)}
    if count > 1:
        data.update(ambiguous=True)
    return answer(task_id) | {
        "data": data,
        "answer": "候选说明" + task_id,
        "outcome": "need_clarification" if count > 1 else "answered" if count else "no_match",
    }


def coverage(task_id, sessions):
    data = {"kind": "policy", "coverage": [{"scope": s, "sourceIds": []} for s in sessions]}
    if not sessions:
        data.update(selection="no_match")
    return answer(task_id) | {
        "data": data,
        "outcome": "insufficient_evidence" if sessions else "no_match",
    }


@pytest.fixture
async def sessions(queue):
    _, db, _ = queue
    event = "demo-" + uuid4().hex
    await db.execute(
        """INSERT INTO app.auction_events
        (id,title,city,venue,address,starts_at,ends_at,preview_starts_at,preview_ends_at,description,source_note)
        VALUES(%s,'模拟拍卖','模拟','模拟','模拟',now(),now()+interval '1 day',now(),now()+interval '1 day','模拟','测试')""",
        (event,),
    )
    result = [
        {"eventId": event, "sessionId": event + f"-{i}", "title": "模拟专场", "sourceUrl": None}
        for i in (1, 2)
    ]
    try:
        for s in result:
            await db.execute(
                """INSERT INTO app.auctions
                (id,event_id,title,category,starts_at,ends_at,description,source_note)
                VALUES(%s,%s,%s,'painting',now(),now()+interval '1 day','模拟','测试')""",
                (s["sessionId"], event, s["title"]),
            )
        yield result
    finally:
        await db.execute("DELETE FROM app.auctions WHERE event_id=%s", (event,))
        await db.execute("DELETE FROM app.auction_events WHERE id=%s", (event,))


def selection(view, index=0):
    return {
        **{k: view[k] for k in ("runId", "taskId", "version")},
        "choiceId": view["choices"][index]["id"],
    }


async def test_dependency_concurrent_append_reuse_fences_and_identity(queue):
    dispatch, db, run = queue
    assert await dispatch.dispatch(await dispatch.claim_run(), [scope_plan("P"), scope_plan("Q")])
    a, b = await dispatch.claim_task(), await dispatch.claim_task()
    assert not await dispatch.request_dependency(a, session_request() | {"tool": "arbitrary"})
    assert not await dispatch.request_dependency(
        a, session_request() | {"purpose": "remote_eligibility"}
    )
    assert all(
        await asyncio.gather(
            dispatch.request_dependency(a, session_request()),
            Dispatch(dispatch.pool).request_dependency(b, session_request()),
        )
    )
    assert not await dispatch.request_dependency(a, session_request())
    assert not await dispatch.complete(a, answer("P"))
    lookup = await dispatch.claim_task()
    assert lookup["task"]["type"] == "auction" and lookup["task"]["visibility"] == "internal"
    key = lookup["task"]["taskId"]
    assert await dispatch.claim_task() is None
    assert await dispatch.complete(lookup, found(key))
    a, b = await dispatch.claim_task(), await dispatch.claim_task()
    assert {a["task"]["planRevision"], b["task"]["planRevision"]} == {2, 3}
    for task in (a, b):
        assert task["task"]["dependsOn"] == [key] and task["dependencies"][0]["taskId"] == key
        assert not await dispatch.request_dependency(task, session_request())
        assert await dispatch.complete(task, coverage(task["task"]["taskId"], []))
    assert (await parent(db, run))["status"] == "completed"
    assert not await one(
        db, "SELECT 1 FROM app.run_events WHERE run_id=%s AND task_id=%s", run, key
    )
    assert (
        key
        not in (
            await one(
                db, "SELECT content FROM app.messages WHERE role='assistant' AND run_id=%s", run
            )
        )["content"]
    )


@pytest.mark.parametrize("limit", ["tasks", "time", "calls"])
async def test_dependency_rejected_by_caps_returns_clarification(queue, limit):
    dispatch, db, run = queue
    tasks = [scope_plan()] + (plans("ABDE") if limit == "tasks" else [])
    assert await dispatch.dispatch(await dispatch.claim_run(), tasks)
    task = await dispatch.claim_task()
    if limit == "time":
        await db.execute(
            "UPDATE app.workflow_tasks SET response_deadline_at=now()+interval '550 milliseconds' WHERE run_id=%s",
            (run,),
        )
    if limit == "calls":
        await db.execute("UPDATE app.workflow_runs SET task_tool_calls=7 WHERE id=%s", (run,))
    assert await dispatch.request_dependency(task, session_request())
    revised = await dispatch.claim_task()
    assert revised["task"]["type"] == "clarify" and revised["task"]["planRevision"] == 2
    assert not await dispatch.request_dependency(revised, session_request())
    assert await dispatch.complete(revised, {"answer": "请补充具体专场", "sources": []})
    assert (await one(db, "SELECT count(*) AS n FROM app.workflow_tasks WHERE run_id=%s", run))[
        "n"
    ] == len(tasks)


async def test_choice_restart_preserves_other_answer_and_rejects_replays(queue, sessions):
    dispatch, db, run = queue
    assert await dispatch.dispatch(await dispatch.claim_run(), [scope_plan(), *plans("B")])
    p, b = await dispatch.claim_task(), await dispatch.claim_task()
    assert await dispatch.request_dependency(p, session_request())
    internal = await dispatch.claim_task()
    key = internal["task"]["taskId"]
    assert await dispatch.complete(internal, found(key, sessions))
    assert (await parent(db, run))["status"] == "running"
    assert (await branch(db, run, "P"))["response_deadline_at"] is None
    assert await dispatch.complete(b, answer("B"))
    snapshot = await parent(db, run)
    assert snapshot["status"] == "waiting_input" and not snapshot["interrupt_id"]
    cid = snapshot["conversation_id"]
    [view] = await choices.list_choices(db, cid)
    assert view["question"] == p["task"]["question"]
    assert view["choices"][0]["label"] != view["choices"][1]["label"]
    preview = await one(
        db, "SELECT id,content FROM app.messages WHERE run_id=%s AND role='assistant'", run
    )
    assert "选择" in preview["content"] and key not in preview["content"]
    request = selection(view)
    for conversation, value in [
        (uuid4(), request),
        (cid, request | {"version": 2}),
        (cid, request | {"choiceId": str(uuid4())}),
    ]:
        with pytest.raises(Fault, match="CLARIFICATION_EXPIRED"):
            async with db.transaction():
                await choices.choose(db, conversation, value)
    async with db.transaction():
        assert await choices.choose(db, cid, request) == str(run)
    assert not await choices.list_choices(db, cid)
    other = Dispatch(dispatch.pool)
    selected = await other.claim_task()
    assert selected["task"]["selectedSession"] == sessions[0]["sessionId"]
    assert await other.complete(selected, found(key, sessions[:1]))
    dependent = await other.claim_task()
    assert dependent["task"]["taskId"] == "P"
    assert await other.complete(dependent, coverage("P", sessions[:1]))
    assert (await branch(db, run, "B"))["attempts"] == 1
    assert (await parent(db, run))["status"] == "completed"
    assert (
        "模拟答复B"
        in (await one(db, "SELECT content FROM app.messages WHERE id=%s", preview["id"]))["content"]
    )
    with pytest.raises(Fault, match="CLARIFICATION_EXPIRED"):
        async with db.transaction():
            await choices.choose(db, cid, request)


def form(when=None):
    task = plans("F")[0] | {"type": "consultation", "question": "帮我预约"}
    if when:
        task.update(dependsOn=[when], runWhen={"task": when, "outcomes": ["insufficient_evidence"]})
    return task


async def set_input(db, run, value):
    await db.execute("UPDATE app.workflow_runs SET input=%s WHERE id=%s", (value, run))


async def test_expiring_choice_skips_conditional_form(queue, sessions):
    dispatch, db, run = queue
    await set_input(db, run, "保证金查不到就帮我预约")
    c = plans("C")[0] | {"bindings": [{"fromTask": "A", "select": "sessionScopes", "as": "scope"}]}
    assert await dispatch.dispatch(await dispatch.claim_run(), [locator(), c, form("C")])
    assert await dispatch.complete(await dispatch.claim_task(), found("A", sessions))
    cid = (await parent(db, run))["conversation_id"]
    [view] = await choices.list_choices(db, cid)
    await db.execute(
        """UPDATE app.workflow_tasks SET clarification=jsonb_set(clarification,'{expiresAt}',
        to_jsonb('2020-12-01T00:00:00Z'::text)) WHERE run_id=%s AND task_id='A'""",
        (run,),
    )
    with pytest.raises(Fault, match="CLARIFICATION_EXPIRED"):
        async with db.transaction():
            await choices.choose(db, cid, selection(view))
    assert await dispatch.expire() == 1 and await dispatch.expire() == 0
    assert (await parent(db, run))["status"] == "completed"
    assert (await branch(db, run, "F"))["status"] == "skipped"
    assert not await dispatch.claim_task()
    assert not await choices.list_choices(db, cid)


@pytest.mark.parametrize("gap", [True, False])
async def test_conditional_consultation_never_on_outage_retry_keeps_slot(queue, gap):
    dispatch, db, run = queue
    await set_input(db, run, "保证金查不到就帮我预约")
    assert await dispatch.dispatch(await dispatch.claim_run(), [*plans("AB"), form("A")])
    a, b = await dispatch.claim_task(), await dispatch.claim_task()
    assert await dispatch.fail(a, "RETRIEVAL_UNAVAILABLE")
    assert await dispatch.complete(b, answer("B"))
    assert (await branch(db, run, "F"))["status"] == "blocked"
    assert not await dispatch.claim_task()
    previous = await one(
        db, "SELECT id,content FROM app.messages WHERE run_id=%s AND role='assistant'", run
    )
    assert previous["content"].index("模拟问题A") < previous["content"].index("模拟问题B")
    async with db.transaction():
        assert not await retry(db, run, "B")
        assert await retry(db, run, "A")
    resumed = await dispatch.claim_task()
    assert resumed["task"]["taskId"] == "A"
    value = answer("A")
    if not gap:
        value.update(
            outcome="answered",
            sources=[
                {
                    "id": "id",
                    "documentId": "not-current",
                    "title": "模拟",
                    "version": "1",
                    "url": None,
                    "excerpt": "模拟",
                }
            ],
        )
    assert await dispatch.complete(resumed, value)
    if gap:
        consult = await dispatch.claim_task()
        assert (
            consult["task"]["type"] == "consultation"
            and consult["dependencies"][0]["outcome"] == "insufficient_evidence"
        )
        assert await dispatch.complete(consult, {"answer": "模拟预约", "sources": []})
    else:
        assert not await dispatch.claim_task()
        assert (await branch(db, run, "F"))["status"] == "skipped"
    assert (await parent(db, run))["status"] == "completed"
    assert (await branch(db, run, "B"))["attempts"] == 1
    final = await one(db, "SELECT content FROM app.messages WHERE id=%s", previous["id"])
    assert final["content"].index("模拟问题A") < final["content"].index("模拟问题B")


async def draft(db, run):
    key = uuid4()
    await db.execute(
        """INSERT INTO app.form_drafts(id,run_id,conversation_id,fields,updated_at)
        SELECT %s,id,conversation_id,'{}'::jsonb,now() FROM app.workflow_runs WHERE id=%s""",
        (key, run),
    )
    return {
        "draftId": str(key),
        "draftVersion": 1,
        "interruptId": "interrupt-1",
        "prompt": "请填写预约。",
        "sources": [],
    }


async def resume(db, run):
    body = {
        "requestId": str(uuid4()),
        "interruptId": "interrupt-1",
        "action": "update",
        "expectedVersion": 1,
        "text": "测试更新",
    }
    await db.execute(
        """UPDATE app.workflow_runs SET status='queued',pending_resume=%s,
        response_deadline_at=now()+interval '15 seconds',resume_count=resume_count+1 WHERE id=%s""",
        (Jsonb(body), run),
    )
    await db.execute(
        """UPDATE app.workflow_tasks SET status='queued',result=NULL,attempts=0
        WHERE run_id=%s AND task_id='F'""",
        (run,),
    )
    return body


async def test_pause_same_turn_choice_preserves_form_and_chat_follow_up(queue, sessions):
    dispatch, db, run = queue
    await set_input(db, run, "帮我预约并查询专场")
    assert await dispatch.dispatch(await dispatch.claim_run(), [locator(), form(), *plans("B")])
    a, consult = await dispatch.claim_task(), await dispatch.claim_task()
    waiting = await draft(db, run)
    with pytest.raises(Fault, match="FORM_VERSION_CONFLICT"):
        await dispatch.pause(consult, waiting | {"draftVersion": 2})
    assert await dispatch.pause(consult, waiting)
    assert not await dispatch.pause(consult, waiting)
    assert await dispatch.complete(a, found("A", sessions))
    b = await dispatch.claim_task()
    assert b["task"]["taskId"] == "B" and await dispatch.complete(b, answer("B"))
    cid = (await parent(db, run))["conversation_id"]
    [view] = await choices.list_choices(db, cid)
    async with db.transaction():
        assert await choices.choose(db, cid, selection(view, 1)) == str(run)
    assert (await parent(db, run))["interrupt_id"] == waiting["interruptId"]
    assert (await branch(db, run, "F"))["status"] == "waiting_input"
    retrying = await dispatch.claim_task()
    assert await dispatch.complete(retrying, found("A", sessions[1:]))
    command = await resume(db, run)
    msg = uuid4()
    await db.execute(
        """WITH c AS (UPDATE app.conversations SET next_sequence=next_sequence+1,
            message_count=message_count+1 WHERE id=%s RETURNING next_sequence-1 AS seq)
        INSERT INTO app.messages(id,conversation_id,client_message_id,role,content,sequence,created_at,run_id,chat_follow_up)
        SELECT %s,%s,%s,'user','表单消息',seq,now(),%s,'什么是预展' FROM c""",
        (cid, msg, cid, command["requestId"], run),
    )
    assert not await dispatch.claim_run()
    restored = await dispatch.claim_task()
    assert restored["resume"] == command and restored["checkpointId"] == consult["checkpointId"]
    assert (await parent(db, run))["status"] == "running"
    assert await dispatch.pause(restored, waiting | {"interruptId": "interrupt-2"})
    side = await dispatch.claim_run()
    assert (
        side["executionMode"] == "read_only"
        and side["input"] == "什么是预展"
        and not side["resume"]
    )
    assert (await parent(db, run))["status"] == "waiting_input"
    assert (await branch(db, run, "B"))["attempts"] == 1
    with pytest.raises(ValueError, match="standard mode"):
        await dispatch.dispatch(side, [form()])


async def test_receipt_beats_failure_or_cancel_after_worker_restart(queue):
    dispatch, db, run = queue
    await set_input(db, run, "帮我预约")
    assert await dispatch.dispatch(await dispatch.claim_run(), [form()])
    waiting = await draft(db, run)
    assert await dispatch.pause(await dispatch.claim_task(), waiting)
    await resume(db, run)
    claim = await dispatch.claim_task()
    await db.execute(
        "UPDATE app.workflow_tasks SET response_deadline_at=now() WHERE run_id=%s", (run,)
    )
    assert await dispatch.expire() == 0
    receipt_id = uuid4()
    try:
        await db.execute(
            """INSERT INTO app.consultations(id,draft_id,reference,fields,submitted_at)
            VALUES(%s,%s,%s,'{}'::jsonb,now())""",
            (receipt_id, waiting["draftId"], str(receipt_id)),
        )
        with pytest.raises(ValueError, match="ALREADY_SUBMITTED"):
            async with db.transaction():
                await cancel(db, run)
        assert await dispatch.fail(claim, "LOST_RECEIPT")
        state = await parent(db, run)
        assert (
            state["status"] == "completed"
            and state["pending_resume"] is None
            and state["interrupt_id"] is None
        )
        final = await one(
            db,
            "SELECT content FROM app.messages WHERE run_id=%s AND role='assistant' AND output_key='final'",
            run,
        )
        assert str(receipt_id) in final["content"]
    finally:
        await db.execute("DELETE FROM app.consultations WHERE id=%s", (receipt_id,))


async def test_form_failure_preserves_recovery_request(queue):
    dispatch, db, run = queue
    await set_input(db, run, "帮我预约")
    assert await dispatch.dispatch(await dispatch.claim_run(), [form()])
    assert await dispatch.pause(await dispatch.claim_task(), await draft(db, run))
    command = await resume(db, run)
    assert await dispatch.fail(await dispatch.claim_task(), "DOWN")
    state = await parent(db, run)
    assert state["status"] == "failed" and state["error_code"] == "FORM_RECOVERY_PAUSED"
    assert state["pending_resume"] == command
    async with db.transaction():
        assert not await retry(db, run)
        assert await cancel(db, run)
    assert (await one(db, "SELECT status FROM app.form_drafts WHERE run_id=%s", run))[
        "status"
    ] == "cancelled"


async def test_guard_holds_and_refuses_inflight_or_resumable_work(queue):
    dispatch, db, run = queue
    with pytest.raises(Fault, match="DISPATCH_ACTIVE"):
        async with legacy_window(db):
            pytest.fail("A planner still owns the run")
    planner = await dispatch.claim_run()
    assert await dispatch.dispatch(planner, plans("A"))
    assert await dispatch.fail(await dispatch.claim_task(), "FAILED")
    with pytest.raises(Fault, match="DISPATCH_ACTIVE"):
        async with legacy_window(db):
            pytest.fail("A failed query can still be retried")
    async with db.transaction():
        assert await retry(db, run)
    assert await dispatch.complete(await dispatch.claim_task(), answer("A"))
    async with legacy_window(db), dispatch.pool.connection() as rival, rival.transaction():
        assert not await permit_v2(rival)
        assert not await dispatch.claim_task()
    assert (await parent(db, run))["status"] == "completed"


@pytest.fixture
async def releases(queue):
    _, db, _ = queue
    refs = []

    async def add(kind, ref):
        source_key = "lot:" + ref["lotId"] if kind == "lot" else "file:dispatch-" + uuid4().hex
        release_id = uuid4().hex
        await db.execute(
            "INSERT INTO app.release_heads(source_key,current_id) VALUES(%s,%s)",
            (source_key, release_id),
        )
        refs.append((source_key, release_id))
        metadata = (
            {"locations": [{"chunkId": ref["id"], "hash": chunk_hash(ref["excerpt"])}]}
            if kind == "document"
            else {}
        )
        await db.execute(
            """INSERT INTO app.release_versions(id,source_key,kind,ref,metadata,revision,status,
            effective_at,expires_at,approved_at,published_at)
            VALUES(%s,%s,%s,%s,%s,1,'published',now()-interval '1 day',now()+interval '1 day',now(),now())""",
            (release_id, source_key, kind, Jsonb(ref), Jsonb(metadata)),
        )
        return release_id

    try:
        yield add
    finally:
        for key, version in refs:
            await db.execute(
                "DELETE FROM app.release_versions WHERE id=%s AND source_key=%s", (version, key)
            )
            await db.execute(
                "DELETE FROM app.release_heads WHERE source_key=%s AND current_id=%s",
                (key, version),
            )


async def test_withdrawal_scrubs_new_aggregate_not_delivered_fact(queue, releases):
    dispatch, db, run = queue
    source = {
        "id": "a",
        "documentId": uuid4().hex,
        "title": "模拟文档",
        "url": None,
        "version": "1",
        "excerpt": "测试",
    }
    version = await releases("document", source | {"approved": True})
    assert await dispatch.dispatch(await dispatch.claim_run(), plans("AB"))
    a, b = await dispatch.claim_task(), await dispatch.claim_task()
    assert await dispatch.complete(a, answer("A") | {"outcome": "answered", "sources": [source]})
    await db.execute("UPDATE app.release_versions SET status='withdrawn' WHERE id=%s", (version,))
    assert await dispatch.complete(b, answer("B"))
    final = await one(
        db, "SELECT content,sources FROM app.messages WHERE run_id=%s AND role='assistant'", run
    )
    assert "已更新" in final["content"] and "模拟答复B" in final["content"] and not final["sources"]
    assert (await branch(db, run, "A"))["result"]["sources"] == [source]


@pytest.mark.parametrize("withdraw", [True, False])
async def test_synthesis_only_rebuilt_from_leased_proof_and_valid_lot(queue, releases, withdraw):
    dispatch, db, run = queue
    task = locator()
    task["arguments"].update(intent=None, q=None, lot={"mode": "recommend"})
    plans_queued = build_synthesis([task], "推荐适合网络竞投的拍品")
    assert await dispatch.dispatch(await dispatch.claim_run(), plans_queued)
    scope = {
        "eventId": "gd-2999-xx997",
        "sessionId": "gd-2999-xx997-999-998",
        "title": "模拟专场",
        "sourceUrl": None,
    }
    ref = {"lotId": str(uuid4().int)[:22], "recordVersion": "a" * 64}
    lot = {
        **ref,
        "title": "作品",
        "artistName": "模拟作者",
        "itemCode": 1,
        "eventId": scope["eventId"],
        "sessionId": scope["sessionId"],
        "sourceUrl": "https://www.cguardian.com/auctions/item-detail?auctionId=GD-2999-XX997&categoryId=GD-2999-XX997-999-998&itemCode=1",
    }
    version = await releases("lot", ref)
    catalogue = found("A", [scope])
    catalogue["data"].update(lots=[lot], total=None, mode="recommend")
    assert await dispatch.complete(await dispatch.claim_task(), catalogue)
    supervisor = await dispatch.claim_task()
    request = {
        "type": "needs_dependency",
        "target": "policy",
        "missing": "applicableTerms",
        "purpose": "remote_eligibility",
        "fromTask": "A",
    }
    if withdraw:
        await db.execute(
            "UPDATE app.release_versions SET status='withdrawn' WHERE id=%s", (version,)
        )
    assert not await dispatch.request_dependency(supervisor, request | {"fromTask": "other"})
    assert await dispatch.request_dependency(supervisor, request)
    assert not await dispatch.request_dependency(supervisor, request)
    if withdraw:
        assert (await parent(db, run))["status"] == "failed" and not await dispatch.claim_task()
        return
    policy = await dispatch.claim_task()
    assert policy["task"]["visibility"] == "internal" and policy["task"]["type"] == "knowledge"
    assert await dispatch.complete(policy, coverage(policy["task"]["taskId"], [scope]))
    revised = await dispatch.claim_task()
    assert revised["task"]["planRevision"] == 2 and len(revised["dependencies"]) == 2
    proof = render_synthesis(revised["task"], revised["dependencies"], [])
    with pytest.raises(ValueError, match="Unverified"):
        await dispatch.complete(revised, proof | {"synthesisChoices": [], "answer": "伪造授权"})
    with pytest.raises(Fault, match="INVALID_OUTPUT"):
        await dispatch.complete(revised, proof | {"synthesisChoices": [0]})
    assert await dispatch.complete(revised, proof | {"synthesisChoices": []})
    assert (await branch(db, run, revised["task"]["taskId"]))["result"] == proof
    assert (await parent(db, run))["status"] == "completed"


async def test_targeted_retry_of_a_synthetic_unversioned_run(queue):
    dispatch, db, run = queue
    assert await dispatch.dispatch(await dispatch.claim_run(), plans("AB"))
    a, b = await dispatch.claim_task(), await dispatch.claim_task()
    await dispatch.complete(b, answer("B"))
    await dispatch.fail(a, "TOOL_UNAVAILABLE")
    # Model an old producer on an isolated copy. Do not access or import real Node runs.
    saved = {"answer": "保留原项", "sources": []}
    async with db.transaction():
        await db.execute(
            """UPDATE app.workflow_tasks SET plan=plan-'schemaVersion',
            result=CASE WHEN task_id='B' THEN %s ELSE result END WHERE run_id=%s""",
            (Jsonb(saved), run),
        )
        assert await retry(db, run, "A")
    new = await dispatch.claim_task()
    assert new["task"]["taskId"] == "A" and "schemaVersion" not in new["task"]
    assert not await dispatch.claim_task()
    assert await dispatch.complete(new, {"answer": "重试成功", "sources": []})
    assert (await branch(db, run, "B"))["result"] == saved
    assert (await parent(db, run))["status"] == "completed"


async def test_retry_rebinds_blocked_descendant_but_preserves_successful_sibling(queue):
    dispatch, db, run = queue
    assert await dispatch.dispatch(await dispatch.claim_run(), plans())
    a, b = await dispatch.claim_task(), await dispatch.claim_task()
    await dispatch.complete(b, answer("B"))
    await dispatch.fail(a, "TOOL_UNAVAILABLE")
    assert (await branch(db, run, "C"))["status"] == "blocked"
    async with db.transaction():
        assert await retry(db, run, "A")
    assert (await branch(db, run, "C"))["status"] == "queued"
    a = await dispatch.claim_task()
    assert not await dispatch.claim_task()
    await dispatch.complete(a, answer("A"))
    c = await dispatch.claim_task()
    assert c["task"]["taskId"] == "C"
    await dispatch.complete(c, answer("C"))
    row = await one(
        db,
        "SELECT content FROM app.messages WHERE run_id=%s AND role='assistant' AND output_key='final'",
        run,
    )
    assert (
        row["content"].index("模拟答复B")
        < row["content"].index("模拟答复A")
        < row["content"].index("模拟答复C")
    )
    assert (await parent(db, run))["task_tool_calls"] == 4


async def test_form_retry_before_first_interrupt_keeps_query_choice(queue, sessions):
    dispatch, db, run = queue
    await set_input(db, run, "帮我预约并查询专场")
    assert await dispatch.dispatch(await dispatch.claim_run(), [locator(), form()])
    a, f = await dispatch.claim_task(), await dispatch.claim_task()
    assert await dispatch.complete(a, found("A", sessions))
    waiting = await draft(db, run)
    assert await dispatch.fail(f, "SAVE_FAILED")
    current = await parent(db, run)
    assert current["status"] == "failed" and current["error_code"] == "FORM_RECOVERY_PAUSED"
    await db.execute(
        """UPDATE app.workflow_runs SET status='queued',error_code=NULL,
        response_deadline_at=now()+interval '15 seconds' WHERE id=%s""",
        (run,),
    )
    await db.execute(
        """UPDATE app.workflow_tasks SET status='queued',attempts=0,result=NULL,published=false,
        response_deadline_at=now()+interval '15 seconds' WHERE run_id=%s AND task_id='F'""",
        (run,),
    )
    replacement = await dispatch.claim_task()
    assert replacement["resume"] is None and replacement["checkpointId"] == f["checkpointId"]
    assert (await parent(db, run))["status"] == "running"
    assert await dispatch.pause(replacement, waiting)
    assert len(await choices.list_choices(db, current["conversation_id"])) == 1
    pending = await resume(db, run)
    assert await dispatch.fail(await dispatch.claim_task(), "SAVE_FAILED")
    assert (await parent(db, run))["pending_resume"] == pending


async def test_fenced_under_protocol_lock_and_inflight_takeover(queue):
    dispatch, db, run = queue
    plan = await dispatch.claim_run()
    async with db.transaction():
        await db.execute(
            "SELECT pg_advisory_xact_lock(hashtextextended('gard:workflow:protocol:v2',0))"
        )
        assert not await dispatch.dispatch(plan, [scope_plan()])
    assert await dispatch.dispatch(plan, [scope_plan()])
    stale = await dispatch.claim_task()
    await db.execute("UPDATE app.workflow_tasks SET lease_until=now() WHERE run_id=%s", (run,))
    fresh = await Dispatch(dispatch.pool).claim_task()
    outcomes = await asyncio.gather(
        dispatch.request_dependency(stale, session_request()),
        dispatch.request_dependency(fresh, session_request()),
    )
    assert outcomes == [False, True] and not await dispatch.request_dependency(
        fresh, session_request()
    )
    assert (await one(db, "SELECT count(*) AS n FROM app.workflow_tasks WHERE run_id=%s", run))[
        "n"
    ] == 2


async def test_first_lots_and_dependent_terms_then_independent_rule(queue, releases):
    dispatch, db, run = queue
    task = locator()
    task["arguments"].update(intent=None, q=None, lot={"mode": "recommend"})
    policy = plans("C")[0] | {
        "bindings": [{"fromTask": "A", "select": "sessionScopes", "as": "scope"}]
    }
    assert await dispatch.dispatch(await dispatch.claim_run(), [task, *plans("B"), policy])
    a, b = await dispatch.claim_task(), await dispatch.claim_task()
    scope = {
        "eventId": "gd-2999-xx997",
        "sessionId": "gd-2999-xx997-999-998",
        "title": "模拟专场",
        "sourceUrl": None,
    }
    rows = []
    for index in (1, 2):
        ref = {"lotId": str(uuid4().int)[:23], "recordVersion": "b" * 64}
        await releases("lot", ref)
        rows.append(
            {
                **ref,
                "title": f"作品{index}",
                "artistName": "模拟作者",
                "itemCode": index,
                "eventId": scope["eventId"],
                "sessionId": scope["sessionId"],
                "sourceUrl": "https://www.cguardian.com/auctions/item-detail?auctionId=GD-2999-XX997&categoryId=GD-2999-XX997-999-998&itemCode="
                + str(index),
            }
        )
    result = found("A", [scope])
    result["data"].update(total=None, mode="recommend", lots=rows)
    assert await dispatch.complete(a, result)
    c = await dispatch.claim_task()
    source = {
        "id": "clause",
        "documentId": uuid4().hex,
        "title": "模拟",
        "url": None,
        "version": "甲",
        "excerpt": "适用条款",
    }
    await releases("document", source | {"approved": True})
    scoped = coverage("C", [scope])
    scoped["data"]["coverage"][0].update(
        lotIds=[item["lotId"] for item in rows], sourceIds=["clause"]
    )
    scoped.update(sources=[source], outcome="answered")
    assert await dispatch.complete(c, scoped)
    assert await dispatch.complete(b, answer("B") | {"outcome": "answered", "sources": [source]})
    previews = await (
        await db.execute(
            """SELECT task_id,message FROM app.run_events WHERE run_id=%s
        AND type LIKE 'answer.preview%%' ORDER BY seq""",
            (run,),
        )
    ).fetchall()
    assert [x["task_id"] for x in previews] == ["A", "C", "B"]
    final = await one(
        db, "SELECT sources,content FROM app.messages WHERE run_id=%s AND role='assistant'", run
    )
    assert final["sources"] == [source] and final["content"] == previews[-1]["message"]
    assert "模拟答复B" not in previews[1]["message"] and "模拟答复C" in previews[1]["message"]


def reference(key):
    return {
        "id": key,
        "documentId": uuid4().hex,
        "title": "模拟说明",
        "version": "1",
        "url": None,
        "excerpt": f"编号 2608 的演示材料 {key}。",
    }


@pytest.mark.parametrize("retry_first", [True, False])
async def test_global_citations_rebuilt_on_preview_and_targeted_retry(queue, releases, retry_first):
    dispatch, db, run = queue
    first, second = reference("ref-a"), reference("ref-b")
    for source in (first, second):
        await releases("document", source | {"approved": True})
    tasks = plans("AB")
    tasks[1]["question"] = "图录 2608 的 [1] 条"
    assert await dispatch.dispatch(await dispatch.claim_run(), tasks)
    a, b = await dispatch.claim_task(), await dispatch.claim_task()
    details = answer("A") | {
        "outcome": "answered",
        "answer": "第一问 1 万元 [1]",
        "sources": [first],
    }
    if retry_first:
        assert await dispatch.fail(a, "MODEL_UNAVAILABLE")
    else:
        assert await dispatch.complete(a, details)
    second_reply = answer("B") | {
        "outcome": "answered",
        "sources": [second, first],
        "answer": "2026-12-01 图录 2608 的第[1]条，佣金 15% [1]\n共同依据 [2]\n多条 [1、2]\n图录 [99]",
    }
    assert await dispatch.complete(b, second_reply)
    if retry_first:
        previous = await one(
            db, "SELECT * FROM app.messages WHERE run_id=%s AND role='assistant'", run
        )
        assert previous["sources"] == [second, first] and "15% [1]" in previous["content"]
        async with db.transaction():
            assert await retry(db, run, "A")
        assert await dispatch.complete(await dispatch.claim_task(), details)
    row = await one(db, "SELECT * FROM app.messages WHERE run_id=%s AND role='assistant'", run)
    if retry_first:
        assert row["id"] == previous["id"]
    assert row["sources"] == [first, second]
    assert "第一问 1 万元 [1]" in row["content"]
    assert "图录 2608 的 [1] 条" in row["content"]
    assert (
        "2026-12-01 图录 2608 的第[1]条，佣金 15% [2]\n共同依据 [1]\n多条 [2、1]\n图录 [99]"
        in row["content"]
    )
    preview = await one(
        db,
        "SELECT message FROM app.run_events WHERE run_id=%s AND type='answer.preview' ORDER BY seq DESC LIMIT 1",
        run,
    )
    assert preview["message"] == row["content"]
    assert (await branch(db, run, "B"))["result"]["answer"] == second_reply["answer"]


@pytest.mark.parametrize("change", ["withdraw", "scope", "hash"])
async def test_faq_exact_release_required_until_commit(
    queue, releases, tmp_path, monkeypatch, change
):
    dispatch, db, run = queue
    source = reference("guide-1")
    version = await releases("document", source | {"approved": True})
    await db.execute(
        """UPDATE app.release_versions
        SET ref=(ref-'id'-'excerpt') || jsonb_build_object('datasetId','ds',
            'effectiveAt',effective_at,'expiresAt',expires_at,'scope',jsonb_build_object('kind','general'))
        WHERE id=%s""",
        (version,),
    )
    root = tmp_path / "knowledge"
    root.mkdir()
    path = root / "reviewed.json"
    question = "请问怎么查看图录？"
    entry = {
        "questions": [question],
        "answer": "本地审核的导航答复。",
        "approved": True,
        "effectiveAt": "2020-01-01T00:00:00Z",
        "expiresAt": "2099-01-01T00:00:00Z",
        "source": source,
    }
    path.write_text(json.dumps({"entries": [entry]}), encoding="utf-8")
    monkeypatch.setattr(faq, "ROOT", root)
    monkeypatch.setenv("KNOWLEDGE_FAQ_PATH", str(path))
    assert await dispatch.dispatch(
        await dispatch.claim_run(), [plans("A")[0] | {"question": question}]
    )
    claim = await dispatch.claim_task()
    tools = policy.tools(dispatch.pool)
    names = [t.name for t in tools]
    runtime = Runtime(
        "policy",
        Owner(kind="chat", run_id=str(run), task_id="A"),
        tools=tools,
        allowed=names,
        host=names,
        deadline=monotonic() + 10,
        reserve=lambda kind: dispatch.reserve(claim, kind),
    )
    result = await policy.answer(claim["task"], runtime, claim["dependencies"])
    assert result["answer"] == entry["answer"] and result["sources"] == [source]
    stored = await parent(db, run)
    assert stored["runtime_tool_calls"] == 1 and stored["runtime_model_calls"] == 0
    if change == "withdraw":
        await db.execute(
            "UPDATE app.release_versions SET status='withdrawn' WHERE id=%s", (version,)
        )
    elif change == "scope":
        await db.execute(
            """UPDATE app.release_versions SET ref=jsonb_set(ref,'{scope}',
            '{"kind":"general","role":"buyer"}'::jsonb) WHERE id=%s""",
            (version,),
        )
    else:
        await db.execute(
            """UPDATE app.release_versions SET metadata=jsonb_set(metadata,
            '{locations,0,hash}',to_jsonb(repeat('a',64))) WHERE id=%s""",
            (version,),
        )
    assert await dispatch.complete(claim, result)
    delivered = await one(
        db, "SELECT content,sources FROM app.messages WHERE run_id=%s AND role='assistant'", run
    )
    assert not delivered["sources"] and "已更新" in delivered["content"]
    assert not await one(
        db, "SELECT 1 FROM app.run_events WHERE run_id=%s AND message=%s", run, entry["answer"]
    )
