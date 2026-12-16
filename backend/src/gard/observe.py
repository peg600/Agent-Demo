"""Metadata-only runtime telemetry. Never retain user inputs, outputs, SQL or model reasoning."""

import asyncio
import json
import os
import re
from datetime import UTC, datetime, timedelta
from hashlib import sha256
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
    now = datetime.now(UTC)
    finish = now.isoformat()
    trace = record["trace"]
    meta = record["metadata"]
    start = (now - timedelta(milliseconds=meta.get("durationMs", 0))).isoformat()
    body = {
        "id": str(uuid4()),
        "traceId": trace,
        "name": meta.get("name", "workflow"),
        "metadata": meta,
        "startTime": start,
        "endTime": finish,
    }
    model = meta.get("kind") == "model"
    if model:
        body["usage"] = {
            "input": meta.get("input_tokens", 0),
            "output": meta.get("output_tokens", 0),
            "unit": "TOKENS",
        }
    return {
        "batch": [
            {
                "id": str(uuid4()),
                "timestamp": finish,
                "type": "trace-create",
                "body": {"id": trace, "name": "gard-python"},
            },
            {
                "id": str(uuid4()),
                "timestamp": finish,
                "type": "generation-create" if model else "span-create",
                "body": body,
            },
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
                "http://host.docker.internal:3000/api/public/ingestion", json=batch(record)
            )
            response.raise_for_status()
            if response.json().get("errors"):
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
