"""Cross-turn references are resolved against one published reply, never visitor-supplied IDs."""

import re

from gard.repositories.dispatch import current_evidence
from gard.schemas import DomainAnswer, Task, validate_plan
from gard.schemas.common import utf16_length

REFERENCE_PROMPT = "请重新指定拍品或专场，或提供原来的筛选条件。"
_ORDINAL = "零一二三四五六七八九十"
_PAGE = re.compile(r"^(?:第([一二三四五六七八九十]|[1-9][0-9]{0,2}|1000)|(下|上)一?)页$")
_REFERENCE = re.compile(
    r"^(?:(?:这|那|上|前|该)(?:一)?(场|专场|拍场|件|幅|件拍品|幅作品)|第([一二三四五六七八九十]|[1-9][0-9]?)(场|件|幅)|它)"
    r"(?:的)?(?:所在(?:专场|拍场)的?)?"
    r"(?:详情|地址|时间|信息|图录|来源|上款|署名|署款|款识|类似作品|相似作品|规则|参拍规则|竞买规则|须知|保证金|佣金|提货(?:规则)?|有几条鱼|画了几条鱼)?"
    r"(?:是|为|需要|要交|要)?(?:多少|多少元|什么|哪些|几点|在哪里|呢|如何)?$"
)


def _ordinal(value):
    return int(value) if value.isdecimal() else _ORDINAL.index(value)


def continuation_request(text):
    """Do not capture composite questions or an instruction that merely contains an ordinal."""
    question = re.sub(r"\s+", "", text)
    question = re.sub(
        r"^(?:请问|请|帮我)?(?:帮我)?(?:查一下|查询|显示|看看|查看|看|翻到)?", "", question
    )
    question = re.sub(r"[。！？?!]$", "", question)
    if page := _PAGE.fullmatch(question):
        number = _ordinal(page[1]) if page[1] else ("next" if page[2] == "下" else "previous")
        return {"kind": "page", "page": number}
    match = _REFERENCE.fullmatch(question)
    if not match:
        return None
    unit = match[1] or match[3]
    return {
        "kind": "object" if not unit else "session" if unit.endswith("场") else "lot",
        **({"index": _ordinal(match[2]) - 1} if match[2] else {}),
        "policy": bool(re.search("规则|须知|保证金|佣金|提货", question)),
        "similar": bool(re.search("类似作品|相似作品", question)),
    }


# Select the most recent visible list FIRST. An expired, stale or ambiguous last list must
# never expose an older object that happens to fit the visitor's request.
_PREVIOUS = """
WITH prior AS (
    SELECT m.run_id,m.content,m.created_at FROM app.messages m
    JOIN app.workflow_runs old ON old.id=m.run_id AND old.conversation_id=m.conversation_id
    JOIN app.workflow_runs active ON active.id=%s AND active.conversation_id=m.conversation_id
    JOIN app.messages q ON q.id=active.user_message_id AND q.conversation_id=m.conversation_id
    WHERE m.conversation_id=%s AND m.sequence<q.sequence AND q.role='user'
      AND m.role='assistant' AND m.output_key='final'
      AND EXISTS(SELECT 1 FROM app.workflow_tasks t WHERE t.run_id=m.run_id AND t.published
        AND t.plan->>'type'='auction' AND t.plan->>'visibility' IS DISTINCT FROM 'internal')
    ORDER BY m.sequence DESC LIMIT 1
)
SELECT t.task_id,t.plan,t.result,t.status,t.clarification,p.content
FROM prior p JOIN app.workflow_tasks t ON t.run_id=p.run_id
WHERE t.published AND t.plan->>'type'='auction' AND t.plan->>'visibility' IS DISTINCT FROM 'internal'
  AND p.created_at>clock_timestamp()-interval '30 minutes' AND p.created_at<=clock_timestamp()
LIMIT 2
"""


def _empty():
    return dict.fromkeys(("q", "city", "category", "status", "dateFrom", "dateTo")) | {
        "recommend": False
    }


def _page(task, data, request):
    if (
        task.depends_on
        or task.selected_session
        or task.selected_lot
        or task.arguments.recommend
        or (data.kind == "session_list" and data.mode != "list")
    ):
        return None
    current = task.arguments.page or 1
    page = {"next": current + 1, "previous": current - 1}.get(request["page"], request["page"])
    if not 1 <= page <= 1000:
        return None
    return {
        "arguments": task.arguments.wire() | {"page": page},
        **({"selectedEvent": task.selected_event} if task.selected_event else {}),
    }


async def _previous(db, claim, request):
    rows = await (await db.execute(_PREVIOUS, (claim["runId"], claim["conversationId"]))).fetchall()
    if len(rows) != 1:
        return None
    row = rows[0]
    if row["status"] != "succeeded" or row["clarification"] is not None:
        return None
    try:
        task = Task.model_validate(row["plan"])
        answer = DomainAnswer.model_validate(row["result"])
    except ValueError:
        return None
    data = answer.data
    if (
        task.task_id != row["task_id"]
        or answer.task_id != task.task_id
        or task.schema_version != 2
        or task.type != "auction"
        or task.visibility == "internal"
        or answer.answer not in row["content"]
        or data.kind == "policy"
        or data.ambiguous
        or not await current_evidence(db, answer.wire())
    ):
        return None
    if request["kind"] == "page":
        return _page(task, data, request)
    if (
        data.kind != "session_list"
        or (request["kind"] == "lot" and not data.lots)
        or (request["kind"] == "session" and data.lots)
    ):
        return None
    choices = data.lots if data.lots is not None else data.sessions
    if "index" not in request and (
        len(choices) != 1 or data.mode == "recommend" or answer.outcome == "partial"
    ):
        return None
    index = request.get("index", 0)
    if not 0 <= index < len(choices):
        return None
    lot = data.lots[index] if data.lots else None
    session = (
        next((s for s in data.sessions if s.session_id == lot.session_id), None)
        if lot
        else data.sessions[index]
    )
    if not session or (not lot and request["similar"]):
        return None
    match = await db.execute(
        "SELECT 1 FROM app.auctions WHERE id=%s AND event_id=%s AND title=%s FOR SHARE",
        (session.session_id, session.event_id, session.title),
    )
    if not await match.fetchone():
        return None
    args = _empty() | {"q": session.title if utf16_length(session.title) <= 100 else None}
    ref = {
        "arguments": args,
        "selectedEvent": session.event_id,
        "selectedSession": session.session_id,
    }
    if lot:
        ref["selectedLot"] = {"lotId": lot.lot_id, "recordVersion": lot.record_version}
        args["lot"] = {
            "mode": "similar" if request["similar"] else "detail",
            "itemCode": lot.item_code,
            "title": lot.title,
            "artistName": lot.artist_name,
        }
    else:
        args["intent"] = "session_detail"
    return ref


async def continuation_plan(pool, claim, *, maximum=5):
    question = claim["input"]
    request = continuation_request(question)
    if not request:
        return None
    async with pool.connection() as db, db.transaction():
        ref = await _previous(db, claim, request)
    if not ref or (request.get("policy") and maximum < 2):
        plans = [
            {
                "taskId": "clarify",
                "schemaVersion": 2,
                "type": "clarify",
                "question": REFERENCE_PROMPT,
                "arguments": _empty(),
                "dependsOn": [],
            }
        ]
    else:
        lookup = {
            "taskId": "reference",
            "schemaVersion": 2,
            "type": "auction",
            "question": question,
            "dependsOn": [],
            **ref,
        }
        plans = [lookup]
        if request.get("policy"):
            lookup["visibility"] = "internal"
            plans.append(
                {
                    "taskId": "policy",
                    "type": "knowledge",
                    "schemaVersion": 2,
                    "question": question,
                    "arguments": _empty(),
                    "dependsOn": ["reference"],
                    "bindings": [
                        {"fromTask": "reference", "select": "sessionScopes", "as": "scope"}
                    ],
                }
            )
    return validate_plan(
        {"tasks": plans}, maximum=maximum, mode=claim.get("executionMode", "standard")
    )
