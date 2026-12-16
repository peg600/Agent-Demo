"""Fenced PostgreSQL scheduler. A run row serializes its leases, budgets and deliveries.

Connections use dict_row and autocommit. Public helpers with a db argument assume the
caller owns the transaction. No lock or connection survives a model/tool invocation.
"""

from uuid import uuid4

from gard.schemas import (
    condition_met,
    consultation_permitted,
    matches_policy_scopes,
    validate_answer,
    validate_plan,
)
from psycopg.types.json import Jsonb
from psycopg_pool import AsyncConnectionPool

READ_TASKS = {"auction", "knowledge", "synthesis"}
TERMINAL = {"succeeded", "failed", "blocked", "skipped"}
ACTIVE = ("queued", "running", "waiting_input")
TIMEOUT = "这次未能及时回答，请重试。"
UPDATED = "相关资料已更新，请重新查询。"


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


async def current_evidence(db, result):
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
        """SELECT v.kind,v.ref FROM app.release_heads h
        JOIN app.release_versions v ON h.current_id=v.id AND h.source_key=v.source_key
        WHERE v.status='published' AND v.approved_at IS NOT NULL
        AND v.effective_at<=clock_timestamp() AND v.expires_at>clock_timestamp()
        AND ((v.kind='document' AND v.ref->>'documentId'=ANY(%s::text[]))
            OR (v.kind='lot' AND h.source_key=ANY(%s::text[])))
        ORDER BY h.source_key FOR SHARE OF h,v""",
        ([s["documentId"] for s in sources], ["lot:" + lot["lotId"] for lot in lots]),
    )
    docs = [r["ref"] for r in refs if r["kind"] == "document" and r["ref"].get("approved") is True]
    active = {(r["ref"]["lotId"], r["ref"]["recordVersion"]) for r in refs if r["kind"] == "lot"}
    return all((lot["lotId"], lot["recordVersion"]) in active for lot in lots) and all(
        any(all(s[k] == d[k] for k in ("documentId", "title", "version", "url")) for d in docs)
        for s in sources
    )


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
            and not await current_evidence(db, row["result"])
        ):
            stale.append(row["task_id"])
    affected = descendants(rows, stale, lambda t: t["plan"]["type"] != "consultation")
    for row in rows:
        if row["task_id"] in affected and row["result"]:
            row["result"] = {"answer": UPDATED, "sources": [], "feedback": "feedback"}


async def _save(db, run, result):
    # Partial answers and targeted retries share a stable assistant message.
    values = (result["answer"], Jsonb(result["sources"]))
    if await _one(
        db,
        """UPDATE app.messages SET content=%s,sources=%s
              WHERE run_id=%s AND role='assistant' AND output_key='final' RETURNING id""",
        (*values, run["id"]),
    ):
        return
    await db.execute(
        """WITH slot AS (
         UPDATE app.conversations SET next_sequence=next_sequence+1,message_count=message_count+1,
           updated_at=GREATEST(updated_at,clock_timestamp()) WHERE id=%s
         RETURNING id,next_sequence-1 AS seq,updated_at)
         INSERT INTO app.messages(id,conversation_id,sequence,role,content,sources,created_at,run_id)
         SELECT %s,id,seq,'assistant',%s,%s,updated_at,%s FROM slot""",
        (run["conversation_id"], uuid4(), *values, run["id"]),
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


def _aggregate(rows, total):
    parts, feedback, sources = [], [], {}
    for i, row in enumerate(rows, 1):
        reply = row["result"]
        if not reply:
            text = {
                "blocked": "这项问题所依赖的任务未能完成。",
                "failed": "这项问题暂时无法回答。",
            }.get(row["status"], "正在重试这项问题。")
            reply = {"answer": text, "sources": [], "feedback": "feedback"}
        heading = "" if total == 1 else f"{i}. {row['plan']['question']}\n"
        parts.append((heading + reply["answer"]).encode("utf-16-le"))
        feedback.append(reply.get("feedback"))
        for source in reply["sources"]:
            sources[source["id"]] = source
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
    answer = {"answer": "\n\n".join(output), "sources": list(sources.values())[:50]}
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
    await _scrub(db, rows)
    visible = await _published(db, run_id, rows)
    total = _count(rows)
    if retry and visible:
        await _preview(db, run_id, visible, total, None)
    for row in rows:
        if not _public(row) or row["published"] or row["status"] not in TERMINAL:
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
        pending_resume=NULL,lease_token=NULL,lease_until=NULL WHERE id=%s""",
        ("failed" if code else "completed", code, message, run_id),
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
    if not all(r["status"] in TERMINAL for r in rows):
        return
    code, message = None, None
    if failed:
        code, message = (
            ("RUN_TIMEOUT", "部分任务未能及时完成。")
            if timeout
            else ("TASK_FAILED", "部分任务未能完成。")
        )
    await _finish(db, run, _aggregate(visible, _count(rows)), code, message)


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
          AND (response_deadline_at IS NULL OR response_deadline_at>clock_timestamp())""",
            (run["id"], claim["task"]["taskId"], claim["leaseToken"]),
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


class Dispatch:
    def __init__(self, pool: AsyncConnectionPool, lease_seconds=20):
        if not 0 < lease_seconds <= 300:
            raise ValueError("Invalid lease duration")
        self.pool = pool
        self.lease_seconds = lease_seconds

    async def claim_run(self):
        async with self.pool.connection() as db, db.transaction():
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
            if not lease or lease[1] or lease[0]["pending_resume"]:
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
            for _ in range(10):
                # Only lock the parent. A second statement below rechecks available
                # slots and dependencies in a fresh READ COMMITTED snapshot.
                run = await _one(
                    db,
                    """SELECT r.* FROM app.workflow_runs r WHERE r.status='running'
                    AND EXISTS (SELECT FROM app.workflow_tasks t WHERE t.run_id=r.id
                        AND (t.status='queued' OR (t.status='running' AND t.lease_until<=clock_timestamp()))
                        AND (t.response_deadline_at IS NULL OR t.response_deadline_at>clock_timestamp())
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
                row = next(
                    (
                        t
                        for t in rows
                        if (
                            t["status"] == "queued"
                            or (t["status"] == "running" and t["lease_until"] <= now)
                        )
                        and (not t["response_deadline_at"] or t["response_deadline_at"] > now)
                        and set(t["plan"]["dependsOn"]) <= done.keys()
                    ),
                    None,
                )
                if not row:
                    continue
                plan = row["plan"]
                when = plan.get("runWhen")
                if when and not condition_met(plan, done[when["task"]]["result"]):
                    await _settle(db, run)
                    continue
                ancestors = set(plan["dependsOn"])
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
                    if key not in done or not await current_evidence(db, done[key]["result"]):
                        permitted = False
                        break
                if not permitted:
                    await self._failure(db, row)
                    await _settle(db, run)
                    continue
                token = uuid4()
                await db.execute(
                    """UPDATE app.workflow_tasks SET status='running',attempts=attempts+1,
                    lease_token=%s,lease_until=clock_timestamp()+%s*interval '1 second'
                    WHERE run_id=%s AND task_id=%s""",
                    (token, self.lease_seconds, run["id"], row["task_id"]),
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
                dependencies = [
                    {
                        **done[key]["result"],
                        "taskId": key,
                        "question": done[key]["plan"]["question"],
                    }
                    for key in plan["dependsOn"]
                ]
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

    async def complete(self, task, answer):
        async with self.pool.connection() as db, db.transaction():
            lease = await _fenced(db, task)
            if not lease or not lease[1]:
                return False
            run, row = lease
            plan = row["plan"]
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
                        r["task_id"]: r["result"]
                        for r in await _rows(db, run["id"])
                        if r["status"] == "succeeded"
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
            await db.execute(
                """UPDATE app.workflow_tasks SET status='succeeded',result=%s,
                        published=false,lease_token=NULL,lease_until=NULL,response_deadline_at=NULL,
                        choice_version=choice_version+1 WHERE run_id=%s AND task_id=%s""",
                (Jsonb(result), run["id"], row["task_id"]),
            )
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
    async def _failure(db, row):
        await db.execute(
            """UPDATE app.workflow_tasks SET status='failed',result=NULL,published=false,
                     lease_token=NULL,lease_until=NULL WHERE run_id=%s AND task_id=%s""",
            (row["run_id"], row["task_id"]),
        )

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
                    await self._failure(db, row)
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
                  AND ((r.pending_resume IS NULL AND r.response_deadline_at<=clock_timestamp())
                     OR EXISTS(SELECT FROM app.workflow_tasks t WHERE t.run_id=r.id
                       AND t.status IN ('queued','running') AND t.response_deadline_at<=clock_timestamp()))
                ORDER BY r.response_deadline_at,r.id FOR UPDATE SKIP LOCKED LIMIT 10""",
            )
            for run in parents:
                rows = await _rows(db, run["id"])
                if not rows:
                    await _finish(db, run, code="RUN_TIMEOUT", message=TIMEOUT)
                    continue
                now = (await _one(db, "SELECT clock_timestamp() AS now"))["now"]
                blocked = descendants(
                    rows,
                    [
                        t["task_id"]
                        for t in rows
                        if t["status"] == "failed"
                        or (
                            t["status"] == "running"
                            and t["response_deadline_at"]
                            and t["response_deadline_at"] <= now
                        )
                    ],
                    lambda t: t["status"] == "queued",
                )
                for row in rows:
                    if (
                        row["status"] in ("queued", "running")
                        and (row["status"] == "running" or row["task_id"] not in blocked)
                        and row["response_deadline_at"]
                        and row["response_deadline_at"] <= now
                    ):
                        await self._failure(db, row)
                await _settle(db, run, timeout=True)
            return len(parents)
