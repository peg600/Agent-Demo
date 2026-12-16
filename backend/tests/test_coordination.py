"""P2-04, P5-04 and the bounded requests of P8. No external model or index."""

import os
from contextlib import asynccontextmanager
from copy import deepcopy
from time import monotonic
from unittest.mock import AsyncMock
from uuid import uuid4

import pytest
from psycopg.types.json import Jsonb

from gard.agents.continuation import continuation_plan, continuation_request
from gard.agents.synthesis import (
    NeedsDependency,
    allows,
    build_synthesis,
    eligibility_task,
    is_eligibility_question,
    render_synthesis,
    requested_channel,
    session_request,
    synthesize,
)
from gard.db.online import open_pool
from gard.runtime import Fault, Owner, Runtime
from gard.schemas import validate_plan

EMPTY = dict.fromkeys(("q", "city", "category", "status", "dateFrom", "dateTo")) | {
    "recommend": False
}
ASK = "推荐适合网络竞投的拍品并说明流程"
CANDIDATE = {
    "type": "auction",
    "taskId": "A",
    "schemaVersion": 2,
    "dependsOn": [],
    "question": "推荐拍品",
    "arguments": EMPTY | {"lot": {"mode": "recommend"}},
}
SCOPE = {
    "eventId": "gd-2999-xx997",
    "sessionId": "gd-2999-xx997-999-998",
    "title": "模拟书画专场",
    "sourceUrl": None,
}
SOURCE = {
    "id": "c1",
    "documentId": "d1",
    "title": "竞投须知",
    "url": None,
    "version": "v1",
    "excerpt": "本专场允许网络竞投。",
}
OTHER = SOURCE | {"id": "c2", "excerpt": "本专场允许网络竞投，但此拍品除外。"}


def lot(n=1):
    return {
        "eventId": SCOPE["eventId"],
        "sessionId": SCOPE["sessionId"],
        "title": f"山水{n}",
        "artistName": "甲",
        "itemCode": n,
        "lotId": str(900000 + n),
        "recordVersion": "a" * 64,
        "sourceUrl": "https://www.cguardian.com/auctions/item-detail"
        f"?auctionId=GD-2999-XX997&categoryId=GD-2999-XX997-999-998&itemCode={n}",
    }


def inputs():
    plans = build_synthesis([CANDIDATE], ASK, queued=False)
    task = plans[-1]
    base = {"schemaVersion": 2, "outcome": "answered", "answer": "不可采信的自由文本"}
    choices = {
        **base,
        "taskId": "A",
        "sources": [],
        "question": "候选拍品",
        "data": {
            "kind": "session_list",
            "mode": "recommend",
            "sessions": [SCOPE],
            "total": None,
            "lots": [lot(), lot(2)],
        },
    }
    coverage = {
        "scope": SCOPE,
        "lotIds": [lot()["lotId"], lot(2)["lotId"]],
        "sourceIds": ["c1", "c2"],
        "lotSources": [
            {"lotId": lot()["lotId"], "sourceIds": ["c1"]},
            {"lotId": lot(2)["lotId"], "sourceIds": ["c2"]},
        ],
    }
    policy = {
        **base,
        "taskId": task["combine"]["policy"],
        "sources": [SOURCE, OTHER],
        "data": {"kind": "policy", "coverage": [coverage]},
        "question": plans[-2]["question"],
    }
    return task, [choices, policy]


def runtime(selected):
    model = AsyncMock()
    model.generate.return_value = {"selected": selected}
    return Runtime(
        "supervisor",
        Owner(kind="chat", run_id="r", task_id="synthesis"),
        model=model,
        deadline=monotonic() + 10,
        reserve=AsyncMock(return_value=True),
    )


def test_continuation_only_accepts_unambiguous_references():
    assert continuation_request("这场的佣金是多少，另外帮我预约") is None
    assert continuation_request("我想给第二件重新命名") is None
    assert continuation_request("第2件的来源")["index"] == 1
    assert continuation_request("请帮我看第一幅的相似作品")["similar"]
    assert continuation_request("上 一 页！") == {"kind": "page", "page": "previous"}
    assert continuation_request("翻到第十页") == {"kind": "page", "page": 10}
    assert continuation_request("第1001页") is None


def test_synthesis_hidden_scoped_inputs_and_independent_procedure():
    tasks = build_synthesis([CANDIDATE], ASK, queued=False)
    assert [t["type"] for t in tasks] == ["auction", "knowledge", "knowledge", "synthesis"]
    candidate, procedure, policy, task = tasks
    assert "visibility" not in CANDIDATE
    assert candidate["visibility"] == policy["visibility"] == "internal"
    assert not procedure["dependsOn"] and "visibility" not in procedure
    assert is_eligibility_question(policy["question"])
    assert task["dependsOn"] == ["A", policy["taskId"]]
    prior = policy | {"visibility": "user", "question": "如何网络竞投？"}
    assert build_synthesis([CANDIDATE, prior], ASK)[1] == policy
    assert validate_plan({"tasks": tasks}) == tasks
    assert requested_channel("推荐适合电话委托的作品") == "telephone"
    assert requested_channel("不能到现场，挑选合适的藏品") == "remote"
    assert requested_channel("我想预约咨询") is None
    for plans, text in [
        ([CANDIDATE], "推荐不接受电话竞投的拍品"),
        ([CANDIDATE, CANDIDATE | {"taskId": "B"}], ASK),
        ([], ASK),
    ]:
        with pytest.raises(Fault, match="INVALID_PLAN"):
            build_synthesis(plans, text)


async def test_dependency_request_is_narrow_and_stops_after_revision():
    queued = build_synthesis([CANDIDATE], ASK)[-1]
    catalogue = inputs()[1][:1]
    worker = runtime([])
    with pytest.raises(NeedsDependency) as error:
        await synthesize(queued, worker, catalogue)
    assert error.value.request == {
        "type": "needs_dependency",
        "target": "policy",
        "missing": "applicableTerms",
        "purpose": "remote_eligibility",
        "fromTask": "A",
    }
    assert eligibility_task("P", "A", "online")["bindings"][0]["fromTask"] == "A"
    assert NeedsDependency(session_request()).request["target"] == "auction"
    for unsafe in [{"fromTask": "A"}, {"missing": "applicableTerms"}, {"id": "untrusted"}]:
        with pytest.raises(ValueError):
            NeedsDependency(session_request() | unsafe)
    reply = await synthesize(queued | {"planRevision": 1}, worker, catalogue)
    assert reply["feedback"] == "feedback" and not reply["synthesisChoices"]
    worker.model.generate.assert_not_awaited()


async def test_synthesis_only_shares_supported_excerpts_and_rebuilds_the_reply():
    task, deps = inputs()
    worker = runtime([0])
    reply = await synthesize(task, worker, deps)
    name, _, _, request = worker.model.generate.await_args.args
    assert name == "supervisor_synthesis"
    assert request == {
        "channel": "网络",
        "candidates": [{"index": 0, "clauses": [SOURCE["excerpt"]]}],
    }
    assert reply["sources"] == [SOURCE] and lot()["sourceUrl"] in reply["answer"]
    assert lot(2)["sourceUrl"] not in reply["answer"] and "暂不推荐" in reply["answer"]
    assert deps[0]["answer"] not in reply["answer"]
    assert render_synthesis(task, deps, reply.pop("synthesisChoices")) == reply
    for denied in [[1], [0, 0], [3]]:
        with pytest.raises(Fault, match="INVALID_OUTPUT"):
            await synthesize(task, runtime(denied), deps)
    for denied in [[True], [-1], [5], ["0"]]:
        with pytest.raises(ValueError):
            render_synthesis(task, deps, denied)


@pytest.mark.parametrize(
    ("channel", "excerpt", "permit"),
    [
        ("online", "本专场允许网络竞投。", True),
        ("online", "本专场不允许网络竞投。", False),
        ("telephone", "本专场支持竞买人电话竞投。", True),
        ("online", "本专场允许电话竞投。", False),
        ("online", "本专场允许网络竞投，但此拍品除外。", False),
        ("online", "本专场允许卖方网络竞投。", False),
        ("remote", "条件未明确。", False),
    ],
)
def test_channels_roles_and_exceptions(channel, excerpt, permit):
    assert allows(channel, excerpt) is permit


async def test_remote_checks_concrete_channel_and_per_lot_denials():
    task, deps = inputs()
    task["combine"]["channel"] = "remote"
    policy = deps[1]
    row = policy["data"]["coverage"][0]
    worker = runtime([0])
    assert (await synthesize(task, worker, deps))["feedback"] == "no_evidence"
    proof = row["lotSources"][0]
    proof["eligibilityChannel"] = "phone"
    assert (await synthesize(task, worker, deps))["feedback"] == "no_evidence"
    proof["eligibilityChannel"] = "online"
    proof["sourceIds"].append("c2")
    assert (await synthesize(task, worker, deps))["feedback"] == "no_evidence"
    worker.model.generate.assert_not_awaited()
    proof["sourceIds"].remove("c2")
    assert (await synthesize(task, worker, deps))["sources"] == [SOURCE]
    policy["data"]["conflict"] = True
    policy["outcome"] = "partial"
    assert (await synthesize(task, worker, deps))["feedback"] == "no_evidence"
    policy["data"].pop("conflict")
    row["missingLotIds"] = [lot()["lotId"]]
    assert (await synthesize(task, worker, deps))["feedback"] == "no_evidence"
    worker.model.generate.assert_awaited_once()


async def test_synthesis_rejects_substituted_scope_and_stale_inputs():
    task, deps = inputs()
    duplicate = deepcopy(deps)
    duplicate[1]["taskId"] = "A"
    mismatch = deepcopy(deps)
    mismatch[1]["data"]["coverage"][0]["scope"] = SCOPE | {"title": "别场"}
    for value in [duplicate, mismatch, deps[:1], deps + deps]:
        with pytest.raises(Fault, match="INVALID_PLAN"):
            await synthesize(task, runtime([]), value)


class SharedPool:
    """All calls share the fixture's uncommitted test transaction."""

    def __init__(self, db):
        self.db = db

    @asynccontextmanager
    async def connection(self):
        yield self.db


@pytest.fixture
async def previous():
    if os.getenv("GARD_DATABASE") != "gard_python_qa":
        pytest.skip("Dedicated Python QA database required")
    async with open_pool() as pool, pool.connection() as db, db.transaction(force_rollback=True):
        current = await (await db.execute("SELECT current_database() AS name")).fetchone()
        assert current["name"] == "gard_python_qa"
        visitor, conversation, prior, run = uuid4(), uuid4(), uuid4(), uuid4()
        await db.execute("INSERT INTO app.visitors VALUES (%s,now())", (visitor,))
        await db.execute(
            """INSERT INTO app.conversations
            (id,visitor_id,client_conversation_id,title,created_at,updated_at,message_count,next_sequence)
            VALUES (%s,%s,%s,'模拟对话',now(),now(),3,4)""",
            (conversation, visitor, uuid4()),
        )
        for sequence, run_id in [(1, prior), (3, run)]:
            message = uuid4()
            await db.execute(
                """INSERT INTO app.messages (id,conversation_id,role,content,sequence,created_at)
                VALUES (%s,%s,'user','模拟问题',%s,now())""",
                (message, conversation, sequence),
            )
            await db.execute(
                """INSERT INTO app.workflow_runs
                (id,conversation_id,user_message_id,input,created_at,updated_at,status)
                VALUES (%s,%s,%s,'模拟问题',now(),now(),'completed')""",
                (run_id, conversation, message),
            )
        await db.execute(
            """INSERT INTO app.messages (id,conversation_id,role,content,sequence,created_at,run_id)
            VALUES (%s,%s,'assistant','以下是模拟清单。',2,now(),%s)""",
            (uuid4(), conversation, prior),
        )
        await db.execute(
            """INSERT INTO app.auction_events
            (id,title,city,venue,address,starts_at,ends_at,preview_starts_at,preview_ends_at,description,source_note)
            VALUES (%s,'模拟场次','模拟城市','模拟会场','模拟地址',now(),now()+interval '1 hour',
            now()-interval '1 day',now(),'模拟详情','模拟来源')""",
            (SCOPE["eventId"],),
        )
        await db.execute(
            """INSERT INTO app.auctions
            (id,event_id,title,category,starts_at,ends_at,hall,lot_count,description,source_note)
            VALUES (%s,%s,%s,'painting',now(),now()+interval '1 hour','模拟厅',1,'模拟详情','模拟来源')""",
            (SCOPE["sessionId"], SCOPE["eventId"], SCOPE["title"]),
        )
        plan = CANDIDATE | {"arguments": EMPTY | {"intent": "sessions", "q": "模拟", "page": 2}}
        answer = {
            "taskId": "A",
            "schemaVersion": 2,
            "outcome": "answered",
            "sources": [],
            "answer": "模拟清单。",
            "data": {"kind": "session_list", "mode": "list", "sessions": [SCOPE], "total": 1},
        }
        await db.execute(
            """INSERT INTO app.workflow_tasks
            (run_id,task_id,display_order,plan,checkpoint_id,status,result,published)
            VALUES (%s,'A',0,%s,%s,'succeeded',%s,true)""",
            (prior, Jsonb(plan), uuid4(), Jsonb(answer)),
        )
        claim = {
            "runId": str(run),
            "conversationId": str(conversation),
            "executionMode": "read_only",
        }

        async def resolve(text, **overrides):
            return await continuation_plan(SharedPool(db), claim | {"input": text} | overrides)

        yield resolve, db, prior, plan, answer


async def test_pg_same_conversation_visible_current_and_untruncated(previous):
    resolve, db, prior, _, _ = previous
    first, policy = await resolve("请问这场的保证金是多少？")
    assert first["selectedSession"] == SCOPE["sessionId"] and first["visibility"] == "internal"
    assert policy["bindings"] == [
        {"fromTask": "reference", "select": "sessionScopes", "as": "scope"}
    ]
    page = (await resolve("下一页"))[0]
    assert page["arguments"]["page"] == 3 and page["arguments"]["q"] == "模拟"
    assert (await resolve("第一场"))[0]["type"] == "auction"
    assert (await resolve("第二场"))[0]["type"] == "clarify"
    assert (await resolve("这场", conversationId=str(uuid4())))[0]["type"] == "clarify"
    for value in (False, True):
        await db.execute(
            "UPDATE app.workflow_tasks SET published=%s WHERE run_id=%s", (value, prior)
        )
        assert ((await resolve("这场"))[0]["type"] == "auction") is value
    await db.execute(
        "UPDATE app.messages SET content='节选' WHERE run_id=%s AND role='assistant'", (prior,)
    )
    assert (await resolve("这场"))[0]["type"] == "clarify"
    await db.execute(
        """UPDATE app.messages SET content='以下是模拟清单。',created_at=now()-interval '31 minutes'
        WHERE run_id=%s AND role='assistant'""",
        (prior,),
    )
    assert (await resolve("这场"))[0]["type"] == "clarify"


async def test_pg_lot_requires_matching_release_and_catalogue_identity(previous):
    resolve, db, prior, plan, answer = previous
    item = lot()
    answer["data"]["lots"] = [item]
    plan["arguments"]["lot"] = {"mode": "list"}
    await db.execute(
        "UPDATE app.workflow_tasks SET plan=%s,result=%s WHERE run_id=%s",
        (Jsonb(plan), Jsonb(answer), prior),
    )
    assert (await resolve("这件"))[0]["type"] == "clarify"
    ref = {"lotId": item["lotId"], "recordVersion": item["recordVersion"]}
    key, version = "lot:" + item["lotId"], str(uuid4())
    await db.execute("INSERT INTO app.release_heads (source_key) VALUES (%s)", (key,))
    await db.execute(
        """INSERT INTO app.release_versions
        (id,source_key,kind,ref,metadata,revision,status,effective_at,expires_at,approved_at,published_at)
        VALUES (%s,%s,'lot',%s,'{}',1,'published',now(),now()+interval '1 day',now(),now())""",
        (version, key, Jsonb(ref)),
    )
    await db.execute(
        "UPDATE app.release_heads SET current_id=%s WHERE source_key=%s", (version, key)
    )
    result = (await resolve("第一幅的相似作品"))[0]
    assert result["selectedLot"] == ref and result["arguments"]["lot"]["mode"] == "similar"
    await db.execute("UPDATE app.auctions SET title='已更新' WHERE id=%s", (item["sessionId"],))
    assert (await resolve("这件"))[0]["type"] == "clarify"
    await db.execute(
        "UPDATE app.auctions SET title=%s WHERE id=%s", (SCOPE["title"], item["sessionId"])
    )
    await db.execute("UPDATE app.release_heads SET current_id=NULL WHERE source_key=%s", (key,))
    assert (await resolve("这件"))[0]["type"] == "clarify"
