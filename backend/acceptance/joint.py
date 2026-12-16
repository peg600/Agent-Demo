"""Same synthetic lot in independent stores. Exercise the real CLI and online path."""

import argparse
import json
import secrets
import time
from concurrent import futures
from uuid import uuid4

from bench import ROOT, benchmark, run
from live import CASES, Visitor


def ingest(database, *action):
    if database not in ("integration", "ingestion"):
        raise ValueError("Test database required")
    print(database, action[0], flush=True)
    result = run("node", "backend/ingest.mjs", args.original, database, *action)
    return json.loads(result.splitlines()[-1])


def batch(name, rows):
    file = name + ".json"
    with (ROOT / ".local" / "inbox" / file).open("x", encoding="utf-8") as stream:
        json.dump(rows, stream, ensure_ascii=False)
    return file


def publish(database, key):
    current = ingest(database, "approve", key)
    assert current["state"] == "approved"
    assert ingest(database, "publish", key)["state"] == "published"


def retire(database, key, source):
    assert source.startswith("lot:99")
    assert ingest(database, "withdraw", key)["state"] == "withdrawn"
    cleaned = ingest(database, "cleanup", "lot", source)
    assert cleaned["releases"] >= 1


def visible(title):
    CASES["fixture"] = (f"图录{code}详情", title)
    row = Visitor().ask("fixture")
    assert row["status"] == "completed" and row["match"], row


def main():
    base = json.loads((ROOT / "backend/ingestion-samples/lots.json").read_text(encoding="utf-8"))[0]
    rows = [
        {
            **base,
            "itemCode": code + i,
            "lotId": str(990000000 + code + i),
            "title": "隔离样本" + str(code + i),
            "sourceUrl": base["sourceUrl"].replace("903901", str(code + i)),
        }
        for i in range(6)
    ]
    name = "load-" + uuid4().hex
    first = batch(name, rows)
    single = batch(name + "-one", rows[:1])
    key = "lot:" + rows[0]["lotId"]
    job = ingest("integration", "lots", first)["jobId"]
    assert job == ingest("integration", "lots", first)["jobId"]
    print("queued", job, flush=True)
    ingest("integration", "pause")
    try:
        assert ingest("integration", "work", job)["queued"] == len(rows)
    finally:
        ingest("integration", "resume")

    def write():
        start = time.monotonic()
        output = ingest("integration", "work", job)
        return output, time.monotonic() - start

    with futures.ThreadPoolExecutor(max_workers=1) as executor:
        work = executor.submit(write)
        online = benchmark(2, 2, ["lot", "sessions", "rule"], [3002])
        output, seconds = work.result()
    print("staged", output["state"], output["staged"], round(seconds, 2), flush=True)
    assert output["staged"] == len(rows)
    actions = ingest("integration", "actions", job)
    if isinstance(actions, dict):
        actions = actions["actions"]
    tasks = [row for row in output["items"] if row["sourceKey"] == key]
    release = tasks[0]["releaseId"]
    second = ingest("ingestion", "lots", single)["jobId"]
    other = ingest("ingestion", "work", second)["items"][0]["releaseId"]
    print("isolated", second, flush=True)
    publish("integration", release)
    visible(rows[0]["title"])
    publish("ingestion", other)
    retire("ingestion", other, key)
    visible(rows[0]["title"])
    updated = batch(name + "-two", [{**rows[0], "title": "修订样本" + str(code)}])
    changed = ingest("integration", "lots", updated)["jobId"]
    version = ingest("integration", "work", changed)["items"][0]["releaseId"]
    visible(rows[0]["title"])
    publish("integration", version)
    visible("修订样本")
    retire("integration", version, key)
    visible("没有|未查|未找")
    report = {
        "online": online,
        "rows": len(rows),
        "staged": output["staged"],
        "seconds": round(seconds, 3),
        "perMinute": round(60 * len(rows) / seconds, 2),
        "manual": output["needsReview"],
        "failed": output["failed"],
        "retried": sum(r["attempts"] > 1 for r in output["items"]),
        "tools": sum(a["kind"] == "tool" for a in actions),
        "modelRequests": sum(a["kind"] == "model" for a in actions),
        "tokens": sum((a["inputTokens"] or 0) + (a["outputTokens"] or 0) for a in actions),
        "pause": True,
        "replacement": True,
        "withdrawn": True,
        "otherIndexSurvived": True,
    }
    (ROOT / ".local/report-joint.json").write_text(json.dumps(report, indent=2) + "\n", "utf-8")
    print({k: v for k, v in report.items() if k != "online"})


def sustained():
    """Three successive batches, two visitors in isolated browser-equivalent sessions."""
    from collections import Counter

    from bench import stats

    base = json.loads((ROOT / "backend/ingestion-samples/lots.json").read_text("utf-8"))[0]
    report = {"batches": [], "rounds": [], "unitPrice": None}
    visitors = [Visitor(), Visitor()]
    current = None
    key = "lot:" + str(990000000 + code)
    prefix = "sustain-" + uuid4().hex

    def write(i):
        rows = [
            {
                **base,
                "itemCode": code + j,
                "lotId": str(990000000 + code + j),
                "artistName": "演示画家" + str(i),
                "title": "联调样本" + str(code + j),
                "sourceUrl": base["sourceUrl"].replace("903901", str(code + j)),
            }
            for j in range(5)
        ]
        job = ingest("integration", "lots", batch(prefix + str(i), rows))["jobId"]
        print("queued", job, flush=True)
        if i == 0:
            ingest("integration", "pause")
            try:
                assert ingest("integration", "work", job)["queued"] == 5
            finally:
                ingest("integration", "resume")
        start = time.monotonic()
        result = ingest("integration", "work", job)
        elapsed = time.monotonic() - start
        assert result["staged"] == 5
        actions = ingest("integration", "actions", job)
        calls = Counter(r["operation"] for r in actions)
        release = next(r["releaseId"] for r in result["items"] if r["sourceKey"] == key)
        publish("integration", release)
        return release, {
            "seconds": round(elapsed, 3),
            "perMinute": round(300 / elapsed, 2),
            "calls": dict(calls),
            "staged": result["staged"],
            "manual": result["needsReview"],
            "failed": result["failed"],
            "retried": sum(r["attempts"] > 1 for r in result["items"]),
            "tokens": sum((a["inputTokens"] or 0) + (a["outputTokens"] or 0) for a in actions),
        }

    try:
        with futures.ThreadPoolExecutor(max_workers=3) as executor:
            for i in range(3):
                pending = executor.submit(write, i)
                for n in range(6):
                    pair = [
                        executor.submit(visitor.ask, case)
                        for visitor, case in zip(visitors, ("lot", "sessions"), strict=True)
                    ]
                    for future in pair:
                        try:
                            result = future.result()
                            report["rounds"].append({k: v for k, v in result.items() if k != "run"})
                        except Exception as exc:  # noqa: BLE001 - never log responses
                            report["rounds"].append({"error": type(exc).__name__})
                    if n < 5:
                        time.sleep(3)
                current, metrics = pending.result()
                report["batches"].append(metrics)
                print(metrics, flush=True)
                visible("联调样本" + str(code))
    finally:
        if current:
            retire("integration", current, key)
    done = [r for r in report["rounds"] if r.get("match") and r.get("status") == "completed"]
    report.update(
        completed=len(done),
        first=stats([r["firstMs"] for r in done]),
        end=stats([r["endMs"] for r in done]),
    )
    (ROOT / ".local/report-sustained.json").write_text(json.dumps(report, indent=2) + "\n", "utf-8")
    print({k: v for k, v in report.items() if k != "rounds"})
    assert len(done) == 36
    assert [b["calls"].get("embed_lot", 0) for b in report["batches"]] == [5, 0, 0]


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("original")
    parser.add_argument("--code", type=int)
    parser.add_argument("--sustained", action="store_true")
    args = parser.parse_args()
    code = args.code or 900000 + secrets.randbelow(90000)
    assert 900000 <= code < 990000
    if args.sustained:
        sustained()
    else:
        main()
