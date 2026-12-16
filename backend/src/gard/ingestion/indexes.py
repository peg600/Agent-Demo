"""Fixed isolated targets. Reconcile remote receipts before any retry."""

import asyncio
import json
import os
import re
import sys
from uuid import UUID

import httpx

from gard.db.connections import check
from gard.digests import chunk_hash, digest, document_id, lot_fingerprint
from gard.probes import valid_vector, validate_chunk
from gard.runtime import Fault
from gard.schemas.lots import LotDocument
from gard.targets import lot_targets

MODEL = {"model": "Qwen/Qwen3-Embedding-0.6B", "dimensions": 1024}
INDEX, ALIAS = lot_targets(os.getenv("GARD_DATABASE", "gard_python_qa"))


def exchange(action, **data):
    # The host resolves a small operation enum. It never evaluates paths or shell commands.
    print(json.dumps({"op": "es", "action": action, **data}, ensure_ascii=False), flush=True)
    result = json.loads(sys.stdin.readline())
    check(result.get("ok") is True, "Isolated ES request rejected")
    return result["result"]


async def es(action, **kwargs):
    return await asyncio.to_thread(exchange, action, **kwargs)


async def embedding(text):
    async with httpx.AsyncClient(trust_env=False, timeout=25) as client:
        response = await client.post(
            "http://gard-local-tei-1/embed", json={"inputs": text, "truncate": False}
        )
        response.raise_for_status()
        (vector,) = response.json()
        check(valid_vector(vector) and len(vector) == MODEL["dimensions"], "Unexpected embedding")
        return vector


def check_lot(raw, identity):
    item = LotDocument.model_validate(raw).wire()
    expected = lot_fingerprint(item, MODEL)
    check(
        document_id(item) == identity
        and item["embeddingModel"] == MODEL["model"]
        and len(item["vector"]) == MODEL["dimensions"]
        and all(
            item[key] == expected[key]
            for key in ("catalogueText", "embeddingKey", "contentHash", "recordVersion")
        ),
        "Unexpected lot document",
    )
    return item


async def get_lot(identity):
    remote = await es("get", id=identity)
    if remote.get("found") is False:
        return None
    check(remote["_id"] == identity and remote["_index"] == INDEX, "Unexpected lot location")
    return check_lot(remote["_source"], identity)


async def stage_lot(row, vectorize):
    fields = lot_fingerprint(row, MODEL)
    text = fields.pop("artwork")
    ref = {"lotId": row["lotId"], "recordVersion": fields["recordVersion"]}
    identity = document_id(ref)
    if not await get_lot(identity):
        prior = await es("cached", key=fields["embeddingKey"])
        hits = prior["hits"]["hits"]
        if hits:
            cached = check_lot(hits[0]["_source"], hits[0]["_id"])
            check(cached["embeddingKey"] == fields["embeddingKey"], "Bad vector cache")
            vector = cached["vector"]
        else:
            vector = await vectorize(text)
        item = check_lot(
            {**row, **fields, "vector": vector, "embeddingModel": MODEL["model"]}, identity
        )
        await es("put", id=identity, item=item)
        check(await get_lot(identity) == item, "ES write not confirmed")
    return ref


def safe_id(value):
    check(
        isinstance(value, str) and bool(re.fullmatch("[a-zA-Z0-9_-]{1,100}", value)),
        "Bad external identifier",
    )
    return value


def path(target):
    return (
        "/"
        + safe_id(target["datasetId"])
        + "/documents/"
        + safe_id(target["documentId"])
        + "/chunks"
    )


class Documents:
    def __init__(self, client):
        self.client = client

    async def request(self, method, url, data=None):
        response = await self.client.request(
            method,
            "/api/v1/" + ("retrieval" if url == "/retrieval" else "datasets" + url),
            json=data,
        )
        response.raise_for_status()
        value = response.json()
        check(value["code"] == 0, "RAGFlow request failed")
        return value["data"]

    async def owned(self, item_id):
        name = "gard-python-" + str(UUID(str(item_id)))
        data = await self.request("GET", "?name=" + name)
        check(
            isinstance(data, list) and len(data) <= 1 and all(d["name"] == name for d in data),
            "Ambiguous owner",
        )
        return name, safe_id(data[0]["id"]) if data else None

    async def read(self, target):
        page = await self.request("GET", path(target) + "?page_size=100")
        chunks = page["chunks"]
        check(page.get("total", len(chunks)) == len(chunks) <= 100, "Truncated document")
        for c in chunks:
            check(
                c["document_id"] == target["documentId"]
                and c["dataset_id"] == target["datasetId"]
                and c.get("available", True) is True,
                "Unexpected document",
            )
        return chunks

    async def match(self, target):
        actual = await self.read(target)
        expected = {b["chunkId"]: b["hash"] for b in target["locations"]}
        check(
            len(expected) == len(target["locations"]) == len(actual) > 0
            and {c["id"] for c in actual} == set(expected),
            "Chunk set drift",
        )
        for c in actual:
            validate_chunk(c, target, expected)
        return actual

    async def index(self, item_id, blocks, remember, recorded=None):
        name, ds = await self.owned(item_id)
        check(not recorded or recorded == ds, "Unknown dataset owner")
        if not ds:
            data = await self.request(
                "POST",
                "",
                {
                    "name": name,
                    "language": "Chinese",
                    "permission": "me",
                    "embedding_model": MODEL["model"] + "@Builtin",
                    "parse_type": 1,
                    "parser_id": "general",
                },
            )
            check(data["name"] == name, "Wrong dataset")
            ds = safe_id(data["id"])
        check(ds not in os.getenv("RAGFLOW_DATASET_IDS", "").split(","), "Protected dataset")
        docs = "/" + ds + "/documents"
        current = await self.request("GET", docs + "?page_size=2")
        check(current["total"] == len(current["docs"]) <= 1, "Unexpected dataset contents")
        check(recorded or not current["docs"], "Cannot recover unconfirmed document")
        check(await remember(ds), "Lost dataset reservation")
        filename = digest(blocks) + ".txt"
        doc = (
            current["docs"][0]
            if current["docs"]
            else await self.request("POST", docs + "?type=empty", {"name": filename})
        )
        check(doc["dataset_id"] == ds and doc["name"] == filename, "Different original document")
        return await self.write({"datasetId": ds, "documentId": safe_id(doc["id"])}, blocks)

    async def write(self, target, blocks):
        check(0 < len(blocks) <= 100, "Too many blocks")
        existing = await self.read(target)
        result = []
        for b in blocks:
            text = b["text"].strip()
            check(0 < len(text) <= 100000, "Invalid block")
            found = next((c for c in existing if c["content"].strip() == text), None)
            if not found:
                found = (await self.request("POST", path(target), {"content": text}))["chunk"]
            result.append(
                {
                    "chunkId": safe_id(found["id"]),
                    "location": b["location"],
                    "hash": chunk_hash(text),
                    **({"chapter": b["chapter"]} if b.get("chapter") else {}),
                }
            )
        candidate = {**target, "locations": result, "digest": digest(blocks)}
        await self.match(candidate)
        return candidate

    async def replace(self, item_id, target, old_ids, blocks):
        _, dataset = await self.owned(item_id)
        check(
            dataset == target["datasetId"]
            and old_ids
            and set(old_ids) <= {b["chunkId"] for b in target["locations"]},
            "Unowned repair",
        )
        # Before the DELETE a complete source receipt exists. If the response to
        # DELETE or POST was lost, only the selected pair may be missing and
        # newly created chunks must be exact members of this repair intent.
        prior = await self.read(target)
        by_id = {loc["chunkId"]: loc["hash"] for loc in target["locations"]}
        keep = {b["text"].strip() for b in blocks}
        current = {c["id"]: c["content"].strip() for c in prior}
        fixed = by_id.keys() - set(old_ids)
        if (
            len(by_id) != len(target["locations"])
            or len(keep) != len(blocks)
            or len(current) != len(prior)
            or len(set(current.values())) != len(current)
            or not fixed <= current.keys()
            or any(
                chunk_hash(value) != by_id[key] if key in by_id else value not in keep
                for key, value in current.items()
            )
            or any(current[key] not in keep for key in fixed)
        ):
            raise Fault("UNVERIFIED_RETRIEVAL")
        removed = [
            c["id"] for c in prior if c["id"] in old_ids and c["content"].strip() not in keep
        ]
        if removed:
            await self.request("DELETE", path(target), {"chunk_ids": removed})
        return await self.write(target, blocks)

    async def search(self, target, question):
        result = await self.request(
            "POST",
            "/retrieval",
            {
                "question": question,
                "dataset_ids": [target["datasetId"]],
                "document_ids": [target["documentId"]],
                "page": 1,
                "page_size": 10,
                "similarity_threshold": 0.2,
                "keywords_similarity_weight": 0.7,
                "highlight": False,
                "include_knowledge_compilation": False,
            },
        )
        hits = []
        for c in result["chunks"]:
            validate_chunk(c, target, {b["chunkId"]: b["hash"] for b in target["locations"]})
            if c["similarity"] >= 0.2:
                hits.append({"id": c["id"], "text": c["content"].strip()})
        return hits

    async def verify(self, row):
        ref, meta = row["ref"], row["metadata"]
        check(meta.get("owner") == "gard-python", "Protected release")
        if row["kind"] == "lot":
            check(meta.get("index") == INDEX, "Wrong database index")
            key = document_id(ref)
            found = await get_lot(key)
            if not found:
                return False
            async with httpx.AsyncClient(trust_env=False, timeout=8) as client:
                reply = await client.post(
                    "http://gard-local-es01-1:9200/" + ALIAS + "/_search",
                    headers={"Authorization": "ApiKey " + os.environ["PYTHON_ES_API_KEY"]},
                    json={"size": 1, "track_total_hits": True, "query": {"ids": {"values": [key]}}},
                )
                reply.raise_for_status()
                body = reply.json()
            check(
                not body["timed_out"]
                and not body["_shards"]["failed"]
                and body["hits"]["total"] == {"value": 1, "relation": "eq"},
                "Unsearchable candidate",
            )
            (hit,) = body["hits"]["hits"]
            return (
                hit["_id"] == key
                and hit["_index"] == INDEX
                and check_lot(hit["_source"], key) == found
            )
        _, dataset = await self.owned(meta["itemId"])
        check(dataset == ref["datasetId"], "Unknown document")
        target = {**ref, "locations": meta["locations"]}
        actual = await self.match(target)
        sample = [
            actual[0],
            actual[len(actual) // 2],
            actual[-1],
            *[c for c in actual if re.search("除外|但|前款|例外", c["content"])][:3],
        ]
        for chunk in {c["id"]: c for c in sample}.values():
            hits = await self.search(target, chunk["content"][:180])
            check(any(h["id"] == chunk["id"] for h in hits), "Failed sample retrieval")
        return True

    async def remove(self, row):
        meta, ref = row["metadata"], row["ref"]
        check(meta.get("owner") == "gard-python", "Protected release")
        if row["kind"] == "lot":
            check(meta.get("index") == INDEX, "Wrong database index")
            return await es("remove", id=document_id(ref))
        _, dataset = await self.owned(meta["itemId"])
        if dataset:
            check(
                ref["datasetId"] == dataset
                and dataset not in os.getenv("RAGFLOW_DATASET_IDS", "").split(","),
                "Protected dataset",
            )
            result = await self.request("DELETE", "", {"ids": [dataset]})
            check(result["success_count"] == 1, "Cleanup not confirmed")
        return True
