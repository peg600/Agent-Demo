"""Isolated, synthetic planning A/B. No database or production routing changes."""

import asyncio
import json
import os
import sys
from time import monotonic
from unittest.mock import patch

import httpx
from intents import CASES, inspect

from gard.adapters.deepseek import DeepSeek
from gard.agents.supervisor import plan
from gard.runtime import Fault, Owner, Runtime


async def measure(effort):
    async def reserve(_kind):
        return True

    original = httpx.AsyncClient.post

    async def send(client, url, **kwargs):
        request = kwargs["json"]
        assert request["text"]["format"]["name"] == "customer_plan_v2"
        assert request["reasoning"]["effort"] == "high"
        request["reasoning"]["effort"] = effort
        return await original(client, url, **kwargs)

    start = monotonic()
    runtime = Runtime(
        "supervisor",
        Owner(kind="planning", run_id="synthetic"),
        reserve=reserve,
        model=DeepSeek(),
        deadline=start + 15,
    )
    status = "ok"
    tasks = []
    with patch.object(httpx.AsyncClient, "post", send):
        try:
            tasks = await plan(
                {"input": CASES["recommend"][0], "executionMode": "standard"}, runtime
            )
        except Fault as exc:
            status = exc.code
    return {
        "effort": effort,
        "ms": round(1000 * (monotonic() - start)),
        "status": status,
        "checks": inspect("recommend", tasks),
        "types": [task["type"] for task in tasks],
        "attempts": [
            {
                key: event.get(key)
                for key in ("durationMs", "status", "input_tokens", "output_tokens")
            }
            for event in runtime.events
            if event["kind"] == "model"
        ],
    }


async def main():
    config = json.loads(sys.stdin.readline())
    os.environ.update({k: config[k] for k in ("DEEPSEEK_API_KEY", "DEEPSEEK_CHAT_MODEL")})
    for effort in ("high", "none", "none", "high", "high", "none"):
        print(json.dumps(await measure(effort)), flush=True)


if __name__ == "__main__":
    asyncio.run(main())
