"""Compile only validated tasks. Never accept model-provided internal identifiers."""

import re

from gard.schemas import compile_plan


def task(kind, question, task_id="A", dependencies=(), **filters):
    args = dict.fromkeys(("q", "city", "category", "status", "dateFrom", "dateTo"))
    args.update(recommend=False)
    args.update(filters)
    return {
        "taskId": task_id,
        "type": kind,
        "question": question,
        "arguments": args,
        "dependsOn": list(dependencies),
    }


def explicit_lot(question):
    title = re.search(r"《([^》]{1,100})》", question)
    code = re.search(
        r"(?:图录号?|编号|拍品号|LOT)\s*[：:#]?\s*([1-9]\d{0,8})(?!\d)", question, re.IGNORECASE
    )
    if (not title and not code) or re.search(
        "相似|类似|保证金|规则|咨询|预约|推荐|有哪些|，再", question
    ):
        return None
    lot = {"mode": "detail"}
    if title:
        lot["title"] = title[1]
    if code:
        lot["itemCode"] = int(code[1])
    return task("auction", question, lot=lot)


async def plan(claim, runtime):
    question = claim["input"]
    query = explicit_lot(question)
    if not query:
        query = task("clarify", question)
    return compile_plan({"tasks": [query]}, question, mode=claim["executionMode"])
