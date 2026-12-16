"""Queue-driven worker. PostgreSQL owns leases, execution slots and publication."""

import asyncio
import json
import os
import signal
from datetime import UTC, datetime
from time import monotonic

from gard.adapters.deepseek import DeepSeek
from gard.agents import catalogue, supervisor
from gard.db.online import open_pool
from gard.repositories.dispatch import Dispatch
from gard.runtime import Fault, Owner, Runtime
from gard.schemas import validate_answer


def trace(event):
    print(json.dumps(event, ensure_ascii=False), flush=True)


def scoped_runtime(queue, claim, role, tools=()):
    task = claim.get("task")
    owner = Owner(
        kind="chat" if task else "planning",
        run_id=str(claim["runId"]),
        task_id=task["taskId"] if task else "",
        parents=tuple(task["dependsOn"]) if task else (),
        attempt=claim["attempt"],
    )
    deadline = claim.get("responseDeadlineAt")
    left = (deadline - datetime.now(UTC)).total_seconds() if deadline else 15
    names = tuple(t.name for t in tools)
    return Runtime(
        role,
        owner,
        tools=tools,
        allowed=names,
        host=names,
        deadline=monotonic() + left,
        reserve=lambda kind: queue.reserve(claim, kind),
        observe=trace,
        model=DeepSeek(),
    )


async def process(pool, queue, claim):
    task = claim.get("task")
    if not task:
        plans = await supervisor.plan(claim, scoped_runtime(queue, claim, "supervisor"))
        return await queue.dispatch(claim, plans)
    if task["type"] == "auction":
        result = await catalogue.answer(
            task, scoped_runtime(queue, claim, "auction", catalogue.tools(pool))
        )
    else:
        result = {"answer": "请补充拍卖会、专场名称或拍品图录号。", "sources": []}
    return await queue.complete(
        claim,
        validate_answer(result, task_id=task["taskId"], allow_legacy=task["type"] == "clarify"),
    )


async def execute(pool, queue, claim):
    work = asyncio.create_task(process(pool, queue, claim))
    try:
        while not work.done():
            if await asyncio.wait({work}, timeout=4):
                break
            if not await queue.heartbeat(claim):
                work.cancel()
                return
        await work
    except Exception as exc:  # noqa: BLE001 - fail the leased task, never log user data
        code = exc.code if isinstance(exc, Fault) else "EXECUTION_ERROR"
        trace({"status": code, "errorClass": type(exc).__name__, "runId": str(claim["runId"])})
        await queue.fail(claim, code, retryable=getattr(exc, "retryable", False))
    finally:
        if not work.done():
            work.cancel()
        await asyncio.gather(work, return_exceptions=True)


async def serve():
    stop = asyncio.Event()
    for sig in (signal.SIGINT, signal.SIGTERM):
        asyncio.get_running_loop().add_signal_handler(sig, stop.set)
    if not os.environ.get("DEEPSEEK_API_KEY"):
        raise Fault("MODEL_NOT_CONFIGURED")
    async with open_pool() as pool, pool.connection() as readiness:
        await readiness.execute("SELECT pg_advisory_lock_shared(193805,1)")
        queue = Dispatch(pool, lease_seconds=20)
        last = 0
        while not stop.is_set():
            try:
                if monotonic() - last >= 1:
                    await readiness.execute("SELECT 1")
                    await queue.expire()
                    last = monotonic()
                claim = await queue.claim_task() or await queue.claim_run()
                if claim:
                    await execute(pool, queue, claim)
                else:
                    await asyncio.sleep(0.12)
            except Exception as exc:
                if readiness.broken:
                    raise
                trace({"status": "worker_error", "errorClass": type(exc).__name__})
                await asyncio.sleep(1)


if __name__ == "__main__":
    asyncio.run(serve())
