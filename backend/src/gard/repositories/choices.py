"""Opaque persisted catalogue choices. The API authenticates and owns the transaction."""

from datetime import datetime, timedelta
from uuid import uuid4

from gard.runtime import Fault
from gard.schemas import Clarification, ClarificationChoiceRequest, validate_answer, validate_plan

from . import dispatch


def _candidates(result):
    if result.get("outcome") != "need_clarification":
        return []
    data = result["data"]
    if data["kind"] == "event_list":
        return [
            (
                " · ".join([e["title"], e["city"], e["startsAt"][:10]]),
                {"selectedEvent": e["eventId"]},
            )
            for e in data["events"]
        ]
    if data["kind"] != "session_list":
        return []
    if data.get("lots"):
        return [
            (
                " · ".join(
                    [
                        lot["artistName"] + "《" + lot["title"] + "》",
                        *([f"{lot['creationYear']}年"] if lot.get("creationYear") else []),
                        f"图录号 {lot['itemCode']}",
                        lot["sessionId"],
                    ]
                ),
                {"selectedLot": {"lotId": lot["lotId"], "recordVersion": lot["recordVersion"]}},
            )
            for lot in data["lots"]
        ]
    titles = [s["title"] for s in data["sessions"]]
    return [
        (
            s["title"] + (" · " + s["sessionId"] if titles.count(s["title"]) > 1 else ""),
            {"selectedEvent": s["eventId"], "selectedSession": s["sessionId"]},
        )
        for s in data["sessions"]
    ]


def create(run_id, row, result, rows, now):
    plan = row["plan"]
    if plan["type"] != "auction" or not (candidates := _candidates(result)):
        return None
    question = plan["question"]
    if plan.get("visibility") == "internal":
        question = next(
            (
                r["plan"]["question"]
                for r in rows
                if r["plan"].get("visibility") != "internal"
                and r["plan"]["type"] in {"knowledge", "synthesis"}
                and row["task_id"] in r["plan"]["dependsOn"]
            ),
            "请选择要查询的拍卖场次",
        )
    return Clarification.model_validate(
        {
            "runId": str(run_id),
            "taskId": row["task_id"],
            "version": row["choice_version"] + 1,
            "question": question,
            "expiresAt": (now + timedelta(minutes=30))
            .isoformat(timespec="milliseconds")
            .replace("+00:00", "Z"),
            "choices": [{"id": str(uuid4()), "label": label} for label, _ in candidates],
        }
    ).wire()


async def _verified(db, row):
    try:
        view = Clarification.model_validate(row["clarification"]).wire()
        result = validate_answer(row["result"], task_id=row["task_id"])
    except ValueError:
        return None
    options = _candidates(result)
    if (
        view["runId"] != str(row["run_id"])
        or view["taskId"] != row["task_id"]
        or view["version"] != row["choice_version"]
        or [label for label, _ in options] != [c["label"] for c in view["choices"]]
        or len({c["id"] for c in view["choices"]}) != len(options)
        or not await dispatch.current_evidence(db, result)
    ):
        return None
    return view, options


async def list_choices(db, conversation_id):
    rows = await dispatch._all(
        db,
        """SELECT t.* FROM app.workflow_tasks t
        JOIN app.workflow_runs r ON t.run_id=r.id WHERE r.conversation_id=%s
          AND r.status IN ('completed','waiting_input','failed') AND r.pending_resume IS NULL
          AND r.error_code IS DISTINCT FROM 'FORM_RECOVERY_PAUSED'
          AND t.status IN ('succeeded','waiting_input') AND t.clarification IS NOT NULL
          AND (t.clarification->>'expiresAt')::timestamptz>clock_timestamp()
        ORDER BY r.created_at DESC,t.display_order LIMIT 100""",
        (conversation_id,),
    )
    return [valid[0] for row in rows if (valid := await _verified(db, row))]


async def choose(db, conversation_id, body):
    request = ClarificationChoiceRequest.model_validate(body)
    run = await dispatch._one(
        db,
        """SELECT * FROM app.workflow_runs
        WHERE id=%s AND conversation_id=%s AND status IN ('completed','waiting_input','failed')
        AND pending_resume IS NULL AND error_code IS DISTINCT FROM 'FORM_RECOVERY_PAUSED'
        FOR UPDATE""",
        (request.run_id, conversation_id),
    )
    if not run or not await dispatch.permit_v2(db):
        raise Fault("CLARIFICATION_EXPIRED")
    await db.execute("SELECT id FROM app.conversations WHERE id=%s FOR UPDATE", (conversation_id,))
    if await dispatch._one(
        db,
        """SELECT id FROM app.workflow_runs WHERE conversation_id=%s
            AND status IN ('queued','running')""",
        (conversation_id,),
    ):
        raise Fault("RUN_ACTIVE")
    rows = await dispatch._rows(db, run["id"])
    row = next(
        (
            r
            for r in rows
            if r["task_id"] == request.task_id and r["status"] in ("succeeded", "waiting_input")
        ),
        None,
    )
    if (
        not row
        or row["choice_version"] != request.version
        or not (valid := await _verified(db, row))
    ):
        raise Fault("CLARIFICATION_EXPIRED")
    view, options = valid
    index = next((i for i, c in enumerate(view["choices"]) if c["id"] == request.choice_id), None)
    if index is None:
        raise Fault("CLARIFICATION_EXPIRED")
    selected = options[index][1]
    data = row["result"]["data"]
    if "selectedSession" in selected:
        session = data["sessions"][index]
        if not await dispatch._one(
            db,
            """SELECT 1 FROM app.auctions
            WHERE id=%s AND event_id=%s AND title=%s FOR SHARE""",
            (session["sessionId"], session["eventId"], session["title"]),
        ):
            raise Fault("CLARIFICATION_EXPIRED")
    elif "selectedEvent" in selected:
        event = data["events"][index]
        if not await dispatch._one(
            db,
            """SELECT 1 FROM app.auction_events
            WHERE id=%s AND title=%s AND starts_at=%s FOR SHARE""",
            (event["eventId"], event["title"], datetime.fromisoformat(event["startsAt"])),
        ):
            raise Fault("CLARIFICATION_EXPIRED")
    now = (await dispatch._one(db, "SELECT clock_timestamp() AS at_time"))["at_time"]
    if datetime.fromisoformat(view["expiresAt"]) <= now:
        raise Fault("CLARIFICATION_EXPIRED")
    row["plan"].update(selected)
    validate_plan({"tasks": [r["plan"] for r in rows]}, mode=run["execution_mode"])
    # A choice may change a query and its dependants but cannot resume an open form.
    affected = dispatch.descendants(
        rows,
        [request.task_id],
        lambda t: (
            t["plan"]["type"] in dispatch.READ_TASKS
            or (
                t["plan"]["type"] == "consultation"
                and t["status"] == "queued"
                and not t["attempts"]
            )
        ),
    )
    await dispatch.restart(db, run, affected, selection=row)
    return str(run["id"])
