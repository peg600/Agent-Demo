"""Public run snapshots and cancellation. All reads verify visitor ownership."""

from uuid import uuid4

from fastapi import APIRouter, Request
from pydantic import Field

from gard.runtime import Fault
from gard.schemas import WireModel
from gard.schemas.common import Nonnegative, OptionalField, TaskId, Uuid
from gard.schemas.http import (
    ClarificationChoiceRequest,
    ClarificationChoiceResponse,
    ClarificationListResponse,
    FormDraftResponse,
    ResumeForm,
    ResumeRunResponse,
    RunEvent,
    WorkflowRun,
    WorkflowRunResponse,
)

from .common import (
    Empty,
    Problem,
    active_run,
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
    AND r.runtime_tool_calls<24 AND r.runtime_model_calls<16
    AND r.pending_resume IS NULL AND r.error_code IS DISTINCT FROM 'FORM_RECOVERY_PAUSED'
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
    from gard.repositories import choices

    key = identity(cid)
    # Live lot evidence is checked with FOR SHARE on the release heads.
    async with authorized(req, write=True) as (db, session):
        await owned(db, session, key)
        result = await choices.list_choices(db, key)
        return response(public(ClarificationListResponse, {"data": result}))


@router.post("/api/conversations/{cid}/clarifications")
async def choose(req: Request, cid: str):
    from gard.repositories import choices

    authenticate(req)
    key = identity(cid)
    value = await body(req, ClarificationChoiceRequest)
    async with authorized(req, write=True) as (db, session):
        current = await run(db, session, identity(value.run_id), lock=True)
        if current["conversationId"] != str(key):
            raise missing_run()
        await owned(db, session, key, lock=True)
        try:
            rid = await choices.choose(db, key, value.wire())
        except Fault as error:
            if error.code == "RUN_ACTIVE":
                raise active_run() from None
            if error.code == "CLARIFICATION_EXPIRED":
                raise Problem(
                    409, error.code, "该选项已使用、过期或资料已更新，请刷新后重新查询。"
                ) from None
            raise
        return response(public(ClarificationChoiceResponse, {"runId": str(rid)}), 202)


@router.get("/api/runs/{rid}/form")
async def form(req: Request, rid: str):
    from gard.repositories import forms

    async with authorized(req) as (db, session):
        draft = await forms.draft(db, session, identity(rid))
        return response(public(FormDraftResponse, {"data": draft}))


@router.post("/api/runs/{rid}/resume")
async def resume(req: Request, rid: str):
    from gard.repositories import forms

    authenticate(req)
    model = await body(req, ResumeForm)
    async with authorized(req, write=True) as (db, session):
        payload = await forms.resume(db, session, identity(rid), model)
        return response(public(ResumeRunResponse, payload), 200 if payload["duplicate"] else 202)


class RetryForm(WireModel):
    request_id: Uuid
    expected_sequence: Nonnegative


class RetryQuestion(WireModel):
    request_id: Uuid
    task_id: OptionalField[TaskId] = None


@router.post("/api/runs/{rid}/retry-form")
async def retry_form(req: Request, rid: str):
    from gard.repositories import forms

    authenticate(req)
    model = await body(req, RetryForm)
    async with authorized(req, write=True) as (db, session):
        current = await forms.retry_form(
            db, session, identity(rid), model.request_id, model.expected_sequence
        )
        return response(
            public(WorkflowRunResponse, {"data": current}),
            202 if current["status"] == "queued" else 200,
        )


async def schedule_retry(db, session, key, model):
    from gard.repositories import dispatch

    current = await run(db, session, key, lock=True)
    visitor = session["visitor_id"]
    binding = "task:" + model.task_id if model.task_id else model.request_id
    prior = await one(
        db,
        """SELECT request_hash FROM app.idempotency_requests
        WHERE visitor_id=%s AND run_id=%s AND scope='chat.retry' AND request_id=%s""",
        (visitor, key, model.request_id),
    )
    if prior:
        if prior["request_hash"] and prior["request_hash"] != binding:
            raise Problem(409, "QUESTION_RETRY_CONFLICT", "这次重试已用于另一项问题。")
        return current
    if not current["retryableQuestion"] or (
        model.task_id and not any(t["taskId"] == model.task_id for t in current["retryableTasks"])
    ):
        raise Problem(409, "QUESTION_NOT_RETRYABLE", "这项回答当前无法重试。")
    cid = identity(current["conversationId"])
    await owned(db, session, cid, lock=True)
    if (
        await one(
            db,
            """SELECT FROM app.workflow_runs WHERE conversation_id=%s
                     AND status IN ('queued','running')""",
            (cid,),
        )
        is not None
    ):
        raise active_run()
    if current["retryableTasks"]:
        # Re-read under the parent run lock so concurrent requests cannot overdraw the same quota.
        prior_count = await one(
            db,
            """SELECT count(*) AS total FROM app.idempotency_requests
                  WHERE visitor_id=%s AND run_id=%s AND scope='chat.retry'""",
            (visitor, key),
        )
        if prior_count["total"] >= 3:
            raise Problem(409, "QUESTION_RETRY_LIMIT", "这项回答的重试次数已达到上限。")
        if not await dispatch.retry(db, key, model.task_id):
            raise Problem(409, "TASK_RETRY_CONFLICT", "任务状态已变化，请刷新后重试。")
    else:
        # A standalone, read-only form follow-up may have failed before planning any task.
        await db.execute(
            """UPDATE app.workflow_runs SET status='queued',attempts=0,checkpoint_id=%s,
              error_code=NULL,error_message=NULL,updated_at=greatest(updated_at,clock_timestamp()),
              response_deadline_at=clock_timestamp()+interval '15 seconds' WHERE id=%s""",
            (str(uuid4()), key),
        )
    await db.execute(
        """INSERT INTO app.idempotency_requests
          (id,visitor_id,run_id,scope,request_id,request_hash,result,created_at)
          VALUES (%s,%s,%s,'chat.retry',%s,%s,'{}'::jsonb,clock_timestamp())""",
        (uuid4(), visitor, key, model.request_id, binding),
    )
    return await run(db, session, key)


@router.post("/api/runs/{rid}/retry-question")
async def retry_question(req: Request, rid: str):
    authenticate(req)
    value = await body(req, RetryQuestion)
    async with authorized(req, write=True) as (db, session):
        current = await schedule_retry(db, session, identity(rid), value)
        return response(
            public(WorkflowRunResponse, {"data": current}),
            202 if current["status"] in ("queued", "running") else 200,
        )
