"""Controlled inputs through the same runtime and real structured adapter."""

import asyncio
import json
import os
import runpy
import sys
from time import monotonic

from gard.adapters.deepseek import DeepSeek
from gard.agents.synthesis import render_synthesis, synthesize
from gard.ingestion.agent import prepare_document
from gard.runtime import Owner, Runtime


async def main():
    config = json.loads(sys.stdin.readline())
    os.environ.update({key: config[key] for key in ("DEEPSEEK_API_KEY", "DEEPSEEK_CHAT_MODEL")})
    fixture = runpy.run_path("tests/test_coordination.py")
    task, deps = fixture["inputs"]()

    async def reserve(_kind):
        return True

    live = Runtime(
        "supervisor",
        Owner(kind="chat", run_id="probe", task_id=task["taskId"]),
        model=DeepSeek(),
        reserve=reserve,
        deadline=monotonic() + 15,
    )
    result = await synthesize(task, live, deps)
    choices = result.pop("synthesisChoices")
    assert choices == [0] and result == render_synthesis(task, deps, choices)
    assert (
        result["sources"] == [fixture["SOURCE"]]
        and fixture["lot"](2)["sourceUrl"] not in result["answer"]
    )
    budget = 1

    async def capped(kind):
        nonlocal budget
        if kind == "model":
            if budget == 0:
                return False
            budget -= 1
        return True

    offline = Runtime(
        "ingestion",
        Owner(kind="ingestion", job_id="probe", item_id="probe", step_id="strategy"),
        model=DeepSeek(),
        reserve=capped,
        deadline=monotonic() + 30,
    )
    outcome = await prepare_document(
        offline,
        [{"location": "page:1", "text": "提货时请出示提货单和有效证件。"}],
        template="auto",
        scope={"kind": "general"},
    )
    assert outcome["review"] == "budget_exhausted"
    print(
        json.dumps(
            {
                "chosen": choices,
                "withheld": 1,
                "citations": len(result["sources"]),
                "stop": outcome["review"],
                "actions": [[e["name"], e["status"]] for e in live.events + offline.events],
            }
        )
    )


if __name__ == "__main__":
    asyncio.run(main())
