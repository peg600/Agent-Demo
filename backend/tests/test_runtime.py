import asyncio
import json
import time
from unittest.mock import AsyncMock

import httpx
import pytest
from pydantic import BaseModel, ConfigDict

from gard.adapters.deepseek import DeepSeek
from gard.observe import event_record
from gard.runtime import Decision, Fault, Owner, Runtime, Tool


class Args(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    n: int


def build(execute=None, **params):
    kw = {
        "role": "auction",
        "owner": Owner(kind="chat", run_id="r", task_id="t"),
        "allowed": ["search", "publish"],
        "host": ["search", "publish"],
        "reserve": AsyncMock(return_value=True),
        "deadline": time.monotonic() + 5,
        "tools": [
            Tool("search", ("auction",), Args, Args, execute or AsyncMock(return_value={"n": 2})),
            Tool("publish", ("ingestion",), Args, Args, AsyncMock()),
        ],
    }
    return Runtime(**(kw | params))


async def test_r1_01():
    for rt in [build(host=[]), build(allowed=[]), build(role="policy")]:
        with pytest.raises(Fault, match="TOOL_FORBIDDEN"):
            await rt.call("search", {"n": 1})
    rt = build(AsyncMock(return_value={"n": True}))
    with pytest.raises(Fault, match="TOOL_FORBIDDEN"):
        await rt.call("publish", {})
    for value in ("1", True, None):
        with pytest.raises(Fault, match="INVALID_INPUT"):
            await rt.call("search", {"n": value})
    rt.reserve.assert_not_awaited()
    with pytest.raises(Fault, match="INVALID_OUTPUT"):
        await rt.call("search", {"n": 1})
    with pytest.raises(Fault, match="OWNER_MISMATCH"):
        build(role="ingestion")


async def test_r2_01():
    rt = build(AsyncMock(return_value={"n": 2}), reserve=AsyncMock(return_value=False))
    with pytest.raises(Fault, match="BUDGET_EXHAUSTED"):
        await rt.call("search", {"n": 1})
    rt.registry["search"].execute.assert_not_awaited()
    rt = build(deadline=time.monotonic() - 1)
    with pytest.raises(Fault, match="TIMEOUT"):
        await rt.call("search", {"n": 1})
    rt.reserve.assert_not_awaited()


async def test_r2_02():
    cancelled = asyncio.Event()

    async def stalled(args):
        try:
            await asyncio.sleep(60)
        finally:
            cancelled.set()

    rt = build(stalled, timeout=0.03)
    with pytest.raises(Fault, match="TIMEOUT"):
        await rt.call("search", {"n": 1})
    assert cancelled.is_set()
    task = asyncio.create_task(rt.call("search", {"n": 2}))
    await asyncio.sleep(0.002)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert rt.events[-1]["status"] == "CANCELLED"


async def test_r2_03(monkeypatch):
    monkeypatch.setenv("DEEPSEEK_API_KEY", "fixture")
    statuses = iter((503, 200))

    def request(req):
        assert req.url.path == "/responses"
        return httpx.Response(
            next(statuses),
            json={
                "status": "completed",
                "output": [
                    {
                        "type": "message",
                        "role": "assistant",
                        "status": "completed",
                        "content": [{"type": "output_text", "text": '{"n":5}'}],
                    }
                ],
                "usage": {"total_tokens": 10},
            },
        )

    spans = []
    rt = build(
        AsyncMock(return_value={"n": 2}),
        model=DeepSeek(transport=httpx.MockTransport(request)),
        observe=lambda event: spans.append(event_record(event)),
    )
    assert (await rt.generate("test", Args, "secret", {"a": "private"})).n == 5
    assert rt.reserve.await_count == 2 and rt.events[-1]["total_tokens"] == 10
    assert "private" not in json.dumps(rt.events)
    assert "secret" not in json.dumps(rt.events)
    await rt.call("search", {"n": 1})
    assert len(spans) == 3 and len({s["trace"] for s in spans}) == 1
    assert len({s["metadata"]["task"] for s in spans}) == 1
    assert [s["metadata"]["attempt"] for s in spans] == [1, 2, 1]
    assert [s["metadata"]["kind"] for s in spans] == ["model", "model", "tool"]
    assert sum(s["metadata"].get("total_tokens", 0) for s in spans) == 10


async def test_r2_04():
    version = ["a"]
    rt = build(revision=lambda: version[0])
    await rt.call("search", {"n": 1})
    with pytest.raises(Fault, match="DUPLICATE_CALL"):
        await rt.call("search", {"n": 1})
    version[0] = "b"
    await rt.call("search", {"n": 1})
    assert rt.calls == 2


async def test_feedback_and_limits():
    model = AsyncMock()
    decisions = [
        {"type": "call_tool", "name": "search", "input": {"n": 1}},
        {"type": "request_help", "reason": "缺少可验证的对象"},
    ]
    model.generate.side_effect = decisions
    rt = build(model=model)
    assert (await rt.run("test", {}, Args))["type"] == "request_help"
    assert model.generate.await_args.args[3]["history"][0]["output"] == {"n": 2}
    model.generate.side_effect = decisions
    with pytest.raises(Fault, match="ROUND_LIMIT"):
        await build(model=model, max_rounds=1).run("test", {}, Args)
    model.generate.side_effect = [{"type": "call_tool", "name": "publish", "input": {}}]
    with pytest.raises(Fault, match="TOOL_FORBIDDEN"):
        await build(model=model).run("test", {}, Decision)
