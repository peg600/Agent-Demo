"""Isolated real feedback experiment, intentionally start with a known split exception."""

import asyncio
from uuid import uuid4

from gard.digests import digest

from .feedback import feedback
from .worker import make_runtime, review


async def examine(store, docs):
    facts = [
        "书画专场竞买人须提前缴纳保证金八千元。",
        "但受邀会员除外。",
        "前款豁免仅适用于本人，禁止转借证件。",
    ]
    blocks = [{"location": f"page:{i}", "text": t} for i, t in enumerate(facts, 1)]
    gold = [
        {
            "kind": "exception",
            "query": "想参加书画场，谁不必预缴八千元？",
            "answer": "受邀会员",
            "evidence": facts[:2],
        }
    ]
    source = "file:python-" + digest(["probe", uuid4().hex])
    job = await store.enqueue(
        [
            {
                "sourceKey": source,
                "input": {"kind": "document", "probe": True, "blocks": blocks, "gold": gold},
            }
        ]
    )
    claim = await store.claim(job)
    runtime = make_runtime(store, claim)

    async def observe():
        target = await runtime.attempt(
            "tool",
            "index_document",
            lambda _: docs.index(claim["itemId"], blocks, lambda ds: store.remember(claim, ds)),
        )
        return await feedback(
            runtime,
            blocks,
            target,
            gold,
            search=docs.search,
            replace=lambda t, old, new: docs.replace(claim["itemId"], t, old, new),
            checkpoint=lambda snapshot: store.quality(claim, snapshot),
        )

    work = asyncio.create_task(observe())
    try:
        while not work.done():
            done, _ = await asyncio.wait({work}, timeout=10)
            if done:
                break
            if not await store.renew(claim):
                raise ValueError("Expired lease")
        result = await work
        # This intentionally damaged test input can never create a release version.
        result["review"] = result["review"] or "experiment_only"
        await review(store, claim, result)
        return {
            "job": job,
            "review": result["review"],
            "decisions": result["decisions"],
            "reports": [
                {k: v for k, v in r.items() if k != "items"}
                | {"items": [[item["kind"], item["reason"]] for item in r["items"]]}
                for r in result["reports"]
            ],
        }
    finally:
        work.cancel()
        await asyncio.gather(work, return_exceptions=True)
