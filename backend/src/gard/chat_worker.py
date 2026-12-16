"""Queue-driven worker. PostgreSQL owns leases, execution slots and publication."""

import asyncio
import os
import signal
import traceback
from datetime import UTC, datetime
from time import monotonic

from gard.adapters.deepseek import DeepSeek
from gard.agents import catalogue, forms, lot_search, policy, supervisor, synthesis
from gard.db.online import open_pool
from gard.observe import trace
from gard.repositories.dispatch import Dispatch
from gard.runtime import Fault, Owner, Runtime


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
        plans = await supervisor.plan(claim, scoped_runtime(queue, claim, "supervisor"), pool)
        trace(
            {
                "kind": "decision",
                "agent": "supervisor",
                "runId": claim["runId"],
                "name": "plan",
                "count": len(plans),
            }
        )
        return await queue.dispatch(claim, plans)
    deps = claim["dependencies"]
    try:
        match task["type"]:
            case "auction":
                result = await catalogue.answer(
                    task, scoped_runtime(queue, claim, "auction", catalogue.tools(pool)), deps
                )
            case "knowledge":
                result = await policy.answer(
                    task, scoped_runtime(queue, claim, "policy", policy.tools(pool)), deps
                )
            case "synthesis":
                result = await synthesis.synthesize(
                    task, scoped_runtime(queue, claim, "supervisor"), deps
                )
            case "consultation":
                result = await forms.execute_form(
                    pool, claim, scoped_runtime(queue, claim, "supervisor")
                )
                if "waiting" in result:
                    return await queue.pause(claim, result["waiting"])
            case "clarify":
                message = task["question"]
                result = {
                    "answer": message
                    if message.startswith(("请补充", "请确认", "请重新指定"))
                    else supervisor.PROMPT,
                    "sources": [],
                }
            case _:
                raise Fault("UNSUPPORTED_TASK")
    except synthesis.NeedsDependency as need:
        return await queue.request_dependency(claim, need.request)
    trace(
        {
            "kind": "decision",
            "agent": task["type"],
            "name": "submit_result",
            "outcome": result.get("outcome", "answered"),
            "owner": {
                "run_id": claim["runId"],
                "task_id": task["taskId"],
                "attempt": claim["attempt"],
                "parents": task["dependsOn"],
            },
        }
    )
    return await queue.complete(claim, result)


async def execute(pool, queue, claim):
    work = asyncio.create_task(process(pool, queue, claim))
    try:
        while not work.done():
            done, _ = await asyncio.wait({work}, timeout=4)
            if done:
                break
            if not await queue.heartbeat(claim):
                work.cancel()
                return
        await work
    except Exception as exc:  # noqa: BLE001 - fail the leased task, never log user data
        code = exc.code if isinstance(exc, Fault) else "EXECUTION_ERROR"
        frames = traceback.extract_tb(exc.__traceback__)
        trace(
            {
                "status": code,
                "errorClass": type(exc).__name__,
                "runId": str(claim["runId"]),
                "where": [
                    f"{os.path.basename(f.filename)}:{f.lineno}"
                    for f in frames
                    if "/gard/" in f.filename
                ][-5:],
            }
        )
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
        await lot_search.check_aliases(pool, catalogue.published)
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
