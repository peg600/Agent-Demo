"""Drive the actual worker loop past two waits and revoke its lease."""

import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock

from gard import chat_worker


async def test_long_running_worker_keeps_lease_and_cancels_on_loss(monkeypatch):
    stopped = asyncio.Event()

    async def waiting(*args):
        try:
            await asyncio.Event().wait()
        finally:
            stopped.set()

    async def advance(tasks, timeout):
        assert timeout == 4
        return await asyncio.wait(tasks, timeout=0.01)

    queue = SimpleNamespace(heartbeat=AsyncMock(side_effect=[True, False]), fail=AsyncMock())
    monkeypatch.setattr(chat_worker, "process", waiting)
    monkeypatch.setattr(
        chat_worker,
        "asyncio",
        SimpleNamespace(wait=advance, create_task=asyncio.create_task, gather=asyncio.gather),
    )
    await asyncio.wait_for(chat_worker.execute(None, queue, {"runId": "test"}), 2)
    assert queue.heartbeat.await_count == 2 and stopped.is_set()
    queue.fail.assert_not_awaited()
