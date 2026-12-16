"""Metadata-only runtime telemetry. Never retain user inputs, outputs, SQL or model reasoning."""

import asyncio
import json
import os
import re
from hashlib import sha256
from time import time_ns
from uuid import uuid4

import httpx

_pending = set()


def tag(value):
    return sha256(str(value).encode()).hexdigest()[:32] if value else None


def label(value):
    return (
        value
        if isinstance(value, str) and re.fullmatch(r"[A-Za-z_][A-Za-z0-9_.-]{0,79}", value)
        else "other"
    )


def event_record(event):
    owner = event.get("owner", {})
    trace_id = tag(owner.get("run_id") or owner.get("job_id") or event.get("runId"))
    metadata = {
        k: label(event[k])
        for k in ("kind", "agent", "name", "promptVersion", "status", "errorClass", "outcome")
        if k in event
    }
    for key in ("durationMs", "input_tokens", "output_tokens", "total_tokens", "attempt", "count"):
        if type(event.get(key)) is int and event[key] >= 0:
            metadata[key] = event[key]
    metadata.update(
        task=tag(owner.get("task_id") or owner.get("item_id")),
        parents=[tag(i) for i in owner.get("parents", [])][:5],
        owner=label(owner.get("kind")),
        leaseAttempt=owner.get("attempt", 0),
    )
    return {"trace": trace_id, "metadata": metadata}


def batch(record):
    """OTLP/HTTP JSON. Correlate workers without putting raw run or task IDs on the wire."""
    trace_id = record["trace"]
    meta = record["metadata"]
    finish = time_ns()
    start = finish - meta.get("durationMs", 0) * 1_000_000
    kind = meta.get("kind")
    attrs = {
        "langfuse.trace.name": "gard-python",
        "langfuse.observation.type": {"model": "generation", "tool": "tool"}.get(kind, "span"),
    }
    for key, value in meta.items():
        if value is not None:
            attrs["langfuse.observation.metadata." + key] = (
                value if isinstance(value, str) else json.dumps(value)
            )
    if kind == "model":
        attrs["langfuse.observation.model.name"] = label(os.getenv("DEEPSEEK_CHAT_MODEL"))
        attrs["langfuse.observation.usage_details"] = json.dumps(
            {"input": meta.get("input_tokens", 0), "output": meta.get("output_tokens", 0)}
        )

    def attribute(key, text):
        return {"key": key, "value": {"stringValue": text}}

    root = tag("message:" + trace_id)[:16]
    is_receipt = kind == "api" and meta.get("status") != "duplicate"
    span = {
        "traceId": trace_id,
        "spanId": root if is_receipt else uuid4().hex[:16],
        "name": meta.get("name", "workflow"),
        "kind": 1,
        "startTimeUnixNano": str(start),
        "endTimeUnixNano": str(finish),
        "attributes": [attribute(k, v) for k, v in attrs.items()],
        "status": {"code": 2 if meta.get("errorClass") else 1},
    }
    if not is_receipt and meta.get("owner") != "ingestion":
        span["parentSpanId"] = root
    scope = {"scope": {"name": "gard"}, "spans": [span]}
    return {
        "resourceSpans": [
            {
                "resource": {"attributes": [attribute("service.name", "gard-python")]},
                "scopeSpans": [scope],
            }
        ]
    }


async def export(record, *, transport=None):
    if not record["trace"]:
        return
    keys = (os.getenv("GARD_TRACE_PUBLIC"), os.getenv("GARD_TRACE_SECRET"))
    if not all(keys):
        return
    try:
        async with httpx.AsyncClient(
            transport=transport, auth=keys, timeout=2, trust_env=False
        ) as client:
            response = await client.post(
                "http://host.docker.internal:3000/api/public/otel/v1/traces", json=batch(record)
            )
            response.raise_for_status()
            data = response.json() if response.content else {}
            if int(data.get("partialSuccess", {}).get("rejectedSpans", 0)) or data.get("errors"):
                raise ValueError
    except (httpx.HTTPError, ValueError, AttributeError):
        print('{"telemetry":"delivery_failed"}', flush=True)


def trace(event):
    record = event_record(event)
    if event.get("where"):
        record["where"] = [p for p in event["where"] if re.fullmatch(r"[a-z_]+\.py:\d+", p)]
    print(json.dumps(record), flush=True)
    if os.getenv("GARD_TRACE_PUBLIC") and len(_pending) < 32:
        task = asyncio.create_task(export(record))
        _pending.add(task)
        task.add_done_callback(_pending.discard)
