"""P2-03. Inspect the actual plans from the real API using the original four samples."""

import json
from uuid import UUID

from bench import load_cases, pg
from live import CASES, Visitor

CASES.update(
    {
        "detail": ("请查一下齐白石的《有余图》详情", "有余图"),
        "recommend": ("推荐齐白石作品，查对应保证金，另外一般能否委托提货？", "提货|代领"),
        "remote": ("我不能到现场，推荐适合远程参与的拍品并说明流程。", "远程|网络|电话"),
    }
)


def inspect(name, plans):
    auction = [p for p in plans if p["type"] == "auction"]
    rule = [p for p in plans if p["type"] == "knowledge"]
    free = [p for p in rule if not p["dependsOn"] and p.get("visibility") != "internal"]
    pickup = any("提货" in p["question"] or "代领" in p["question"] for p in free)
    args = [p["arguments"] for p in auction]
    lots = [a["lot"] for a in args if a.get("lot")]
    match_artist = any(
        l.get("artistName") == "齐白石" and (name != "detail" or l.get("title") == "有余图")
        for l in lots
    )
    if name == "detail":
        return [match_artist]
    if name == "painting-and-pickup":
        return [
            any(
                a.get("city") == "北京"
                and a.get("category") == "painting"
                and "2026" in (a.get("eventQuery") or "")
                for a in args
            ),
            pickup,
        ]
    if name == "recommend":
        return [
            match_artist,
            any(p.get("bindings") and "保证金" in p["question"] for p in rule),
            pickup,
        ]
    return [
        any(p.get("visibility") == "internal" for p in auction),
        any(p["type"] == "synthesis" for p in plans),
        bool(free),
    ]


if __name__ == "__main__":
    load_cases()
    ok = True
    for name in ("detail", "painting-and-pickup", "recommend", "remote"):
        row = Visitor().ask(name)
        rid = UUID(row["run"])
        records = pg(
            f"SELECT plan FROM app.workflow_tasks WHERE run_id='{rid}' ORDER BY display_order"
        )
        plans = [json.loads(s) for s in records.splitlines()]
        tests = inspect(name, plans)
        print(name, tests, [p["type"] for p in plans], row["status"], row["endMs"], flush=True)
        ok &= all(tests)
    raise SystemExit(0 if ok else 1)
