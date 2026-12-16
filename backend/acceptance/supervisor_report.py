"""Summarize only complete, ordered paired replays. All latencies in milliseconds."""

import argparse
import json
from collections import Counter
from math import ceil
from pathlib import Path

from supervisor_ab import schedule


def validate(rows):
    expected = [(c["id"], index, arm, order) for index, c, order in schedule() for arm in order]
    actual = [(r["case"], r["round"], r["arm"], r["order"]) for r in rows]
    if len(set(expected)) != 40 or actual != expected:
        raise ValueError("Missing, duplicate, out-of-order or unexpected rows")
    for r in rows:
        if "terminalSeen" not in r or (
            r.get("status") != "collection_error"
            and not r["case"].startswith("control-")
            and "noAmount" not in r["checks"]
        ):
            raise ValueError("Legacy pilot scoring is not comparable")
        if r["pass"] and (not r["terminalSeen"] or r.get("endMs") is None):
            raise ValueError("No terminal event for a passing result")
        if not r["checks"] or r["pass"] != all(r["checks"].values()):
            raise ValueError("Inconsistent verdict")


def quantiles(values):
    v = sorted(x for x in values if x is not None)
    return {
        "n": len(v),
        **{f"p{k}": v[ceil(k * len(v) / 100) - 1] if v else None for k in (50, 95)},
    }


def arm_summary(rows):
    attempts = [a for r in rows for a in r["attempts"] or [] if a["agent"] == "supervisor"]
    known = [
        a for a in attempts if a["input_tokens"] is not None and a["output_tokens"] is not None
    ]
    return {
        "total": len(rows),
        "pass": sum(r["pass"] for r in rows),
        "timeout": sum(r["code"] == "RUN_TIMEOUT" for r in rows),
        "failures": dict(Counter(k for r in rows for k, v in r["checks"].items() if not v)),
        **{k: quantiles(r.get(k) for r in rows) for k in ("endMs", "planMs", "previewMs")},
        "supervisor": {
            "unknownLogs": sum(r["attempts"] is None for r in rows),
            "calls": len(attempts),
            "withUsage": len(known),
            "input": sum(a["input_tokens"] for a in known),
            "output": sum(a["output_tokens"] for a in known),
        },
    }


def compare(rows):
    result = {k: arm_summary([r for r in rows if r["arm"] == k]) for k in "ab"}
    by_pair = {}
    for r in rows:
        by_pair.setdefault((r["case"], r["round"]), {})[r["arm"]] = r
    eligible = []
    pairs = dict.fromkeys(["ab", "a", "b", "neither"], 0)
    for pair in by_pair.values():
        winners = "".join(k for k in "ab" if pair[k]["pass"])
        pairs[winners or "neither"] += 1
        if winners == "ab":
            eligible.append(pair)
    result["pairs"] = pairs
    result["bothEndMs"] = {k: quantiles(p[k]["endMs"] for p in eligible) for k in "ab"}
    result["pairedSavingMs"] = quantiles(p["a"]["endMs"] - p["b"]["endMs"] for p in eligible)
    return result


def report(rows):
    validate(rows)
    groups = {
        "target": ("author-", "lot-"),
        "author": "author-",
        "lot": "lot-",
        "controls": "control-",
    }
    return {
        name: compare([r for r in rows if r["case"].startswith(prefix)])
        for name, prefix in groups.items()
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("file", type=Path)
    lines = parser.parse_args().file.read_text(encoding="utf8").splitlines()
    print(json.dumps(report([json.loads(line) for line in lines]), indent=2))
