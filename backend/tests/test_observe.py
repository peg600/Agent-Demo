import asyncio
import json
import sys

import httpx

from gard.observe import batch, event_record, export


def attrs(span):
    return {a["key"]: a["value"]["stringValue"] for a in span["attributes"]}


async def test_no_messages_secrets_or_private_payloads(monkeypatch):
    event = {
        "kind": "model",
        "name": "customer_plan",
        "durationMs": 120,
        "input_tokens": 7,
        "attempt": 2,
        "owner": {
            "run_id": "private-id",
            "task_id": "private-task",
            "parents": ["private-parent"],
            "attempt": 1,
        },
        "question": "private-text",
        "args": {"contact": "secret@example.invalid"},
        "result": "private-text",
        "reasoning": "private-thought",
    }
    record = event_record(event)
    encoded = json.dumps(batch(record))
    assert "private" not in encoded and "secret" not in encoded
    assert record["trace"] == event_record({"runId": "private-id"})["trace"]
    sent = []

    def response(req):
        assert req.url.path == "/api/public/otel/v1/traces"
        sent.append(json.loads(req.content)["resourceSpans"][0]["scopeSpans"][0]["spans"][0])
        return httpx.Response(200, json={})

    monkeypatch.delenv("GARD_TRACE_PUBLIC", raising=False)
    await export(record, transport=httpx.MockTransport(response))
    assert not sent
    monkeypatch.setenv("GARD_TRACE_PUBLIC", "fixture")
    monkeypatch.setenv("GARD_TRACE_SECRET", "fixture")
    await export(record, transport=httpx.MockTransport(response))
    span = sent[0]
    assert int(span["endTimeUnixNano"]) - int(span["startTimeUnixNano"]) == 120_000_000
    assert json.loads(attrs(span)["langfuse.observation.usage_details"])["input"] == 7
    assert json.loads(attrs(span)["langfuse.observation.metadata.parents"])
    assert len(span["spanId"]) == 16 and len(span["traceId"]) == 32


async def test_observer_failure_does_not_change_response(monkeypatch, capsys):
    monkeypatch.setenv("GARD_TRACE_PUBLIC", "fixture")
    monkeypatch.setenv("GARD_TRACE_SECRET", "fixture")
    await export(
        event_record({"runId": "r"}), transport=httpx.MockTransport(lambda r: httpx.Response(500))
    )
    assert "delivery_failed" in capsys.readouterr().out
    await export(
        event_record({"runId": "r"}),
        transport=httpx.MockTransport(
            lambda r: httpx.Response(200, json={"partialSuccess": {"rejectedSpans": "1"}})
        ),
    )
    assert "delivery_failed" in capsys.readouterr().out


async def test_api_and_two_workers_emit_joinable_records():
    program = """
import asyncio, json, os, sys, httpx
from gard.observe import event_record, export

def receive(req):
    span=json.loads(req.content)["resourceSpans"][0]["scopeSpans"][0]["spans"][0]
    print(json.dumps([os.getpid(),span]))
    return httpx.Response(200,json={})

os.environ.update(GARD_TRACE_PUBLIC="test",GARD_TRACE_SECRET="test")
i = int(sys.argv[1])
event = {"runId":"synthetic", "name":"turn", "kind":"api"} if not i else {
    "kind":"model","name":"plan","durationMs":50, "input_tokens":32,
    "owner":{"run_id":"synthetic","task_id":str(i),"parents":["1"] if i==2 else [],"attempt":i}}
asyncio.run(export(event_record(event),transport=httpx.MockTransport(receive)))
"""

    async def child(i):
        proc = await asyncio.create_subprocess_exec(
            sys.executable, "-B", "-c", program, str(i), stdout=asyncio.subprocess.PIPE
        )
        data, _ = await asyncio.wait_for(proc.communicate(), timeout=20)
        assert proc.returncode == 0
        return json.loads(data)

    records = await asyncio.gather(*(child(i) for i in range(3)))
    assert len({pid for pid, _ in records}) == 3
    assert len({record["traceId"] for _, record in records}) == 1
    root, first, second = (span for _, span in records)
    assert "parentSpanId" not in root
    assert first["parentSpanId"] == second["parentSpanId"] == root["spanId"]
    prefix = "langfuse.observation.metadata."
    assert json.loads(attrs(second)[prefix + "parents"]) == [attrs(first)[prefix + "task"]]
    assert attrs(second)[prefix + "leaseAttempt"] == "2"
    assert json.loads(attrs(second)["langfuse.observation.usage_details"])["input"] == 32
