"""Owner-scoped HTTP operations and lease-fenced consultation effects.

HTTP helpers join the caller's transaction. A worker opens one transaction per effect:
the checkpointer is not part of that transaction, so every effect must be replayable.
"""

import re
from datetime import UTC
from uuid import uuid4

from psycopg.types.json import Jsonb

from gard.digests import digest
from gard.runtime import Fault
from gard.schemas import (
    ConsultationFields,
    ConsultationPatch,
    FormDraft,
    ResumeForm,
    consultation_permitted,
)

from . import dispatch

MESSAGES = {
    "FORM_INVALID_CONTACT": "请输入有效的手机号或邮箱。",
    "FORM_INVALID_AUCTION": "所选拍场不在目录中，请重新选择。",
    "FORM_CONSENT_REQUIRED": "请先确认同意联系，再提交预约。",
    "FORM_VALIDATION": "请补全预约的必填信息后再确认。",
    "FORM_VERSION_CONFLICT": "草稿已更新，请核对最新版本后重试。",
}
_EMPTY = dict.fromkeys(("name", "contact", "auctionSessionId", "question", "consent"))
_OPEN = ("collecting", "ready")


def _problem(code, message=None, status=409):
    # Keep the worker import independent of the ASGI application and its routers.
    from gard.api.common import Problem

    return Problem(status, code, message or MESSAGES[code])


def _iso(moment):
    return moment.astimezone(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def valid_contact(value):
    return bool(
        re.fullmatch(r"[^\s@]+@[^\s@]+\.[^\s@]+", value)
        or (
            re.fullmatch(r"\+?[0-9][0-9 ()-]{5,25}[0-9]", value)
            and len(re.sub(r"\D", "", value)) >= 7
        )
    )


async def _valid_session(db, key):
    return bool(
        await dispatch._one(
            db,
            """SELECT a.id FROM app.auctions a JOIN app.auction_events e
        ON a.event_id=e.id WHERE a.id=%s AND a.is_demo=e.is_demo FOR SHARE OF a,e""",
            (key,),
        )
    )


def _missing(fields):
    return [key for key in _EMPTY if not fields[key]]


async def _invalid(db, fields, *, submit=False):
    if submit and fields["consent"] is not True:
        return "FORM_CONSENT_REQUIRED"
    if (submit and not fields["contact"]) or (
        fields["contact"] and not valid_contact(fields["contact"])
    ):
        return "FORM_INVALID_CONTACT"
    key = fields["auctionSessionId"]
    if (submit and not key) or (key and not await _valid_session(db, key)):
        return "FORM_INVALID_AUCTION"
    if submit and _missing(fields):
        return "FORM_VALIDATION"
    return None


async def _row(db, rid, *, lock=False):
    return await dispatch._one(
        db,
        "SELECT * FROM app.form_drafts WHERE run_id=%s" + (" FOR UPDATE" if lock else ""),
        (rid,),
    )


async def _view(db, row):
    if not row:
        raise _problem("FORM_NOT_FOUND", "该任务尚未创建表单。", 404)
    receipt = None
    if row["status"] == "submitted":
        submitted = await dispatch._one(
            db,
            "SELECT id,reference,submitted_at FROM app.consultations WHERE draft_id=%s",
            (row["id"],),
        )
        if not submitted or row["confirmed_version"] != row["version"]:
            raise Fault("INVALID_DRAFT")
        receipt = {
            "id": str(submitted["id"]),
            "draftId": str(row["id"]),
            "reference": submitted["reference"],
            "submittedAt": _iso(submitted["submitted_at"]),
            "isDemo": True,
        }
    fields = ConsultationFields.model_validate(row["fields"]).wire()
    return FormDraft.model_validate(
        {
            "id": str(row["id"]),
            "runId": str(row["run_id"]),
            "conversationId": str(row["conversation_id"]),
            "fields": fields,
            "version": row["version"],
            "confirmedVersion": row["confirmed_version"],
            "updatedAt": _iso(row["updated_at"]),
            "status": row["status"],
            "receipt": receipt,
            "missing": _missing(fields),
        }
    ).wire()


async def _owned(db, session, rid, *, lock=False):
    run = await dispatch._one(
        db,
        """SELECT r.*,c.visitor_id FROM app.workflow_runs r
        JOIN app.conversations c ON c.id=r.conversation_id WHERE r.id=%s AND c.visitor_id=%s"""
        + (" FOR UPDATE OF r" if lock else ""),
        (rid, session["visitor_id"]),
    )
    if not run:
        raise _problem("RUN_NOT_FOUND", "未找到该运行。", 404)
    return run


async def draft(db, session, rid):
    parent = await _owned(db, session, rid)
    row = await _row(db, rid)
    if row and row["conversation_id"] != parent["conversation_id"]:
        raise _problem("FORM_NOT_FOUND", "未找到该表单。", 404)
    return await _view(db, row)


async def chat_context(db, session, cid):
    row = await dispatch._one(
        db,
        """SELECT r.id,r.interrupt_id,d.version,d.fields
        FROM app.form_drafts d JOIN app.workflow_runs r ON r.id=d.run_id AND r.conversation_id=d.conversation_id
        JOIN app.conversations c ON c.id=r.conversation_id AND c.visitor_id=%s
        WHERE d.conversation_id=%s AND d.status IN ('collecting','ready') AND r.status='waiting_input'
          AND r.interrupt_id IS NOT NULL AND r.pending_resume IS NULL""",
        (session["visitor_id"], cid),
    )
    if not row:
        return None
    return {
        "runId": str(row["id"]),
        "interruptId": row["interrupt_id"],
        "expectedVersion": row["version"],
        "missing": _missing(ConsultationFields.model_validate(row["fields"]).wire()),
    }


async def _prior(db, run, scope, request_id, signature):
    previous = await dispatch._one(
        db,
        """SELECT request_hash,result FROM app.idempotency_requests
        WHERE visitor_id=%s AND run_id=%s AND scope=%s AND request_id=%s""",
        (run["visitor_id"], run["id"], scope, str(request_id)),
    )
    if previous and signature != previous["request_hash"]:
        if scope == "form.retry":
            raise _problem("FORM_RETRY_CONFLICT", "这次重试已用于另一版预约状态。")
        raise _problem("IDEMPOTENCY_CONFLICT", "请求标识已用于不同内容。")
    return previous["result"] if previous else None


async def _save(db, run, scope, request_id, signature, result):
    await db.execute(
        """INSERT INTO app.idempotency_requests
        (id,visitor_id,run_id,scope,request_id,request_hash,result,created_at)
        VALUES (%s,%s,%s,%s,%s,%s,%s,clock_timestamp())""",
        (uuid4(), run["visitor_id"], run["id"], scope, str(request_id), signature, Jsonb(result)),
    )


async def _schedule(db, run, request, *, retry=False, deadline=None):
    rid = run["id"]
    conversation = await dispatch._one(
        db,
        "SELECT next_sequence FROM app.conversations WHERE id=%s FOR UPDATE",
        (run["conversation_id"],),
    )
    if await dispatch._one(
        db,
        """SELECT 1 FROM app.workflow_runs WHERE conversation_id=%s
        AND status IN ('queued','running') AND id<>%s""",
        (run["conversation_id"], rid),
    ):
        raise _problem("RUN_ACTIVE", "当前会话还有任务正在处理，请稍后继续表单。")
    row = await _row(db, rid, lock=True)
    if not row or row["conversation_id"] != run["conversation_id"]:
        raise _problem("FORM_NOT_FOUND", "该任务尚未创建表单。", 404)
    if not retry:
        if (
            run["status"] != "waiting_input"
            or run["interrupt_id"] != request.interrupt_id
            or run["pending_resume"] is not None
        ):
            raise _problem("FORM_INTERRUPT_CONFLICT", "流程已发生变化，请重新读取最新表单。")
        if row["version"] != request.expected_version:
            raise _problem("FORM_VERSION_CONFLICT")
        if row["status"] not in _OPEN:
            raise _problem("FORM_CLOSED", "表单已结束。")
        if run["resume_count"] >= 50:
            raise _problem("FORM_RESUME_LIMIT", "续填次数已达到上限，请取消后重新创建。")
        submit = request.action == "confirm"
        fields = ConsultationFields.model_validate(
            row["fields"] | (request.fields.wire() if request.fields else {})
        ).wire()
        if error := await _invalid(db, fields, submit=submit):
            raise _problem(error, status=422)
        if submit and row["status"] != "ready":
            raise _problem("FORM_VALIDATION", status=422)
    elif row["status"] == "cancelled":
        raise _problem("FORM_CLOSED", "表单已结束。")
    parent = await dispatch._one(
        db,
        """UPDATE app.workflow_runs SET status=%s,pending_resume=%s,
        attempts=0,resume_count=resume_count+%s,error_code=NULL,error_message=NULL,
        updated_at=GREATEST(updated_at,clock_timestamp()),
        response_deadline_at=coalesce(%s::timestamptz,clock_timestamp()+interval '15 seconds')
        WHERE id=%s AND execution_mode='standard' RETURNING response_deadline_at""",
        # Before the first pause there is no resume command. Dispatch only moves
        # a queued parent to running for an actual pending resume.
        (
            "queued" if request else "running",
            Jsonb(request.wire()) if request else None,
            0 if retry else 1,
            deadline,
            rid,
        ),
    )
    if not parent:
        raise _problem("FORM_CLOSED", "该流程不能恢复表单。")
    changed = await db.execute(
        """UPDATE app.workflow_tasks SET status='queued',attempts=0,
        result=NULL,published=false,lease_token=NULL,lease_until=NULL,response_deadline_at=%s
        WHERE run_id=%s AND plan->>'type'='consultation' AND status=%s""",
        (parent["response_deadline_at"], rid, "failed" if retry else "waiting_input"),
    )
    if changed.rowcount != 1:
        raise _problem("TASK_RETRY_CONFLICT", "任务状态已变化，请刷新后重试。")
    return conversation["next_sequence"]


async def resume(db, session, rid, value):
    from gard.api.runs import run as snapshot

    request = ResumeForm.model_validate(value)
    run = await _owned(db, session, rid, lock=True)
    signature = digest(request.wire(), canonical=True)
    if (prior := await _prior(db, run, "form.resume", request.request_id, signature)) is not None:
        return {"data": prior, "duplicate": True}
    seq = await _schedule(db, run, request)
    if seq >= 2147483647:
        raise _problem("CONVERSATION_FULL", "会话已达到消息数量上限。")
    if await dispatch._one(
        db,
        """SELECT 1 FROM app.messages WHERE conversation_id=%s AND client_message_id=%s""",
        (run["conversation_id"], request.request_id),
    ):
        raise _problem("IDEMPOTENCY_CONFLICT", "请求标识已用于另一条消息。")
    content = (
        f"确认提交参拍咨询预约（草稿版本{request.expected_version}）。"
        if request.action == "confirm"
        else request.text or "已补充参拍咨询表单字段。"
    )
    await db.execute(
        """INSERT INTO app.messages
        (id,conversation_id,client_message_id,role,content,sequence,created_at,run_id,output_key)
        VALUES (%s,%s,%s,'user',%s,%s,clock_timestamp(),%s,'resume')""",
        (uuid4(), run["conversation_id"], request.request_id, content, seq, rid),
    )
    await db.execute(
        """UPDATE app.conversations SET next_sequence=next_sequence+1,message_count=message_count+1,
        updated_at=GREATEST(updated_at,clock_timestamp()) WHERE id=%s""",
        (run["conversation_id"],),
    )
    status = await snapshot(db, session, rid)
    await _save(db, run, "form.resume", request.request_id, signature, status)
    return {"data": status, "duplicate": False}


async def queue_chat_resume(db, session, cid, request_id, route, *, deadline=None):
    if route["kind"] != "resume" or "consent" in route["fields"]:
        raise _problem("FORM_RESUME_MISMATCH", "联系同意必须由用户明确选择。")
    run = await _owned(db, session, route["runId"], lock=True)
    if str(run["conversation_id"]) != str(cid):
        raise _problem("RUN_NOT_FOUND", "未找到该运行。", 404)
    request = ResumeForm.model_validate(
        {
            "action": "update",
            "requestId": str(request_id),
            "interruptId": route["interruptId"],
            "expectedVersion": route["expectedVersion"],
            "fields": route["fields"],
        }
    )
    await _schedule(db, run, request, deadline=deadline)


async def retry_form(db, session, rid, request_id, expected_sequence):
    from gard.api.runs import run as snapshot

    run = await _owned(db, session, rid, lock=True)
    signature = str(expected_sequence)
    if await _prior(db, run, "form.retry", request_id, signature) is None:
        if (
            run["status"] != "failed"
            or run["error_code"] != "FORM_RECOVERY_PAUSED"
            or run["next_event_sequence"] - 1 != expected_sequence
        ):
            raise _problem("FORM_RETRY_CONFLICT", "预约状态已变化，请刷新后核对草稿。")
        request = (
            ResumeForm.model_validate(run["pending_resume"]) if run["pending_resume"] else None
        )
        await _schedule(db, run, request, retry=True)
        await _save(db, run, "form.retry", request_id, signature, {})
    return await snapshot(db, session, rid)


class FormStore:
    """The worker never accepts a draft ID from the model, chat text, or browser."""

    def __init__(self, pool, claim):
        self.pool = pool
        self.claim = claim

    async def _lease(self, db):
        lease = await dispatch._fenced(db, self.claim)
        if not lease or not lease[1]:
            raise Fault("RUN_LEASE_LOST")
        run, task = lease
        if (
            run["execution_mode"] != "standard"
            or run["status"] != "running"
            or str(run["conversation_id"]) != str(self.claim["conversationId"])
            or task["plan"] != self.claim["task"]
            or task["plan"]["type"] != "consultation"
            or task["plan"].get("schemaVersion") != 2
            or not consultation_permitted(run["input"], task["plan"])
            or str(task["checkpoint_id"]) != str(self.claim["checkpointId"])
            or run["pending_resume"] != self.claim.get("resume")
            or self.claim["input"] != run["input"]
        ):
            raise Fault("INVALID_RESUME")
        visitor = await dispatch._one(
            db,
            "SELECT visitor_id FROM app.conversations WHERE id=%s FOR UPDATE",
            (run["conversation_id"],),
        )
        return {**run, **visitor}

    async def read(self):
        async with self.pool.connection() as db, db.transaction():
            run = await self._lease(db)
            row = await _row(db, run["id"])
            return await _view(db, row) if row else None

    async def ensure(self, candidate):
        async with self.pool.connection() as db, db.transaction():
            run = await self._lease(db)
            row = await _row(db, run["id"], lock=True)
            if not row:
                if run["pending_resume"]:
                    raise Fault("INVALID_RESUME")
                if await dispatch._one(
                    db,
                    """SELECT 1 FROM app.form_drafts WHERE
                    conversation_id=%s AND status IN ('collecting','ready')""",
                    (run["conversation_id"],),
                ):
                    raise Fault("FORM_ALREADY_OPEN")
                fields = (
                    _EMPTY | ConsultationPatch.model_validate(candidate).wire() | {"consent": None}
                )
                if fields["contact"] and not valid_contact(fields["contact"]):
                    fields["contact"] = None
                key = fields["auctionSessionId"]
                if key and not await _valid_session(db, key):
                    fields["auctionSessionId"] = None
                row = await dispatch._one(
                    db,
                    """INSERT INTO app.form_drafts
                    (id,run_id,conversation_id,fields,status,updated_at)
                    VALUES (%s,%s,%s,%s,'collecting',clock_timestamp()) RETURNING *""",
                    (uuid4(), run["id"], run["conversation_id"], Jsonb(fields)),
                )
            return await _view(db, row)

    async def apply(self, request, patch):
        """Replay the first committed effect if the worker died before the next checkpoint."""
        async with self.pool.connection() as db, db.transaction():
            run = await self._lease(db)
            if (
                run["pending_resume"] != request.wire()
                or run["interrupt_id"] != request.interrupt_id
            ):
                raise Fault("FORM_RESUME_MISMATCH")
            row = await _row(db, run["id"], lock=True)
            if not row or row["conversation_id"] != run["conversation_id"]:
                raise Fault("INVALID_DRAFT")
            submit = request.action == "confirm"
            scope = "form.submit" if submit else "form.update"
            signature = digest(request.wire(), canonical=True)
            old = await _prior(db, run, scope, request.request_id, signature)
            if old is not None:
                if old["draftId"] != str(row["id"]) or old["version"] != row["version"]:
                    raise Fault("FORM_VERSION_CONFLICT")
                return await _view(db, row), None
            if row["version"] != request.expected_version or row["status"] not in _OPEN:
                raise Fault("FORM_VERSION_CONFLICT")
            fields = ConsultationFields.model_validate(row["fields"]).wire()
            if submit:
                if request.confirmed is not True or patch:
                    raise Fault("FORM_RESUME_MISMATCH")
            else:
                patch = ConsultationPatch.model_validate(patch).wire()
                explicit = request.fields.wire() if request.fields else {}
                if ("consent" in patch and "consent" not in explicit) or any(
                    k not in patch or patch[k] != value for k, value in explicit.items()
                ):
                    raise Fault("FORM_RESUME_MISMATCH")
                fields = fields | patch
            error = await _invalid(db, fields, submit=submit)
            if error:
                return await _view(db, row), error
            if submit:
                if row["status"] != "ready":
                    raise Fault("FORM_VALIDATION")
                key = uuid4()
                await db.execute(
                    """INSERT INTO app.consultations (id,draft_id,reference,fields,submitted_at)
                    VALUES (%s,%s,%s,%s,clock_timestamp())""",
                    (key, row["id"], "DEMO-" + str(key), Jsonb(fields)),
                )
                row = await dispatch._one(
                    db,
                    """UPDATE app.form_drafts SET status='submitted',
                    confirmed_version=version,updated_at=clock_timestamp() WHERE id=%s RETURNING *""",
                    (row["id"],),
                )
            else:
                row = await dispatch._one(
                    db,
                    """UPDATE app.form_drafts SET fields=%s,version=version+%s,
                    confirmed_version=NULL,status=%s,updated_at=clock_timestamp() WHERE id=%s RETURNING *""",
                    (
                        Jsonb(fields),
                        int(fields != row["fields"]),
                        "collecting" if _missing(fields) else "ready",
                        row["id"],
                    ),
                )
            await _save(
                db,
                run,
                scope,
                request.request_id,
                signature,
                {"draftId": str(row["id"]), "version": row["version"]},
            )
            return await _view(db, row), None
