"""Python ASGI application. Incoming requests never start an on-process Worker."""

import asyncio
import os
from contextlib import asynccontextmanager, suppress
from urllib.parse import urlsplit

from fastapi import FastAPI, Request
from gard.db.online import open_pool
from gard.runtime import Fault
from psycopg import Error
from psycopg_pool import PoolTimeout

from . import catalogue, conversations, events, runs
from .common import (
    Problem,
    digest,
    error_response,
    one,
    origins,
    response,
    transaction,
    unavailable,
)


async def database_error(req: Request, exc):
    # Do not serialize exception text. DB exceptions can contain user content.
    if req.url.path.startswith("/api/auction-"):
        return await error_response(
            req, Problem(503, "CATALOGUE_UNAVAILABLE", "拍卖目录暂不可用，请稍后重试。")
        )
    if req.url.path.endswith("/events"):
        return await error_response(req, Problem(503, "RUN_UNAVAILABLE", "运行状态暂不可用。"))
    return await error_response(req, unavailable())


def session_check():
    if not os.environ.get("GARD_SESSION_SECRET", "").strip():
        return "missing"
    try:
        origins()
        digest("check")
    except (ValueError, Problem):
        return "invalid"
    return "ok"


def model_check():
    if not os.environ.get("DEEPSEEK_API_KEY", "").strip():
        return "missing"
    try:
        base = urlsplit(os.environ.get("DEEPSEEK_BASE_URL", "https://api.deepseek.com"))
        if (
            base.scheme not in ("https", "http")
            or not base.hostname
            or base.username
            or base.query
            or base.fragment
            or not os.environ.get("DEEPSEEK_CHAT_MODEL", "deepseek-chat").strip()
        ):
            return "invalid"
    except ValueError:
        return "invalid"
    return "ok"


async def readiness(req: Request):
    checks = {
        "sessionConfig": session_check(),
        "modelConfig": model_check(),
        "database": "unavailable",
        "checkpointDatabase": "unavailable",
        "databaseSchema": "not_checked",
        "checkpointSchema": "not_checked",
    }
    try:
        async with asyncio.timeout(3), transaction(req, read_only=True) as db:
            checks["database"] = checks["checkpointDatabase"] = "ok"
            if os.environ.get("GARD_MODEL_IN_WORKER") == "1":
                worker = await one(
                    db,
                    """SELECT 1 FROM pg_locks WHERE locktype='advisory'
                    AND database=(SELECT oid FROM pg_database WHERE datname=current_database())
                    AND classid=193805 AND objid=1 AND objsubid=2 AND granted AND mode='ShareLock' LIMIT 1""",
                )
                checks["modelConfig"] = "ok" if worker else "unavailable"
            checks["databaseSchema"] = "missing"
            check = await one(
                db,
                """SELECT version_num,has_table_privilege(current_user,
                'app.messages','INSERT') AND has_table_privilege(current_user,
                'app.workflow_runs','INSERT') AS writable FROM public.alembic_version""",
            )
            await db.execute("""SELECT m.chat_follow_up,r.execution_mode,r.response_deadline_at,
                           r.pending_resume,t.clarification,t.choice_version,e.conversation_seq,c.last_seq
                FROM app.messages m,app.workflow_runs r,app.workflow_tasks t,app.run_events e,
                     app.conversation_event_cursors c LIMIT 0""")
            if check and check["version_num"] == "m1_0014" and check["writable"]:
                checks["databaseSchema"] = "ok"
            checks["checkpointSchema"] = "missing"
            await db.execute("""SELECT w.task_path,w.idx,w.checkpoint_id,w.type,b.channel,b.type,
                          c.parent_checkpoint_id,c.checkpoint,c.metadata,m.v
                FROM workflow.checkpoint_writes w,workflow.checkpoint_blobs b,
                     workflow.checkpoints c,workflow.checkpoint_migrations m LIMIT 0""")
            checks["checkpointSchema"] = "ok"
    except (Error, PoolTimeout, TimeoutError):
        pass
    ready = all(v == "ok" for v in checks.values())
    return response(
        {"status": "ready" if ready else "not_ready", "service": "gard-api", "checks": checks},
        200 if ready else 503,
    )


def create_app(pool_factory=open_pool, *, idle_seconds=120):
    @asynccontextmanager
    async def lifespan(server):
        async with pool_factory() as pool:
            server.state.pool = pool
            server.state.session_limits = {}
            server.state.notifications = events.Notifications()
            server.state.idle_seconds = idle_seconds
            listener = asyncio.create_task(server.state.notifications.listen(pool))
            try:
                yield
            finally:
                listener.cancel()
                with suppress(asyncio.CancelledError):
                    await listener

    server = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)
    server.add_exception_handler(Problem, error_response)
    server.add_exception_handler(Error, database_error)
    server.add_exception_handler(PoolTimeout, database_error)
    server.add_exception_handler(Fault, database_error)
    server.include_router(catalogue.router)
    server.include_router(conversations.router)
    server.include_router(runs.router)
    server.include_router(events.router)

    @server.get("/health/live")
    async def live():
        return {"status": "ok", "service": "gard-api"}

    server.add_api_route("/health/ready", readiness, methods=["GET"])
    return server


app = create_app()
