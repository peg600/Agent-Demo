"""HTTP validation and owner-scoped PostgreSQL transactions."""

import hashlib
import hmac
import json
import os
import re
from contextlib import asynccontextmanager
from datetime import UTC, datetime
from urllib.parse import urlsplit
from uuid import UUID

from fastapi import Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, ValidationError

MAX_BODY = 1_048_576


def visitor_cookie():
    # Cookies share a host across all three ports. Leave both previous visitors intact.
    if os.getenv("GARD_DAILY") == "1":
        return "gard_daily_visitor"
    return "gard_python_visitor" if os.getenv("GARD_ISOLATED_COOKIE") == "1" else "gard_visitor"


class Problem(Exception):
    def __init__(self, status, code, message):
        super().__init__(message)
        self.status = status
        self.code = code


def response(data, status=200):
    return JSONResponse(data, status_code=status, headers={"Cache-Control": "no-store"})


async def error_response(request, exc: Problem):
    return response({"error": {"code": exc.code, "message": str(exc)}}, exc.status)


def invalid():
    return Problem(400, "INVALID_REQUEST", "请求参数格式不正确。")


def unauthenticated():
    return Problem(401, "SESSION_REQUIRED", "访客身份已失效，请重新建立会话。")


def conflict():
    return Problem(409, "IDEMPOTENCY_CONFLICT", "重试标识已用于不同内容，请使用新的标识。")


def active_run():
    return Problem(409, "RUN_ACTIVE", "当前会话还有任务正在处理，请等待完成或取消后再发送。")


def missing_run():
    return Problem(404, "RUN_NOT_FOUND", "未找到该运行。")


def unavailable():
    return Problem(503, "CONVERSATION_UNAVAILABLE", "会话服务暂不可用，请检查服务配置后重试。")


def iso(value: datetime | None):
    if value is None:
        return None
    return value.astimezone(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def identity(value):
    try:
        key = UUID(value)
    except (ValueError, TypeError):
        raise invalid() from None
    if str(key) != value.lower() or (
        key.version not in range(1, 9) and key.int not in (0, 2**128 - 1)
    ):
        raise invalid()
    return key


def origins():
    origin = os.environ.get("GARD_WEB_ORIGIN", "http://127.0.0.1:5174")
    config = urlsplit(origin)
    if (
        config.scheme not in ("http", "https")
        or config.username is not None
        or not config.hostname
        or f"{config.scheme}://{config.netloc}" != origin
    ):
        raise ValueError("Invalid origin configuration")
    allowed = {origin}
    if config.hostname in {"localhost", "127.0.0.1"}:
        alias = "localhost" if config.hostname == "127.0.0.1" else "127.0.0.1"
        allowed.add(f"{config.scheme}://{alias}" + (f":{config.port}" if config.port else ""))
    return allowed


def digest(token):
    secret = os.environ.get("GARD_SESSION_SECRET", "")
    if len(secret) < 32:
        raise unavailable()
    return hmac.new(secret.encode(), token.encode(), hashlib.sha256).hexdigest()


def authenticate(req: Request, *, optional=False):
    try:
        trusted = origins()
    except ValueError:
        raise unavailable() from None
    if req.method == "POST" and (
        len(req.headers.getlist("origin")) != 1 or req.headers.get("origin") not in trusted
    ):
        raise Problem(403, "ORIGIN_REJECTED", "请求来源不受信任。")
    token = req.cookies.get(visitor_cookie(), "")
    if not re.fullmatch("[A-Za-z0-9_-]{43}", token):
        if optional:
            return None
        raise unauthenticated()
    return digest(token)


class Empty(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")


async def body(req: Request, model=Empty):
    if req.headers.get("content-type", "").split(";", 1)[0].strip().lower() != "application/json":
        raise Problem(415, "INVALID_REQUEST", "请求无法处理。")
    raw = bytearray()
    async for chunk in req.stream():
        if len(raw) + len(chunk) > MAX_BODY:
            raise Problem(413, "INVALID_REQUEST", "请求无法处理。")
        raw.extend(chunk)
    try:
        return model.model_validate_json(raw)
    except ValidationError:
        raise invalid() from None


def query(req, model):
    try:
        if len(req.query_params.multi_items()) != len(req.query_params):
            raise invalid()
        return model.model_validate(dict(req.query_params))
    except ValidationError:
        raise invalid() from None


def public(model, obj):
    try:
        model.model_validate_json(json.dumps(obj, ensure_ascii=False))
    except ValidationError:
        raise Problem(500, "INVALID_CONVERSATION_DATA", "会话数据暂不可用。") from None
    return obj


async def one(db, query_sql, params=()):
    return await (await db.execute(query_sql, params)).fetchone()


async def many(db, query_sql, params=()):
    return await (await db.execute(query_sql, params)).fetchall()


@asynccontextmanager
async def transaction(req, *, read_only=False):
    async with req.app.state.pool.connection() as db, db.transaction():
        if read_only:
            await db.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
        yield db


@asynccontextmanager
async def authorized(req, *, write=False):
    token_hash = authenticate(req)
    async with transaction(req, read_only=not write) as db:
        session = await one(
            db,
            """SELECT visitor_id, expires_at FROM app.visitor_sessions
            WHERE token_digest=%s AND expires_at>clock_timestamp()""",
            (token_hash,),
        )
        if not session:
            raise unauthenticated()
        yield db, session


async def owned(db, session, cid, *, lock=False):
    row = await one(
        db,
        "SELECT * FROM app.conversations WHERE id=%s AND visitor_id=%s"
        + (" FOR UPDATE" if lock else ""),
        (cid, session["visitor_id"]),
    )
    if not row:
        raise Problem(404, "CONVERSATION_NOT_FOUND", "未找到该会话。")
    return row
