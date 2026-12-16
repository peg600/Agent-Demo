"""Visitor sessions and durable, idempotent chat entry."""

import re
import secrets
import unicodedata
from datetime import UTC, datetime, timedelta
from time import monotonic
from uuid import uuid4

from fastapi import APIRouter, Request
from gard.schemas import ConversationListQuery, CreateConversation, MessageListQuery, SendMessage
from psycopg.types.json import Jsonb

from .common import (
    COOKIE,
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
    query,
    response,
    transaction,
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
        COOKIE,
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


# Keep catalogue keys and dates intact when masking adjacent phone digits in model history.
_PROTECTED = re.compile(
    r"((?:demo-[a-z0-9-]{1,70}|gd-\d{4}-[a-z]{2}\d{3}(?:-\d{3}-\d{3})?)|(?:19|20)\d{2}-\d{2}-\d{2})",
    re.IGNORECASE,
)
_PHONE = re.compile(r"(?:\+\s*)?\(?\d[\d ().‐‑–-]*\d")


def redact(text):
    value = unicodedata.normalize("NFKC", text)
    value = re.sub(r"[^\s,，。！？；：、!?<>:]+@[^\s,，。！？；：、!?<>:]+", "[联系方式]", value)

    def mask(match):
        span = match.group()
        return "[联系方式]" if len(re.sub(r"\D", "", span)) >= 7 else span

    safe = "".join(
        part if index % 2 else _PHONE.sub(mask, part)
        for index, part in enumerate(_PROTECTED.split(value))
    )
    return safe if "[联系方式]" in safe else text


async def model_history(db, key, seq):
    rows = await many(
        db,
        """SELECT role,coalesce(chat_follow_up,content) AS content FROM app.messages m
        WHERE conversation_id=%s AND sequence<%s AND role IN ('user','assistant')
        AND (role='user' OR (sources='[]'::jsonb AND NOT EXISTS (
            SELECT 1 FROM app.workflow_tasks t WHERE t.run_id=m.run_id AND t.result->'data' ? 'lots'
        ))) ORDER BY sequence DESC LIMIT 20""",
        (key, seq),
    )
    result = []
    remaining = 20000
    for row in rows:
        raw = redact(row["content"]).encode("utf-16-le")[: 2 * min(remaining, 4000)]
        content = raw.decode("utf-16-le", errors="ignore")
        if content:
            result.append({"role": row["role"], "content": content})
            remaining -= len(raw) // 2
    return list(reversed(result))


def sent(row, duplicate):
    data = message(row)
    processing = (
        "clarified"
        if row["output_key"] == "chat.clarify"
        else ("queued" if data["runId"] else "not_configured")
    )
    return response(
        {"data": data, "runId": data["runId"], "duplicate": duplicate, "processing": processing},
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


@router.post("/api/conversations/{cid}/messages")
async def send(req: Request, cid: str):
    authenticate(req)
    key = identity(cid)
    model = await body(req, SendMessage)
    async with authorized(req, write=True) as (db, session):
        current = await owned(db, session, key, lock=True)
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
        active = await one(
            db,
            """SELECT id FROM app.workflow_runs WHERE conversation_id=%s
            AND status IN ('queued','running')""",
            (key,),
        )
        if active:
            raise active_run()
        seq = current["next_sequence"]
        if seq >= 2147483647:
            raise Problem(409, "CONVERSATION_FULL", "该会话已达到消息数量上限，请新建会话。")
        recent = await model_history(db, key, seq)
        stored = await one(
            db,
            """INSERT INTO app.messages
            (id,conversation_id,client_message_id,role,content,sequence,created_at)
            VALUES (%s,%s,%s,'user',%s,%s,now()) RETURNING *""",
            (uuid4(), key, model.client_message_id, model.content, seq),
        )
        run_id = uuid4()
        await db.execute(
            """INSERT INTO app.workflow_runs
            (id,conversation_id,user_message_id,input,history,created_at,updated_at,response_deadline_at)
            VALUES (%s,%s,%s,%s,%s,now(),now(),now()+interval '15 seconds')""",
            (run_id, key, stored["id"], model.content, Jsonb(recent)),
        )
        await db.execute("UPDATE app.messages SET run_id=%s WHERE id=%s", (run_id, stored["id"]))
        await db.execute(
            """UPDATE app.conversations SET next_sequence=next_sequence+1,
            message_count=message_count+1,updated_at=greatest(updated_at,now()) WHERE id=%s""",
            (key,),
        )
        return sent({**stored, "run_id": run_id}, False)
