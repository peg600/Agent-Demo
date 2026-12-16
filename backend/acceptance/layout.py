"""Exercise real business graphs on public excerpts and synthetic files without staging."""

import asyncio
import base64
import json
import os
import sys
from collections import Counter
from time import monotonic

from gard.adapters.deepseek import DeepSeek
from gard.evaluate import PASSAGES, matched
from gard.ingestion import files
from gard.ingestion.agent import prepare_document
from gard.ingestion.features import extract_lot
from gard.runtime import Owner, Runtime


def agent(step):
    used = Counter()

    async def reserve(kind):
        used[kind] += 1
        return used[kind] <= {"model": 16, "tool": 48}[kind]

    return Runtime(
        "ingestion",
        Owner(kind="ingestion", job_id="layout", item_id=step, step_id=step),
        model=DeepSeek(),
        reserve=reserve,
        deadline=monotonic() + 240,
        timeout=70,
    )


def report(rt, kind, result, **extra):
    print(
        json.dumps(
            {
                "metric": kind,
                "review": result.get("review"),
                "steps": [
                    [d.get("selected"), d.get("result"), d.get("round"), d.get("terminal")]
                    for d in result["decisions"]
                ],
                "events": len(rt.events),
                "tokens": sum(
                    e.get("input_tokens", 0) + e.get("output_tokens", 0) for e in rt.events
                ),
                **extra,
            }
        ),
        flush=True,
    )


async def main():
    cfg = json.loads(sys.stdin.readline())
    os.environ.update(DEEPSEEK_API_KEY=cfg["key"], DEEPSEEK_CHAT_MODEL=cfg["model"])
    data = cfg["fixture"]
    row = next(r for r in data["lots"] if r["itemCode"] == 2608)
    gold = row.pop("evidence")
    # Remove all typed labels. Keep only the published excerpts.
    row.update(
        eventId=data["eventId"],
        passages=[{"kind": "description", "quote": v} for v in gold.values()],
    )
    rt = agent("features")
    result = await extract_lot(rt, row, model_name=cfg["model"])
    features = (result["extraction"] or {}).get("features", [])
    hits = {
        k: matched(features, "quantity" if k == "fish" else PASSAGES[k], v) for k, v in gold.items()
    }
    report(rt, "features", result, hits=hits)
    pdf, word = map(base64.b64decode, cfg["files"])
    rt = agent("mixed")
    blocks = files.parse_document(word, "docx")["blocks"]
    result = await prepare_document(rt, blocks, scope={"kind": "general"})
    report(
        rt,
        "mixed",
        result,
        table=result["strategy"],
        fee=any("15%" in b["text"] for b in result["blocks"]),
    )
    parsed = files.parse_document(pdf, "pdf")
    original = parsed["blocks"]
    selected = []

    async def ocr(page, layout):
        assert page in (8, 9, 10, 17) and page not in selected
        selected.append(page)
        return await asyncio.to_thread(files.bridge_ocr, pdf, page, layout)

    rt = agent("scan")
    scan = await prepare_document(
        rt, original, template="rules", scope={"kind": "general"}, digest=parsed["digest"], ocr=ocr
    )
    same = sum(
        any(n["location"] == b["location"] and n["text"] == b["text"] for n in scan["blocks"])
        for b in original
        if b["text"].strip()
    )
    report(rt, "scan", scan, selected=selected, unchanged=same, changed=scan["changed"])
    assert len(original) == 30 and same == 26 and selected == [8, 9, 10, 17] and not scan["review"]
    assert result["strategy"] == "use_tables" and not result["review"]
    assert all(hits.values())


if __name__ == "__main__":
    asyncio.run(main())
