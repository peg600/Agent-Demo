"""Python ASGI application. Incoming requests never start an on-process Worker."""

import asyncio
import os
from contextlib import asynccontextmanager, suppress
from urllib.parse import urlsplit

from fastapi import FastAPI, Request
from langgraph.checkpoint.postgres.aio import AsyncPostgresSaver
from psycopg import Error
from psycopg_pool import PoolTimeout

from gard.db.online import open_pool
from gard.runtime import Fault

from . import catalogue, conversations, events, runs
from .common import (
    Problem,
    digest,
    error_response,
    many,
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


# Only online tables are prerequisites for the API. Keep the offline queue out of
# this contract. The Worker uses the same application role and LangGraph saver.
READ = frozenset({"select"})
APPEND = READ | {"insert"}
CHANGE = APPEND | {"update"}
BUSINESS_TABLES = {
    "auction_events": (
        READ,
        "id title city venue address starts_at ends_at preview_starts_at preview_ends_at description is_demo source_note source_url",
    ),
    "auctions": (
        READ,
        "id event_id title category starts_at ends_at hall lot_count description is_demo source_note source_url subjects",
    ),
    "consultations": (APPEND, "id draft_id reference fields submitted_at"),
    "conversation_event_cursors": (CHANGE, "conversation_id last_seq"),
    "conversations": (
        CHANGE,
        "id visitor_id client_conversation_id title created_at updated_at message_count next_sequence",
    ),
    "form_drafts": (
        CHANGE,
        "id run_id conversation_id fields version confirmed_version status updated_at",
    ),
    "idempotency_requests": (
        APPEND,
        "id visitor_id run_id scope request_id request_hash result created_at",
    ),
    "messages": (
        CHANGE,
        "id conversation_id client_message_id role content sequence created_at run_id sources output_key chat_follow_up",
    ),
    "release_heads": (READ, "source_key current_id revision"),
    "release_versions": (
        READ,
        "id source_key kind ref metadata revision prior_id catalogue_key status effective_at expires_at created_at approved_at published_at withdrawn_at cleanup_at",
    ),
    "run_events": (
        APPEND,
        "id run_id seq type message task_id created_at conversation_id conversation_seq",
    ),
    "visitor_sessions": (APPEND, "token_digest visitor_id created_at expires_at"),
    "visitors": (APPEND, "id created_at"),
    "workflow_runs": (
        CHANGE,
        "id conversation_id user_message_id status input history graph_version lease_token lease_until attempts next_event_sequence error_code error_message created_at updated_at interrupt_id pending_resume resume_count checkpoint_id response_deadline_at execution_mode task_tool_calls runtime_model_calls runtime_tool_calls",
    ),
    "workflow_tasks": (
        CHANGE,
        "run_id task_id display_order plan checkpoint_id response_deadline_at status attempts lease_token lease_until result published clarification choice_version",
    ),
}
CHECKPOINT_TABLES = {
    "checkpoint_migrations": (READ, "v"),
    "checkpoint_writes": (
        CHANGE,
        "thread_id checkpoint_ns checkpoint_id task_id task_path idx channel type blob",
    ),
    "checkpoint_blobs": (APPEND, "thread_id checkpoint_ns channel version type blob"),
    "checkpoints": (
        CHANGE,
        "thread_id checkpoint_ns checkpoint_id parent_checkpoint_id type checkpoint metadata",
    ),
}
# The partial UNIQUE predicates are part of the online concurrency contract.
BUSINESS_INDEXES = {
    "auction_events_city_start_idx": "auction_events (city, starts_at)",
    "auctions_category_start_idx": "auctions (category, starts_at)",
    "auctions_event_start_idx": "auctions (event_id, starts_at)",
    "consultations_draft_idx": "UNIQUE consultations (draft_id)",
    "consultations_reference_idx": "UNIQUE consultations (reference)",
    "conversations_visitor_client_idx": "UNIQUE conversations (visitor_id, client_conversation_id)",
    "conversations_visitor_updated_idx": "conversations (visitor_id, updated_at, id)",
    "form_drafts_open_conversation_idx": "UNIQUE form_drafts (conversation_id) WHERE (status = ANY (ARRAY['collecting'::text, 'ready'::text]))",
    "form_drafts_run_idx": "UNIQUE form_drafts (run_id)",
    "idempotency_requests_scope_idx": "UNIQUE idempotency_requests (visitor_id, run_id, scope, request_id)",
    "messages_assistant_run_output_idx": "UNIQUE messages (run_id, output_key) WHERE (role = 'assistant'::text)",
    "messages_conversation_client_idx": "UNIQUE messages (conversation_id, client_message_id)",
    "messages_conversation_sequence_idx": "UNIQUE messages (conversation_id, sequence)",
    "release_active_lot": "UNIQUE release_versions (catalogue_key) WHERE ((status = 'published'::text) AND (catalogue_key IS NOT NULL))",
    "release_active_source": "UNIQUE release_versions (source_key) WHERE (status = 'published'::text)",
    "release_disposition": "release_versions (kind, status, cleanup_at)",
    "release_history": "release_versions (source_key, revision)",
    "run_events_conversation_seq_idx": "UNIQUE run_events (conversation_id, conversation_seq)",
    "run_events_sequence_idx": "UNIQUE run_events (run_id, seq)",
    "visitor_sessions_expiry_idx": "visitor_sessions (expires_at)",
    "visitor_sessions_visitor_idx": "visitor_sessions (visitor_id)",
    "workflow_runs_active_conversation_idx": "UNIQUE workflow_runs (conversation_id) WHERE (status = ANY (ARRAY['queued'::text, 'running'::text]))",
    "workflow_runs_claim_idx": "workflow_runs (status, lease_until, created_at)",
    "workflow_runs_conversation_idx": "workflow_runs (conversation_id, created_at)",
    "workflow_runs_message_idx": "UNIQUE workflow_runs (user_message_id)",
    "workflow_runs_response_deadline_idx": "workflow_runs (response_deadline_at) WHERE ((status = ANY (ARRAY['queued'::text, 'running'::text])) AND (pending_resume IS NULL) AND (response_deadline_at IS NOT NULL))",
    "workflow_tasks_active_deadline_idx": "workflow_tasks (response_deadline_at, run_id) WHERE (status = ANY (ARRAY['queued'::text, 'running'::text]))",
    "workflow_tasks_order_idx": "UNIQUE workflow_tasks (run_id, display_order)",
}
CHECKPOINT_INDEXES = {
    f"{name}_thread_id_idx": f"{name} (thread_id)"
    for name in ("checkpoint_writes", "checkpoint_blobs", "checkpoints")
}


async def relations(db, schema, tables, indexes):
    rows = await many(
        db,
        """
        SELECT c.relname AS name, has_schema_privilege(n.oid,'USAGE') AS usable,
               has_table_privilege(c.oid,'SELECT') AS "select",
               has_table_privilege(c.oid,'INSERT') AS "insert",
               has_table_privilege(c.oid,'UPDATE') AS "update",
               ARRAY(SELECT a.attname::text FROM pg_attribute a
                     WHERE a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped) AS cols,
               EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid=c.oid
                       AND i.indisprimary AND i.indisvalid AND i.indisready) AS has_pk
          FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
         WHERE n.nspname=%s AND c.relname=ANY(%s) AND c.relkind='r'
        """,
        (schema, list(tables)),
    )
    if len(rows) != len(tables):
        return "missing"
    for row in rows:
        privileges, columns = tables[row["name"]]
        if not row["usable"] or not all(row[p] for p in privileges):
            return "unavailable"
        if not row["has_pk"] or not set(columns.split()).issubset(row["cols"]):
            return "missing"
    actual = await many(
        db,
        """
        SELECT c.relname AS name, t.relname AS tbl, i.indisunique AS uniq,
               pg_get_indexdef(i.indexrelid) AS definition
          FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid
          JOIN pg_class t ON t.oid=i.indrelid JOIN pg_namespace n ON n.oid=t.relnamespace
         WHERE n.nspname=%s AND c.relname=ANY(%s) AND i.indisvalid AND i.indisready
        """,
        (schema, list(indexes)),
    )
    definitions = {
        row["name"]: ("UNIQUE " if row["uniq"] else "")
        + row["tbl"]
        + " "
        + row["definition"].partition(" USING btree ")[2]
        for row in actual
    }
    return "ok" if definitions == indexes else "missing"


async def business(db):
    result = await relations(db, "app", BUSINESS_TABLES, BUSINESS_INDEXES)
    if result != "ok":
        return result
    check = await one(
        db,
        """
        SELECT (SELECT array_agg(version_num::text) FROM public.alembic_version)
               = ARRAY['m1_0014'] AND EXISTS (
           SELECT 1 FROM pg_constraint WHERE conrelid='app.workflow_tasks'::regclass
           AND conname='workflow_tasks_status' AND contype='c' AND convalidated
           AND strpos(pg_get_constraintdef(oid),'''skipped''')>0
        ) AND 4=(
           SELECT count(*) FROM pg_trigger
           WHERE tgenabled IN ('O','A') AND (tgrelid,tgname) IN (
               ('app.conversations'::regclass,'initialize_event_cursor'),
               ('app.run_events'::regclass,'sequence_conversation_event'),
               ('app.workflow_runs'::regclass,'wake_on_queued_run'),
               ('app.messages'::regclass,'wake_on_user_message'))
        ) AS compatible""",
    )
    await db.execute("SELECT subjects[1] FROM app.auctions LIMIT 0")
    return "ok" if check["compatible"] else "missing"


async def checkpoints(db):
    result = await relations(db, "workflow", CHECKPOINT_TABLES, CHECKPOINT_INDEXES)
    if result != "ok":
        return result
    versions = await many(db, "SELECT v FROM workflow.checkpoint_migrations ORDER BY v")
    expected = list(range(len(AsyncPostgresSaver.MIGRATIONS)))
    return "ok" if [row["v"] for row in versions] == expected else "missing"


async def worker(db):
    found = await one(
        db,
        """SELECT 1 FROM pg_locks WHERE locktype='advisory'
        AND database=(SELECT oid FROM pg_database WHERE datname=current_database())
        AND classid=193805 AND objid=1 AND objsubid=2 AND granted AND mode='ShareLock' LIMIT 1""",
    )
    return "ok" if found else "unavailable"


async def inspect(req, probe):
    # Separate read-only transactions ensure a broken application schema cannot
    # suppress a valid checkpoint or Worker result. No data is returned to callers.
    connected = False
    try:
        async with asyncio.timeout(2), transaction(req, read_only=True) as db:
            connected = True
            await db.execute("SET LOCAL statement_timeout = '800ms'")
            return "ok", await probe(db)
    except (Error, PoolTimeout, TimeoutError) as exc:
        if not connected:
            return "unavailable", "not_checked"
        missing = getattr(exc, "sqlstate", None) in {"3F000", "42P01", "42703"}
        return "ok", "missing" if missing else "unavailable"


async def readiness(req: Request):
    probes = [inspect(req, business), inspect(req, checkpoints)]
    if os.environ.get("GARD_MODEL_IN_WORKER") == "1":
        probes.append(inspect(req, worker))
    app_db, saver_db, *workers = await asyncio.gather(*probes)
    checks = {
        "sessionConfig": session_check(),
        "modelConfig": ("ok" if workers[0][1] == "ok" else "unavailable")
        if workers
        else model_check(),
        "database": app_db[0],
        "checkpointDatabase": saver_db[0],
        "databaseSchema": app_db[1],
        "checkpointSchema": saver_db[1],
    }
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
