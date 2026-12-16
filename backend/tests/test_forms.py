"""Python-only form fixtures. Every committed row is scoped to one temporary visitor."""

import asyncio
import json
import os
import sys
from time import monotonic
from unittest.mock import AsyncMock
from uuid import uuid4

import pytest
from langgraph.checkpoint.postgres.aio import AsyncPostgresSaver
from psycopg.types.json import Jsonb

from gard.agents.forms import _matches, execute_form, get_chat_route
from gard.api.common import Problem
from gard.db.online import open_pool
from gard.repositories import dispatch, forms
from gard.runtime import Fault, Owner, Runtime
from gard.schemas import ResumeForm

ASK = "请帮我预约参拍咨询，我叫甲某。"
PLAN = {
    "taskId": "F",
    "schemaVersion": 2,
    "type": "consultation",
    "question": "准备预约",
    "dependsOn": [],
    "arguments": dict.fromkeys(["q", "city", "category", "status", "dateFrom", "dateTo"])
    | {"recommend": False},
}
CONTEXT = {
    "runId": "run",
    "interruptId": "wait",
    "expectedVersion": 1,
    "missing": ["name", "contact"],
}


def runtime(claim=None, output=None):
    model = AsyncMock()
    model.generate.return_value = output or {}
    user = Owner(kind="chat", task_id="F", run_id=claim["runId"] if claim else "run")
    return Runtime(
        "supervisor",
        user,
        model=model,
        deadline=monotonic() + 15,
        reserve=AsyncMock(return_value=True),
    )


def route(kind, fields=None, question=None):
    return runtime(output={"intent": kind, "fields": fields or {}, "question": question})


async def test_router_separates_form_actions_personal_data_and_read_only_questions(monkeypatch):
    monkeypatch.delenv("DEEPSEEK_API_KEY", raising=False)
    source = "我的邮箱是 visitor@example.invalid，拍卖流程是什么？"
    question = "拍卖流程是什么？"
    contact = {"contact": "visitor@example.invalid"}
    worker = route("mixed", contact, question)
    result = await get_chat_route(source, CONTEXT, worker)
    assert result == {
        "kind": "resume",
        "fields": contact,
        "question": question,
        **{key: CONTEXT[key] for key in ("runId", "interruptId", "expectedVersion")},
    }
    worker.model.generate.assert_not_awaited()
    exact = "我叫演示访客。联系方式是 visitor@example.test。咨询内容是如何参加本地演示拍卖？"
    extracted = await get_chat_route(exact, CONTEXT, worker)
    assert extracted["fields"] == {
        "name": "演示访客",
        "contact": "visitor@example.test",
        "question": "如何参加本地演示拍卖？",
    }
    assert "question" not in extracted
    assert (await get_chat_route("请查“大观”专场详情", CONTEXT, worker))["kind"] == "ask"
    worker.model.generate.assert_not_awaited()
    model_route = route("ask", question="代取材料有哪些")
    routed = await get_chat_route("另外想问代取材料有哪些", CONTEXT, model_route)
    assert routed == {"kind": "ask", "question": "代取材料有哪些"}
    model_route.model.generate.assert_awaited_once()
    for unsafe in [
        route("mixed", contact, source),
        route("update", {"consent": True}),
        route("update", {"name": "张先生"}),
        route("ask", question="其他问题"),
        route("ask", question=source),
        route("ask", question="visitor@example.invalid"),
    ]:
        assert (await get_chat_route("另外想问代取材料有哪些", CONTEXT, unsafe))[
            "kind"
        ] == "clarify"
    blocked = route("update", contact)
    for action in ("确认提交", "同意联系", "取消预约"):
        assert (await get_chat_route(action, CONTEXT, blocked))["kind"] == "clarify"
    blocked.model.generate.assert_not_awaited()
    assert (await get_chat_route("这场的保证金是多少？", CONTEXT))["kind"] == "ask"
    assert (await get_chat_route(question, CONTEXT))["kind"] == "ask"
    assert (await get_chat_route("示例邮箱 visitor@example.invalid", CONTEXT))["kind"] == "clarify"


@pytest.mark.parametrize(
    ("text", "number", "allowed"),
    [
        ("号码为 138 0000 0000。", "13800000000", True),
        ("号码为 １３８００００００００。", "13800000000", True),
        ("号码为 138000000001。", "13800000000", False),
        ("号码为 +8613800000000。", "13800000000", False),
        ("邮箱是 xxx@example.invalid", "x@example.invalid", False),
        ("拍场编号 gd-2026-cn006-008-001", "006008001", False),
    ],
)
async def test_router_full_contact_boundaries(text, number, allowed):
    assert _matches("contact", text, number) is allowed


class Fixture:
    def __init__(self, pool, visitor, conversation, run, checkpoint, lease, session):
        self.pool = pool
        self.visitor = {"visitor_id": visitor}
        self.run = run
        self.session = session
        self.claim = {
            "runId": str(run),
            "conversationId": str(conversation),
            "input": ASK,
            "task": PLAN,
            "dependencies": [],
            "executionMode": "standard",
            "checkpointId": str(checkpoint),
            "leaseToken": str(lease),
            "resume": None,
        }

    async def execute(self, output=None):
        return await execute_form(self.pool, self.claim, runtime(self.claim, output))

    async def pause(self, result):
        # Simulate only the scheduler's transition; the real graph and saver handle every interruption.
        async with self.pool.connection() as db, db.transaction():
            await db.execute(
                """UPDATE app.workflow_runs SET status='waiting_input',interrupt_id=%s,
              response_deadline_at=NULL,pending_resume=NULL WHERE id=%s""",
                (result["waiting"]["interruptId"], self.run),
            )
            await db.execute(
                """UPDATE app.workflow_tasks SET status='waiting_input',
              lease_token=NULL,lease_until=NULL,response_deadline_at=NULL WHERE run_id=%s""",
                (self.run,),
            )

    async def claim_pending(self):
        token = uuid4()
        async with self.pool.connection() as db, db.transaction():
            parent = await dispatch._one(
                db,
                """UPDATE app.workflow_runs SET status='running'
                WHERE id=%s AND status='queued' RETURNING pending_resume""",
                (self.run,),
            )
            changed = await db.execute(
                """UPDATE app.workflow_tasks SET status='running',lease_token=%s,
                lease_until=now()+interval '1 minute',response_deadline_at=now()+interval '1 minute'
                WHERE run_id=%s AND status='queued'""",
                (token, self.run),
            )
            assert changed.rowcount == 1 and parent
        self.claim = {**self.claim, "leaseToken": str(token), "resume": parent["pending_resume"]}

    async def resume(self, value, visitor=None):
        async with self.pool.connection() as db, db.transaction():
            return await forms.resume(db, visitor or self.visitor, self.run, value)

    async def draft(self):
        async with self.pool.connection() as db, db.transaction():
            return await forms.draft(db, self.visitor, self.run)

    def fields(self):
        return {
            "name": "甲某",
            "contact": "visitor@example.invalid",
            "auctionSessionId": self.session,
            "question": "领取方式",
            "consent": True,
        }


@pytest.fixture
async def form():
    if os.getenv("GARD_DATABASE") != "gard_python_forms":
        pytest.skip("Requires the dedicated Python forms test database")
    visitor, cid, message, run, thread, lease = [uuid4() for _ in range(6)]
    event, session = "demo-event-" + uuid4().hex, "demo-session-" + uuid4().hex
    async with open_pool() as pool, pool.connection() as db:
        assert (await dispatch._one(db, "SELECT current_database() AS db"))[
            "db"
        ] == "gard_python_forms"
        async with db.transaction():
            await db.execute(
                """INSERT INTO app.auction_events
                (id,title,city,venue,address,starts_at,ends_at,preview_starts_at,preview_ends_at,description,source_note)
                VALUES (%s,'测试拍卖会','测试','测试','测试',now(),now()+interval '1 hour',now()-interval '1 day',
                now(),'测试','测试')""",
                (event,),
            )
            await db.execute(
                """INSERT INTO app.auctions
                (id,event_id,title,category,starts_at,ends_at,hall,lot_count,description,source_note)
                VALUES (%s,%s,'测试专场','painting',now(),now()+interval '1 hour','模拟厅',1,'模拟详情','测试')""",
                (session, event),
            )
            await db.execute("INSERT INTO app.visitors VALUES (%s,now())", (visitor,))
            await db.execute(
                """INSERT INTO app.conversations
                (id,visitor_id,client_conversation_id,title,created_at,updated_at,message_count,next_sequence)
                VALUES (%s,%s,%s,'模拟对话',now(),now(),1,2)""",
                (cid, visitor, uuid4()),
            )
            await db.execute(
                """INSERT INTO app.messages
                (id,conversation_id,role,content,sequence,created_at) VALUES (%s,%s,'user',%s,1,now())""",
                (message, cid, ASK),
            )
            await db.execute(
                """INSERT INTO app.workflow_runs
                (id,conversation_id,user_message_id,input,created_at,updated_at,status,response_deadline_at)
                VALUES (%s,%s,%s,%s,now(),now(),'running',now()+interval '1 minute')""",
                (run, cid, message, ASK),
            )
            await db.execute(
                """INSERT INTO app.workflow_tasks
                (run_id,task_id,display_order,plan,checkpoint_id,status,lease_token,lease_until,response_deadline_at)
                VALUES (%s,'F',0,%s,%s,'running',%s,now()+interval '1 minute',now()+interval '1 minute')""",
                (run, Jsonb(PLAN), thread, lease),
            )
        try:
            yield Fixture(pool, visitor, cid, run, thread, lease, session)
        finally:
            await AsyncPostgresSaver(db).adelete_thread(str(thread))
            async with db.transaction():
                await db.execute(
                    """DELETE FROM app.consultations WHERE draft_id IN
                    (SELECT id FROM app.form_drafts WHERE run_id=%s)""",
                    (run,),
                )
                await db.execute("DELETE FROM app.visitors WHERE id=%s", (visitor,))
                await db.execute("DELETE FROM app.auctions WHERE id=%s", (session,))
                await db.execute("DELETE FROM app.auction_events WHERE id=%s", (event,))


def request(result, fields=None):
    pending = result["waiting"]
    return {
        "requestId": str(uuid4()),
        "interruptId": pending["interruptId"],
        "expectedVersion": pending["draftVersion"],
        **(
            {"action": "update", "fields": fields}
            if fields is not None
            else {"action": "confirm", "confirmed": True}
        ),
    }


async def test_draft_fencing_owner_version_contact_and_consent(form):
    result = await form.execute(
        {"name": "甲某", "contact": "fabricated@example.invalid", "auctionSessionId": form.session}
    )
    assert (await form.draft())["fields"] == {
        "name": "甲某",
        "contact": None,
        "auctionSessionId": None,
        "question": None,
        "consent": None,
    }
    assert (await form.execute()) == result
    await form.pause(result)
    with pytest.raises(Fault, match="RUN_LEASE_LOST"):
        await form.execute()
    update = request(result, form.fields())
    with pytest.raises(Problem) as error:
        await form.resume(update, {"visitor_id": uuid4()})
    assert error.value.status == 404
    for value, code in [
        (request(result), "FORM_CONSENT_REQUIRED"),
        (update | {"expectedVersion": 9}, "FORM_VERSION_CONFLICT"),
        (update | {"interruptId": "forged"}, "FORM_INTERRUPT_CONFLICT"),
        (request(result, {"contact": "broken"}), "FORM_INVALID_CONTACT"),
        (request(result, {"auctionSessionId": "demo-absent"}), "FORM_INVALID_AUCTION"),
    ]:
        with pytest.raises(Problem) as error:
            await form.resume(value)
        assert error.value.code == code
    bad = form.claim | {"executionMode": "read_only"}
    with pytest.raises(Fault, match="INVALID_PLAN"):
        await execute_form(form.pool, bad, runtime(bad))


async def test_chat_resume_refuses_consent_and_ignores_nonexplicit_fields(form):
    result = await form.execute({"name": "甲某", "consent": True})
    assert (await form.draft())["fields"]["consent"] is None
    await form.pause(result)
    cid = form.claim["conversationId"]
    async with form.pool.connection() as db, db.transaction():
        context = await forms.chat_context(db, form.visitor, cid)
        assert context["expectedVersion"] == 1
        with pytest.raises(Problem, match="联系同意"):
            await forms.queue_chat_resume(
                db,
                form.visitor,
                cid,
                uuid4(),
                context | {"kind": "resume", "fields": {"consent": True}},
            )
        await forms.queue_chat_resume(
            db, form.visitor, cid, uuid4(), context | {"kind": "resume", "fields": {"name": "乙某"}}
        )
    await form.claim_pending()
    operator = forms.FormStore(form.pool, form.claim)
    with pytest.raises(Fault, match="FORM_RESUME_MISMATCH"):
        await operator.apply(
            ResumeForm.model_validate(form.claim["resume"]), {"name": "乙某", "consent": True}
        )
    updated = await form.execute()
    assert updated["waiting"]["draftVersion"] == 2 and not (await form.draft())["fields"]["consent"]


async def test_postgres_graph_restarts_idempotently_and_cannot_reuse_old_confirmation(form):
    result = await form.execute()
    await form.pause(result)
    update = request(result, form.fields())
    replies = await asyncio.gather(form.resume(update), form.resume(update))
    assert (
        sorted(r["duplicate"] for r in replies) == [False, True]
        and replies[0]["data"] == replies[1]["data"]
    )
    with pytest.raises(Problem) as error:
        await form.resume(update | {"fields": {"name": "乙某"}})
    assert error.value.code == "IDEMPOTENCY_CONFLICT"
    await form.claim_pending()
    # The connection pool and graph are recreated, with only the PostgreSQL checkpoint available.
    async with open_pool() as restarted:
        ready = await execute_form(restarted, form.claim, runtime(form.claim))
    assert ready["waiting"]["draftVersion"] == 2 and (await form.draft())["status"] == "ready"
    assert ready == await form.execute()
    await form.pause(ready)
    confirm = request(ready)
    await form.resume(request(ready, {"question": "变更后领取方式"}))
    await form.claim_pending()
    changed = await form.execute()
    assert changed["waiting"]["draftVersion"] == 3
    await form.pause(changed)
    with pytest.raises(Problem) as error:
        await form.resume(confirm)
    assert error.value.code == "FORM_INTERRUPT_CONFLICT"
    confirm = request(changed)
    results = await asyncio.gather(form.resume(confirm), form.resume(confirm))
    assert sorted(r["duplicate"] for r in results) == [False, True]
    await form.claim_pending()
    await crash_after_receipt(form.claim)
    async with open_pool() as restarted:
        done = await execute_form(restarted, form.claim, runtime(form.claim))
        assert done == await execute_form(restarted, form.claim, runtime(form.claim))
    saved = await form.draft()
    assert saved["confirmedVersion"] == 3 and saved["receipt"]["reference"] in done["answer"]
    async with form.pool.connection() as db:
        count = await dispatch._one(
            db, "SELECT count(*) AS n FROM app.consultations WHERE draft_id=%s", (saved["id"],)
        )
        assert count["n"] == 1
        snapshots = [
            state
            async for state in AsyncPostgresSaver(db).alist(
                {"configurable": {"thread_id": form.claim["checkpointId"]}}
            )
        ]
        assert len(snapshots) >= 5
        assert "visitor@example.invalid" not in str(snapshots) and "甲某" not in str(snapshots)
        with pytest.raises(ValueError, match="ALREADY_SUBMITTED"):
            async with db.transaction():
                await dispatch.cancel(db, form.run)


async def crash_after_receipt(claim):
    """Exit this fixture's child process after the receipt commit, before saver writeback."""
    program = """
import asyncio,json,os,sys
from time import monotonic
from gard.agents.forms import execute_form
from gard.repositories.forms import FormStore
from gard.db.online import open_pool
from gard.runtime import Owner,Runtime
async def die(self,*args):
    original_result=await original(self,*args)
    if original_result[0]["status"]=="submitted":
        os._exit(23)
    raise AssertionError
original=FormStore.apply
FormStore.apply=die
async def main():
    claim=json.loads(sys.stdin.read())
    async with open_pool() as pool:
        runtime=Runtime("supervisor",Owner(kind="chat",run_id=claim["runId"],task_id="F"),
            deadline=monotonic()+10,reserve=lambda _:None)
        await execute_form(pool,claim,runtime)
asyncio.run(main())
"""
    child = await asyncio.create_subprocess_exec(
        sys.executable, "-B", "-c", program, stdin=asyncio.subprocess.PIPE
    )
    await asyncio.wait_for(child.communicate(json.dumps(claim).encode()), timeout=12)
    assert child.returncode == 23


async def test_retry_only_requeues_the_matching_failed_attempt(form):
    result = await form.execute()
    await form.pause(result)
    update = request(result, {"name": "乙某"})
    await form.resume(update)
    key = uuid4()
    async with form.pool.connection() as db, db.transaction():
        await db.execute(
            "UPDATE app.workflow_runs SET status='failed',error_code='FORM_RECOVERY_PAUSED' WHERE id=%s",
            (form.run,),
        )
        await db.execute(
            "UPDATE app.workflow_tasks SET status='failed' WHERE run_id=%s", (form.run,)
        )
        first = await forms.retry_form(db, form.visitor, form.run, key, 0)
        assert first["status"] == "queued"
        assert first == await forms.retry_form(db, form.visitor, form.run, key, 0)
        with pytest.raises(Problem) as conflict:
            await forms.retry_form(db, form.visitor, form.run, key, 1)
        assert conflict.value.code == "FORM_RETRY_CONFLICT"
    await form.claim_pending()
    assert (await form.execute())["waiting"]["draftVersion"] == 2


async def test_dispatch_real_pause_mixed_follow_up_and_single_receipt(form):
    queue = dispatch.Dispatch(form.pool)
    result = await form.execute()
    assert await queue.pause(form.claim, result["waiting"])
    async with form.pool.connection() as db, db.transaction():
        cid = form.claim["conversationId"]
        request_id = uuid4()
        context = await forms.chat_context(db, form.visitor, cid)
        route_value = await get_chat_route(
            "我的邮箱是 visitor@example.invalid，拍卖流程是什么？", context
        )
        await db.execute(
            """INSERT INTO app.messages
            (id,conversation_id,client_message_id,role,content,sequence,created_at,run_id,chat_follow_up)
            SELECT %s,id,%s,'user','模拟续填并插问',next_sequence,now(),%s,%s FROM app.conversations WHERE id=%s""",
            (uuid4(), request_id, form.run, route_value["question"], cid),
        )
        await db.execute(
            """UPDATE app.conversations SET next_sequence=next_sequence+1,
            message_count=message_count+1 WHERE id=%s""",
            (cid,),
        )
        await forms.queue_chat_resume(db, form.visitor, cid, request_id, route_value)
    assert await queue.claim_run() is None
    form.claim = await queue.claim_task()
    assert form.claim["resume"]["requestId"] == str(request_id)
    updated = await form.execute()
    assert await queue.pause(form.claim, updated["waiting"])
    question = await queue.claim_run()
    assert question["executionMode"] == "read_only" and question["input"] == "拍卖流程是什么？"
    assert (await form.draft())["fields"]["contact"] == "visitor@example.invalid"
    async with form.pool.connection() as db, db.transaction():
        assert await dispatch.cancel(db, question["runId"])
    await form.resume(request(updated, form.fields()))
    form.claim = await queue.claim_task()
    ready = await form.execute()
    assert await queue.pause(form.claim, ready["waiting"])
    await form.resume(request(ready))
    form.claim = await queue.claim_task()
    answer = await form.execute()
    assert await queue.complete(form.claim, answer)
    assert not await queue.complete(form.claim, answer)
    saved = await form.draft()
    assert saved["receipt"]["reference"] in answer["answer"] and saved["status"] == "submitted"


async def test_retry_after_interruption_before_the_first_pause(form):
    queue = dispatch.Dispatch(form.pool)
    pending = await form.execute()
    assert await queue.fail(form.claim, "WORKER_LOST")
    async with form.pool.connection() as db, db.transaction():
        parent = await dispatch._one(db, "SELECT * FROM app.workflow_runs WHERE id=%s", (form.run,))
        assert parent["error_code"] == "FORM_RECOVERY_PAUSED" and not parent["pending_resume"]
        recovered = await forms.retry_form(
            db, form.visitor, form.run, uuid4(), parent["next_event_sequence"] - 1
        )
        assert recovered["status"] == "running"
    form.claim = await queue.claim_task()
    assert await form.execute() == pending
    assert await queue.pause(form.claim, pending["waiting"])
