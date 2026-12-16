"""One lease-scoped runtime per planner, chat task or offline step."""

import asyncio
import inspect
import math
from collections.abc import Awaitable, Callable
from contextlib import suppress
from dataclasses import dataclass
from time import monotonic
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, TypeAdapter, ValidationError

from gard.digests import action_hash

Role = Literal["supervisor", "auction", "policy", "ingestion"]


class Fault(Exception):
    def __init__(self, code: str, *, retryable=False):
        super().__init__(code)
        self.code = code
        self.retryable = retryable


class Owner(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, frozen=True)
    kind: Literal["chat", "planning", "ingestion"]
    run_id: str = ""
    task_id: str = ""
    job_id: str = ""
    item_id: str = ""
    step_id: str = ""
    parents: tuple[str, ...] = ()
    attempt: int = 1


@dataclass(frozen=True)
class Tool:
    name: str
    roles: tuple[Role, ...]
    inputs: Any
    outputs: Any
    execute: Callable[[Any], Awaitable]


class Decision(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    type: Literal["call_tool", "finish", "request_help"]
    name: str | None = None
    input: dict | None = None
    reason: str | None = Field(default=None, min_length=1, max_length=500)
    result: dict | None = None


def validate(schema, value, code="INVALID_OUTPUT"):
    try:
        return TypeAdapter(schema).validate_python(value, strict=True)
    except ValidationError:
        raise Fault(code) from None


def wire(value):
    if isinstance(value, list | tuple):
        return [wire(item) for item in value]
    if isinstance(value, dict):
        return {key: wire(item) for key, item in value.items()}
    return (
        value.model_dump(mode="json", by_alias=True, exclude_unset=True)
        if isinstance(value, BaseModel)
        else value
    )


class Runtime:
    def __init__(
        self,
        role: Role,
        owner: Owner,
        *,
        tools=(),
        allowed=(),
        host=(),
        reserve=None,
        journal=None,
        model=None,
        deadline: float,
        max_tools=5,
        max_rounds=4,
        timeout=15.0,
        revision=lambda: "",
        observe=None,
        prompt="v1",
    ):
        if (
            role not in ("supervisor", "auction", "policy", "ingestion")
            or (role == "ingestion") != (owner.kind == "ingestion")
            or (owner.kind == "planning" and role != "supervisor")
            or (
                owner.kind == "ingestion"
                and (not owner.job_id or not owner.step_id or owner.run_id or owner.task_id)
            )
            or (
                owner.kind != "ingestion"
                and (not owner.run_id or owner.job_id or owner.item_id or owner.step_id)
            )
            or ((owner.kind == "chat") != bool(owner.task_id))
        ):
            raise Fault("OWNER_MISMATCH")
        if (
            type(max_tools) is not int
            or max_tools < 0
            or type(max_rounds) is not int
            or max_rounds < 1
            or not math.isfinite(deadline)
            or not 0 < timeout <= 2147483
        ):
            raise Fault("INVALID_INPUT")
        self.role, self.owner, self.prompt = role, owner, prompt
        self.reserve, self.model, self.revision, self.observe = reserve, model, revision, observe
        self.deadline, self.timeout = deadline, timeout
        self.max_tools, self.max_rounds = max_tools, max_rounds
        if (journal is None) == (reserve is None) or (journal and role != "ingestion"):
            raise Fault("INVALID_INPUT")
        self.journal = journal
        self.calls = 0
        self.seen = set()
        self.registry = {}
        self.events = []
        self.notifications = set()
        for tool in tools:
            if role in tool.roles and tool.name in allowed and tool.name in host:
                if tool.name in self.registry:
                    raise Fault("INVALID_INPUT")
                self.registry[tool.name] = tool

    def _notify(self, evt):
        self.events.append(evt)
        if self.observe:
            with suppress(Exception):  # optional telemetry must not break delivery
                value = self.observe(evt)
                if inspect.isawaitable(value):

                    async def send():
                        with suppress(Exception):
                            await value

                    task = asyncio.create_task(send())
                    self.notifications.add(task)
                    task.add_done_callback(self.notifications.discard)

    async def attempt(self, kind, name, callback, number=1):
        started = monotonic()
        end = min(self.deadline, started + self.timeout)
        event = {
            "owner": self.owner.model_dump(),
            "kind": kind,
            "agent": self.role,
            "name": name,
            "promptVersion": self.prompt,
            "attempt": number,
            "status": "error",
        }
        try:
            async with asyncio.timeout_at(asyncio.get_running_loop().time() + end - started):
                if started >= end:
                    raise Fault("TIMEOUT")
                if kind == "tool":
                    self.calls += 1
                    if self.calls > self.max_tools:
                        raise Fault("BUDGET_EXHAUSTED")

                async def invoke(record):
                    if monotonic() >= end:
                        raise Fault("TIMEOUT")
                    return await callback(record)

                if self.journal:
                    result = await self.journal(event, invoke)
                else:
                    if not await self.reserve(kind):
                        raise Fault("BUDGET_EXHAUSTED")
                    result = await invoke(event)
                if monotonic() >= end:
                    raise Fault("TIMEOUT")
                event["status"] = "ok"
                return result
        except asyncio.CancelledError:
            event["status"] = "CANCELLED"
            raise
        except TimeoutError:
            event["status"] = "TIMEOUT"
            raise Fault("TIMEOUT") from None
        except Fault as exc:
            event["status"] = exc.code
            raise
        finally:
            event["durationMs"] = round(1000 * (monotonic() - started))
            self._notify(event)

    async def call(self, name, value, *, unique=True):
        tool = self.registry.get(name)
        if not tool:
            raise Fault("TOOL_FORBIDDEN")
        data = validate(tool.inputs, value, "INVALID_INPUT")
        key = action_hash([name, wire(data), self.revision()])
        if unique and key in self.seen:
            raise Fault("DUPLICATE_CALL")
        self.seen.add(key)

        async def execute(event):
            return validate(tool.outputs, await tool.execute(data))

        return await self.attempt("tool", name, execute)

    async def generate(self, name, schema, system, data, *, retry=True, max_tokens=1800):
        async def execute(event):
            if not self.model:
                raise Fault("MODEL_NOT_CONFIGURED")
            value = await self.model.generate(
                name, schema, system, data, max_tokens=max_tokens, usage=event
            )
            return validate(schema, value)

        try:
            return await self.attempt("model", name, execute)
        except Fault as exc:
            if not retry or not exc.retryable or self.deadline - monotonic() <= 0.25:
                raise
        await asyncio.sleep(0.25)
        return await self.attempt("model", name, execute, 2)

    async def run(self, system, data, result_schema):
        history = []
        tools = {name: TypeAdapter(t.inputs).json_schema() for name, t in self.registry.items()}
        for _ in range(self.max_rounds):
            choice = await self.generate(
                "agent_decision",
                Decision,
                system,
                {
                    "input": data,
                    "tools": tools,
                    "resultSchema": TypeAdapter(result_schema).json_schema(),
                    "history": history,
                },
            )
            fields = {k for k, v in wire(choice).items() if v is not None}
            if (
                choice.type == "request_help"
                and fields == {"type", "reason"}
                and choice.reason.strip()
            ):
                return wire(choice)
            if choice.type == "finish" and fields == {"type", "result"}:
                return {"type": "finish", "result": wire(validate(result_schema, choice.result))}
            if choice.type != "call_tool" or fields != {"type", "name", "input"}:
                raise Fault("INVALID_OUTPUT")
            value = await self.call(choice.name, choice.input)
            history.append({"name": choice.name, "input": choice.input, "output": wire(value)})
        raise Fault("ROUND_LIMIT")
