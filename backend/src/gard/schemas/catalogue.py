"""Public catalogue filters and release-manifest identities."""

from datetime import datetime
from typing import Annotated, Literal

from pydantic import Field, model_validator

from .common import (
    AuctionId,
    Day,
    HttpUrl,
    Instant,
    LotId,
    Nonnegative,
    OptionalField,
    WireModel,
    query_number,
    text,
)

Category = Literal["painting", "porcelain", "jewelry", "wine", "books", "contemporary", "other"]
Status = Literal["upcoming", "ongoing", "ended"]
Subject = Literal[
    "金石",
    "文房",
    "家具",
    "漆器",
    "赏石",
    "沉香",
    "篆刻",
    "当代艺术",
    "二十世纪艺术",
    "瓷器",
    "紫砂",
    "鼻烟壶",
    "玉器",
    "工艺品",
    "织绣",
    "西洋古董",
    "茶具",
    "铜器",
    "御瓷",
    "佛教艺术",
    "珠宝",
    "翡翠",
    "黄金饰品",
    "钟表",
    "银器",
    "近现代书画",
    "古代书画",
    "孙中山专题",
    "当代书画",
    "酒",
    "白酒",
    "茅台酒",
    "五粮液",
    "茶",
    "普洱茶",
    "葡萄酒",
    "威士忌",
    "信札",
    "写本",
    "古籍",
    "碑帖",
    "邮品",
    "钱币",
    "签名收藏",
    "卡牌",
]


class AuctionEventsQuery(WireModel):
    page: query_number(1, 10000) = 1
    page_size: query_number(1, 50) = 12
    q: OptionalField[text(100, 0, trim=True)] = None
    city: OptionalField[text(40, trim=True)] = None
    status: OptionalField[Status] = None


class AuctionSessionsQuery(AuctionEventsQuery):
    event_id: OptionalField[AuctionId] = None
    category: OptionalField[Category] = None
    subject: OptionalField[Subject] = None
    date_from: OptionalField[Day] = None
    date_to: OptionalField[Day] = None
    ended_by: OptionalField[Day] = None
    sort: Literal["startAsc", "startDesc"] = "startAsc"

    @model_validator(mode="after")
    def check_range(self):
        if self.date_from and self.date_to and self.date_from > self.date_to:
            raise ValueError("dateFrom must not exceed dateTo")
        return self


class AuctionRecommendationsQuery(WireModel):
    city: OptionalField[text(40, trim=True)] = None
    category: OptionalField[Category] = None
    subject: OptionalField[Subject] = None
    limit: query_number(1, 10) = 4


class AuctionRecord(WireModel):
    id: AuctionId
    title: str
    starts_at: Instant
    ends_at: Instant
    description: str
    is_demo: bool
    source_note: str
    source_url: HttpUrl | None


class AuctionEventRecord(AuctionRecord):
    city: str
    venue: str
    address: str
    preview_starts_at: Instant | None
    preview_ends_at: Instant | None


class AuctionSessionRecord(AuctionRecord):
    event_id: AuctionId
    category: Category
    subjects: list[Subject] = Field(default_factory=list)
    hall: str | None
    lot_count: Nonnegative | None


class AuctionEvent(AuctionEventRecord):
    status: Status
    session_count: Nonnegative


class AuctionSession(AuctionSessionRecord):
    status: Status
    event_title: str
    city: str
    venue: str


class CatalogueMeta(WireModel):
    is_demo: bool
    as_of: Instant


class Pagination(WireModel):
    total: Nonnegative
    page: int
    page_size: int
    meta: CatalogueMeta


class AuctionEventsResponse(Pagination):
    data: list[AuctionEvent]


class AuctionSessionsResponse(Pagination):
    data: list[AuctionSession]


class AuctionEventDetailResponse(WireModel):
    data: AuctionEvent
    sessions: list[AuctionSession]
    meta: CatalogueMeta


class AuctionSessionDetailResponse(WireModel):
    data: AuctionSession
    event: AuctionEvent
    meta: CatalogueMeta


class Recommendation(WireModel):
    session: AuctionSession
    reasons: list[str]


class AuctionRecommendationsResponse(WireModel):
    data: list[Recommendation]
    meta: CatalogueMeta


class PolicyAudience(WireModel):
    role: OptionalField[Literal["buyer", "seller"]] = None
    channel: OptionalField[
        Literal["onsite", "online", "phone", "written", "instant", "simulcast"]
    ] = None


class UnknownScope(WireModel):
    kind: Literal["unknown"]


class GeneralScope(PolicyAudience):
    kind: Literal["general"]


class EventScope(PolicyAudience):
    kind: Literal["event"]
    event_id: AuctionId


class SessionScope(PolicyAudience):
    kind: Literal["session"]
    event_id: AuctionId
    session_id: AuctionId
    lot_id: OptionalField[LotId] = None


KnowledgeScope = Annotated[
    UnknownScope | GeneralScope | EventScope | SessionScope, Field(discriminator="kind")
]


class Source(WireModel):
    document_id: text(200)
    dataset_id: text(200)
    title: text(300)
    version: text(100)
    url: HttpUrl | None
    scope: OptionalField[KnowledgeScope] = None
    approved: bool
    effective_at: Instant
    expires_at: Instant

    @model_validator(mode="after")
    def window(self):
        if datetime.fromisoformat(self.effective_at) >= datetime.fromisoformat(self.expires_at):
            raise ValueError("Empty release window")
        return self


class SourceManifest(WireModel):
    sources: list[Source] = Field(max_length=1000)

    @model_validator(mode="after")
    def identities(self):
        if len({s.document_id for s in self.sources}) != len(self.sources):
            raise ValueError("Duplicate published document")
        return self
