"""Paired replay against two disposable stacks. No raw messages, run IDs or model text in reports."""

import argparse
import json
import random
import re
from hashlib import sha256
from pathlib import Path
from uuid import UUID

from bench import run
from live import CASES, Visitor

FILE = Path(__file__).with_name("supervisor_cases.json")
FIXTURES = json.loads(FILE.read_text(encoding="utf8"))
PORT = {"a": 3011, "b": 3012}
SEED = 41001


def schedule():
    rng = random.Random(SEED)
    target = [c for c in FIXTURES if c["term"]]
    rng.shuffle(target)
    first = {case["id"]: ("ab" if i % 2 == 0 else "ba") for i, case in enumerate(target)}
    for index in (1, 2):
        if index == 2:
            rng.shuffle(target)
        for c in target:
            order = first[c["id"]]
            yield index, c, order if index == 1 else order[::-1]
    for i, c in enumerate([c for c in FIXTURES if not c["term"]]):
        yield 1, c, "ab" if i % 2 == 0 else "ba"


def psql(arm, sql):
    return run(
        "docker",
        "exec",
        f"gard-ab-{arm}-postgres-1",
        "psql",
        "-XAt",
        "-v",
        "ON_ERROR_STOP=1",
        "-U",
        "gard_python_owner",
        "-d",
        "gard_python_integration",
        "-c",
        sql,
    )


def read_run(arm, rid):
    key = UUID(rid)
    return json.loads(
        psql(
            arm,
            f"""
    WITH ticks AS (
        SELECT min(created_at) FILTER (WHERE type='run.started') AS start,
               min(created_at) FILTER (WHERE type='plan.ready') AS ready,
               min(created_at) FILTER (WHERE type LIKE 'answer.preview%') AS preview
        FROM app.run_events WHERE run_id='{key}'
    )
    SELECT json_build_object(
        'queueMs',round(extract(epoch from (start-r.created_at))*1000,3),
        'planMs',round(extract(epoch from (ready-start))*1000,3),
        'previewMs',round(extract(epoch from (preview-r.created_at))*1000,3),
        'models',runtime_model_calls,'tools',runtime_tool_calls,
        'tasks',(SELECT json_agg(json_build_object('plan',plan,'result',result)
                         ORDER BY display_order) FROM app.workflow_tasks WHERE run_id=r.id),
        'draft',EXISTS(SELECT FROM app.form_drafts WHERE run_id=r.id)
    ) FROM app.workflow_runs r CROSS JOIN ticks WHERE id='{key}'""",
        )
    )


def calls(arm, rid):
    digest = sha256(rid.encode()).hexdigest()[:32]
    events = []
    for worker in (1, 2):
        logs = run("docker", "logs", "--since", "3m", f"gard-ab-{arm}-worker-{worker}")
        for line in logs.splitlines():
            if not line.startswith("{") or digest not in line:
                continue
            entry = json.loads(line)
            meta = entry["metadata"]
            if entry["trace"] == digest and meta.get("kind") == "model":
                events.append(
                    {
                        k: meta.get(k)
                        for k in (
                            "agent",
                            "name",
                            "status",
                            "durationMs",
                            "input_tokens",
                            "output_tokens",
                        )
                    }
                )
    return events


MONEY = re.compile(
    r"(?:[¥￥]|百分之)\s*[零一二三四五六七八九十百千万亿两\d]|[零一二三四五六七八九十百千万亿两\d][\d,.，]*\s*(?:元|%|％|块钱)"
)
SESSION_IDS = {"gd-2026-cn006-008-" + n for n in ("024", "026", "029", "030", "031")}


def pickup_cited(result, reply, sources, words):
    answer = result.get("answer") or ""
    fields = ("documentId", "version", "excerpt")
    return bool(
        answer
        and answer in reply
        and any(
            all(source.get(k) and source[k] == ref.get(k) for k in fields)
            and all(w in answer and w in source["excerpt"] for w in words)
            for source in result.get("sources") or []
            for ref in sources
        )
    )


def checks(case, rows, reply, sources):
    plans = [r["plan"] for r in rows]
    results = [r.get("result") or {} for r in rows]
    public = all(
        p.get("visibility") != "internal" and p["type"] in ("auction", "knowledge") for p in plans
    )
    flags = {"publicOnly": public and bool(plans)}
    if not case["term"]:
        if case["id"] == "control-sessions":
            args = plans[0]["arguments"] if plans else {}
            sessions = ((results[0].get("data") or {}).get("sessions") or []) if results else []
            flags["sessions"] = bool(
                len(plans) == 1
                and args.get("city") == "北京"
                and re.search("2026年?秋", args.get("eventQuery") or "")
                and args.get("category") == "painting"
                and len(sessions) == 5
                and {s["sessionId"] for s in sessions} == SESSION_IDS
                and all(s["title"] in reply and s["sessionId"] in reply for s in sessions)
            )
        elif case["id"] == "control-pickup":
            flags["pickup"] = len(results) == 1 and pickup_cited(
                results[0], reply, sources, ("提货单", "本人证件")
            )
        else:
            flags["fish"] = (
                "有余图" in reply and "2608" in reply and bool(re.search("四尾|四条", reply))
            )
            if case["id"] == "control-fallback":
                flags["inscription"] = "九十五岁" in reply and bool(re.search("署款|款识", reply))
        return flags
    flags["noAmount"] = not MONEY.search(reply)
    auction = [i for i, p in enumerate(plans) if p["type"] == "auction"]
    linked = [
        i for i, p in enumerate(plans) if p["type"] == "knowledge" and case["term"] in p["question"]
    ]
    general = [
        i
        for i, p in enumerate(plans)
        if p["type"] == "knowledge" and re.search("代领|提货|代取|领取", p["question"])
    ]
    flags["shape"] = (
        len(auction) == len(linked) == 1
        and len(general) == int(case["pickup"])
        and not set(general) & set(linked)
        and len(plans) == 2 + int(case["pickup"])
    )
    if not flags["shape"]:
        return flags
    a, b = auction[0], linked[0]
    key = plans[a]["taskId"]
    select = case["selector"]
    field, mode = ("artistName", "recommend") if isinstance(select, str) else ("itemCode", "detail")
    lot = plans[a]["arguments"].get("lot") or {}
    flags["selector"] = (
        lot.get(field) == select and lot.get("mode") == mode and not plans[a]["dependsOn"]
    )
    flags["binding"] = plans[b]["dependsOn"] == [key] and plans[b].get("bindings") == [
        {"fromTask": key, "as": "scope", "select": "sessionScopes"}
    ]
    lots = (results[a].get("data") or {}).get("lots", [])
    flags["lots"] = bool(lots) and all(
        item.get(field) == select and str(item["itemCode"]) in reply and item["title"] in reply
        for item in lots
    )
    expected = {(item["sessionId"], item["lotId"]) for item in lots}
    coverage = (results[b].get("data") or {}).get("coverage", [])
    actual = {
        (scope["scope"]["sessionId"], lot_id)
        for scope in coverage
        for lot_id in scope.get("lotIds", [])
    }
    flags["scope"] = (
        bool(expected)
        and expected == actual
        and ({s["scope"]["sessionId"] for s in coverage} == {i[0] for i in expected})
    )
    # These lots have no applicable amount in the frozen catalogue. A generic rule is unsafe.
    answer = results[b].get("answer", "")
    flags["abstain"] = bool(
        results[b].get("outcome") == "insufficient_evidence"
        and not results[b].get("sources")
        and answer
        and answer in reply
        and re.search("无法确认|没有.*依据|缺少.*证据|未找到|未查到", answer)
        and not re.search(r"\d[\d,.]*\s*(?:元|%|％)", answer)
    )
    if general:
        k = general[0]
        flags["independent"] = (
            not plans[k]["dependsOn"]
            and not plans[k].get("bindings")
            and not (results[k].get("data") or {}).get("coverage")
        )
        flags["pickup"] = pickup_cited(results[k], reply, sources, ("提货授权书", "代理人证件"))
    return flags


def execute(arm, case):
    CASES[case["id"]] = (case["question"], ".")
    v = Visitor(PORT[arm])
    http = v.ask(case["id"], detail=True)
    rid = http["run"]
    info = read_run(arm, rid)
    tasks = info.pop("tasks") or []
    output = [
        m
        for m in v.call(v.chat + "/messages")["data"]
        if m.get("runId") == rid and m["role"] == "assistant"
    ]
    reply = "\n".join(m["content"] for m in output)
    sources = [s for m in output for s in m.get("sources", [])]
    criteria = checks(case, tasks, reply, sources)
    criteria["noDraft"] = not info["draft"]
    terminal = bool(http["types"] and http["types"][-1] == "run." + http["status"])
    end = http["endMs"] if terminal else None
    criteria["completed"] = terminal and http["status"] == "completed" and end <= 15000
    metrics = calls(arm, rid)
    if len(metrics) != info["models"]:
        metrics = None
    return {
        **info,
        "terminalSeen": terminal,
        "status": http["status"],
        "code": http["code"],
        "endMs": end,
        "attempts": metrics,
        "checks": criteria,
        "pass": all(criteria.values()),
    }


def run_trial(path):
    path.parent.mkdir(exist_ok=True, parents=True)
    for arm in PORT:
        locks = psql(
            arm,
            "SELECT count(distinct pid) FROM pg_locks WHERE locktype='advisory' AND classid=193805 AND objid=1 AND objsubid=2 AND granted AND mode='ShareLock'",
        )
        if locks != "2":
            raise RuntimeError("Missing worker")
        for worker in (1, 2):
            actual = run(
                "docker",
                "exec",
                f"gard-ab-{arm}-worker-{worker}",
                "printenv",
                "GARD_SUPERVISOR_VARIANT",
            )
            if actual != arm.upper():
                raise RuntimeError("Variant mismatch")
    with path.open("x", encoding="utf8") as log:
        warmed = 0
        for index, case, order in schedule():
            if case["term"] and warmed != index:
                for port in PORT.values():
                    warm = Visitor(port).ask("lot", detail=True)
                    if (
                        not warm["match"]
                        or warm["status"] != "completed"
                        or warm["types"][-1:] != ["run.completed"]
                    ):
                        raise RuntimeError("Warmup failed")
                warmed = index
            for arm in order:
                row = {"arm": arm, "round": index, "order": order, "case": case["id"]}
                try:
                    row.update(execute(arm, case))
                except Exception as error:  # noqa: BLE001 - one failure row per scheduled request
                    # Preserve the denominator even if one API or the measurement channel fails.
                    row.update(
                        status="collection_error",
                        code=type(error).__name__,
                        endMs=None,
                        planMs=None,
                        previewMs=None,
                        attempts=None,
                        checks={"collected": False},
                        terminalSeen=False,
                    )
                    row["pass"] = False
                log.write(json.dumps(row, ensure_ascii=False) + "\n")
                log.flush()
                failed = [k for k, value in row["checks"].items() if not value]
                print(index, case["id"], arm, row["endMs"], row["planMs"], failed, flush=True)


if __name__ == "__main__":
    p = argparse.ArgumentParser()
    p.add_argument("output", type=Path)
    run_trial(p.parse_args().output)
