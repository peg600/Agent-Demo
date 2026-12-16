"""Verified catalogue evidence from the active release set."""

import os

import httpx
from pydantic import BaseModel, ConfigDict, Field

from gard.digests import document_id
from gard.probes import ALIAS, verify_lot
from gard.runtime import Fault, Tool


class Lookup(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")
    title: str | None = Field(default=None, min_length=1, max_length=300)
    itemCode: int | None = Field(default=None, gt=0)
    artistName: str | None = None


class Evidence(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")
    sessions: list[dict]
    items: list[dict]


async def published(pool, kind):
    async with pool.connection() as db:
        rows = await (
            await db.execute(
                """SELECT v.* FROM app.release_versions v JOIN app.release_heads h
          ON h.current_id=v.id AND h.source_key=v.source_key
          WHERE v.kind=%s AND v.status='published' AND v.approved_at IS NOT NULL
          AND v.effective_at<=now() AND v.expires_at>now() ORDER BY v.source_key""",
                (kind,),
            )
        ).fetchall()
    return rows


async def read_lots(pool, filters):
    versions = {document_id(v["ref"]): v for v in await published(pool, "lot")}
    async with pool.connection() as db:
        sessions = await (
            await db.execute("""SELECT event_id AS "eventId",id AS "sessionId",
            title,source_url AS "sourceUrl" FROM app.auctions""")
        ).fetchall()
    by_id = {s["sessionId"]: s["eventId"] for s in sessions}
    if not versions:
        return {"items": [], "sessions": []}
    query = [{"ids": {"values": list(versions)}}]
    for key in ("title", "artistName", "itemCode", "creationYear", "sessionId", "eventId", "lotId"):
        if filters.get(key) is not None:
            query.append({"term": {"title.exact" if key == "title" else key: filters[key]}})
    async with httpx.AsyncClient(
        base_url="http://gard-local-es01-1:9200",
        trust_env=False,
        auth=(os.environ["LOT_ES_USER"], os.environ["LOT_ES_PASSWORD"]),
        timeout=4,
    ) as client:
        response = await client.post(
            "/" + ALIAS + "/_search",
            json={
                "size": min(len(versions), 5000),
                "query": {"bool": {"filter": query}},
                "track_total_hits": True,
            },
        )
        response.raise_for_status()
        result = response.json()
    hits = result["hits"]["hits"]
    if (
        result["timed_out"]
        or result["_shards"]["failed"]
        or len(hits) != result["hits"]["total"]["value"]
    ):
        raise Fault("RETRIEVAL_RESPONSE")
    items = []
    for hit in hits:
        item = verify_lot(hit, versions[hit["_id"]], by_id)
        if any(item.get(k) != v for k, v in filters.items() if v is not None):
            raise Fault("RETRIEVAL_RESPONSE")
        items.append(item)
    return {
        "items": sorted(items, key=lambda x: (x["sessionId"], x["itemCode"])),
        "sessions": sessions,
    }


def tools(pool):
    async def lookup(args):
        return await read_lots(pool, args.model_dump(exclude_none=True))

    return (Tool("get_lot_detail", ("auction",), Lookup, Evidence, lookup),)


def summary(item):
    return {
        k: item[k]
        for k in (
            "lotId",
            "recordVersion",
            "eventId",
            "sessionId",
            "itemCode",
            "title",
            "artistName",
            "creationYear",
            "sourceUrl",
        )
        if k in item
    }


def detail(item):
    return (
        f"图录 {item['itemCode']} · {item['artistName']}《{item['title']}》\n"
        + item["catalogueText"][:3500]
        + "\n图录来源 "
        + item["sourceUrl"]
    )


async def answer(task, runtime):
    lot = task["arguments"]["lot"]
    matches = await runtime.call(
        "get_lot_detail", {k: lot[k] for k in ("title", "artistName", "itemCode") if lot.get(k)}
    )
    items = matches.items
    data = {"kind": "session_list", "mode": "list", "total": len(items), "sessions": [], "lots": []}
    if len(items) == 1:
        item = items[0]
        data.update(
            mode="detail",
            lots=[summary(item)],
            sessions=[s for s in matches.sessions if s["sessionId"] == item["sessionId"]],
        )
        text = detail(item)
        outcome = "answered"
    elif items:
        data.update(ambiguous=True, lots=[summary(i) for i in items[:5]])
        outcome = "need_clarification"
        text = "找到多件同名作品，请补充图录号或拍场。"
    else:
        outcome = "no_match"
        text = "在当前已发布的拍品中没有找到匹配项，请核对原始署名或图录号。"
    return {
        "schemaVersion": 2,
        "taskId": task["taskId"],
        "answer": text,
        "sources": [],
        "outcome": outcome,
        "data": data,
    }
