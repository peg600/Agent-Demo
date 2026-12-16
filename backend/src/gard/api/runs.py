"""Public run snapshots and cancellation. All reads verify visitor ownership."""

from fastapi import APIRouter, Request
from gard.schemas.http import Clarification, RunEvent, WorkflowRun
from pydantic import Field

from .common import (
    Empty,
    Problem,
    authenticate,
    authorized,
    body,
    identity,
    iso,
    many,
    missing_run,
    one,
    owned,
    public,
    response,
)

router = APIRouter()

RUN_COLUMNS = """
SELECT r.id,r.conversation_id,r.user_message_id,r.created_at,r.updated_at,r.response_deadline_at,
    r.status,r.error_code,r.error_message,r.interrupt_id,r.next_event_sequence-1 AS last_seq,
    (SELECT d.id FROM app.form_drafts d WHERE d.run_id=r.id) AS draft_id,
    (r.status='failed' AND r.error_code IS NOT DISTINCT FROM 'FORM_RECOVERY_PAUSED') AS retry_form,
    CASE WHEN r.error_code='FORM_RECOVERY_PAUSED' THEN (
        SELECT m.id FROM app.messages m WHERE m.run_id=r.id AND m.chat_follow_up IS NOT NULL
        AND m.client_message_id::text=r.pending_resume->>'requestId') END AS follow_up,
    (r.status='failed' AND r.execution_mode='read_only'
        AND NOT EXISTS (SELECT FROM app.workflow_tasks t WHERE t.run_id=r.id)
        AND EXISTS (SELECT FROM app.messages m WHERE m.id=r.user_message_id
        AND m.chat_follow_up IS NOT NULL)) AS retry_follow_up,
    CASE WHEN r.status IN ('failed','waiting_input') AND r.task_tool_calls<8
    AND NOT EXISTS (SELECT FROM app.idempotency_requests i WHERE i.run_id=r.id
        AND i.scope='chat.retry' AND i.visitor_id=c.visitor_id OFFSET 2 LIMIT 1)
    THEN (SELECT jsonb_agg(jsonb_build_object('taskId',t.task_id,'question',
        CASE WHEN t.plan->>'visibility'='internal' THEN '重新核对拍场' ELSE t.plan->>'question' END)
        ORDER BY t.display_order) FROM app.workflow_tasks t WHERE t.run_id=r.id
        AND t.status='failed' AND t.plan->>'type'<>'consultation') END AS retry_tasks
FROM app.workflow_runs r JOIN app.conversations c ON c.id=r.conversation_id
"""


def describe(row):
    return public(
        WorkflowRun,
        {
            "id": str(row["id"]),
            "conversationId": str(row["conversation_id"]),
            "userMessageId": str(row["user_message_id"]),
            "createdAt": iso(row["created_at"]),
            "updatedAt": iso(row["updated_at"]),
            "responseDeadlineAt": iso(row["response_deadline_at"]),
            "status": row["status"],
            "errorCode": row["error_code"],
            "errorMessage": row["error_message"],
            "lastEventSequence": row["last_seq"],
            "interruptId": row["interrupt_id"],
            "formDraftId": str(row["draft_id"]) if row["draft_id"] else None,
            "retryableQuestion": bool(row["retry_tasks"] or row["retry_follow_up"]),
            "retryableTasks": row["retry_tasks"] or [],
            "retryableForm": row["retry_form"],
            "formResumeMessageId": str(row["follow_up"]) if row["follow_up"] else None,
        },
    )


async def run(db, session, rid, *, lock=False):
    row = await one(
        db,
        RUN_COLUMNS + " WHERE r.id=%s AND c.visitor_id=%s" + (" FOR UPDATE OF r" if lock else ""),
        (rid, session["visitor_id"]),
    )
    if not row:
        raise missing_run()
    return describe(row)


def event(row):
    return public(
        RunEvent,
        {
            "id": str(row["id"]),
            "runId": str(row["run_id"]),
            "seq": row["seq"],
            "type": row["type"],
            "message": row["message"],
            "taskId": row["task_id"],
            "createdAt": iso(row["created_at"]),
        },
    )


@router.get("/api/runs/{rid}")
async def detail(req: Request, rid: str):
    async with authorized(req) as (db, session):
        return response({"data": await run(db, session, identity(rid))})


@router.get("/api/conversations/{cid}/runs")
async def snapshot(req: Request, cid: str):
    key = identity(cid)
    async with authorized(req) as (db, session):
        cursor = await one(
            db,
            """SELECT p.last_seq FROM app.conversation_event_cursors p
            JOIN app.conversations c ON c.id=p.conversation_id
            WHERE c.id=%s AND c.visitor_id=%s""",
            (key, session["visitor_id"]),
        )
        if not cursor:
            raise missing_run()
        rows = await many(
            db,
            RUN_COLUMNS
            + """ WHERE r.conversation_id=%s
            ORDER BY (r.status IN ('queued','running')) DESC,(r.status='waiting_input') DESC,
            retry_form DESC,r.created_at DESC,r.id DESC LIMIT 20""",
            (key,),
        )
        preview_ids = [
            r["id"]
            for r in rows
            if r["status"] in ("running", "waiting_input")
            or (r["status"] == "queued" and r["interrupt_id"] is not None)
            or r["error_code"] == "RUN_TIMEOUT"
        ]
        previews = (
            await many(
                db,
                """SELECT DISTINCT ON (e.run_id) e.* FROM app.run_events e
            WHERE e.run_id=ANY(%s::uuid[]) AND e.type IN (
              'answer.preview','answer.preview.feedback','answer.preview.no_evidence')
            AND NOT EXISTS (SELECT FROM app.run_events later WHERE later.run_id=e.run_id
              AND later.seq>e.seq AND later.type='run.started')
            ORDER BY e.run_id,e.seq DESC""",
                (preview_ids,),
            )
            if preview_ids
            else []
        )
        return response(
            {
                "eventCursor": cursor["last_seq"],
                "data": list(map(describe, rows)),
                "previews": list(map(event, previews)),
            }
        )


class Cancel(Empty):
    expected: int = Field(alias="expectedFormSequence", default=None, ge=0)


@router.post("/api/runs/{rid}/cancel")
async def cancel(req: Request, rid: str):
    from gard.repositories import dispatch

    authenticate(req)
    model = await body(req, Cancel)
    key = identity(rid)
    async with authorized(req, write=True) as (db, session):
        current = await run(db, session, key, lock=True)
        paused = current["retryableForm"]
        if (
            (model.expected is not None or paused)
            and current["status"] != "cancelled"
            and (not paused or model.expected != current["lastEventSequence"])
        ):
            raise Problem(409, "FORM_RETRY_CONFLICT", "预约状态已变化，请刷新后核对草稿。")
        if paused or current["status"] in ("queued", "running", "waiting_input"):
            try:
                await dispatch.cancel(db, key)
            except ValueError as exc:
                if str(exc) == "ALREADY_SUBMITTED":
                    raise Problem(
                        409, "ALREADY_SUBMITTED", "咨询已提交，取消任务不能撤回已保存的预约。"
                    ) from None
                raise
            current = await run(db, session, key)
        return response({"data": current})


@router.get("/api/conversations/{cid}/clarifications")
async def pending(req: Request, cid: str):
    key = identity(cid)
    async with authorized(req) as (db, session):
        await owned(db, session, key)
        rows = await many(
            db,
            """SELECT t.clarification FROM app.workflow_tasks t JOIN app.workflow_runs r
            ON r.id=t.run_id WHERE r.conversation_id=%s AND r.status IN ('completed','waiting_input','failed')
            AND r.pending_resume IS NULL AND t.status IN ('succeeded','waiting_input')
            AND (t.clarification->>'expiresAt')::timestamptz>now()
            AND t.clarification->>'runId'=r.id::text AND t.clarification->>'taskId'=t.task_id
            AND t.clarification->>'version'=t.choice_version::text
            ORDER BY r.created_at DESC,t.display_order LIMIT 100""",
            (key,),
        )
        return response({"data": [public(Clarification, row["clarification"]) for row in rows]})
