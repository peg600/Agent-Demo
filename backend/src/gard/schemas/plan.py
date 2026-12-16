"""Model proposals carry no execution privileges. The host derives a validated DAG."""

import re
import unicodedata
from typing import Annotated, Literal

from pydantic import Field, model_validator

from .catalogue import Category, Status, Subject
from .common import V2, AuctionId, Day, OptionalField, TaskId, WireModel, text
from .lots import LotRef, LotRequest


class Arguments(WireModel):
    page: int | None = Field(default=None, ge=1, le=1000)
    lot: LotRequest | None = None
    intent: Literal["events", "sessions", "session_detail"] | None = None
    event_query: text(100, trim=True) | None = None
    q: text(100, 0) | None
    city: text(40, 0) | None
    category: Category | None
    subject: Subject | None = None
    status: Status | None
    date_from: Day | None
    date_to: Day | None
    ended_by: Day | None = None
    recommend: bool

    @model_validator(mode="after")
    def check_dates(self):
        if self.date_from and self.date_to and self.date_from > self.date_to:
            raise ValueError("Invalid date interval")
        return self


class SessionBinding(WireModel):
    from_task: TaskId
    select: Literal["sessionScopes"]
    alias: Literal["scope"] = Field(alias="as")


class Synthesis(WireModel):
    catalogue: TaskId
    policy: OptionalField[TaskId] = None
    channel: Literal["remote", "online", "telephone"]


class ScopeLookup(WireModel):
    q: text(100, trim=True)
    event_query: text(100, trim=True) | None


class RunWhen(WireModel):
    task: TaskId
    outcomes: list[Literal["insufficient_evidence"]] = Field(min_length=1, max_length=1)


class DependencyRequest(WireModel):
    type: Literal["needs_dependency"]
    target: Literal["auction", "policy"]
    missing: Literal["sessionScopes", "applicableTerms"]
    purpose: Literal["policy_scope", "remote_eligibility"]
    from_task: OptionalField[TaskId] = None

    @model_validator(mode="after")
    def allowed_grant(self):
        if self.target == "auction":
            valid = (
                self.missing == "sessionScopes"
                and self.purpose == "policy_scope"
                and not self.from_task
            )
        else:
            valid = (
                self.missing == "applicableTerms"
                and self.purpose == "remote_eligibility"
                and self.from_task
            )
        if not valid:
            raise ValueError("Illegal dependency grant")
        return self


class ProposedTask(WireModel):
    task_id: TaskId
    type: Literal["knowledge", "auction", "clarify", "consultation"]
    depends_on: list[TaskId] = Field(max_length=5)
    question: text(2000)
    arguments: Arguments
    visibility: Literal["internal", "user"] | None = None


class Proposal(WireModel):
    tasks: list[ProposedTask] = Field(min_length=1, max_length=5)


class Task(ProposedTask):
    type: Literal["knowledge", "auction", "clarify", "consultation", "synthesis"]
    schema_version: OptionalField[V2] = None
    plan_revision: OptionalField[Annotated[int, Field(ge=1, le=6)]] = None
    combine: OptionalField[Synthesis] = None
    selected_event: OptionalField[AuctionId] = None
    selected_session: OptionalField[AuctionId] = None
    selected_lot: OptionalField[LotRef] = None
    scope_lookup: OptionalField[ScopeLookup] = None
    run_when: OptionalField[RunWhen] = None
    bindings: OptionalField[Annotated[list[SessionBinding], Field(max_length=5)]] = None


def eligibility_question(channel: str) -> str:
    label = {"remote": "远程", "online": "网络", "telephone": "电话"}[channel]
    return f"哪些候选拍品所属专场明确允许竞买人{label}竞投？请核对适用条件和例外。"


def _check_synthesis(task: Task, by_id: dict[str, Task]):
    spec = task.combine
    if task.type != "synthesis":
        if spec:
            raise ValueError("Only a synthesis task may combine results")
        return
    if not spec or not task.schema_version or task.visibility == "internal":
        raise ValueError("Missing synthesis metadata")
    expected = {spec.catalogue}
    if spec.policy:
        expected.add(spec.policy)
    if set(task.depends_on) != expected:
        raise ValueError("Unexpected synthesis dependency")
    catalogue = by_id[spec.catalogue]
    if (
        catalogue.type != "auction"
        or catalogue.visibility != "internal"
        or not catalogue.arguments.lot
    ):
        raise ValueError("Synthesis requires an internal catalogue")
    if spec.policy:
        rule = by_id[spec.policy]
        if (
            rule.type != "knowledge"
            or rule.depends_on != [spec.catalogue]
            or rule.question != eligibility_question(spec.channel)
        ):
            raise ValueError("Unexpected eligibility policy")


def _scopes(task: ProposedTask, by_id):
    return (
        [key for key in task.depends_on if by_id[key].type == "auction"]
        if task.type == "knowledge"
        else []
    )


def _check_task(task: Task, by_id: dict[str, Task]):
    parents = set(task.depends_on)
    if (
        len(parents) != len(task.depends_on)
        or task.task_id in parents
        or not parents <= by_id.keys()
    ):
        raise ValueError("Invalid direct dependencies")
    _check_synthesis(task, by_id)
    args = task.arguments
    if not task.schema_version:
        if (
            task.bindings is not None
            or task.run_when
            or task.visibility
            or task.plan_revision
            or args.page
            or task.selected_session
            or task.selected_event
            or task.selected_lot
            or task.scope_lookup
            or args.lot
        ):
            raise ValueError("Legacy tasks cannot supply v2 fields")
        return
    if task.scope_lookup and (task.type != "knowledge" or parents or task.bindings):
        raise ValueError("Only an unbound policy may request scope lookup")
    if (task.selected_session or task.selected_event or task.selected_lot or args.lot) and (
        task.type != "auction" or args.intent == "events" or (task.selected_lot and not args.lot)
    ):
        raise ValueError("Selection cannot apply to this task")
    if args.page and task.type != "auction":
        raise ValueError("Only catalogue tasks may use paging")
    if task.type == "auction":
        if args.intent == "events" and any(
            (
                args.category,
                args.subject,
                args.date_from,
                args.date_to,
                args.ended_by,
                args.recommend,
                args.q and args.event_query,
            )
        ):
            raise ValueError("Event search cannot drop session filters")
        if args.intent == "session_detail" and args.recommend:
            raise ValueError("Details cannot be inferred from recommendations")
    if task.type == "knowledge" and any(by_id[p].arguments.intent == "events" for p in parents):
        raise ValueError("A sale cannot substitute for a session")
    children = [t for t in by_id.values() if task.task_id in t.depends_on]
    if task.run_when:
        trigger = task.run_when.task
        if (
            task.type != "consultation"
            or trigger not in parents
            or by_id[trigger].type != "knowledge"
            or children
            or not (parents - {trigger}) <= set(_scopes(by_id[trigger], by_id))
        ):
            raise ValueError("Only a terminal consultation may depend on a bound policy gap")
    if task.visibility == "internal":
        locator = (
            task.type == "auction"
            and args.intent != "events"
            and any(t.type in {"knowledge", "synthesis"} for t in children)
        )
        evidence = task.type == "knowledge" and any(
            t.type == "synthesis" and t.combine and t.combine.policy == task.task_id
            for t in children
        )
        if not (locator or evidence):
            raise ValueError("Cannot hide a standalone task")
    if [b.from_task for b in task.bindings or []] != _scopes(task, by_id):
        raise ValueError("Binding must exactly match direct auction dependencies")


class Plan(WireModel):
    tasks: list[Task] = Field(min_length=1, max_length=5)

    @model_validator(mode="after")
    def graph(self):
        by_id = {task.task_id: task for task in self.tasks}
        if len(by_id) != len(self.tasks):
            raise ValueError("Duplicate task")
        if len({task.schema_version for task in self.tasks}) != 1:
            raise ValueError("Mixed schema versions")
        if sum(t.type == "consultation" for t in self.tasks) > 1:
            raise ValueError("At most one consultation is allowed")
        for task in self.tasks:
            _check_task(task, by_id)
        self.ordered()
        return self

    def ordered(self):
        done = {}
        while len(done) < len(self.tasks):
            ready = next(
                (
                    t
                    for t in self.tasks
                    if t.task_id not in done and set(t.depends_on) <= done.keys()
                ),
                None,
            )
            if not ready:
                raise ValueError("Cyclic dependency")
            done[ready.task_id] = ready
        return list(done.values())


def consultation_intent(question: str) -> str:
    text_value = re.sub(r"\s", "", unicodedata.normalize("NFKC", question))
    gap = re.compile(
        r"查不到|查不出|未查到|没(?:有)?查到|没(?:有)?写|未写|未列明|没(?:有)?说明|没(?:有)?明确|无(?:法|从)确认|不能确认|不能确定|不明确|不清楚|不确定|写不清|资料不足|证据不足|没有资料|缺少资料|没有依据|没(?:有)?找到|未找到|没有答案"
    )
    request = re.search(
        r"(?:帮我|请|想要?|我要|我需要|为我|给我|替我|麻烦|然后|就|才|再|^)(?:帮我|为我|替我|给我)?(?:预约|约个(?:客服|咨询)|安排(?:客服|咨询))",
        text_value,
    )
    if not request:
        return "none"
    action = gap.sub("", text_value, count=1)
    refused = r"(?:不|勿|别|暂缓|取消|拒绝|无需|禁止|未授权).{0,10}(?:预约|安排|约个)|(?:如何|怎么|怎样|是否|能否|能不能|可以).{0,6}预约|预约.{0,10}(?:流程|步骤|准备|需要|要什么|是什么意思|怎么办|吗[？?]?$|要不要|收费)|(?:举例|示例|假设|翻译|引用|复述).{0,24}预约"
    unsupported = r"预约后.{0,8}(?:怎么|如何|取消|能否)|(?:低于|高于|超过|大于|小于|不少于|不高于|不超过|有空|有名额|查到|找到).{0,20}(?:再|就|才)(?:帮我|为我|替我|给我)?预约"
    if re.search(refused, action) or re.search(unsupported, action):
        return "none"
    if gap.search(text_value[: request.start()]):
        return "missing_evidence"
    if gap.search(text_value) or re.search(
        "如果|要是|假如|若|除非|只有|否则|前提|才预约|才帮|就帮我预约|再帮我预约", text_value
    ):
        return "none"
    return "explicit"


def consultation_permitted(question, task):
    if task["type"] != "consultation" or task.get("schemaVersion") != 2:
        return True
    return consultation_intent(question) == (
        "missing_evidence" if task.get("runWhen") else "explicit"
    )


def validate_plan(value, *, mode="standard", maximum=5, allow_legacy=False, order="generated"):
    plan = Plan.model_validate(value)
    if mode not in ("read_only", "standard") or order not in ("generated", "dependency"):
        raise ValueError("Invalid execution mode or plan order")
    if type(maximum) is not int or len(plan.tasks) > maximum:
        raise ValueError("Task limit exceeded")
    if not allow_legacy and not plan.tasks[0].schema_version:
        raise ValueError("Unversioned plans are read-only legacy data")
    if mode == "read_only" and any(t.type == "consultation" for t in plan.tasks):
        raise ValueError("Consultations require standard mode")
    return [t.wire() for t in (plan.tasks if order == "generated" else plan.ordered())]


def compile_plan(value, question, *, mode="standard", maximum=5, order="generated"):
    """Compile only allowed model fields. Persisted plans instead enter validate_plan."""
    proposal = Proposal.model_validate(value)
    by_id = {t.task_id: t for t in proposal.tasks}
    result = []
    for task in proposal.tasks:
        if not set(task.depends_on) <= by_id.keys():
            raise ValueError("Unknown dependency")
        item = {**task.wire(), "schemaVersion": 2}
        scopes = _scopes(task, by_id)
        if scopes:
            item["bindings"] = [
                {"fromTask": key, "select": "sessionScopes", "as": "scope"} for key in scopes
            ]
        if task.type == "consultation":
            if consultation_intent(question) == "missing_evidence":
                policies = [by_id[key] for key in task.depends_on if by_id[key].type == "knowledge"]
                if len(policies) != 1 or not set(policies[0].depends_on) <= by_id.keys():
                    raise ValueError("A conditional consultation must identify one rule trigger")
                item["runWhen"] = {
                    "task": policies[0].task_id,
                    "outcomes": ["insufficient_evidence"],
                }
                parents = _scopes(policies[0], by_id)
                if (
                    len(parents) == 1
                    and by_id[parents[0]].arguments.intent == "session_detail"
                    and parents[0] not in item["dependsOn"]
                ):
                    item["dependsOn"].append(parents[0])
            if not consultation_permitted(question, item):
                raise ValueError("No explicit consultation request")
        result.append(item)
    return validate_plan({"tasks": result}, mode=mode, maximum=maximum, order=order)
