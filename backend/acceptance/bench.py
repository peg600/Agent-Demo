"""Bounded, alternating runs against the two isolated applications. No user content in reports."""

import argparse
import json
import math
import subprocess
import threading
import time
from collections import Counter
from concurrent import futures
from hashlib import sha256
from pathlib import Path
from uuid import UUID

from live import CASES, Visitor

ROOT = Path(__file__).resolve().parents[2]
ENVS = {3002: ("app", "gard_python_integration"), 3003: ("baseline", "gard_e2e_python_compare")}


def run(*command):
    return subprocess.run(
        command,
        cwd=ROOT,
        encoding="utf-8",
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        check=True,
        timeout=180,
    ).stdout.strip()


def pg(sql, port=3002):
    return run(
        "docker",
        "exec",
        "gard-python-postgres-1",
        "psql",
        "-XAt",
        "-v",
        "ON_ERROR_STOP=1",
        "-U",
        "gard_python_owner",
        "-d",
        ENVS[port][1],
        "-c",
        sql,
    )


def load_cases():
    original = json.loads((ROOT / "evals/benchmarks/customer.json").read_text("utf-8"))
    patterns = {
        "painting-and-pickup": "书画",
        "ambiguous-hall": "古代",
        "unpublished-deposit": "无法|未找到|没有|无依据|不确定|未查到|不能确认|未能|缺少|不足|未收录",
    }
    CASES.update({q["id"]: (q["question"], patterns[q["id"]]) for q in original})
    return list(patterns)


def stats(values):
    values = sorted(values)
    if not values:
        return None
    return {
        "p50": values[math.ceil(len(values) * 0.5) - 1],
        "p95": values[math.ceil(len(values) * 0.95) - 1],
    }


def sample(stop, samples):
    while not stop.is_set():
        try:
            active = pg("""SELECT datname,count(*) FILTER(WHERE state='active' AND wait_event_type='Lock')
             FROM pg_stat_activity WHERE datname IN ('gard_e2e_python_compare','gard_python_integration')
             AND backend_type='client backend' GROUP BY datname""")
            for row in active.splitlines():
                name, waits = row.split("|")
                samples[name].append(int(waits))
        except (OSError, subprocess.SubprocessError):
            pass
        stop.wait(0.5)


def memory(port):
    names = [
        "gard-python-" + ENVS[port][0] + "-" + role for role in ["api-1", "worker-1", "worker-2"]
    ]
    values = run("docker", "stats", "--no-stream", "--format", "{{.MemUsage}}", *names)
    sizes = []
    for value in values.splitlines():
        raw = value.split("/")[0].strip()
        for unit, factor in [("GiB", 1024), ("MiB", 1), ("KiB", 1 / 1024)]:
            if raw.endswith(unit):
                sizes.append(float(raw.removesuffix(unit)) * factor)
                break
    return round(sum(sizes), 2) if len(sizes) == 3 else None


def query(port, name):
    try:
        return Visitor(port).ask(name)
    except Exception as exc:  # noqa: BLE001 - retain failure counts without response bodies
        return {
            "case": name,
            "status": "client_error",
            "code": getattr(exc, "code", type(exc).__name__),
            "match": False,
        }


def counts(port, rows):
    ids = [str(UUID(row["run"])) for row in rows if row.get("run")]
    if not ids:
        return {}
    values = ",".join("'" + v + "'" for v in ids)
    sql = f"""SELECT count(*),sum(runtime_model_calls),sum(runtime_tool_calls),sum(task_tool_calls)
     FROM app.workflow_runs WHERE id IN ({values})"""
    totals = list(map(int, pg(sql, port).split("|")))
    items = dict(zip(["runs", "models", "tools", "claims"], totals, strict=True))
    routes = pg(
        f"""SELECT run_id, plan->>'type', jsonb_array_length(plan->'dependsOn'),status
      FROM app.workflow_tasks WHERE run_id IN ({values})""",
        port,
    )
    plans = {i: [] for i in ids}
    for line in routes.splitlines():
        rid, kind, parents, status = line.split("|")
        plans[rid].append((kind, int(parents), status))
    route = deps = 0
    for row in rows:
        p = plans.get(row.get("run"), [])
        if not p:
            continue
        expected = {
            "painting-and-pickup": ["auction", "knowledge"],
            "unpublished-deposit": ["auction", "knowledge"],
            "ambiguous-hall": ["auction"],
            "rule": ["knowledge"],
        }.get(row["case"], ["auction"])
        route += sorted(t[0] for t in p) == expected
        deps += sum(t[1] for t in p) == int(row["case"] == "unpublished-deposit")
    items.update(routeMatches=route, dependencyCountMatches=deps)
    if any(r["case"] == "unpublished-deposit" for r in rows):
        # Inspect only the selected synthetic runs. Never write raw answers/IDs into a report.
        detail = pg(
            f"""SELECT json_build_object('run',run_id,'plan',plan,'result',result)
            FROM app.workflow_tasks WHERE run_id IN ({values})""",
            port,
        )
        task_rows = [json.loads(line) for line in detail.splitlines()]
        quality = Counter()
        for row in rows:
            tasks = [t for t in task_rows if t["run"] == row.get("run")]
            auc = [t["plan"]["taskId"] for t in tasks if t["plan"]["type"] == "auction"]
            policies = [t for t in tasks if t["plan"]["type"] == "knowledge"]
            result = (policies[0]["result"] or {}) if len(policies) == 1 else {}
            scopes = [c["scope"]["sessionId"] for c in result.get("data", {}).get("coverage", [])]
            excerpts = [
                s["excerpt"]
                for s in result.get("sources", [])
                if s.get("version") and s.get("documentId")
            ]
            quality["attempts"] += 1
            quality["completedAndMatched"] += row["status"] == "completed" and row["match"]
            if row["case"] == "unpublished-deposit":
                quality["scopeCases"] += 1
                quality["edgeAndScope"] += (
                    len(auc) == len(policies) == 1
                    and policies[0]["plan"]["dependsOn"] == auc
                    and scopes == ["gd-2026-cn006-008-031"]
                )
                quality["abstained"] += (
                    row["match"] and result.get("outcome") == "insufficient_evidence"
                )
                quality["wrongScope"] += any(s != "gd-2026-cn006-008-031" for s in scopes)
            if row["case"] == "painting-and-pickup":
                quality["generalCases"] += 1
                quality["generalWithSession"] += bool(scopes)
                quality["supported"] += row["match"] and any(
                    "提货授权书" in e and "代理人证件" in e for e in excerpts
                )
            if row["case"] == "ambiguous-hall":
                quality["choiceCases"] += 1
                quality["recovered"] += row.get("chosen", False) and row["match"]
        items["quality"] = dict(quality)
    if port == 3002:
        usage = Counter()
        traces = {sha256(v.encode()).hexdigest()[:32] for v in ids}
        for worker in ("1", "2"):
            logs = run("docker", "logs", "--since", "2h", "gard-python-app-worker-" + worker)
            for line in logs.splitlines():
                if not line.startswith("{"):
                    continue
                event = json.loads(line)
                if event.get("owner", {}).get("run_id") in ids or event.get("trace") in traces:
                    event = event.get("metadata", event)
                    usage.update(
                        {key: event.get(key, 0) for key in ("input_tokens", "output_tokens")}
                    )
        items["tokens"] = dict(usage)
    return items


def benchmark(rounds, parallel, tasks, ports):
    data = {p: [] for p in ports}
    samples = {v[1]: [] for v in ENVS.values()}
    stop = threading.Event()
    monitor = threading.Thread(target=sample, args=(stop, samples), daemon=True)
    monitor.start()
    try:
        with futures.ThreadPoolExecutor(max_workers=parallel) as executor:
            for index in range(rounds):
                for port in ports if index % 2 == 0 else ports[::-1]:
                    start = time.monotonic()
                    batch = list(executor.map(lambda n, p=port: query(p, n), tasks))
                    elapsed = round((time.monotonic() - start) * 1000)
                    data[port].append((batch, elapsed))
                    print(
                        port,
                        index,
                        [(row["case"], row["status"], row["match"]) for row in batch],
                        flush=True,
                    )
    finally:
        stop.set()
        monitor.join(timeout=5)
    report = {"concurrency": parallel, "rounds": rounds, "cases": tasks, "services": {}}
    for port in ports:
        elapsed = sum(batch[1] for batch in data[port])
        rows = [row for batch, _ in data[port] for row in batch]
        waits = samples[ENVS[port][1]]
        report["services"][str(port)] = {
            "count": len(rows),
            "ms": elapsed,
            "completed": sum(r["status"] == "completed" for r in rows),
            "matched": sum(r["match"] for r in rows),
            "timeouts": sum(r.get("code") in ("TIMEOUT", "TimeoutError") for r in rows),
            "firstMs": stats([r["firstMs"] for r in rows if r.get("firstMs") is not None]),
            "endMs": stats([r["endMs"] for r in rows if r.get("endMs") is not None]),
            "requestsPerSecond": round(len(rows) * 1000 / max(1, elapsed), 3),
            "postRunMiB": memory(port),
            "lockWaitSamples": len(waits),
            "peakObservedLockWaiters": max(waits, default=None),
            **counts(port, rows),
            "rounds": [
                [{k: v for k, v in r.items() if k != "run"} for r in batch]
                for batch, _ in data[port]
            ],
        }
    return report


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("mode", choices=("business", "lookup", "joint", "catalogue", "detail"))
    parser.add_argument("--rounds", type=int, choices=range(1, 7), default=2)
    parser.add_argument("--parallel", type=int, choices=(1, 2), default=1)
    parser.add_argument("--matched", action="store_true")
    args = parser.parse_args()
    cases = load_cases() if args.mode == "business" else ["lot", "sessions", "rule"]
    if args.mode == "detail":
        cases = ["lot", "lot", "lot"]
    if args.mode == "catalogue":
        cases = ["sessions", "sessions", "sessions"]
    report = benchmark(
        args.rounds, args.parallel, cases, [3002] if args.mode == "joint" else [3002, 3003]
    )
    if args.matched:
        baseline = report["services"]["3003"]
        peaks = {}
        models = []
        for role in ("api-1", "worker-1", "worker-2"):
            lines = run("docker", "logs", "gard-python-baseline-" + role)
            rows = [json.loads(line) for line in lines.splitlines() if line.startswith('{"meter":')]
            assert not any(row["meter"] == "limit" for row in rows)
            peaks[role] = max(row["connections"] for row in rows if row["meter"] == "pool")
            models.extend(row for row in rows if row["meter"] == "model")
        assert len(models) == baseline["models"] and all(row["max"] <= 1800 for row in models)
        baseline["peakConnections"] = peaks
        baseline["tokens"] = {
            k + "_tokens": sum(row[k] for row in models) for k in ("input", "output")
        }
        report["limits"] = {
            "connectionsPerProcess": 10,
            "maxOutputTokens": 1800,
            "cpusPerProcess": 1,
            "MiBPerProcess": 768,
            "workers": 2,
        }
    path = (
        ROOT / ".local" / ("report-" + ("matched-" if args.matched else "") + args.mode + ".json")
    )
    path.write_text(json.dumps(report, indent=2, ensure_ascii=False) + "\n", "utf-8")
    for data in report["services"].values():
        print({k: v for k, v in data.items() if k != "rounds"})
