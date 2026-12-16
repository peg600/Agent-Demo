"""Private CLI. Only explicit operator commands can publish or withdraw a verified digest."""

import asyncio
import json
import os
import sys
import traceback

import httpx

from gard.db.online import open_pool

from .indexes import INDEX, Documents
from .release import Releases
from .store import Store
from .worker import enqueue, work


async def main(cmd, *args):
    auth = json.loads(sys.stdin.readline())
    for name in (
        "DEEPSEEK_API_KEY",
        "DEEPSEEK_BASE_URL",
        "DEEPSEEK_CHAT_MODEL",
        "PYTHON_ES_API_KEY",
        "RAGFLOW_API_KEY",
        "RAGFLOW_DATASET_IDS",
    ):
        if name in auth:
            os.environ[name] = auth[name]
    async with (
        open_pool() as pool,
        httpx.AsyncClient(
            base_url="http://gard-local-ragflow-cpu-1",
            headers={"Authorization": "Bearer " + auth.get("RAGFLOW_API_KEY", "")},
            trust_env=False,
            timeout=30,
        ) as client,
    ):
        store = Store(pool)
        releases = Releases(pool)
        docs = Documents(client)
        match cmd, args:
            case (("lots" | "documents"), (file,)):
                return {"jobId": await enqueue(store, cmd, file)}
            case "revise", (kind, file, prior) if kind in {"lots", "documents"}:
                return {"jobId": await enqueue(store, kind, file, supersedes=prior)}
            case "probe", () if os.environ["GARD_DATABASE"] == "gard_python_ingestion":
                from .probe import examine

                return await examine(store, docs)
            case "health", ():
                return await store.health()
            case "status", (job,):
                return await store.status(job)
            case "actions", (job,):
                return await store.actions(job)
            case "retry", (job, *item) if len(item) <= 1:
                return await store.retry(job, *item)
            case "cancel", (job,):
                return await store.cancel(job)
            case "work", (job,):
                await work(store, docs, job)
                return await store.status(job)
            case "daemon", ():
                return await work(store, docs, daemon=True)
            case "approve", (key,):
                await releases.approve(key)
            case "publish", (key,):
                await releases.publish(key, docs.verify)
            case "withdraw", (key,):
                await releases.withdraw(key)
            case "cleanup", (kind, *source) if kind in {"lot", "document"} and (
                not source or kind == "lot" and len(source) == 1
            ):
                key = source[0] if source else None
                count = await releases.cleanup(kind, docs.remove, source_key=key)
                if kind == "lot":

                    async def orphan(ref):
                        return await docs.remove(
                            {
                                "metadata": {"owner": "gard-python", "index": INDEX},
                                "kind": "lot",
                                "ref": ref,
                            }
                        )

                    return {
                        "releases": count,
                        "unlinked": await releases.cleanup_lot_orphans(orphan, source_key=key),
                    }

                async def detached(item, dataset):
                    return await docs.remove(
                        {
                            "metadata": {"owner": "gard-python", "itemId": item},
                            "kind": "document",
                            "ref": {"datasetId": dataset},
                        }
                    )

                async def recover(item):
                    return (await docs.owned(item))[1]

                return {
                    "releases": count,
                    "unlinked": await store.dispose_cancelled(detached, recover),
                }
            case _:
                raise ValueError("Invalid operation")
        row = await releases.get(key)
        return {"id": key, "state": row["status"]}


if __name__ == "__main__":
    try:
        value = asyncio.run(main(*sys.argv[1:]))
        print(json.dumps({"op": "report", "value": value}, default=str, ensure_ascii=False))
    except Exception as exc:  # noqa: BLE001 - errors may contain input, credentials or SQL detail
        frames = traceback.extract_tb(exc.__traceback__)
        print(
            json.dumps(
                {
                    "op": "report",
                    "value": {
                        "error": type(exc).__name__,
                        "where": [
                            f"{os.path.basename(f.filename)}:{f.lineno}" for f in frames[-4:]
                        ],
                    },
                }
            )
        )
        sys.exit(1)
