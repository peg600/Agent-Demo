"""P6-04. Kill only a disposable, loopback-bound Uvicorn + Worker process.

Both catalogue tasks execute against the isolated PostgreSQL test database. Only the
initial planner is controlled so this test never sends any text to a model.
"""

import asyncio
import json
import os
import socket
import sys
from contextlib import asynccontextmanager
from uuid import uuid4

import httpx
import pytest

pytestmark = pytest.mark.skipif(
    os.getenv("GARD_DATABASE") != "gard_python_api", reason="isolated API database only"
)


def plan():
    args = dict.fromkeys(("q", "city", "category", "status", "dateFrom", "dateTo")) | {
        "recommend": False
    }

    def auction(key, question, **filters):
        return {
            "schemaVersion": 2,
            "type": "auction",
            "taskId": key,
            "question": question,
            "arguments": args | filters,
            "dependsOn": [],
        }

    return [
        auction("A", "我要查书画专场详情", intent="session_detail", category="painting"),
        auction("B", "北京有哪些拍卖会？", intent="events", city="北京"),
    ]


async def server_process():
    import uvicorn

    from gard import chat_worker
    from gard.api import conversations, create_app
    from gard.repositories.dispatch import Dispatch

    if os.getenv("GARD_DATABASE") != "gard_python_api":
        raise RuntimeError("Test process requires the dedicated API database")
    # stdout is the restart test control channel. Telemetry has a dedicated suite.
    chat_worker.trace = conversations.trace = lambda _: None
    app = create_app(idle_seconds=0.05)
    server = uvicorn.Server(
        uvicorn.Config(app, access_log=False, log_level="error", loop="asyncio")
    )
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        serving = asyncio.create_task(server.serve(sockets=[sock]))
        while not server.started:
            if serving.done():
                await serving
                raise RuntimeError("Test server stopped before startup")
            await asyncio.sleep(0.03)
        print(sock.getsockname()[1], flush=True)
        queue = Dispatch(app.state.pool)
        request = json.loads(await asyncio.to_thread(sys.stdin.readline))
        # Mirror an independent queue. Do not process pending rows from a prior aborted test.
        async with app.state.pool.connection() as db, db.transaction():
            await db.execute(
                """SELECT id FROM app.workflow_runs WHERE id<>%s AND status IN ('queued','running','waiting_input')
                        FOR UPDATE SKIP LOCKED""",
                (request["run"],),
            )
            if request["initial"]:
                parent = await queue.claim_run()
                assert parent["runId"] == request["run"]
                assert await queue.dispatch(parent, plan())
            claims = [claim for _ in range(2) if (claim := await queue.claim_task())]
        assert all(c["runId"] == request["run"] for c in claims)
        await asyncio.gather(*(chat_worker.process(app.state.pool, queue, c) for c in claims))
        print(json.dumps([c["task"]["taskId"] for c in claims]), flush=True)
        await serving


@asynccontextmanager
async def disposable():
    process = await asyncio.create_subprocess_exec(
        sys.executable,
        "-B",
        __file__,
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE,
    )
    try:
        async with asyncio.timeout(35):
            port = int(await process.stdout.readline())

            async def work(rid, initial):
                process.stdin.write(json.dumps({"run": rid, "initial": initial}).encode() + b"\n")
                await process.stdin.drain()
                return json.loads(await process.stdout.readline())

            async with httpx.AsyncClient(
                base_url=f"http://127.0.0.1:{port}",
                trust_env=False,
                headers={"Origin": "http://127.0.0.1:5174"},
            ) as client:
                yield client, work
    finally:
        if process.returncode is None:
            process.kill()
        await process.wait()


async def test_clarification_after_process_loss():
    async with disposable() as (client, work):
        assert (await client.post("/api/visitor-session", json={})).status_code == 201
        created = await client.post(
            "/api/conversations", json={"clientConversationId": str(uuid4())}
        )
        path = "/api/conversations/" + created.json()["data"]["id"]
        sent = await client.post(
            path + "/messages",
            json={"content": "查书画拍场详情和北京拍卖会。", "clientMessageId": str(uuid4())},
        )
        rid = sent.json()["runId"]
        assert await work(rid, True) == ["A", "B"]
        [choice] = (await client.get(path + "/clarifications")).json()["data"]
        old = (await client.get(path + "/runs")).json()
        assert old["data"][0]["status"] == "waiting_input"
        token = client.cookies["gard_visitor"]

    async with disposable() as (client, work):
        client.cookies.set("gard_visitor", token)
        assert (await client.get(path + "/clarifications")).json()["data"] == [choice]
        selected = choice["choices"][1]
        value = {k: choice[k] for k in ("taskId", "runId", "version")} | {
            "choiceId": selected["id"]
        }
        assert (await client.post(path + "/clarifications", json=value)).status_code == 202
        assert await work(rid, False) == ["A"]
        assert (await client.get(path + "/clarifications")).json()["data"] == []
        latest = (await client.get(path + "/runs")).json()["data"][0]
        assert latest["status"] == "completed"
        resumed = await client.get(
            path + "/events", headers={"Last-Event-ID": str(old["eventCursor"])}
        )
        rows = [
            json.loads(l[6:])
            for l in resumed.text.splitlines()
            if l.startswith("data: {") and l != "data: {}"
        ]
        assert rows[-1]["type"] == "run.completed"
        assert all(row["conversationSeq"] > old["eventCursor"] for row in rows)
        assert not any(row["taskId"] == "B" and row["type"] == "task.started" for row in rows)
        final = (await client.get(path + "/messages")).json()["data"][-1]
        assert final["isFinalAnswer"] and selected["label"] in final["content"]
        assert "拍卖会" in final["content"]


if __name__ == "__main__":
    asyncio.run(server_process())
