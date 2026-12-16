"""Replayable SSE. NOTIFY is a wake-up only. Every payload comes from a committed page."""

import asyncio
import json
from collections import defaultdict
from contextlib import contextmanager
from datetime import UTC, datetime
from time import monotonic

from fastapi import APIRouter, Request
from fastapi.responses import StreamingResponse
from psycopg import Error
from psycopg_pool import PoolTimeout
from pydantic import ValidationError

from gard.schemas import RunEventsQuery

from .common import Problem, authorized, identity, invalid, many, missing_run, one, query
from .runs import event

router = APIRouter()


class Notifications:
    def __init__(self):
        self.waiters = defaultdict(set)
        self.connected = False

    @contextmanager
    def subscribe(self, cid):
        signal = asyncio.Event()
        self.waiters[cid].add(signal)
        try:
            yield signal
        finally:
            self.waiters[cid].discard(signal)
            if not self.waiters[cid]:
                del self.waiters[cid]

    def wake_all(self):
        for group in self.waiters.values():
            for signal in group:
                signal.set()

    async def listen(self, pool):
        while True:
            try:
                async with pool.connection() as db:
                    await db.execute("LISTEN gard_conversation_events")
                    self.connected = True
                    self.wake_all()
                    try:
                        async for notice in db.notifies():
                            for signal in self.waiters.get(notice.payload, ()):
                                signal.set()
                    finally:
                        if not db.closed:
                            await db.execute("UNLISTEN gard_conversation_events")
            except (Error, PoolTimeout):
                pass
            finally:
                self.connected = False
                self.wake_all()
            await asyncio.sleep(1)


async def page(req, key, after, conversation):
    async with authorized(req) as (db, session):
        params = (key, session["visitor_id"])
        if conversation:
            state = await one(
                db,
                """SELECT c.id,p.last_seq,c.updated_at,EXISTS(
                SELECT FROM app.workflow_runs WHERE conversation_id=c.id AND status IN ('queued','running')
                ) AS active FROM app.conversations c JOIN app.conversation_event_cursors p
                ON p.conversation_id=c.id WHERE c.id=%s AND c.visitor_id=%s""",
                params,
            )
            if not state:
                raise Problem(404, "CONVERSATION_NOT_FOUND", "未找到该会话。")
            if after > state["last_seq"]:
                raise Problem(400, "INVALID_CURSOR", "事件游标超出范围。")
            rows = await many(
                db,
                """SELECT e.*,r.user_message_id FROM app.run_events e
                JOIN app.workflow_runs r ON r.id=e.run_id WHERE e.conversation_id=%s
                AND e.conversation_seq>%s ORDER BY e.conversation_seq LIMIT 100""",
                (key, after),
            )
            payload = [
                {
                    **event(r),
                    "conversationSeq": r["conversation_seq"],
                    "userMessageId": str(r["user_message_id"]),
                }
                for r in rows
            ]
        else:
            state = await one(
                db,
                """SELECT c.id,r.next_event_sequence-1 AS last_seq,r.updated_at,
                r.status IN ('queued','running') AS active FROM app.workflow_runs r JOIN app.conversations c
                ON c.id=r.conversation_id WHERE r.id=%s AND c.visitor_id=%s""",
                params,
            )
            if not state:
                raise missing_run()
            if after > state["last_seq"]:
                raise Problem(400, "INVALID_EVENT_CURSOR", "事件游标无效，请重新读取运行状态。")
            rows = await many(
                db,
                """SELECT * FROM app.run_events WHERE run_id=%s
                AND seq>%s ORDER BY seq LIMIT 100""",
                (key, after),
            )
            payload = list(map(event, rows))
        return {**state, "expires": session["expires_at"], "events": payload}


async def stream(req, key, conversation):
    cursor = query(req, RunEventsQuery).after
    if len(req.headers.getlist("last-event-id")) > 1:
        raise invalid()
    if "last-event-id" in req.headers:
        try:
            cursor = RunEventsQuery.model_validate({"after": req.headers["last-event-id"]}).after
        except ValidationError:
            raise invalid() from None
    # Check authorization and cursor before HTTP headers. Re-read after subscription
    # so commits racing the first snapshot cannot be lost.
    first = await page(req, key, cursor, conversation)
    notifications = req.app.state.notifications
    idle = req.app.state.idle_seconds if conversation else 0

    async def frames():
        after = cursor
        idle_since = monotonic()
        heartbeat = idle_since + 15
        updated = first["updated_at"]
        with notifications.subscribe(str(first["id"])) as signal:
            yield "retry: 2000\n\n"
            while True:
                signal.clear()
                try:
                    batch = await page(req, key, after, conversation)
                except (Problem, Error, PoolTimeout):
                    return
                if batch["active"] or batch["events"] or batch["updated_at"] > updated:
                    idle_since = monotonic()
                    updated = batch["updated_at"]
                for row in batch["events"]:
                    if datetime.now(UTC) >= batch["expires"]:
                        return
                    after = row["conversationSeq"] if conversation else row["seq"]
                    data = json.dumps(row, ensure_ascii=False, separators=(",", ":"))
                    yield f"id: {after}\nevent: run-event\ndata: {data}\n\n"
                if after < batch["last_seq"] and batch["events"]:
                    continue
                now = monotonic()
                remaining = float("inf") if batch["active"] else idle - (now - idle_since)
                if remaining <= 0:
                    if conversation:
                        yield "event: idle\ndata: {}\n\n"
                    return
                if now >= heartbeat:
                    yield ": heartbeat\n\n"
                    heartbeat = now + 15
                valid = (batch["expires"] - datetime.now(UTC)).total_seconds()
                if valid <= 0:
                    return
                # Poll only on missed notifications or while reconnecting.
                timeout = min(
                    remaining, valid, heartbeat - now, 15 if notifications.connected else 0.2
                )
                try:
                    await asyncio.wait_for(signal.wait(), timeout)
                except TimeoutError:
                    pass

    return StreamingResponse(
        frames(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-store",
            "X-Accel-Buffering": "no",
            "Connection": "keep-alive",
        },
    )


@router.get("/api/conversations/{cid}/events")
async def conversation_events(req: Request, cid: str):
    return await stream(req, identity(cid), True)


@router.get("/api/runs/{rid}/events")
async def run_events(req: Request, rid: str):
    return await stream(req, identity(rid), False)
