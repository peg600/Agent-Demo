"""Versioned domain results. Never project private answer fields into a binding."""

import re
from typing import Annotated, Literal

from pydantic import Field, model_validator

from .common import (
    V2,
    AuctionId,
    HttpUrl,
    Instant,
    LotId,
    Nonnegative,
    OptionalField,
    TaskId,
    TrueFlag,
    WireModel,
    text,
)
from .http import AnswerSource
from .lots import LotRef, LotSummary
from .plan import SessionBinding

_EVENT = re.compile(r"gd-[0-9]{4}-[a-z]{2}[0-9]{3}")


class SessionRef(WireModel):
    event_id: AuctionId
    session_id: AuctionId
    title: text(300, trim=True)
    source_url: HttpUrl | None

    @model_validator(mode="after")
    def belongs(self):
        if self.event_id.startswith("gd-"):
            valid = _EVENT.fullmatch(self.event_id) and self.session_id.startswith(
                self.event_id + "-"
            )
        else:
            valid = self.session_id.startswith("demo-") and self.session_id != self.event_id
        if not valid:
            raise ValueError("Session and event mismatch")
        return self


class EventRef(WireModel):
    event_id: AuctionId
    title: text(300, trim=True)
    city: text(100)
    starts_at: Instant
    ends_at: Instant
    session_count: Nonnegative
    source_url: HttpUrl | None

    @model_validator(mode="after")
    def event_only(self):
        if not self.event_id.startswith("demo-") and not _EVENT.fullmatch(self.event_id):
            raise ValueError("Not an event")
        return self


class SessionList(WireModel):
    kind: Literal["session_list"]
    mode: Literal["list", "recommend", "detail"]
    ambiguous: OptionalField[TrueFlag] = None
    sessions: list[SessionRef] = Field(max_length=5)
    lots: OptionalField[Annotated[list[LotSummary], Field(max_length=5)]] = None
    seed_lot: OptionalField[LotRef] = None
    total: Nonnegative | None

    @property
    def count(self):
        return len(self.lots if self.lots is not None else self.sessions)

    @model_validator(mode="after")
    def check_scope(self):
        if len({s.session_id for s in self.sessions}) != len(self.sessions):
            raise ValueError("Session repeated")
        if self.seed_lot and self.lots is None:
            raise ValueError("A seed lot must belong to a lot search")
        if self.lots is not None:
            if len({lot.lot_id for lot in self.lots}) != len(self.lots):
                raise ValueError("Lot repeated")
            actual = {(s.event_id, s.session_id) for s in self.sessions}
            expected = (
                set()
                if self.ambiguous
                else {(item.event_id, item.session_id) for item in self.lots}
            )
            if actual != expected:
                raise ValueError("Lot scopes do not match")
        if self.ambiguous and (self.mode != "list" or (self.total or 0) <= 1):
            raise ValueError("Only multiple choices can be ambiguous")
        if self.mode == "detail" and self.total != 1:
            raise ValueError("Details must be unique")
        if self.mode == "recommend":
            if self.total is not None:
                raise ValueError("Recommendations cannot assert full coverage")
        elif self.total is None or self.total < self.count or bool(self.total) != bool(self.count):
            raise ValueError("Invalid coverage")
        return self


class EventList(WireModel):
    kind: Literal["event_list"]
    events: list[EventRef] = Field(max_length=5)
    total: Nonnegative
    ambiguous: OptionalField[TrueFlag] = None

    @property
    def count(self):
        return len(self.events)

    @model_validator(mode="after")
    def check_events(self):
        if (
            self.count > self.total
            or bool(self.events) != bool(self.total)
            or (self.ambiguous and self.total <= 1)
            or len({e.event_id for e in self.events}) != self.count
        ):
            raise ValueError("Event coverage mismatch")
        return self


SourceIds = Annotated[list[text(200)], Field(max_length=10)]


class LotSources(WireModel):
    lot_id: LotId
    eligibility_channel: OptionalField[Literal["online", "phone"]] = None
    source_ids: SourceIds


class Coverage(WireModel):
    scope: SessionRef
    lot_ids: OptionalField[Annotated[list[LotId], Field(max_length=5)]] = None
    missing_lot_ids: OptionalField[Annotated[list[LotId], Field(min_length=1, max_length=5)]] = None
    lot_sources: OptionalField[Annotated[list[LotSources], Field(max_length=5)]] = None
    source_ids: SourceIds

    @model_validator(mode="after")
    def check_lot_sources(self):
        missing = self.missing_lot_ids or []
        ids = set(self.lot_ids or [])
        if not set(missing) <= ids or len(set(missing)) != len(missing):
            raise ValueError("Unknown lot gap")
        links = self.lot_sources or []
        if len({link.lot_id for link in links}) != len(links) or any(
            link.lot_id not in ids or not set(link.source_ids) <= set(self.source_ids)
            for link in links
        ):
            raise ValueError("Invalid lot evidence")
        return self


class PolicyData(WireModel):
    kind: Literal["policy"]
    selection: OptionalField[Literal["no_match", "truncated", "ambiguous"]] = None
    conflict: OptionalField[TrueFlag] = None
    coverage: list[Coverage] = Field(max_length=20)

    @model_validator(mode="after")
    def check_coverage(self):
        if len({row.scope.session_id for row in self.coverage}) != len(self.coverage):
            raise ValueError("Duplicate policy scope")
        if self.selection in ("no_match", "ambiguous") and self.coverage:
            raise ValueError("Unresolved scope must have no coverage")
        if self.selection == "truncated" and not self.coverage:
            raise ValueError("Truncation must preserve a prefix")
        return self


def policy_outcome(data, source_count):
    if data.selection == "ambiguous":
        return "need_clarification"
    if data.selection == "no_match":
        return "no_match"
    if not source_count:
        return "insufficient_evidence"
    if (
        data.conflict
        or data.selection == "truncated"
        or any(not row.source_ids or row.missing_lot_ids for row in data.coverage)
    ):
        return "partial"
    return "answered"


def catalogue_outcome(data):
    if data.ambiguous:
        return "need_clarification"
    if not data.count:
        return "no_match"
    return "partial" if data.total is not None and data.total > data.count else "answered"


class PublicAnswer(WireModel):
    answer: text(20000)
    sources: list[AnswerSource] = Field(max_length=50)
    feedback: OptionalField[Literal["no_evidence", "feedback"]] = None


class DomainAnswer(PublicAnswer):
    schema_version: V2
    task_id: TaskId
    outcome: Literal[
        "answered", "no_match", "partial", "insufficient_evidence", "need_clarification"
    ]
    data: SessionList | EventList | PolicyData = Field(discriminator="kind")

    @model_validator(mode="after")
    def consistency(self):
        if not isinstance(self.data, PolicyData):
            if self.sources or self.outcome != catalogue_outcome(self.data):
                raise ValueError("Invalid catalogue result")
            return self
        ids = {s.id for s in self.sources}
        covered = {s for row in self.data.coverage for s in row.source_ids}
        if (
            len(ids) != len(self.sources)
            or (self.data.coverage and covered != ids)
            or (self.data.selection in ("no_match", "ambiguous") and ids)
            or (self.data.conflict and not ids)
            or self.outcome != policy_outcome(self.data, len(ids))
        ):
            raise ValueError("Policy outcome and evidence do not match")
        return self


def validate_answer(value, *, task_id=None, allow_legacy=False):
    if allow_legacy and isinstance(value, dict) and "schemaVersion" not in value:
        return PublicAnswer.model_validate(value).wire()
    answer = DomainAnswer.model_validate(value)
    if task_id is not None and answer.task_id != task_id:
        raise ValueError("Answer does not belong to this task")
    return answer.wire()


def condition_met(task, result):
    when = task.get("runWhen")
    if not when:
        return True
    try:
        answer = DomainAnswer.model_validate(result)
    except ValueError:
        return False
    return (
        when["task"] == answer.task_id
        and isinstance(answer.data, PolicyData)
        and answer.outcome == "insufficient_evidence"
        and not answer.data.selection
    )


def project_session_scopes(bindings, results):
    sessions = {}
    lots = {}
    ambiguous = False
    truncated = False
    for raw in bindings:
        key = SessionBinding.model_validate(raw).from_task
        answer = DomainAnswer.model_validate(results.get(key))
        data = answer.data
        if answer.task_id != key or isinstance(data, PolicyData):
            raise ValueError("Missing matching catalogue task result")
        if isinstance(data, EventList):
            ambiguous |= data.total > 0
            continue
        if data.ambiguous:
            ambiguous = True
            continue
        truncated |= data.total is not None and data.total > data.count
        for session in data.sessions:
            sessions[session.session_id] = session.wire()
        for item in data.lots or []:
            prior = lots.get(item.lot_id)
            if prior and (
                prior["recordVersion"] != item.record_version
                or prior["sessionId"] != item.session_id
            ):
                raise ValueError("Inconsistent lot versions")
            lots[item.lot_id] = item.wire()
    return {
        "ambiguous": ambiguous,
        "truncated": truncated,
        "sessions": list(sessions.values()),
        "lots": list(lots.values()),
    }


def matches_policy_scopes(data, bindings, results):
    policy = PolicyData.model_validate(data)
    if not bindings:
        return not policy.selection and not policy.coverage
    projection = project_session_scopes(bindings, results)
    sessions = projection["sessions"]
    if projection["ambiguous"]:
        return policy.selection == "ambiguous"
    if not sessions:
        return policy.selection == "no_match"
    if len(policy.coverage) > len(sessions):
        return False
    shortened = projection["truncated"] or len(policy.coverage) < len(sessions)
    if policy.selection != ("truncated" if shortened else None):
        return False
    for index, row in enumerate(policy.coverage):
        if row.scope.wire() != sessions[index]:
            return False
        if row.lot_ids is not None:
            available = {
                lot["lotId"]
                for lot in projection["lots"]
                if lot["sessionId"] == row.scope.session_id
            }
            if len(row.lot_ids) != len(available) or set(row.lot_ids) != available:
                return False
    return True
