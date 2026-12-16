"""Catalogue inputs, citations, and extracted positions use the same wire identity."""

from typing import Annotated, Literal
from urllib.parse import parse_qs, urlsplit

from pydantic import Field, model_validator

from gard.digests import utf16_slice
from gard.probes import valid_vector

from .common import Digest, HttpUrl, LotId, OptionalField, Positive, WireModel, text, utf16_length

EventId = Annotated[str, Field(pattern="^gd-[0-9]{4}-[a-z]{2}[0-9]{3}$")]
SessionId = Annotated[str, Field(pattern="^gd-[0-9]{4}-[a-z]{2}[0-9]{3}-[0-9]{3}-[0-9]{3}$")]
Year = Annotated[int, Field(ge=1, le=9999)]
Title = text(300, trim=True)
Search = text(500, trim=True)
Exclusions = Annotated[list[Positive], Field(max_length=50)]


class LotRef(WireModel):
    lot_id: LotId
    record_version: Digest


class LotIdentity(WireModel):
    event_id: EventId
    session_id: SessionId
    lot_id: LotId
    item_code: Positive
    artist_name: Title
    title: Title
    creation_year: OptionalField[Year] = None
    source_url: HttpUrl = Field(max_length=1000)

    @model_validator(mode="after")
    def check_source(self):
        url = urlsplit(self.source_url)
        if not (
            self.session_id.startswith(self.event_id + "-")
            and url.scheme == "https"
            and url.netloc == "www.cguardian.com"
            and not url.fragment
            and url.path == "/auctions/item-detail"
            and parse_qs(url.query, keep_blank_values=True)
            == {
                "auctionId": [self.event_id.upper()],
                "categoryId": [self.session_id.upper()],
                "itemCode": [str(self.item_code)],
            }
        ):
            raise ValueError("Catalogue identity and source differ")
        return self


class LotSummary(LotIdentity):
    record_version: Digest


class LotPassage(WireModel):
    kind: Literal[
        "description",
        "inscription",
        "seal",
        "dedicatee",
        "provenance",
        "depiction",
        "negation",
        "age",
    ]
    quote: text(12000)

    @model_validator(mode="after")
    def nonempty(self):
        if not self.quote.strip():
            raise ValueError("Blank passage")
        return self


class LotRow(LotIdentity):
    passages: list[LotPassage] = Field(max_length=256)

    @model_validator(mode="after")
    def check_size(self):
        if sum(utf16_length(p.quote) for p in self.passages) > 100000:
            raise ValueError("Catalogue too large")
        return self


class LotFeature(WireModel):
    kind: Literal[
        "inscription",
        "seal",
        "dedicatee",
        "provenance",
        "depiction",
        "quantity",
        "negation",
        "age",
        "theme",
        "style",
    ]
    value: text(500)
    passage: int = Field(ge=0, le=255)
    start: int = Field(ge=0, le=11999)
    end: int = Field(ge=1, le=12000)
    quote: text(12000)
    basis: Literal["fact", "inference"]

    @model_validator(mode="after")
    def check_basis(self):
        inference = self.kind in ("theme", "style")
        if (
            not self.value.strip()
            or not self.quote.strip()
            or self.end - self.start != utf16_length(self.quote)
            or inference != (self.basis == "inference")
            or (not inference and self.value not in self.quote)
        ):
            raise ValueError("Feature basis or UTF-16 offsets invalid")
        return self


class LotExtraction(WireModel):
    strategy: Title
    model: Title | None
    features: list[LotFeature] = Field(max_length=1024)


class LotDocument(LotRow):
    extraction: OptionalField[LotExtraction] = None
    content_hash: Digest
    record_version: Digest
    catalogue_text: text(102000, 0)
    embedding_model: Title | None
    embedding_key: Digest | None
    vector: list[int | float] | None

    @model_validator(mode="after")
    def check_document(self):
        absent = self.vector is None
        if (
            absent != (self.embedding_model is None)
            or absent != (self.embedding_key is None)
            or (not absent and not valid_vector(self.vector))
        ):
            raise ValueError("Invalid embedding metadata")
        if self.extraction:
            for f in self.extraction.features:
                if (
                    f.passage >= len(self.passages)
                    or utf16_slice(self.passages[f.passage].quote, f.start, f.end) != f.quote
                ):
                    raise ValueError("Evidence is not a contiguous catalogue quote")
        return self


class LotRequest(WireModel):
    mode: Literal["list", "recommend", "detail", "similar"]
    title: Title | None = None
    artist_name: Title | None = None
    item_code: Positive | None = None
    creation_year: Year | None = None
    text: Search | None = None
    semantic_text: Search | None = None
    similar_artist_name: Title | None = None
    similarity_text: Search | None = None
    exclude_item_codes: Exclusions | None = None
    limit: int | None = Field(default=None, ge=1, le=5)


class LotQuery(WireModel):
    event_id: OptionalField[EventId] = None
    session_id: OptionalField[SessionId] = None
    item_code: OptionalField[Positive] = None
    artist_name: OptionalField[Title] = None
    title: OptionalField[Title] = None
    creation_year: OptionalField[Year] = None
    text: OptionalField[Search] = None
    semantic_text: OptionalField[Search] = None
    similarity_text: OptionalField[Search] = None
    exclude_item_codes: OptionalField[Exclusions] = None
    offset: OptionalField[Annotated[int, Field(ge=0, le=4999)]] = None
    exclude: list[LotId] = Field(default_factory=list, max_length=50)
    limit: int = Field(default=5, ge=1, le=20)

    @model_validator(mode="after")
    def check_ids(self):
        if (
            self.event_id
            and self.session_id
            and not self.session_id.startswith(self.event_id + "-")
        ):
            raise ValueError("Session outside auction")
        return self
