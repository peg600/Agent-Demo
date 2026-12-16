"""Join the receipt and worker observations. No raw IDs, questions, or responses leave this process."""

import json
from hashlib import sha256

from bench import load_cases, run
from live import Visitor

load_cases()
client = Visitor()
for _ in range(4):
    row = client.ask("painting-and-pickup")
    assert row["match"] and row["status"] == "completed"
    digest = sha256(row["run"].encode()).hexdigest()[:32]
    logs = {}
    for service in ("api-1", "worker-1", "worker-2"):
        payload = run("docker", "logs", "--since", "2m", "gard-python-app-" + service)
        logs[service] = [
            json.loads(line)["metadata"]
            for line in payload.splitlines()
            if line.startswith("{") and digest in line
        ]
    records = logs["worker-1"] + logs["worker-2"]
    responses = {r["agent"] for r in records if r.get("name") == "submit_result"}
    tools = [r for r in records if r.get("kind") == "tool"]
    assert any(r["status"] == "queued" for r in logs["api-1"])
    assert responses == {"auction", "knowledge"} and tools
    assert all(r["task"] and r["leaseAttempt"] > 0 and r["durationMs"] >= 0 for r in tools)
    print(
        json.dumps(
            {
                "events": {k: len(v) for k, v in logs.items()},
                "tools": len(tools),
                "answers": sorted(responses),
            }
        )
    )
    if all(logs.values()):
        break
else:
    raise AssertionError("Did not observe both workers on one turn")
