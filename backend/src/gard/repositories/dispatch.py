"""Fenced PostgreSQL scheduler. A run row serializes its leases, budgets and deliveries.

Connections use dict_row and autocommit. Public helpers with a db argument assume the
caller owns the transaction. No lock or connection survives a model/tool invocation.
"""

import re
from contextlib import asynccontextmanager
from datetime import datetime, timedelta
from uuid import uuid4

from psycopg.types.json import Jsonb
from psycopg_pool import AsyncConnectionPool

from gard.agents.synthesis import eligibility_task, render_synthesis
from gard.digests import chunk_hash
from gard.privacy import model_history
from gard.runtime import Fault
from gard.schemas import (
    DependencyRequest,
    PublicAnswer,
    ResumeForm,
    condition_met,
    consultation_permitted,
    matches_policy_scopes,
    validate_answer,
    validate_plan,
)

from . import choices


async def permit_v2(db):
    """Use the same session handoff key as the Node implementation."""
    return (
        await _one(
            db,
            """SELECT pg_try_advisory_xact_lock_shared(
        hashtextextended('gard:workflow:protocol:v2',0)) AS allowed""",
        )
    )["allowed"]


@asynccontextmanager
async def legacy_window(db):
    """Use a dedicated connection and keep it open until the legacy worker has drained."""
    acquired = await _one(
        db,
        """SELECT pg_try_advisory_lock(
        hashtextextended('gard:workflow:protocol:v2',0)) AS ok""",
    )
    if not acquired["ok"]:
        raise Fault("DISPATCH_ACTIVE")
    try:
        if await _one(
            db,
            """SELECT 1 FROM app.workflow_runs r
            WHERE (r.status IN ('running','queued') AND NOT EXISTS (
                SELECT 1 FROM app.workflow_tasks t WHERE t.run_id=r.id))
            OR EXISTS (SELECT 1 FROM app.workflow_tasks t WHERE t.run_id=r.id
               AND t.plan ? 'schemaVersion' AND (r.status IN ('queued','running','waiting_input')
               OR (r.status='failed' AND t.status='failed')
               OR (r.status='completed' AND (t.clarification->>'expiresAt')::timestamptz>clock_timestamp())))
            LIMIT 1""",
        ):
            raise Fault("DISPATCH_ACTIVE")
        yield
    finally:
        await db.execute(
            """SELECT pg_advisory_unlock(hashtextextended('gard:workflow:protocol:v2',0))"""
        )


READ_TASKS = {"auction", "knowledge", "synthesis"}
TERMINAL = {"succeeded", "failed", "blocked", "skipped"}
ACTIVE = ("queued", "running", "waiting_input")
TIMEOUT = "这次未能及时回答，请重试。"
UPDATED = "相关资料已更新，请重新查询。"
FORM_PAUSED = "预约处理暂时中断，草稿已保留，可以重试原操作或取消草稿。"


async def _one(db, query, args=()):
    return await (await db.execute(query, args)).fetchone()


async def _all(db, query, args=()):
    return await (await db.execute(query, args)).fetchall()


async def event(db, run_id, kind, message=None, task_id=None):
    """The 0014 BEFORE INSERT trigger allocates the independent conversation cursor."""
    await db.execute(
        """WITH next AS (
           UPDATE app.workflow_runs SET next_event_sequence=next_event_sequence+1,
             updated_at=GREATEST(updated_at,clock_timestamp()) WHERE id=%s
           RETURNING id, next_event_sequence-1 AS seq, updated_at)
           INSERT INTO app.run_events(id,run_id,seq,type,message,task_id,created_at)
           SELECT %s,id,seq,%s,%s,%s,updated_at FROM next""",
        (run_id, uuid4(), kind, message, task_id),
    )


async def _rows(db, run_id):
    return await _all(
        db, "SELECT * FROM app.workflow_tasks WHERE run_id=%s ORDER BY display_order", (run_id,)
    )


async def current_evidence(db, result, question=None):
    """Recheck release heads inside the transaction that publishes a preview or message."""
    data = result.get("data", {})
    lots = list(data.get("lots", []))
    if data.get("seedLot"):
        lots.append(data["seedLot"])
    sources = result["sources"]
    if not sources and not lots:
        return True
    refs = await _all(
        db,
        """SELECT v.kind,v.ref,v.metadata->'locations' AS locations FROM app.release_heads h
        JOIN app.release_versions v ON h.current_id=v.id AND h.source_key=v.source_key
        WHERE v.status='published' AND v.approved_at IS NOT NULL
        AND v.effective_at<=clock_timestamp() AND v.expires_at>clock_timestamp()
        AND ((v.kind='document' AND v.ref->>'documentId'=ANY(%s::text[]))
            OR (v.kind='lot' AND h.source_key=ANY(%s::text[])))
        ORDER BY h.source_key FOR SHARE OF h,v""",
        ([s["documentId"] for s in sources], ["lot:" + lot["lotId"] for lot in lots]),
    )
    active = {(r["ref"]["lotId"], r["ref"]["recordVersion"]) for r in refs if r["kind"] == "lot"}
    if not all((lot["lotId"], lot["recordVersion"]) in active for lot in lots):
        return False
    # A document can be republished under the same display title and version.
    # Check the actual cited block, including for a previously generated FAQ.
    documents = {}
    for row in refs:
        ref = row["ref"]
        if row["kind"] != "document":
            continue
        locations = row["locations"]
        if ref.get("approved") is not True or not locations or ref["documentId"] in documents:
            return False
        if question and data.get("kind") == "policy" and not data.get("coverage"):
            from gard.agents.policy import general_applies

            if not general_applies(ref.get("scope"), question):
                return False
        hashes = {loc["chunkId"]: loc["hash"] for loc in locations}
        if len(hashes) != len(locations):
            return False
        documents[ref["documentId"]] = (ref, hashes)
    for source in sources:
        doc = documents.get(source["documentId"])
        if not doc:
            return False
        ref, hashes = doc
        if any(source[key] != ref[key] for key in ("title", "version", "url")):
            return False
        if hashes.get(source["id"]) != chunk_hash(source["excerpt"]):
            return False
    return True


def descendants(rows, initial, accept):
    selected = set(initial)
    for _ in rows:
        extra = {
            t["task_id"]
            for t in rows
            if accept(t) and selected.intersection(t["plan"]["dependsOn"])
        }
        if extra <= selected:
            break
        selected.update(extra)
    return selected


async def _scrub(db, rows):
    # Do not rewrite persisted, already delivered evidence when assembling a new response.
    stale = []
    for row in rows:
        if (
            row["status"] in ("succeeded", "waiting_input")
            and row["result"]
            and not await current_evidence(db, row["result"], row["plan"]["question"])
        ):
            stale.append(row["task_id"])
    affected = descendants(rows, stale, lambda t: t["plan"]["type"] != "consultation")
    for row in rows:
        if row["task_id"] in affected and row["result"]:
            row["result"] = {"answer": UPDATED, "sources": [], "feedback": "feedback"}


async def _save(db, run, result, key="final"):
    # Partial answers and targeted retries share a stable assistant message.
    values = (result["answer"], Jsonb(result["sources"]))
    if await _one(
        db,
        """UPDATE app.messages SET content=%s,sources=%s
              WHERE run_id=%s AND role='assistant' AND output_key=%s RETURNING id""",
        (*values, run["id"], key),
    ):
        return
    await db.execute(
        """WITH slot AS (
         UPDATE app.conversations SET next_sequence=next_sequence+1,message_count=message_count+1,
           updated_at=GREATEST(updated_at,clock_timestamp()) WHERE id=%s
         RETURNING id,next_sequence-1 AS seq,updated_at)
         INSERT INTO app.messages(id,conversation_id,sequence,role,content,sources,created_at,run_id,output_key)
         SELECT %s,id,seq,'assistant',%s,%s,updated_at,%s,%s FROM slot""",
        (run["conversation_id"], uuid4(), *values, run["id"], key),
    )


def _public(row):
    return (
        row["plan"].get("visibility") != "internal"
        and (row["status"] != "skipped" or "answer" in (row["result"] or {}))
        and not (row["plan"].get("runWhen") and row["status"] == "blocked")
    )


def _count(rows):
    return sum(
        _public(t) and (not t["plan"].get("runWhen") or t["status"] != "queued") for t in rows
    )


# Only complete citation tokens are numbered. Preserve catalogue numbers, dates,
# headings, bracketed ranges and out-of-range text in the original quotation.
_CITATION = re.compile(
    r"\[([1-9][0-9]?(?:[、,][1-9][0-9]?)*)\](?=$|[。！？；，,!?;.]|\s+\[)", re.MULTILINE
)


def _numbered(answer, local):
    def replace(match):
        parts = re.split("([、,])", match[1])
        for index in range(0, len(parts), 2):
            number = int(parts[index])
            if number > len(local):
                return match[0]
            parts[index] = str(local[number - 1])
        return "[" + "".join(parts) + "]"

    return _CITATION.sub(replace, answer) if local else answer


def _aggregate(rows, total):
    parts, feedback, sources, positions = [], [], {}, {}
    for i, row in enumerate(rows, 1):
        reply = row["result"]
        if not reply:
            text = {
                "blocked": "这项问题所依赖的任务未能完成。",
                "failed": "这项问题暂时无法回答。",
            }.get(row["status"], "正在重试这项问题。")
            reply = {"answer": text, "sources": [], "feedback": "feedback"}
        heading = "" if total == 1 else f"{i}. {row['plan']['question']}\n"
        # A retry can introduce evidence at an earlier reserved position. Rebuild
        # from the stored task-local text each time, never from the last preview.
        local = []
        incoming = reply["sources"]
        if any(s["id"] in sources and sources[s["id"]] != s for s in incoming):
            body, flag = UPDATED, "feedback"
        elif len(sources.keys() | {s["id"] for s in incoming}) > 50:
            body, flag = "来源过多，请缩小问题范围后再核对。", "feedback"
        else:
            for source in incoming:
                key = source["id"]
                sources[key] = source
                local.append(positions.setdefault(key, len(positions) + 1))
            body, flag = _numbered(reply["answer"], local), reply.get("feedback")
        parts.append((heading + body).encode("utf-16-le"))
        feedback.append(flag)
    # The wire budget is measured in JavaScript code units, including separators.
    remaining = 20_000 - 2 * (len(parts) - 1)
    order = sorted(range(len(parts)), key=lambda i: len(parts[i]))
    output = [""] * len(parts)
    for n, i in enumerate(order):
        allowed = remaining // (len(parts) - n)
        encoded = parts[i]
        if len(encoded) > allowed * 2:
            output[i] = encoded[: (allowed - 1) * 2].decode("utf-16-le", "ignore") + "…"
        else:
            output[i] = encoded.decode("utf-16-le")
        remaining -= len(output[i].encode("utf-16-le")) // 2
    answer = {"answer": "\n\n".join(output), "sources": list(sources.values())}
    if feedback and all(feedback):
        answer["feedback"] = "no_evidence" if set(feedback) == {"no_evidence"} else "feedback"
    return answer


async def _published(db, run_id, rows):
    previous = await _all(
        db,
        """SELECT task_id FROM app.run_events WHERE run_id=%s
      AND type IN ('answer.preview','answer.preview.feedback','answer.preview.no_evidence')
      AND task_id IS NOT NULL GROUP BY task_id ORDER BY min(seq)""",
        (run_id,),
    )
    public = {row["task_id"]: row for row in rows if _public(row)}
    return [public[p["task_id"]] for p in previous if p["task_id"] in public]


async def _preview(db, run_id, visible, total, task_id):
    answer = _aggregate(visible, total)
    feedback = answer.get("feedback")
    await event(
        db,
        run_id,
        "answer.preview" + ("." + feedback if feedback else ""),
        answer["answer"],
        task_id,
    )


async def _publish(db, run_id, rows, retry=False):
    waiting = {t["task_id"] for t in rows if t["status"] == "waiting_input"}
    hidden = {
        t["task_id"]
        for t in rows
        if t["task_id"] in waiting
        and t["clarification"]
        and t["plan"].get("visibility") == "internal"
    }
    if waiting:
        paused = descendants(rows, waiting, lambda t: t["status"] == "queued")
        await db.execute(
            """UPDATE app.workflow_tasks SET response_deadline_at=NULL
            WHERE run_id=%s AND task_id=ANY(%s::text[]) AND status='queued'
            AND response_deadline_at IS NOT NULL""",
            (run_id, list(paused)),
        )
    await _scrub(db, rows)
    total = _count(rows)
    projected = []
    for t in rows:
        if t["status"] == "queued" and _public(t) and hidden.intersection(t["plan"]["dependsOn"]):
            t = {
                **t,
                "status": "waiting_input",
                "result": {
                    "answer": "请在下方选择要核对的对象。",
                    "sources": [],
                    "feedback": "feedback",
                },
            }
        projected.append(t)
    visible = await _published(db, run_id, projected)
    if retry and visible:
        await _preview(db, run_id, visible, total, None)
    for row in projected:
        display = row["status"] in TERMINAL or row["status"] == "waiting_input" and row["result"]
        if not _public(row) or row["published"] or not display:
            continue
        if row not in visible:
            visible.append(row)
        await _preview(db, run_id, visible, total, row["task_id"])
        await db.execute(
            "UPDATE app.workflow_tasks SET published=true WHERE run_id=%s AND task_id=%s",
            (run_id, row["task_id"]),
        )
    return visible


async def _finish(db, run, answer=None, code=None, message=None):
    run_id = run["id"]
    if answer:
        await _save(db, run, answer)
        await event(db, run_id, "answer." + answer.get("feedback", "delta"), answer["answer"])
        for source in answer["sources"]:
            await event(db, run_id, "source", source["title"])
    await db.execute(
        """UPDATE app.workflow_runs SET status=%s,error_code=%s,error_message=%s,
        pending_resume=CASE WHEN %s THEN pending_resume END,
        interrupt_id=CASE WHEN %s THEN interrupt_id END,lease_token=NULL,lease_until=NULL WHERE id=%s""",
        (
            "failed" if code else "completed",
            code,
            message,
            code == "FORM_RECOVERY_PAUSED",
            code == "FORM_RECOVERY_PAUSED",
            run_id,
        ),
    )
    await event(db, run_id, "run.failed" if code else "run.completed", message or "回答已保存。")


async def _settle(db, run, *, timeout=False, retry=False):
    run_id = run["id"]
    rows = await _rows(db, run_id)
    if not rows:
        return
    by_id = {t["task_id"]: t for t in rows}
    failed = descendants(
        rows,
        [t["task_id"] for t in rows if t["status"] == "failed"],
        lambda t: t["status"] in ("queued", "blocked"),
    )
    for row in rows:
        if row["status"] != "queued":
            continue
        when = row["plan"].get("runWhen")
        if row["task_id"] in failed:
            row["status"] = "blocked"
        elif (
            when
            and all(by_id[key]["status"] == "succeeded" for key in row["plan"]["dependsOn"])
            and not condition_met(row["plan"], by_id[when["task"]]["result"])
        ):
            row["status"] = "skipped"
        else:
            continue
        await db.execute(
            "UPDATE app.workflow_tasks SET status=%s,response_deadline_at=NULL WHERE run_id=%s AND task_id=%s",
            (row["status"], run_id, row["task_id"]),
        )
    visible = await _publish(db, run_id, rows, retry)
    form = next(
        (r for r in rows if r["plan"]["type"] == "consultation" and r["status"] == "failed"),
        None,
    )
    recoverable = form and await _one(
        db,
        """SELECT 1 FROM app.form_drafts
        WHERE run_id=%s AND status IN ('collecting','ready')""",
        (run_id,),
    )
    if not all(r["status"] in TERMINAL for r in rows):
        questions = {
            r["task_id"] for r in rows if r["status"] == "waiting_input" and r["clarification"]
        }
        if not questions:
            return
        paused = descendants(rows, questions, lambda t: t["status"] == "queued")
        if not all(r["status"] in TERMINAL or r["task_id"] in paused for r in rows):
            return
        if not visible:
            raise Fault("INVALID_PLAN")
        # Recovery still owns the accepted form request even when another
        # query has paused for a choice. Never clear that pending request.
        if recoverable:
            await _finish(
                db, run, _aggregate(visible, _count(rows)), "FORM_RECOVERY_PAUSED", FORM_PAUSED
            )
            return
        await _save(db, run, _aggregate(visible, _count(rows)))
        await db.execute(
            """UPDATE app.workflow_runs SET status='waiting_input',
            interrupt_id=NULL,pending_resume=NULL,response_deadline_at=NULL,lease_token=NULL,lease_until=NULL
            WHERE id=%s""",
            (run_id,),
        )
        await event(db, run_id, "run.waiting_input", "请在对应问题下选择查询对象。")
        return
    code, message = None, None
    if failed:
        code, message = (
            ("RUN_TIMEOUT", "部分任务未能及时完成。")
            if timeout
            else ("TASK_FAILED", "部分任务未能完成。")
        )
        if form and (form["result"] or {}).get("errorCode") == "FORM_ALREADY_OPEN":
            code, message = "FORM_ALREADY_OPEN", form["result"]["answer"]
        elif recoverable:
            code, message = "FORM_RECOVERY_PAUSED", FORM_PAUSED
        elif not timeout and await _one(
            db,
            "SELECT 1 FROM app.messages WHERE id=%s AND chat_follow_up IS NOT NULL",
            (run["user_message_id"],),
        ):
            code = "CHAT_QUESTION_FAILED"
    await _finish(db, run, _aggregate(visible, _count(rows)), code, message)


async def restart(db, run, affected, *, selection=None):
    """Reset only the selected subgraph, fencing every lease it previously held."""
    if selection:
        await db.execute(
            "UPDATE app.workflow_tasks SET plan=%s WHERE run_id=%s AND task_id=%s",
            (Jsonb(selection["plan"]), run["id"], selection["task_id"]),
        )
    deadline = (await _one(db, "SELECT clock_timestamp()+interval '15 seconds' AS deadline"))[
        "deadline"
    ]
    await db.execute(
        """UPDATE app.workflow_tasks SET status='queued',attempts=0,lease_token=NULL,lease_until=NULL,
        result=NULL,published=false,response_deadline_at=%s,clarification=NULL
        WHERE run_id=%s AND task_id=ANY(%s::text[]) AND status NOT IN ('cancelled','skipped')""",
        (deadline, run["id"], list(affected)),
    )
    waiting = run["status"] == "waiting_input" and run["interrupt_id"] is not None
    await db.execute(
        """UPDATE app.workflow_runs SET status=%s,error_code=NULL,error_message=NULL,
        response_deadline_at=%s WHERE id=%s""",
        ("waiting_input" if waiting else "running", None if waiting else deadline, run["id"]),
    )
    await event(
        db,
        run["id"],
        "run.started",
        "已收到选择，正在继续原查询。" if selection else "正在重试未完成的任务。",
    )
    await _settle(db, run, retry=True)


async def retry(db, run_id, task_id=None):
    """API deduplicates request IDs and checks the visitor and active conversation."""
    run = await _one(
        db,
        """SELECT * FROM app.workflow_runs WHERE id=%s
        AND status IN ('failed','waiting_input') AND task_tool_calls<8
        AND pending_resume IS NULL AND error_code IS DISTINCT FROM 'FORM_RECOVERY_PAUSED'
        FOR UPDATE""",
        (run_id,),
    )
    if not run or not await permit_v2(db):
        return False
    items = await _rows(db, run_id)
    roots = [
        r["task_id"]
        for r in items
        if r["status"] == "failed"
        and r["plan"]["type"] != "consultation"
        and (task_id is None or task_id == r["task_id"])
    ]
    if not roots:
        return False
    await restart(db, run, descendants(items, roots, lambda t: t["status"] == "blocked"))
    return True


async def cancel(db, run_id):
    """Caller verifies visitor ownership before passing its transaction."""
    run = await _one(db, "SELECT * FROM app.workflow_runs WHERE id=%s FOR UPDATE", (run_id,))
    if not run or (run["status"] not in ACTIVE and run["error_code"] != "FORM_RECOVERY_PAUSED"):
        return False
    if await _one(
        db,
        "SELECT 1 FROM app.consultations c JOIN app.form_drafts d ON d.id=c.draft_id WHERE d.run_id=%s",
        (run_id,),
    ):
        raise ValueError("ALREADY_SUBMITTED")
    await db.execute(
        """UPDATE app.workflow_runs SET status='cancelled',error_code=NULL,error_message=NULL,
              pending_resume=NULL,lease_token=NULL,lease_until=NULL WHERE id=%s""",
        (run_id,),
    )
    await db.execute(
        """UPDATE app.form_drafts SET status='cancelled',updated_at=clock_timestamp()
              WHERE run_id=%s AND status IN ('collecting','ready')""",
        (run_id,),
    )
    await db.execute(
        """UPDATE app.workflow_tasks SET status='cancelled',lease_token=NULL,lease_until=NULL
              WHERE run_id=%s AND status IN ('queued','running','waiting_input')""",
        (run_id,),
    )
    rows = await _rows(db, run_id)
    await _scrub(db, rows)
    visible = await _published(db, run_id, [row for row in rows if row["status"] == "succeeded"])
    if visible:
        await _save(db, run, _aggregate(visible, _count(rows)))
    await event(db, run_id, "run.cancelled", "任务已取消。")
    return True


async def _fenced(db, claim):
    run = await _one(
        db,
        """SELECT * FROM app.workflow_runs
        WHERE id=%s AND status IN ('queued','running','waiting_input') FOR UPDATE""",
        (claim["runId"],),
    )
    if not run:
        return None
    # Obtain wall time *after* acquiring the parent lock. A transaction can wait
    # until after token expiration, so transaction_timestamp() is unsafe here.
    if "task" in claim:
        row = await _one(
            db,
            """SELECT * FROM app.workflow_tasks WHERE run_id=%s AND task_id=%s
          AND status='running' AND lease_token=%s AND lease_until>clock_timestamp()
          AND (response_deadline_at IS NULL OR response_deadline_at>clock_timestamp()
            OR (plan->>'type'='consultation' AND %s)) FOR UPDATE""",
            (
                run["id"],
                claim["task"]["taskId"],
                claim["leaseToken"],
                run["pending_resume"] is not None,
            ),
        )
        return (run, row) if row else None
    now = (await _one(db, "SELECT clock_timestamp() AS now"))["now"]
    if (
        run["status"] == "running"
        and str(run["lease_token"]) == claim["leaseToken"]
        and run["lease_until"]
        and run["lease_until"] > now
        and (not run["response_deadline_at"] or run["response_deadline_at"] > now)
    ):
        return run, None
    return None


def _claim(run, row, token, attempts):
    return {
        "runId": str(run["id"]),
        "conversationId": str(run["conversation_id"]),
        "executionMode": run["execution_mode"],
        "input": run["input"],
        "history": run["history"],
        "graphVersion": run["graph_version"],
        "checkpointId": str(row["checkpoint_id"] or run["id"]),
        "leaseToken": str(token),
        "attempt": attempts,
        "responseDeadlineAt": row["response_deadline_at"],
        "resume": None,
    }


def _dependencies(plan, done):
    result = []
    for key in plan["dependsOn"]:
        row = done[key]
        value = validate_answer(
            row["result"],
            task_id=key,
            allow_legacy=not row["plan"].get("schemaVersion")
            or row["plan"]["type"] not in {"auction", "knowledge"},
        )
        result.append({**value, "taskId": key, "question": row["plan"]["question"]})
    return result


class Dispatch:
    def __init__(self, pool: AsyncConnectionPool, lease_seconds=20):
        if not 0 < lease_seconds <= 300:
            raise ValueError("Invalid lease duration")
        self.pool = pool
        self.lease_seconds = lease_seconds

    async def claim_run(self):
        async with self.pool.connection() as db, db.transaction():
            if not await permit_v2(db):
                return None
            for _ in range(10):
                run = await _one(
                    db,
                    """SELECT r.*,clock_timestamp() AS at_time FROM app.workflow_runs r
                    WHERE (status='queued' OR (status='running' AND lease_until<=clock_timestamp()))
                      AND NOT EXISTS (SELECT FROM app.workflow_tasks t WHERE t.run_id=r.id)
                    ORDER BY r.created_at,r.id FOR UPDATE SKIP LOCKED LIMIT 1""",
                )
                if not run:
                    return None
                if run["response_deadline_at"] and run["response_deadline_at"] <= run["at_time"]:
                    await _finish(db, run, code="RUN_TIMEOUT", message=TIMEOUT)
                    continue
                if run["attempts"] >= 3 or run["graph_version"] != "agent-v2":
                    code = (
                        "RECOVERY_EXHAUSTED"
                        if run["attempts"] >= 3
                        else "GRAPH_VERSION_UNSUPPORTED"
                    )
                    await _finish(db, run, code=code, message="任务无法继续恢复，请重新发送问题。")
                    continue
                token = uuid4()
                await db.execute(
                    """UPDATE app.workflow_runs SET status='running',lease_token=%s,
                      lease_until=clock_timestamp()+%s*interval '1 second',attempts=attempts+1 WHERE id=%s""",
                    (token, self.lease_seconds, run["id"]),
                )
                await event(
                    db,
                    run["id"],
                    "run.started",
                    "正在恢复任务。" if run["attempts"] else "开始处理问题。",
                )
                return _claim(run, run, token, run["attempts"] + 1)
        return None

    async def dispatch(self, run, plans):
        async with self.pool.connection() as db, db.transaction():
            lease = await _fenced(db, run)
            if not lease or lease[1] or lease[0]["pending_resume"] or not await permit_v2(db):
                return False
            parent = lease[0]
            tasks = validate_plan({"tasks": plans}, mode=parent["execution_mode"])
            if not all(consultation_permitted(parent["input"], t) for t in tasks):
                return False
            for i, t in enumerate(tasks):
                await db.execute(
                    """INSERT INTO app.workflow_tasks
                    (run_id,task_id,display_order,plan,checkpoint_id,response_deadline_at)
                    VALUES (%s,%s,%s,%s,%s,%s)""",
                    (
                        parent["id"],
                        t["taskId"],
                        i,
                        Jsonb(t),
                        uuid4(),
                        parent["response_deadline_at"],
                    ),
                )
            await db.execute(
                "UPDATE app.workflow_runs SET lease_token=NULL,lease_until=NULL WHERE id=%s",
                (parent["id"],),
            )
            private = any(t.get("visibility") == "internal" or t.get("runWhen") for t in tasks)
            await event(
                db,
                parent["id"],
                "plan.ready",
                "已安排查询。" if private else f"已安排 {len(tasks)} 项任务。",
            )
            return True

    async def claim_task(self):
        async with self.pool.connection() as db, db.transaction():
            if not await permit_v2(db):
                return None
            for _ in range(10):
                # Only lock the parent. A second statement below rechecks available
                # slots and dependencies in a fresh READ COMMITTED snapshot.
                run = await _one(
                    db,
                    """SELECT r.* FROM app.workflow_runs r WHERE r.status IN ('running','queued','waiting_input')
                    AND r.graph_version='agent-v2'
                    AND EXISTS (SELECT FROM app.workflow_tasks t WHERE t.run_id=r.id
                        AND (t.status='queued' OR (t.status='running' AND t.lease_until<=clock_timestamp())
                             OR (t.status='waiting_input' AND t.plan->>'type'='consultation'
                                 AND r.pending_resume IS NOT NULL AND r.status='queued'))
                        AND (t.response_deadline_at IS NULL OR t.response_deadline_at>clock_timestamp()
                             OR (t.plan->>'type'='consultation' AND r.pending_resume IS NOT NULL))
                        AND NOT EXISTS (SELECT FROM jsonb_array_elements_text(t.plan->'dependsOn') dep(id)
                            WHERE NOT EXISTS (SELECT FROM app.workflow_tasks p WHERE p.run_id=r.id
                            AND p.task_id=dep.id AND p.status='succeeded')))
                    AND (SELECT count(*) FROM app.workflow_tasks t WHERE t.run_id=r.id
                         AND t.status='running' AND t.lease_until>clock_timestamp())<2
                    ORDER BY r.created_at,r.id FOR UPDATE OF r SKIP LOCKED LIMIT 1""",
                )
                if not run:
                    return None
                rows = await _rows(db, run["id"])
                now = (await _one(db, "SELECT clock_timestamp() AS now"))["now"]
                if sum(t["status"] == "running" and t["lease_until"] > now for t in rows) >= 2:
                    continue
                done = {t["task_id"]: t for t in rows if t["status"] == "succeeded"}

                def resuming(t, run=run):
                    return run["pending_resume"] is not None and t["plan"]["type"] == "consultation"

                row = next(
                    (
                        t
                        for t in sorted(rows, key=lambda t: not resuming(t))
                        if (
                            t["status"] == "queued"
                            or (t["status"] == "running" and t["lease_until"] <= now)
                            or (
                                t["status"] == "waiting_input"
                                and resuming(t)
                                and run["status"] == "queued"
                            )
                        )
                        and (
                            not t["response_deadline_at"]
                            or t["response_deadline_at"] > now
                            or resuming(t)
                        )
                        and set(t["plan"]["dependsOn"]) <= done.keys()
                    ),
                    None,
                )
                if not row:
                    continue
                plan = row["plan"]
                resume = resuming(row)
                if plan["type"] == "consultation" and run["status"] == "queued":
                    row["response_deadline_at"] = run["response_deadline_at"]
                    row["attempts"] = 0
                    await db.execute(
                        "UPDATE app.workflow_runs SET status='running' WHERE id=%s", (run["id"],)
                    )
                    delayed = descendants(rows, [row["task_id"]], lambda t: t["status"] == "queued")
                    await db.execute(
                        """UPDATE app.workflow_tasks SET response_deadline_at=%s
                        WHERE run_id=%s AND task_id=ANY(%s::text[]) AND response_deadline_at IS NULL""",
                        (row["response_deadline_at"], run["id"], list(delayed)),
                    )
                when = plan.get("runWhen")
                if when and not condition_met(plan, done[when["task"]]["result"]):
                    await _settle(db, run)
                    continue
                ancestors = set() if resume else set(plan["dependsOn"])
                for _ in rows:
                    ancestors.update(
                        dep
                        for t in rows
                        if t["task_id"] in ancestors
                        for dep in t["plan"]["dependsOn"]
                    )
                read = plan["type"] in READ_TASKS
                permitted = row["attempts"] < 3 and (not read or run["task_tool_calls"] < 8)
                for key in sorted(ancestors):
                    if key not in done or not await current_evidence(
                        db, done[key]["result"], done[key]["plan"]["question"]
                    ):
                        permitted = False
                        break
                if not permitted:
                    await self._failure(db, row)
                    await _settle(db, run)
                    continue
                command = None
                try:
                    if resume:
                        command = ResumeForm.model_validate(run["pending_resume"]).wire()
                    dependencies = _dependencies(plan, done)
                except ValueError:
                    await self._failure(db, row)
                    await _settle(db, run)
                    continue
                token = uuid4()
                await db.execute(
                    """UPDATE app.workflow_tasks SET status='running',attempts=%s,response_deadline_at=%s,
                    lease_token=%s,lease_until=clock_timestamp()+%s*interval '1 second'
                    WHERE run_id=%s AND task_id=%s""",
                    (
                        row["attempts"] + 1,
                        row["response_deadline_at"],
                        token,
                        self.lease_seconds,
                        run["id"],
                        row["task_id"],
                    ),
                )
                if read:
                    await db.execute(
                        "UPDATE app.workflow_runs SET task_tool_calls=task_tool_calls+1 WHERE id=%s",
                        (run["id"],),
                    )
                private = plan.get("visibility") == "internal"
                await event(
                    db,
                    run["id"],
                    "task.started",
                    "正在核对适用范围。" if private else "正在处理这项问题。",
                    None if private else row["task_id"],
                )
                claimed = _claim(run, row, token, row["attempts"] + 1)
                if resume:
                    claimed["resume"] = command
                    # A submitted form may already have committed a receipt. Its recovery
                    # is fenced by the lease, independently of the old chat deadline.
                    if not claimed["responseDeadlineAt"] or claimed["responseDeadlineAt"] <= now:
                        claimed["responseDeadlineAt"] = now + timedelta(seconds=15)
                return {**claimed, "task": plan, "dependencies": dependencies}
        return None

    async def heartbeat(self, claim):
        async with self.pool.connection() as db, db.transaction():
            lease = await _fenced(db, claim)
            if not lease:
                return False
            run, row = lease
            if row:
                await db.execute(
                    """UPDATE app.workflow_tasks SET lease_until=clock_timestamp()+%s*interval '1 second'
                        WHERE run_id=%s AND task_id=%s""",
                    (self.lease_seconds, run["id"], row["task_id"]),
                )
            else:
                await db.execute(
                    """UPDATE app.workflow_runs SET lease_until=clock_timestamp()+%s*interval '1 second'
                       WHERE id=%s""",
                    (self.lease_seconds, run["id"]),
                )
            return True

    async def reserve(self, claim, kind):
        """Reserve immediately before one external invocation. Retries count separately."""
        if kind not in ("tool", "model"):
            raise ValueError("Unknown budget kind")
        async with self.pool.connection() as db, db.transaction():
            if not await _fenced(db, claim):
                return False
            query = (
                "UPDATE app.workflow_runs SET runtime_tool_calls=runtime_tool_calls+1 WHERE id=%s AND runtime_tool_calls<24"
                if kind == "tool"
                else "UPDATE app.workflow_runs SET runtime_model_calls=runtime_model_calls+1 WHERE id=%s AND runtime_model_calls<16"
            )
            return (await db.execute(query, (claim["runId"],))).rowcount == 1

    async def request_dependency(self, claim, request):
        """Only the stored host plan can grant a new dependency. Never execute caller plans."""
        try:
            need = DependencyRequest.model_validate(request)
        except ValueError:
            return False
        async with self.pool.connection() as db, db.transaction():
            lease = await _fenced(db, claim)
            if not lease or not lease[1] or not await permit_v2(db):
                return False
            run, row = lease
            plan = row["plan"].copy()
            if plan.get("schemaVersion") != 2 or plan.get("planRevision"):
                return False
            items = await _rows(db, run["id"])
            fresh = "dep_" + uuid4().hex
            by_id = {r["task_id"]: r for r in items}
            if need.target == "auction":
                scope = plan.pop("scopeLookup", None)
                if plan["type"] != "knowledge" or plan["dependsOn"] or not scope:
                    return False
                lookup = {
                    "taskId": fresh,
                    "type": "auction",
                    "schemaVersion": 2,
                    "visibility": "internal",
                    "dependsOn": [],
                    "question": "核对专场 " + scope["q"],
                    "arguments": {
                        **scope,
                        "intent": "session_detail",
                        "city": None,
                        "category": None,
                        "status": None,
                        "dateFrom": None,
                        "dateTo": None,
                        "recommend": False,
                    },
                }

                def matches(task):
                    args = task["arguments"]
                    return (
                        task["type"] == "auction"
                        and not task["dependsOn"]
                        and not any(
                            task.get(k) for k in ("selectedSession", "selectedEvent", "selectedLot")
                        )
                        and args.get("intent") == "session_detail"
                        and args["q"] == scope["q"]
                        and args.get("eventQuery") == scope["eventQuery"]
                        and args.get("page") in (None, 1)
                        and not any(
                            args.get(k)
                            for k in (
                                "city",
                                "category",
                                "subject",
                                "dateFrom",
                                "dateTo",
                                "endedBy",
                                "status",
                                "lot",
                                "recommend",
                            )
                        )
                    )
            else:
                spec = plan.get("combine")
                source = by_id.get(need.from_task)
                if (
                    plan["type"] != "synthesis"
                    or not spec
                    or spec.get("policy")
                    or spec["catalogue"] != need.from_task
                    or plan["dependsOn"] != [need.from_task]
                    or not source
                    or source["status"] != "succeeded"
                    or source["plan"]["type"] != "auction"
                    or not source["plan"]["arguments"].get("lot")
                    or not source["result"]
                ):
                    return False
                if not await current_evidence(db, source["result"]):
                    await self._failure(db, row)
                    await _settle(db, run)
                    return True
                lookup = eligibility_task(fresh, need.from_task, spec["channel"])

                def matches(task):
                    return (
                        task["type"] == "knowledge"
                        and task["dependsOn"] == [need.from_task]
                        and task["question"] == lookup["question"]
                    )

            prior = next(
                (
                    r
                    for r in items
                    if r["status"] in (*ACTIVE, "succeeded")
                    and r["plan"].get("schemaVersion") == 2
                    and matches(r["plan"])
                ),
                None,
            )
            key = prior["task_id"] if prior else fresh
            cycle = descendants(items, [row["task_id"]], lambda t: True)
            ready = prior and prior["status"] == "succeeded"
            now = (await _one(db, "SELECT clock_timestamp() AS at_time"))["at_time"]
            refused = (
                key in cycle
                or cycle.intersection(lookup["dependsOn"])
                or not prior
                and len(items) >= 5
                or run["task_tool_calls"] + (1 if ready else 2) > 8
                or run["runtime_tool_calls"]
                + (0 if ready else (3 if need.target == "auction" else 1))
                + int(need.target == "auction")
                > 24
                or row["response_deadline_at"]
                and row["response_deadline_at"] - now < timedelta(milliseconds=600)
            )
            plan["planRevision"] = max(t["plan"].get("planRevision", 1) for t in items) + 1
            creating = not refused and not prior
            if refused:
                if plan["type"] == "knowledge":
                    # A clarification never becomes a missing-evidence trigger.
                    plan["type"] = "clarify"
            else:
                plan["dependsOn"] = [*plan["dependsOn"], key]
                if need.target == "auction":
                    plan["bindings"] = [{"fromTask": key, "as": "scope", "select": "sessionScopes"}]
                else:
                    plan["combine"] = {**spec, "policy": key}
            revised = [
                plan if item["task_id"] == row["task_id"] else item["plan"] for item in items
            ]
            if refused and need.target == "auction":
                for item in revised:
                    if item.get("runWhen", {}).get("task") == row["task_id"]:
                        # Keep a valid v2 graph when a conditional consultation depends on
                        # a failed scope lookup. A skipped task never opens a draft.
                        plan["type"] = "knowledge"
                        await db.execute(
                            """UPDATE app.workflow_tasks SET status='skipped',
                            response_deadline_at=NULL,result='{"reason":"scope_unavailable"}'::jsonb
                            WHERE run_id=%s AND task_id=%s AND status='queued'""",
                            (run["id"], item["taskId"]),
                        )
            if creating:
                revised.append(lookup)
            validate_plan({"tasks": revised}, mode=run["execution_mode"])
            if creating:
                await db.execute(
                    """INSERT INTO app.workflow_tasks
                    (run_id,task_id,display_order,plan,checkpoint_id,response_deadline_at)
                    VALUES (%s,%s,%s,%s,%s,%s)""",
                    (
                        run["id"],
                        fresh,
                        len(items),
                        Jsonb(lookup),
                        uuid4(),
                        row["response_deadline_at"],
                    ),
                )
            await db.execute(
                """UPDATE app.workflow_tasks SET status='queued',plan=%s,attempts=0,
                      lease_token=NULL,lease_until=NULL WHERE run_id=%s AND task_id=%s""",
                (Jsonb(plan), run["id"], row["task_id"]),
            )
            await event(
                db,
                run["id"],
                "plan.ready",
                "需要进一步确认查询范围。" if refused else "正在核对适用范围。",
            )
            if refused and plan["type"] == "knowledge":
                await db.execute(
                    """UPDATE app.workflow_tasks SET status='skipped',response_deadline_at=NULL,
                    result=%s,published=false WHERE run_id=%s AND task_id=%s""",
                    (
                        Jsonb(
                            {
                                "answer": "请补充具体拍场后重试。",
                                "feedback": "feedback",
                                "sources": [],
                            }
                        ),
                        run["id"],
                        row["task_id"],
                    ),
                )
            await _settle(db, run)
            return True

    async def pause(self, claim, waiting):
        async with self.pool.connection() as db, db.transaction():
            lease = await _fenced(db, claim)
            if not lease or not lease[1] or lease[1]["plan"]["type"] != "consultation":
                return False
            run, row = lease
            await db.execute(
                "SELECT id FROM app.conversations WHERE id=%s FOR UPDATE", (run["conversation_id"],)
            )
            draft = await _one(
                db,
                """SELECT * FROM app.form_drafts WHERE run_id=%s AND conversation_id=%s
                AND status IN ('collecting','ready') FOR UPDATE""",
                (run["id"], run["conversation_id"]),
            )
            if (
                not draft
                or str(draft["id"]) != str(waiting["draftId"])
                or draft["version"] != waiting["draftVersion"]
                or not waiting["interruptId"]
            ):
                raise Fault("FORM_VERSION_CONFLICT")
            result = PublicAnswer.model_validate(
                {"answer": waiting["prompt"], "sources": waiting["sources"], "feedback": "feedback"}
            ).wire()
            if not await current_evidence(db, result):
                raise Fault("KNOWLEDGE_SOURCES")
            await db.execute(
                """UPDATE app.workflow_runs SET status='waiting_input',interrupt_id=%s,
                pending_resume=NULL,lease_token=NULL,lease_until=NULL,response_deadline_at=NULL WHERE id=%s""",
                (waiting["interruptId"], run["id"]),
            )
            key = "interrupt:" + waiting["interruptId"]
            if not await _one(
                db,
                """SELECT 1 FROM app.messages WHERE run_id=%s AND role='assistant'
                    AND output_key=%s""",
                (run["id"], key),
            ):
                await _save(db, run, result, key)
                await event(
                    db, run["id"], "form.updated", "表单草稿已保存，请核对页面中的最新内容。"
                )
                await event(db, run["id"], "run.waiting_input", waiting["prompt"])
            await db.execute(
                """UPDATE app.workflow_tasks SET status='waiting_input',result=%s,published=false,
                lease_token=NULL,lease_until=NULL,response_deadline_at=NULL WHERE run_id=%s AND task_id=%s""",
                (Jsonb(result), run["id"], row["task_id"]),
            )
            await _settle(db, run)
            pending = run["pending_resume"]
            if pending and pending["action"] == "update":
                source = await _one(
                    db,
                    """SELECT id,sequence,chat_follow_up FROM app.messages
                    WHERE conversation_id=%s AND run_id=%s AND client_message_id=%s
                    AND chat_follow_up IS NOT NULL""",
                    (run["conversation_id"], run["id"], pending["requestId"]),
                )
                if source:
                    history = await model_history(db, run["conversation_id"], source["sequence"])
                    await db.execute(
                        """INSERT INTO app.workflow_runs
                        (id,conversation_id,user_message_id,input,execution_mode,history,created_at,updated_at,response_deadline_at)
                        VALUES (%s,%s,%s,%s,'read_only',%s,clock_timestamp(),clock_timestamp(),%s)
                        ON CONFLICT(user_message_id) DO NOTHING""",
                        (
                            uuid4(),
                            run["conversation_id"],
                            source["id"],
                            source["chat_follow_up"],
                            Jsonb(history),
                            run["response_deadline_at"],
                        ),
                    )
            return True

    async def complete(self, task, answer):
        async with self.pool.connection() as db, db.transaction():
            lease = await _fenced(db, task)
            if not lease or not lease[1]:
                return False
            run, row = lease
            plan = row["plan"]
            rows = await _rows(db, run["id"])
            if plan["type"] == "synthesis":
                if "synthesisChoices" not in answer:
                    raise ValueError("Missing synthesis decision")
                done = {t["task_id"]: t for t in rows if t["status"] == "succeeded"}
                expected = render_synthesis(
                    plan, _dependencies(plan, done), answer["synthesisChoices"]
                )
                if answer != {**expected, "synthesisChoices": answer["synthesisChoices"]}:
                    raise ValueError("Unverified synthesis answer")
                answer = expected
            domain = plan.get("schemaVersion") == 2 and plan["type"] in ("auction", "knowledge")
            result = validate_answer(
                answer, task_id=row["task_id"] if domain else None, allow_legacy=not domain
            )
            if domain != ("schemaVersion" in result):
                raise ValueError("Task result schema mismatch")
            if domain:
                data = result["data"]
                if plan["type"] == "knowledge":
                    upstream = {
                        r["task_id"]: r["result"] for r in rows if r["status"] == "succeeded"
                    }
                    if data["kind"] != "policy" or not matches_policy_scopes(
                        data, plan.get("bindings", []), upstream
                    ):
                        raise ValueError("Policy scope does not match dependencies")
                else:
                    expects_events = plan["arguments"].get("intent") == "events"
                    unresolved = plan["arguments"].get("eventQuery") and result["outcome"] in (
                        "need_clarification",
                        "no_match",
                    )
                    if data["kind"] != (
                        "event_list" if expects_events else "session_list"
                    ) and not (unresolved and data["kind"] == "event_list"):
                        raise ValueError("Auction payload does not match plan")
            now = (await _one(db, "SELECT clock_timestamp() AS at_time"))["at_time"]
            choice = choices.create(run["id"], row, result, rows, now)
            if choice and not await current_evidence(db, result):
                raise Fault("KNOWLEDGE_SOURCES", retryable=True)
            await db.execute(
                """UPDATE app.workflow_tasks SET status=%s,result=%s,clarification=%s,
                        published=false,lease_token=NULL,lease_until=NULL,response_deadline_at=NULL,
                        choice_version=choice_version+1 WHERE run_id=%s AND task_id=%s""",
                (
                    "waiting_input" if choice else "succeeded",
                    Jsonb(result),
                    Jsonb(choice) if choice else None,
                    run["id"],
                    row["task_id"],
                ),
            )
            if plan["type"] == "consultation":
                await db.execute(
                    "UPDATE app.workflow_runs SET pending_resume=NULL,interrupt_id=NULL WHERE id=%s",
                    (run["id"],),
                )
            if not choice:
                await event(
                    db,
                    run["id"],
                    "task.completed",
                    "这项问题已处理。",
                    None if plan.get("visibility") == "internal" else row["task_id"],
                )
            await _settle(db, run)
            return True

    @staticmethod
    async def _failure(db, row, code=None):
        status = "failed"
        result = None
        if row["plan"]["type"] == "consultation":
            receipt = await _one(
                db,
                """SELECT c.reference FROM app.consultations c
                JOIN app.form_drafts d ON d.id=c.draft_id WHERE d.run_id=%s""",
                (row["run_id"],),
            )
            if receipt:
                status = "succeeded"
                result = {
                    "answer": f"咨询预约已保存，回执编号：{receipt['reference']}。",
                    "sources": [],
                }
                await db.execute(
                    "UPDATE app.workflow_runs SET pending_resume=NULL,interrupt_id=NULL WHERE id=%s",
                    (row["run_id"],),
                )
            elif code == "FORM_ALREADY_OPEN":
                result = {
                    "answer": "当前会话已有待完成咨询，请继续原表单或先取消。",
                    "sources": [],
                    "feedback": "feedback",
                    "errorCode": code,
                }
        await db.execute(
            """UPDATE app.workflow_tasks SET status=%s,result=%s,published=false,
            lease_token=NULL,lease_until=NULL,response_deadline_at=NULL WHERE run_id=%s AND task_id=%s""",
            (status, Jsonb(result) if result else None, row["run_id"], row["task_id"]),
        )
        return status

    async def fail(self, claim, code, retryable=False):
        async with self.pool.connection() as db, db.transaction():
            lease = await _fenced(db, claim)
            if not lease:
                return False
            run, row = lease
            if row:
                if retryable and row["attempts"] < 2:
                    await db.execute(
                        """UPDATE app.workflow_tasks SET status='queued',lease_token=NULL,lease_until=NULL
                                WHERE run_id=%s AND task_id=%s""",
                        (run["id"], row["task_id"]),
                    )
                else:
                    await self._failure(db, row, code)
                    await _settle(db, run)
            elif retryable and run["attempts"] < 2:
                await db.execute(
                    "UPDATE app.workflow_runs SET status='queued',lease_token=NULL,lease_until=NULL WHERE id=%s",
                    (run["id"],),
                )
            else:
                await _finish(db, run, code=code, message="这次未能完成回答，请重试。")
            return True

    async def expire(self):
        async with self.pool.connection() as db, db.transaction():
            parents = await _all(
                db,
                """SELECT r.* FROM app.workflow_runs r
                WHERE r.status IN ('queued','running','waiting_input')
                  AND ((r.pending_resume IS NULL AND r.status IN ('queued','running')
                         AND r.response_deadline_at<=clock_timestamp())
                     OR EXISTS(SELECT FROM app.workflow_tasks t WHERE t.run_id=r.id
                        AND ((t.status IN ('queued','running') AND t.response_deadline_at<=clock_timestamp()
                             AND NOT (t.plan->>'type'='consultation' AND r.pending_resume IS NOT NULL))
                         OR (t.status='waiting_input' AND (t.clarification->>'expiresAt')::timestamptz<=clock_timestamp()))))
                ORDER BY r.response_deadline_at,r.id FOR UPDATE SKIP LOCKED LIMIT 10""",
            )
            for run in parents:
                rows = await _rows(db, run["id"])
                if not rows:
                    await _finish(db, run, code="RUN_TIMEOUT", message=TIMEOUT)
                    continue
                now = (await _one(db, "SELECT clock_timestamp() AS now"))["now"]
                expired = {
                    t["task_id"]
                    for t in rows
                    if t["status"] == "waiting_input"
                    and t["clarification"]
                    and datetime.fromisoformat(t["clarification"]["expiresAt"]) <= now
                }
                if expired:
                    affected = descendants(rows, expired, lambda t: t["status"] == "queued")
                    for row in rows:
                        if row["task_id"] in affected:
                            row["status"] = "skipped"
                            visible = (
                                row["plan"].get("visibility") != "internal"
                                and row["plan"]["type"] != "consultation"
                            )
                            reason = (
                                {
                                    "answer": "选项已过期，请重新查询。",
                                    "sources": [],
                                    "feedback": "feedback",
                                }
                                if visible
                                else {"reason": "selection_expired"}
                            )
                            await db.execute(
                                """UPDATE app.workflow_tasks SET status='skipped',result=%s,
                                clarification=NULL,published=false,response_deadline_at=NULL WHERE run_id=%s AND task_id=%s""",
                                (Jsonb(reason), run["id"], row["task_id"]),
                            )
                order = validate_plan(
                    {"tasks": [row["plan"] for row in rows]}, allow_legacy=True, order="dependency"
                )
                by_id = {t["task_id"]: t for t in rows}
                for plan in order:
                    row = by_id[plan["taskId"]]
                    if row["status"] == "queued" and any(
                        by_id[d]["status"] in ("failed", "blocked") for d in plan["dependsOn"]
                    ):
                        row["status"] = "blocked"
                    elif (
                        row["status"] in ("queued", "running")
                        and row["response_deadline_at"]
                        and row["response_deadline_at"] <= now
                        and not (plan["type"] == "consultation" and run["pending_resume"])
                    ):
                        row["status"] = await self._failure(db, row)
                await _settle(db, run, timeout=True)
            return len(parents)
