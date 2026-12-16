"""Durable job boundaries around the private strategy, feature and feedback graphs."""

import asyncio
import json
import os
import sys
import traceback
from pathlib import Path
from time import monotonic

from gard.adapters.deepseek import DeepSeek
from gard.db.connections import check
from gard.digests import STRATEGY, action_hash, digest, lot_fingerprint
from gard.runtime import Fault, Owner, Runtime
from gard.schemas import LotExtraction, LotRow

from . import features, files, indexes
from .agent import prepare_document
from .features import extract_lot
from .feedback import feedback

INBOX = Path("/input")


DOCUMENT_STRATEGY = "document-feedback-v5"


def document_version(source, data):
    return action_hash(
        [
            DOCUMENT_STRATEGY,
            files.source_digest(source, data, os.getenv("DEEPSEEK_CHAT_MODEL", "deepseek-flash")),
        ]
    )


def extraction_model(row):
    if any(p["kind"] == "description" for p in row["passages"]):
        return os.getenv("DEEPSEEK_CHAT_MODEL", "").strip() or "deepseek-flash"
    return None


def lot_version(row):
    return action_hash(
        ["lot-v2", row, features.VERSION, extraction_model(row), STRATEGY, indexes.MODEL]
    )


async def enqueue(store, kind, filename, *, supersedes=None):
    if kind == "lots":
        async with store.pool.connection() as db:
            records = await (await db.execute("SELECT id,event_id FROM app.auctions")).fetchall()
            rows, issues = files.parse_lots(
                files.read_file(INBOX, filename, files.LOT_BYTES),
                Path(filename).suffix,
                sessions={r["id"]: r["event_id"] for r in records},
                allow_partial=True,
            )
            keys = ["lot:" + r["lotId"] for r in rows]
            protected = await (
                await db.execute(
                    """SELECT 1 FROM app.release_versions WHERE
                (source_key=ANY(%s) OR catalogue_key=ANY(%s)) AND metadata->>'owner' IS DISTINCT FROM 'gard-python' LIMIT 1""",
                    (keys, [r["sessionId"] + ":" + str(r["itemCode"]) for r in rows]),
                )
            ).fetchone()
            check(not protected, "Protected original catalogue")
        items = [
            {
                "sourceKey": key,
                "contentHash": lot_version(row),
                "input": {"kind": "lot", "row": row},
            }
            for key, row in zip(keys, rows, strict=True)
        ]
        identity = digest([filename, issues, keys])
        items.extend(
            {
                "sourceKey": f"invalid:{identity}:{issue['row']}",
                "input": {"kind": "invalid", "issue": issue},
            }
            for issue in issues
        )
    else:
        items = []
        for source in files.read_manifest(INBOX, filename):
            data = files.read_file(INBOX, source["file"])
            scope = source["scope"]
            if scope["kind"] in {"event", "session"}:
                async with store.pool.connection() as db:
                    if scope["kind"] == "event":
                        valid = await (
                            await db.execute(
                                "SELECT 1 FROM app.auction_events WHERE id=%s", (scope["eventId"],)
                            )
                        ).fetchone()
                    else:
                        valid = await (
                            await db.execute(
                                "SELECT 1 FROM app.auctions WHERE id=%s AND event_id=%s",
                                (scope["sessionId"], scope["eventId"]),
                            )
                        ).fetchone()
                    check(valid, "Unknown catalogue scope")
            items.append(
                {
                    "sourceKey": "file:python-" + digest(source["key"]),
                    "contentHash": document_version(source, data),
                    "input": {"kind": "document", "source": source},
                }
            )
    return await store.enqueue(items, supersedes=supersedes)


def make_runtime(store, c):
    return Runtime(
        "ingestion",
        Owner(
            kind="ingestion",
            job_id=c["jobId"],
            item_id=c["itemId"],
            step_id=c["input"]["kind"],
            attempt=c["attempt"],
        ),
        model=DeepSeek(),
        deadline=monotonic() + 360,
        journal=store.journal(c),
        timeout=95.0,
        max_tools=48,
        max_rounds=16,
        prompt=DOCUMENT_STRATEGY if c["input"]["kind"] == "document" else features.VERSION,
    )


async def review(store, c, result):
    report = {
        k: v
        for k, v in result.items()
        if k in {"review", "decisions", "issues", "reports", "changed", "strategy"}
    }
    return await store.finish(c, "needs_review", report={"passed": False, **report})


async def lot(store, c, runtime):
    row = LotRow.model_validate(c["input"]["row"]).wire()
    check(
        lot_version(row) == c["contentHash"] and c["sourceKey"] == "lot:" + row["lotId"],
        "Source changed",
    )
    model = extraction_model(row)

    def validate(result):
        if result["review"] is not None:
            check(result["extraction"] is None, "Invalid review artifact")
            return
        extracted = LotExtraction.model_validate(result["extraction"])
        check(
            extracted.strategy == features.VERSION and extracted.model == model,
            "Extraction version mismatch",
        )
        # Re-check every quote against the current row, including UTF-16 offsets.
        lot_fingerprint({**row, "extraction": extracted.wire()}, indexes.MODEL)

    result = await store.stage(
        c,
        "lot_extract",
        [row, features.VERSION, model],
        lambda: extract_lot(runtime, row, trusted=True, model_name=model),
        validate=validate,
    )
    if result["review"]:
        return await review(store, c, result)
    row = {**row, "extraction": result["extraction"]}
    identity = lot_fingerprint(row, indexes.MODEL)
    ref = {"lotId": row["lotId"], "recordVersion": identity["recordVersion"]}

    async def vectorize(text):
        return await store.stage(
            c,
            "lot_embed",
            identity["embeddingKey"],
            lambda: runtime.attempt("tool", "embed_lot", lambda _: indexes.embedding(text)),
        )

    async def write():
        return await runtime.attempt(
            "tool", "index_lot", lambda _: indexes.stage_lot(row, vectorize)
        )

    actual = await store.stage(c, "lot_stage", ref, write)
    check(actual == ref, "Incorrect lot receipt")
    candidate = {
        "kind": "lot",
        "ref": ref,
        "catalogue": {"sessionId": row["sessionId"], "itemCode": row["itemCode"]},
        "metadata": {"owner": "gard-python", "index": indexes.INDEX},
    }
    return await store.finish(
        c, candidate=candidate, report={"passed": True, "decisions": result["decisions"]}
    )


async def document(store, c, runtime, documents):
    source = c["input"]["source"]
    data = files.read_file(INBOX, source["file"])
    check(
        c["contentHash"] == document_version(source, data)
        and c["sourceKey"] == "file:python-" + digest(source["key"]),
        "Original changed",
    )

    async def prepare():
        parsed = await runtime.attempt(
            "tool",
            "parse_document",
            lambda _: asyncio.to_thread(files.parse_document, data, Path(source["file"]).suffix),
        )

        async def ocr(page, layout):
            return await asyncio.to_thread(files.bridge_ocr, data, page, layout)

        return await prepare_document(
            runtime,
            parsed["blocks"],
            template=source.get("template", "auto"),
            scope=source["scope"],
            blank_pages=source.get("blankPages", []),
            digest=parsed["digest"],
            ocr=ocr if parsed["format"] == "pdf" else None,
        )

    result = await store.stage(c, "segment", c["contentHash"], prepare)
    if result.get("review"):
        return await review(store, c, result)
    # JSONB does not preserve key order. Restore the same wire order before
    # calculating the RAGFlow file name and checking the pre-repair digest.
    blocks = [
        {k: b[k] for k in ("location", "text", "chapter") if k in b} for b in result["blocks"]
    ]

    async def remember(ds):
        return await store.remember(c, ds)

    saved = await store.quality(c)
    if saved is None:
        target = await runtime.attempt(
            "tool",
            "index_document",
            lambda _: documents.index(c["itemId"], blocks, remember, c.get("datasetId")),
        )
    else:
        # A durable replacement intent owns the target now. Writing the old
        # blocks again would recreate removed chunks in the private dataset.
        target = saved["target"]

    async def checkpoint(snapshot):
        await store.quality(c, snapshot)

    async def replace(current, old_ids, updated):
        return await documents.replace(c["itemId"], current, old_ids, updated)

    checked = await feedback(
        runtime,
        blocks,
        target,
        source.get("gold", []),
        search=documents.search,
        replace=replace,
        saved=saved,
        checkpoint=checkpoint,
    )
    checked["decisions"] = result["decisions"] + checked["decisions"]
    if checked["review"]:
        return await review(store, c, checked)
    receipt = checked["candidate"]
    candidate = {
        "kind": "document",
        "ref": {
            **{k: source[k] for k in ("title", "url", "scope", "effectiveAt", "expiresAt")},
            "approved": True,
            "version": c["contentHash"],
            "documentId": receipt["documentId"],
            "datasetId": receipt["datasetId"],
        },
        "metadata": {
            "owner": "gard-python",
            "itemId": c["itemId"],
            "locations": receipt["locations"],
            "strategy": result["strategy"],
            "evidence": files.scope_evidence(checked["blocks"]),
            "embedding": indexes.MODEL["model"],
            "checks": digest(checked["reports"], canonical=True),
        },
    }
    await runtime.attempt("tool", "verify_document", lambda _: documents.verify(candidate))
    return await store.finish(
        c,
        candidate=candidate,
        report={
            "passed": True,
            "strategy": result["strategy"],
            "changed": result["changed"],
            "reports": checked["reports"],
            "decisions": checked["decisions"],
        },
    )


async def process(store, c, documents):
    runtime = make_runtime(store, c)
    if c["input"]["kind"] == "invalid":
        return await review(store, c, {"review": "invalid_row", "issues": [c["input"]["issue"]]})
    if c["input"]["kind"] == "lot":
        return await lot(store, c, runtime)
    return await document(store, c, runtime, documents)


def paused():
    flag = INBOX / (".pause-" + os.environ["GARD_DATABASE"])
    try:
        check(not flag.is_symlink(), "Invalid pause marker")
        with flag.open("rb") as marker:
            return marker.read(16).strip() == b"paused"
    except FileNotFoundError:
        return False


async def work(store, documents, job_id=None, *, daemon=False):
    count = 0
    while True:
        if paused():
            if not daemon:
                return count
            await asyncio.sleep(1)
            continue
        claim = await store.claim(job_id)
        if not claim:
            if not daemon:
                return count
            await asyncio.sleep(1)
            continue
        task = asyncio.create_task(process(store, claim, documents))
        try:
            while not task.done():
                done, _ = await asyncio.wait({task}, timeout=min(10, store.lease_seconds / 3))
                if done:
                    break
                if not await store.renew(claim):
                    task.cancel()
                    break
            if not task.cancelling():
                await task
        except Exception as exc:  # noqa: BLE001 - isolate individual item failures
            if isinstance(exc, Fault) and exc.code in {
                "BUDGET_EXHAUSTED",
                "ROUND_LIMIT",
                "DUPLICATE_CALL",
            }:
                await review(store, claim, {"review": exc.code})
            else:
                print(
                    json.dumps(
                        {
                            "op": "report",
                            "value": {
                                "failure": type(exc).__name__,
                                "where": [
                                    f"{os.path.basename(f.filename)}:{f.lineno}"
                                    for f in traceback.extract_tb(exc.__traceback__)[-4:]
                                ],
                            },
                        }
                    ),
                    file=sys.stderr,
                )
                code = exc.code if isinstance(exc, Fault) else type(exc).__name__.upper()
                await store.fail(claim, code)
        finally:
            if not task.done():
                task.cancel()
            await asyncio.gather(task, return_exceptions=True)
        count += 1
