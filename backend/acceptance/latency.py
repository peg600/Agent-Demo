"""Time the fixed recommendation sample on port 3002 without logging requests or model text."""

import argparse
import json
from hashlib import sha256
from uuid import UUID

from bench import pg, run
from intents import CASES, Visitor, inspect

# Synthetic cases from TASK-039 r1, with client timings from the original capture.
ORIGINAL = {"05:16:26.795340": 9447, "05:18:11.949754": 12857}


def timing(rid, client_ms, *, logs):
    rid = str(UUID(rid))
    events = json.loads(
        pg(f"""
        SELECT json_build_object(
          'events', (SELECT json_agg(json_build_array(e.type,e.task_id,
            round(extract(epoch from (e.created_at-r.created_at))*1000,3)) ORDER BY e.seq)
            FROM app.run_events e WHERE e.run_id=r.id),
          'plans', (SELECT json_agg(plan ORDER BY display_order) FROM app.workflow_tasks
                    WHERE run_id=r.id),
          'status',r.status, 'models',r.runtime_model_calls, 'tools',r.runtime_tool_calls,
          'total', round(extract(epoch from (r.updated_at-r.created_at))*1000,3)
        ) FROM app.workflow_runs r WHERE id='{rid}'
        """)
    )
    marks = {}
    for name, _, offset in events.pop("events") or []:
        marks.setdefault(name.split(".feedback")[0], offset)
    start = marks.get("run.started")
    ready = marks.get("plan.ready")
    end = marks.get("run.completed", events["total"])
    observations = []
    if logs:
        digest = sha256(rid.encode()).hexdigest()[:32]
        for i in (1, 2):
            output = run("docker", "logs", "--since", "2m", f"gard-python-app-worker-{i}")
            for line in output.splitlines():
                if not line.startswith("{") or digest not in line:
                    continue
                meta = json.loads(line)["metadata"]
                if meta.get("kind") in ("model", "tool"):
                    observations.append(
                        {
                            k: meta[k]
                            for k in (
                                "agent",
                                "name",
                                "durationMs",
                                "attempt",
                                "status",
                                "input_tokens",
                                "output_tokens",
                            )
                            if k in meta
                        }
                    )
    return {
        "clientMs": client_ms,
        "queueMs": start,
        "planningMs": round(ready - start, 3) if ready and start is not None else None,
        "afterPlanMs": round(end - ready, 3) if ready else None,
        "firstPreviewMs": next(
            (v for k, v in marks.items() if k.startswith("answer.preview")), None
        ),
        "assertions": inspect("recommend", events.pop("plans") or []),
        **events,
        "attempts": observations,
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--rounds", type=int, choices=range(1, 6), default=3)
    parser.add_argument("--history", action="store_true")
    args = parser.parse_args()
    if args.history:
        for stamp, client_ms in ORIGINAL.items():
            question = CASES["recommend"][0].replace("'", "''")
            rid = pg(
                f"SELECT id FROM app.workflow_runs WHERE input='{question}' "
                f"AND created_at='2026-12-16 {stamp}+00'"
            )
            if rid:
                print(json.dumps(timing(rid, client_ms, logs=False)), flush=True)
    for _ in range(args.rounds):
        row = Visitor().ask("recommend")
        print(json.dumps(timing(row["run"], row["endMs"], logs=True)), flush=True)


if __name__ == "__main__":
    main()
