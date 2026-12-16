"""Visitor sessions and durable, idempotent chat entry."""

import re
import secrets
from datetime import UTC, datetime, timedelta
from time import monotonic
from uuid import uuid4

from fastapi import APIRouter, Request
from psycopg.types.json import Jsonb

from gard.observe import trace
from gard.privacy import model_history
from gard.schemas import (
    ConversationListQuery,
    CreateConversation,
    MessageListQuery,
    SendMessage,
    SendMessageResponse,
)

from .common import (
    Problem,
    active_run,
    authenticate,
    authorized,
    body,
    conflict,
    digest,
    identity,
    iso,
    many,
    one,
    owned,
    public,
    query,
    response,
    transaction,
    visitor_cookie,
)

router = APIRouter()
SESSION_SECONDS = 30 * 86400


def conversation(row):
    return {
        "id": str(row["id"]),
        "title": row["title"],
        "createdAt": iso(row["created_at"]),
        "updatedAt": iso(row["updated_at"]),
        "messageCount": row["message_count"],
    }


def message(row, *, history=False):
    data = {
        "id": str(row["id"]),
        "conversationId": str(row["conversation_id"]),
        "clientMessageId": str(row["client_message_id"]) if row["client_message_id"] else None,
        "role": row["role"],
        "content": row["content"],
        "sequence": row["sequence"],
        "createdAt": iso(row["created_at"]),
        "sources": row["sources"],
        "runId": str(row["run_id"]) if row["run_id"] else None,
    }
    if history:
        data["isFinalAnswer"] = row["role"] == "assistant" and row["output_key"] == "final"
    return data


def check_rate(req):
    now = monotonic()
    buckets = req.app.state.session_limits
    key = req.client.host if req.client else "local"
    if key not in buckets or now >= buckets[key][0]:
        if len(buckets) >= 4096:
            for ip in [ip for ip, (end, _) in buckets.items() if now >= end]:
                del buckets[ip]
        if len(buckets) < 4096 or key in buckets:
            buckets[key] = [now + 60, 0]
    if key not in buckets or buckets[key][1] >= 20:
        raise Problem(429, "RATE_LIMITED", "请求过于频繁，请稍后重试。")
    buckets[key][1] += 1


@router.post("/api/visitor-session")
async def visitor(req: Request):
    previous = authenticate(req, optional=True)
    check_rate(req)
    await body(req)
    async with transaction(req) as db:
        if previous:
            row = await one(
                db,
                """SELECT expires_at FROM app.visitor_sessions
                WHERE token_digest=%s AND expires_at > clock_timestamp()""",
                (previous,),
            )
            if row:
                return response({"data": {"expiresAt": iso(row["expires_at"])}})
        token = secrets.token_urlsafe(32)
        owner = uuid4()
        expires = datetime.now(UTC) + timedelta(seconds=SESSION_SECONDS)
        await db.execute("INSERT INTO app.visitors (id,created_at) VALUES (%s,now())", (owner,))
        await db.execute(
            """INSERT INTO app.visitor_sessions
            (token_digest,visitor_id,created_at,expires_at) VALUES (%s,%s,now(),%s)""",
            (digest(token), owner, expires),
        )
    result = response({"data": {"expiresAt": iso(expires)}}, 201)
    result.set_cookie(
        visitor_cookie(),
        token,
        max_age=SESSION_SECONDS,
        path="/",
        expires=expires,
        httponly=True,
        samesite="Lax",
    )
    return result


@router.post("/api/conversations")
async def create(req: Request):
    authenticate(req)
    model = await body(req, CreateConversation)
    async with authorized(req, write=True) as (db, session):
        owner = session["visitor_id"]
        await db.execute("SELECT id FROM app.visitors WHERE id=%s FOR UPDATE", (owner,))
        row = await one(
            db,
            """SELECT * FROM app.conversations WHERE visitor_id=%s
            AND client_conversation_id=%s""",
            (owner, model.client_conversation_id),
        )
        duplicate = bool(row)
        if duplicate and row["title"] != model.title:
            raise conflict()
        if not row:
            row = await one(
                db,
                """INSERT INTO app.conversations
                (id,visitor_id,client_conversation_id,title,created_at,updated_at)
                VALUES (%s,%s,%s,%s,now(),now()) RETURNING *""",
                (uuid4(), owner, model.client_conversation_id, model.title),
            )
    return response({"data": conversation(row), "duplicate": duplicate}, 200 if duplicate else 201)


@router.get("/api/conversations")
async def conversations(req: Request):
    async with authorized(req) as (db, session):
        q = query(req, ConversationListQuery)
        owner = session["visitor_id"]
        total = await one(
            db, "SELECT count(*) AS n FROM app.conversations WHERE visitor_id=%s", (owner,)
        )
        rows = await many(
            db,
            """SELECT * FROM app.conversations WHERE visitor_id=%s
            ORDER BY updated_at DESC,id DESC LIMIT %s OFFSET %s""",
            (owner, q.page_size, (q.page - 1) * q.page_size),
        )
    return response(
        {
            "data": list(map(conversation, rows)),
            "total": total["n"],
            "page": q.page,
            "pageSize": q.page_size,
        }
    )


@router.get("/api/conversations/{cid}")
async def detail(req: Request, cid: str):
    async with authorized(req) as (db, session):
        return response({"data": conversation(await owned(db, session, identity(cid)))})


@router.get("/api/conversations/{cid}/messages")
async def history(req: Request, cid: str):
    async with authorized(req) as (db, session):
        q = query(req, MessageListQuery)
        key = identity(cid)
        await owned(db, session, key)
        rows = await many(
            db,
            """SELECT * FROM app.messages WHERE conversation_id=%s
            AND (%s::integer IS NULL OR sequence<%s) ORDER BY sequence DESC LIMIT %s""",
            (key, q.before_sequence, q.before_sequence, q.limit + 1),
        )
    more = len(rows) > q.limit
    data = [message(row, history=True) for row in reversed(rows[: q.limit])]
    return response(
        {"data": data, "hasMore": more, "nextBeforeSequence": data[0]["sequence"] if more else None}
    )


def sent(row, duplicate):
    data = message(row)
    processing = (
        "clarified"
        if row["output_key"] == "chat.clarify"
        else ("queued" if data["runId"] else "not_configured")
    )
    if data["runId"]:
        trace(
            {
                "kind": "api",
                "runId": data["runId"],
                "name": "message",
                "status": "duplicate" if duplicate else processing,
            }
        )
    return response(
        public(
            SendMessageResponse,
            {
                "data": data,
                "runId": data["runId"],
                "duplicate": duplicate,
                "processing": processing,
            },
        ),
        200 if duplicate else 202 if processing == "queued" else 201,
    )


async def reject_untargeted(db, key, content):
    if re.fullmatch(
        r"我?[选要查看]?第?[一二三四五六七八九十两1-9]\d?[个项件场幅张]?[吧的]?[。！!]?",
        re.sub(r"\s", "", content),
    ):
        pending = await one(
            db,
            """SELECT 1 FROM app.workflow_tasks t JOIN app.workflow_runs r
            ON r.id=t.run_id WHERE r.conversation_id=%s AND r.status IN ('completed','waiting_input','failed')
            AND r.pending_resume IS NULL AND t.status IN ('succeeded','waiting_input')
            AND (t.clarification->>'expiresAt')::timestamptz>now() LIMIT 1""",
            (key,),
        )
        if pending:
            raise Problem(
                409, "CHOICE_TARGET_REQUIRED", "请点击对应问题下方的选项，预约内容会保留。"
            )


async def before_send(db, key, model):
    previous = await one(
        db,
        """SELECT * FROM app.messages
        WHERE conversation_id=%s AND client_message_id=%s""",
        (key, model.client_message_id),
    )
    if previous:
        if previous["content"] != model.content:
            raise conflict()
        return sent(previous, True)
    await reject_untargeted(db, key, model.content)
    if await one(
        db,
        """SELECT id FROM app.workflow_runs WHERE conversation_id=%s
        AND status IN ('queued','running')""",
        (key,),
    ):
        raise active_run()
    return None


async def insert_message(db, key, seq, model, *, run_id=None, follow_up=None, clarified=False):
    return await one(
        db,
        """INSERT INTO app.messages
        (id,conversation_id,client_message_id,role,content,sequence,created_at,run_id,chat_follow_up,output_key)
        VALUES (%s,%s,%s,'user',%s,%s,now(),%s,%s,%s) RETURNING *""",
        (
            uuid4(),
            key,
            model.client_message_id,
            model.content,
            seq,
            run_id,
            follow_up,
            "chat.clarify" if clarified else "final",
        ),
    )


async def record_dispatch(db, session, key, seq, model, route, deadline):
    from gard.repositories import forms

    notice = None
    if route and route["kind"] == "resume":
        if "consent" in route["fields"]:
            raise Problem(422, "FORM_VALIDATION", "联系同意需要单独确认。")
        try:
            # Invalid fields must not suppress an independent read-only question.
            async with db.transaction():
                item = await insert_message(
                    db, key, seq, model, run_id=route["runId"], follow_up=route.get("question")
                )
                await forms.queue_chat_resume(
                    db, session, key, model.client_message_id, route, deadline=deadline
                )
                return item, None
        except Problem as exc:
            if exc.status != 422 or not route.get("question"):
                raise
            notice = "本次预约补充未保存。" + str(exc) + "我会继续处理你提出的问题。"
    if route and route["kind"] == "clarify":
        return await insert_message(db, key, seq, model, clarified=True), route["reply"]
    recent = await model_history(db, key, seq)
    question = route["question"] if route else model.content
    stored = await insert_message(db, key, seq, model, follow_up=question if notice else None)
    run_id = uuid4()
    await db.execute(
        """INSERT INTO app.workflow_runs
          (id,conversation_id,user_message_id,input,history,created_at,updated_at,response_deadline_at,execution_mode)
          VALUES (%s,%s,%s,%s,%s,now(),now(),%s,%s)""",
        (
            run_id,
            key,
            stored["id"],
            question,
            Jsonb(recent),
            deadline,
            "read_only" if route else "standard",
        ),
    )
    await db.execute("UPDATE app.messages SET run_id=%s WHERE id=%s", (run_id, stored["id"]))
    return {**stored, "run_id": run_id}, notice


@router.post("/api/conversations/{cid}/messages")
async def send(req: Request, cid: str):
    from gard.repositories import forms

    # A routing decision, including any model call, consumes the same response budget.
    deadline = datetime.now(UTC) + timedelta(seconds=15)

    authenticate(req)
    key = identity(cid)
    model = await body(req, SendMessage)
    async with authorized(req) as (db, session):
        await owned(db, session, key)
        if previous := await before_send(db, key, model):
            return previous
        context = await forms.chat_context(db, session, key)
    # No open database transaction or connection is held during a routing decision.
    route = None
    if context:
        from gard.agents.forms import get_chat_route

        route = await get_chat_route(model.content, context)
    async with authorized(req, write=True) as (db, session):
        if context:
            await db.execute(
                """SELECT r.id FROM app.workflow_runs r JOIN app.conversations c
                  ON c.id=r.conversation_id WHERE r.id=%s AND c.id=%s AND c.visitor_id=%s
                  FOR UPDATE OF r""",
                (context["runId"], key, session["visitor_id"]),
            )
        current = await owned(db, session, key, lock=True)
        if previous := await before_send(db, key, model):
            return previous
        if await forms.chat_context(db, session, key) != context:
            raise Problem(409, "FORM_INTERRUPT_CONFLICT", "预约状态已更新，请核对最新草稿后重试。")
        seq = current["next_sequence"]
        stored, notice = await record_dispatch(db, session, key, seq, model, route, deadline)
        count = 2 if notice else 1
        if seq + count > 2147483647:
            raise Problem(409, "CONVERSATION_FULL", "该会话已达到消息数量上限，请新建会话。")
        if notice:
            await db.execute(
                """INSERT INTO app.messages(id,conversation_id,role,content,sequence,created_at)
                  VALUES (%s,%s,'assistant',%s,%s,now())""",
                (uuid4(), key, notice, seq + 1),
            )
        await db.execute(
            """UPDATE app.conversations SET next_sequence=next_sequence+%s,
            message_count=message_count+%s,updated_at=greatest(updated_at,now()) WHERE id=%s""",
            (count, count, key),
        )
        return sent(stored, False)
