"""Synthetic workload only. No global account, web browser profile or daily ports."""

import argparse
import http.cookiejar
import json
import re
import time
import urllib.request
from uuid import uuid4

CASES = {
    "lot": ("图录2608《有余图》画了几条鱼？", "四尾"),
    "follow": ("这件拍品的署名", "九十五岁|白石"),
    "sessions": ("2026年秋拍书画专场有哪些？", "书画"),
    "rule": ("提货需要什么材料？", "证件|身份证|提货单|凭证"),
    "model": ("介绍齐白石的《有余图》，并说明画里游鱼的数量以及署款。", "四尾|四条"),
    "similar": ("和图录2608《有余图》题材相似的作品有哪些？请排除图录2608。", "相似"),
    "online": ("“中国当代书画”专场线上竞买保证金多少？", "5000元起"),
    "counter": ("“中国当代书画”专场现场竞买保证金多少？", "无法|核实|证据"),
    "other": ("“中国古代书画”专场线上竞买保证金多少？", "无法|核实|证据"),
    "scope": ("“中国当代书画”专场保证金多少？", "保证金|证据|核实|无法"),
    "missing": ("图录9999999详情", "没有|未查|未找"),
    "ambiguous": ("春拍和秋拍哪个更合适，需要先明确哪些条件？", "专场|拍卖会|日期|请"),
}


class Visitor:
    def __init__(self, port=3002):
        if port not in (3002, 3003, 3011, 3012):
            raise ValueError("Use an isolated service")
        self.base = f"http://127.0.0.1:{port}/api/"
        self.client = urllib.request.build_opener(
            urllib.request.ProxyHandler({}),
            urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()),
        )
        self.call("visitor-session", {})
        self.cid = self.call("conversations", {"clientConversationId": str(uuid4())})["data"]["id"]
        self.chat = f"conversations/{self.cid}"

    def request(self, path, body=None):
        request = urllib.request.Request(
            self.base + path,
            headers={"Origin": "http://127.0.0.1:5174", "Content-Type": "application/json"},
            data=json.dumps(body).encode() if body is not None else None,
        )
        return self.client.open(request, timeout=22)

    def call(self, path, body=None):
        with self.request(path, body) as response:
            return json.load(response)

    def ask(self, case, detail=False):
        question, pattern = CASES[case]
        start = time.monotonic()

        def elapsed():
            return round((time.monotonic() - start) * 1000)

        with self.request(
            self.chat + "/messages", {"content": question, "clientMessageId": str(uuid4())}
        ) as response:
            if response.status != 202:
                raise ValueError(f"Unexpected {response.status}")
            rid = json.load(response)["runId"]
        first = None
        events = []
        cursor = 0
        chosen = False
        for attempt in range(2):
            with self.request(f"runs/{rid}/events?after={cursor}") as stream:
                for raw in stream:
                    if not raw.startswith(b"data:"):
                        continue
                    data = json.loads(raw[5:])
                    kind = data["type"]
                    cursor = data["seq"]
                    events.append(kind)
                    if first is None and (
                        kind.startswith("answer.preview")
                        or kind in ("run.completed", "run.waiting_input")
                    ):
                        first = elapsed()
                    if kind in (
                        "run.completed",
                        "run.failed",
                        "run.cancelled",
                        "run.waiting_input",
                    ):
                        break
            if case != "ambiguous-hall" or chosen or attempt:
                break
            path = self.chat + "/clarifications"
            options = [o for o in self.call(path)["data"] if o["runId"] == rid]
            choice = next(
                ((o, c) for o in options for c in o["choices"] if "古代" in c["label"]), None
            )
            if not choice:
                break
            item, candidate = choice
            self.call(
                path,
                {
                    "runId": rid,
                    "taskId": item["taskId"],
                    "version": item["version"],
                    "choiceId": candidate["id"],
                },
            )
            chosen = True
        end = elapsed()
        state = self.call(f"runs/{rid}")["data"]
        messages = self.call(self.chat + "/messages")["data"]
        selected = [m for m in messages if m["role"] == "assistant" and m.get("runId") == rid]
        reply = "\n".join(m["content"] for m in selected)
        sources = [s for m in selected for s in m.get("sources", [])]
        if case == "rule" and not any(
            s.get("version") and s.get("documentId") and re.search(pattern, s["excerpt"])
            for s in sources
        ):
            raise ValueError("Missing rule evidence")
        if case == "online" and not any(
            (s["url"] or "").endswith("#page=9") and "5000元起" in s["excerpt"] and s["version"]
            for s in sources
        ):
            raise ValueError("Missing source, version or evidence")
        if case in ("counter", "other", "scope") and ("5000" in reply or sources):
            raise ValueError("Unsupported scope")
        match = bool(re.search(pattern, reply))
        if case == "ambiguous-hall":
            match = chosen and match
        if case == "painting-and-pickup":
            match = match and "提货授权书" in reply and "代理人证件" in reply and bool(sources)
        if case == "unpublished-deposit":
            match = match and not re.search(r"\d+\s*元", reply) and not sources
        outcome = {
            "chosen": chosen,
            "previews": sum(t.startswith("answer.preview") for t in events),
            "case": case,
            "run": rid,
            "status": state["status"],
            "code": state["errorCode"],
            "firstMs": first,
            "endMs": end,
            "events": len(events),
            "sources": len(sources),
            "match": match,
        }
        if detail:
            outcome.update(
                excerpt=reply[:200],
                types=events,
                sourceFields=sorted({k for s in sources for k in s}),
            )
        return outcome


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("cases", nargs="+", choices=CASES)
    parser.add_argument("--port", type=int, default=3002)
    parser.add_argument("--detail", action="store_true")
    args = parser.parse_args()
    client = Visitor(args.port)
    failures = 0
    for name in args.cases:
        result = client.ask(name, args.detail)
        print(json.dumps(result, ensure_ascii=False), flush=True)
        failures += not result["match"] or result["status"] != "completed"
    raise SystemExit(int(failures > 0))
