"""The public catalogue and its filters share one repeatable-read snapshot."""

from datetime import UTC, datetime, timedelta

from fastapi import APIRouter, Request
from pydantic import TypeAdapter, ValidationError
from pydantic.alias_generators import to_camel

from gard.schemas import (
    AuctionEvent,
    AuctionEventsQuery,
    AuctionId,
    AuctionRecommendationsQuery,
    AuctionSession,
    AuctionSessionsQuery,
)

from .common import Problem, iso, many, one, query, response, transaction

router = APIRouter()
EVENT = """SELECT e.*,(SELECT count(*) FROM app.auctions s WHERE s.event_id=e.id
            AND s.is_demo=e.is_demo) AS session_count"""
SESSION = "SELECT a.*,e.title AS event_title,e.city,e.venue"
EVENT_FROM = " FROM app.auction_events e"
SESSION_FROM = """ FROM app.auctions a JOIN app.auction_events e
                   ON e.id=a.event_id AND e.is_demo=a.is_demo"""
CATEGORIES = {
    "painting": "中国书画",
    "porcelain": "瓷器与工艺品",
    "jewelry": "珠宝翡翠",
    "wine": "佳酿与茶",
    "books": "古籍善本",
    "contemporary": "二十世纪及当代艺术",
    "other": "其他与综合收藏",
}
REASONS = {
    "ongoing": "该拍场正在进行",
    "upcoming": "按开拍时间推荐近期拍场",
    "ended": "此专场已结束，可预约拍后咨询",
}


def invalid_query():
    return Problem(400, "INVALID_QUERY", "请求参数格式不正确，请检查筛选条件。")


def parse_filter(req, model):
    try:
        return query(req, model)
    except Problem:
        raise invalid_query() from None


def record(row, now):
    if not row:
        raise Problem(404, "AUCTION_NOT_FOUND", "未找到该拍卖会或拍场。")
    value = {to_camel(k): iso(v) if isinstance(v, datetime) else v for k, v in row.items()}
    value["status"] = (
        "upcoming" if now < row["starts_at"] else "ended" if now >= row["ends_at"] else "ongoing"
    )
    schema = AuctionSession if "eventId" in value else AuctionEvent
    try:
        return schema.model_validate(value).wire()
    except ValidationError:
        raise Problem(500, "INVALID_CATALOGUE_DATA", "拍卖目录数据暂时不可用。") from None


def filters(q, now, demo, *, sessions):
    """Compose SQL from constant clauses. Bind all client values independently."""
    test = ["e.is_demo=%s"]
    args = [demo]

    def add(clause, value):
        if value is not None:
            test.append(clause)
            args.append(value)

    add("e.city=%s", q.city)
    if sessions:
        add("a.category=%s", q.category)
        add("%s=ANY(a.subjects)", q.subject)
    if isinstance(q, AuctionSessionsQuery):
        add("a.event_id=%s", q.event_id)
        if q.date_from:
            add("a.starts_at>=%s", datetime.fromisoformat(q.date_from + "T00:00:00+08:00"))
        for day, column in ((q.date_to, "a.starts_at"), (q.ended_by, "a.ends_at")):
            if day:
                add(
                    column + "<%s",
                    datetime.fromisoformat(day + "T00:00:00+08:00") + timedelta(days=1),
                )
    if not isinstance(q, AuctionRecommendationsQuery):
        if q.q:
            pattern = "%" + q.q.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"
            columns = (
                ["a.title", "a.description", "e.title"]
                if sessions
                else ["e.title", "e.description"]
            )
            test.append("(" + " OR ".join(key + " ILIKE %s" for key in columns) + ")")
            args.extend([pattern] * len(columns))
        alias = "a" if sessions else "e"
        if q.status == "ongoing":
            add(alias + ".starts_at<=%s", now)
            add(alias + ".ends_at>%s", now)
        elif q.status == "upcoming":
            add(alias + ".starts_at>%s", now)
        elif q.status == "ended":
            add(alias + ".ends_at<=%s", now)
    return " WHERE " + " AND ".join(test), args


async def listing(db, q, now):
    demo = (
        await one(db, "SELECT NOT EXISTS(SELECT FROM app.auction_events WHERE NOT is_demo) AS demo")
    )["demo"]
    sessions = not isinstance(q, AuctionEventsQuery) or isinstance(q, AuctionSessionsQuery)
    where, params = filters(q, now, demo, sessions=sessions)
    meta = {"isDemo": demo, "asOf": iso(now)}
    if isinstance(q, AuctionRecommendationsQuery):
        sql = SESSION + SESSION_FROM + where
        rows = await many(
            db,
            sql + " AND a.ends_at>%s ORDER BY a.starts_at,a.id LIMIT %s",
            (*params, now, q.limit),
        )
        if not rows and not demo:
            rows = await many(
                db,
                sql + " AND a.ends_at<=%s ORDER BY a.ends_at DESC,a.starts_at DESC,a.id LIMIT %s",
                (*params, now, q.limit),
            )
        items = []
        for row in rows:
            item = record(row, now)
            reasons = [REASONS[item["status"]]]
            if q.city:
                reasons.append(f"符合城市：{q.city}")
            if q.category:
                reasons.append(f"符合类别：{CATEGORIES[q.category]}")
            if q.subject:
                reasons.append(f"符合题材：{q.subject}")
            items.append({"session": item, "reasons": reasons})
        return {"data": items, "meta": meta}

    base = (SESSION_FROM if sessions else EVENT_FROM) + where
    total = await one(db, "SELECT count(*) AS total" + base, params)
    order = "e.starts_at,e.id"
    if sessions:
        order = "a.starts_at DESC,a.id" if q.sort == "startDesc" else "a.starts_at,a.id"
    rows = await many(
        db,
        (SESSION if sessions else EVENT) + base + " ORDER BY " + order + " LIMIT %s OFFSET %s",
        (*params, q.page_size, (q.page - 1) * q.page_size),
    )
    return {
        "meta": meta,
        "data": [record(r, now) for r in rows],
        "total": total["total"],
        "page": q.page,
        "pageSize": q.page_size,
    }


async def details(db, key, now, *, session):
    try:
        TypeAdapter(AuctionId).validate_python(key)
    except ValidationError:
        raise invalid_query() from None
    if session:
        data = record(await one(db, SESSION + SESSION_FROM + " WHERE a.id=%s", (key,)), now)
        parent = await one(db, EVENT + EVENT_FROM + " WHERE e.id=%s", (data["eventId"],))
        related = {"event": record(parent, now)}
    else:
        data = record(await one(db, EVENT + EVENT_FROM + " WHERE e.id=%s", (key,)), now)
        rows = await many(
            db, SESSION + SESSION_FROM + " WHERE a.event_id=%s ORDER BY a.starts_at,a.id", (key,)
        )
        related = {"sessions": [record(row, now) for row in rows]}
    return {"data": data, **related, "meta": {"isDemo": data["isDemo"], "asOf": iso(now)}}


@router.get("/api/auction-events")
async def events(req: Request):
    q = parse_filter(req, AuctionEventsQuery)
    async with transaction(req, read_only=True) as db:
        return response(await listing(db, q, datetime.now(UTC)))


@router.get("/api/auction-events/{key}")
async def event(req: Request, key: str):
    async with transaction(req, read_only=True) as db:
        return response(await details(db, key, datetime.now(UTC), session=False))


@router.get("/api/auction-sessions")
async def sessions(req: Request):
    q = parse_filter(req, AuctionSessionsQuery)
    async with transaction(req, read_only=True) as db:
        return response(await listing(db, q, datetime.now(UTC)))


@router.get("/api/auction-sessions/{key}")
async def session(req: Request, key: str):
    async with transaction(req, read_only=True) as db:
        return response(await details(db, key, datetime.now(UTC), session=True))


@router.get("/api/auction-recommendations")
async def recommend(req: Request):
    q = parse_filter(req, AuctionRecommendationsQuery)
    async with transaction(req, read_only=True) as db:
        return response(await listing(db, q, datetime.now(UTC)))
