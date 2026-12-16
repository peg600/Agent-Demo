import asyncio
import json
import sys

import httpx

from gard.observe import batch, event_record, export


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
        sent.append(json.loads(req.content))
        return httpx.Response(207, json={"errors": []})

    monkeypatch.delenv("GARD_TRACE_PUBLIC", raising=False)
    await export(record, transport=httpx.MockTransport(response))
    assert not sent
    monkeypatch.setenv("GARD_TRACE_PUBLIC", "fixture")
    monkeypatch.setenv("GARD_TRACE_SECRET", "fixture")
    await export(record, transport=httpx.MockTransport(response))
    assert sent[0]["batch"][1]["body"]["usage"]["input"] == 7
    assert sent[0]["batch"][1]["body"]["metadata"]["parents"]


async def test_observer_failure_does_not_change_response(monkeypatch, capsys):
    monkeypatch.setenv("GARD_TRACE_PUBLIC", "fixture")
    monkeypatch.setenv("GARD_TRACE_SECRET", "fixture")
    await export(
        event_record({"runId": "r"}), transport=httpx.MockTransport(lambda r: httpx.Response(500))
    )
    assert "delivery_failed" in capsys.readouterr().out


async def test_api_and_two_workers_emit_joinable_records():
    program = """
import asyncio, json, os, sys, httpx
from gard.observe import event_record, export

def receive(req):
    print(json.dumps([os.getpid(),json.loads(req.content)["batch"][1]["body"]]))
    return httpx.Response(207,json={"errors":[]})

os.environ.update(GARD_TRACE_PUBLIC="test",GARD_TRACE_SECRET="test")
i = int(sys.argv[1])
event = {"runId":"synthetic", "name":"turn"} if not i else {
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
    assert records[2][1]["metadata"]["parents"] == [records[1][1]["metadata"]["task"]]
    assert records[2][1]["metadata"]["leaseAttempt"] == 2
    assert records[2][1]["usage"]["input"] == 32
