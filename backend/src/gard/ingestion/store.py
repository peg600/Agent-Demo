"""Leased ingestion items and a PostgreSQL-backed action journal."""

import asyncio
import os
import re
from collections import Counter
from contextlib import asynccontextmanager
from uuid import uuid4

from psycopg import AsyncConnection
from psycopg.types.json import Jsonb

from gard.db.connections import check
from gard.db.online import configure, settings
from gard.digests import action_hash
from gard.runtime import Fault
from gard.schemas.lots import LotRef

from .release import _dataset_lock, lock_source, many, one, stage_candidate, transaction

RESOURCES = {"model": 151301, "index": 151302, "parse": 151303, "embedding": 151304}
STEPS = {"segment", "quality", "lot_extract", "lot_embed", "lot_stage"}


def _artifact(value):
    return Jsonb({"value": value, "hash": action_hash(value)})


def _restore(artifact):
    check(
        isinstance(artifact, dict)
        and set(artifact) == {"value", "hash"}
        and artifact["hash"] == action_hash(artifact["value"]),
        "Damaged recovery artifact",
    )
    return artifact["value"]


async def _close(db, item_id, status):
    await db.execute(
        """UPDATE app.ingestion_steps SET status=%s,finished_at=clock_timestamp()
        WHERE item_id=%s AND status='running'""",
        (status, item_id),
    )
    await db.execute(
        """UPDATE app.ingestion_actions SET result_code=%s,finished_at=clock_timestamp()
        WHERE item_id=%s AND finished_at IS NULL""",
        (status, item_id),
    )


async def _end(db, item_id, status, code=None):
    await db.execute(
        """UPDATE app.ingestion_items SET status=%s,error_code=%s,
        lease_token=NULL,lease_until=NULL,updated_at=clock_timestamp() WHERE id=%s""",
        (status, code, item_id),
    )


class Store:
    def __init__(self, pool, strategy="python-v1", lease_seconds=60, model_limit=16, tool_limit=48):
        check(type(lease_seconds) is int and 3 <= lease_seconds <= 3600, "Invalid lease")
        check(
            type(model_limit) is int
            and 1 <= model_limit <= 128
            and type(tool_limit) is int
            and 1 <= tool_limit <= 512,
            "Invalid action budget",
        )
        self.pool, self.strategy, self.lease_seconds = pool, strategy, lease_seconds
        self.limits = {"model": model_limit, "tool": tool_limit, "event": 256}

    async def enqueue(self, items, request_key=None, supersedes=None):
        check(
            0 < len(items) <= 1000 and len({i["sourceKey"] for i in items}) == len(items),
            "Invalid source inventory",
        )
        values = []
        for item in items:
            check(isinstance(item["input"], dict), "Expected input object")
            values.append(
                {
                    "sourceKey": item["sourceKey"],
                    "input": item["input"],
                    "contentHash": item.get("contentHash") or action_hash(item["input"]),
                }
            )
        digest = action_hash([self.strategy, values, supersedes])
        key = request_key or digest
        job_id = uuid4()
        async with transaction(self.pool) as db:
            created = await db.execute(
                """INSERT INTO app.ingestion_jobs(id,request_key,input_hash,strategy)
                VALUES (%s,%s,%s,%s) ON CONFLICT (request_key) DO NOTHING""",
                (job_id, key, digest, self.strategy),
            )
            if not created.rowcount:
                prev = await one(
                    db,
                    "SELECT id FROM app.ingestion_jobs WHERE request_key=%s AND input_hash=%s AND strategy=%s",
                    (key, digest, self.strategy),
                )
                check(prev is not None, "Idempotency key conflict")
                return str(prev["id"])
            if supersedes:
                item = values[0]
                previous = await one(
                    db,
                    """SELECT 1 FROM app.ingestion_items i JOIN app.ingestion_jobs j ON j.id=i.job_id
                    WHERE i.id=%s AND i.status='needs_review' AND i.source_key=%s AND i.content_hash<>%s
                    AND j.strategy=%s FOR UPDATE OF i""",
                    (supersedes, item["sourceKey"], item["contentHash"], self.strategy),
                )
                check(
                    len(values) == 1 and previous is not None,
                    "Revision must change the same reviewed source",
                )
            for index, item in enumerate(values):
                item_id = uuid4()
                await db.execute(
                    """INSERT INTO app.ingestion_items(id,job_id,source_key,document_index,content_hash)
                    VALUES (%s,%s,%s,%s,%s)""",
                    (item_id, job_id, item["sourceKey"], index, item["contentHash"]),
                )
                await db.execute(
                    """INSERT INTO app.ingestion_files(item_id,input,supersedes) VALUES (%s,%s,%s)""",
                    (item_id, Jsonb(item["input"]), supersedes),
                )
            return str(job_id)

    async def claim(self, job_id=None):
        async with transaction(self.pool) as db:
            while True:
                row = await one(
                    db,
                    """SELECT i.*,f.input,f.dataset_id FROM app.ingestion_items i JOIN app.ingestion_jobs j
                    ON j.id=i.job_id JOIN app.ingestion_files f ON f.item_id=i.id
                    WHERE j.cancelled_at IS NULL AND j.strategy=%s AND (%s::uuid IS NULL OR j.id=%s)
                    AND (i.status='queued' OR (i.status='processing' AND i.lease_until<=clock_timestamp()))
                    ORDER BY j.created_at,i.document_index LIMIT 1 FOR UPDATE OF i SKIP LOCKED""",
                    (self.strategy, job_id, job_id),
                )
                if not row:
                    return None
                if row["status"] == "processing":
                    await _close(db, row["id"], "interrupted")
                    if row["attempts"] % 3 == 0:
                        await _end(db, row["id"], "failed", "LEASE_EXHAUSTED")
                        continue
                token = uuid4()
                await db.execute(
                    """UPDATE app.ingestion_items SET status='processing',
                     attempts=attempts+1,lease_token=%s,lease_until=clock_timestamp()+%s*interval '1 second',
                     updated_at=clock_timestamp() WHERE id=%s""",
                    (token, self.lease_seconds, row["id"]),
                )
                return {
                    "jobId": str(row["job_id"]),
                    "itemId": str(row["id"]),
                    "sourceKey": row["source_key"],
                    "documentIndex": row["document_index"],
                    "contentHash": row["content_hash"],
                    "token": str(token),
                    "attempt": row["attempts"] + 1,
                    "input": row["input"],
                    "datasetId": row["dataset_id"],
                }

    async def _held(self, db, c):
        # Check the wall clock after acquiring the lock, including cancellation races.
        identity = c["jobId"], c["itemId"]
        await one(
            db, "SELECT id FROM app.ingestion_items WHERE job_id=%s AND id=%s FOR UPDATE", identity
        )
        return bool(
            await one(
                db,
                """SELECT 1 FROM app.ingestion_items i JOIN app.ingestion_jobs j ON j.id=i.job_id
              WHERE i.job_id=%s AND i.id=%s AND i.status='processing' AND i.lease_token=%s
              AND i.attempts=%s AND i.content_hash=%s AND i.source_key=%s AND j.strategy=%s
              AND i.lease_until>clock_timestamp() AND j.cancelled_at IS NULL""",
                (
                    *identity,
                    c["token"],
                    c["attempt"],
                    c["contentHash"],
                    c["sourceKey"],
                    self.strategy,
                ),
            )
        )

    async def renew(self, c):
        async with transaction(self.pool) as db:
            if not await self._held(db, c):
                return False
            await db.execute(
                """UPDATE app.ingestion_items SET lease_until=clock_timestamp()+%s*interval '1 second',
                updated_at=clock_timestamp() WHERE id=%s""",
                (self.lease_seconds, c["itemId"]),
            )
            return True

    async def fail(self, c, code):
        async with transaction(self.pool) as db:
            if not await self._held(db, c):
                return False
            await _close(db, c["itemId"], "failed")
            await _end(
                db,
                c["itemId"],
                "failed",
                code if re.fullmatch(r"[A-Z0-9_]{1,100}", code) else "PROCESSING_FAILED",
            )
            return True

    async def retry(self, job_id, item_id=None):
        async with transaction(self.pool) as db:
            if not await one(
                db,
                "SELECT id FROM app.ingestion_jobs WHERE id=%s AND strategy=%s AND cancelled_at IS NULL FOR UPDATE",
                (job_id, self.strategy),
            ):
                return False
            changed = await db.execute(
                """UPDATE app.ingestion_items SET status='queued',error_code=NULL,
                updated_at=clock_timestamp() WHERE job_id=%s AND status='failed' AND (%s::uuid IS NULL OR id=%s)""",
                (job_id, item_id, item_id),
            )
            return bool(changed.rowcount)

    async def cancel(self, job_id):
        async with transaction(self.pool) as db:
            if not await one(
                db,
                "SELECT id FROM app.ingestion_jobs WHERE id=%s AND strategy=%s AND cancelled_at IS NULL FOR UPDATE",
                (job_id, self.strategy),
            ):
                return False
            rows = await many(
                db,
                """UPDATE app.ingestion_items SET status='cancelled',lease_token=NULL,
                lease_until=NULL,updated_at=clock_timestamp() WHERE job_id=%s AND status IN ('processing','queued')
                RETURNING id""",
                (job_id,),
            )
            if not rows:
                return False
            for row in rows:
                await _close(db, row["id"], "cancelled")
                await db.execute(
                    "UPDATE app.ingestion_actions SET artifact=NULL WHERE item_id=%s", (row["id"],)
                )
            await db.execute(
                "UPDATE app.ingestion_jobs SET cancelled_at=clock_timestamp() WHERE id=%s",
                (job_id,),
            )
            return True

    async def remember(self, c, dataset_id):
        async with transaction(self.pool) as db:
            active = await self._held(db, c)
            await _dataset_lock(db, dataset_id)
            # Late acknowledgements can only become cleanup records, never candidates.
            updated = await db.execute(
                """UPDATE app.ingestion_files f SET dataset_id=%s
                FROM app.ingestion_items i WHERE i.id=f.item_id AND i.id=%s AND i.job_id=%s AND i.attempts=%s
                AND (%s OR i.status='cancelled') AND f.release_id IS NULL AND f.disposed_at IS NULL
                AND (f.dataset_id IS NULL OR f.dataset_id=%s)""",
                (dataset_id, c["itemId"], c["jobId"], c["attempt"], active, dataset_id),
            )
            return active and bool(updated.rowcount)

    async def _detached(self, recover):
        # Unknown datasets must remain eligible for late acknowledgements. Keyset
        # pagination prevents a page of those records from hiding newer orphans.
        cursor = None
        async with transaction(self.pool) as db:
            until = (await one(db, "SELECT clock_timestamp() AS cutoff"))["cutoff"]
        while True:
            async with transaction(self.pool) as db:
                rows = await many(
                    db,
                    """SELECT i.id::text AS item,f.dataset_id,i.updated_at FROM app.ingestion_files f
                   JOIN app.ingestion_items i ON i.id=f.item_id JOIN app.ingestion_jobs j ON j.id=i.job_id
                   WHERE j.strategy=%s AND i.source_key LIKE 'file:python-%%' AND f.release_id IS NULL AND f.disposed_at IS NULL
                   AND (%s OR f.dataset_id IS NOT NULL)
                   AND i.updated_at<=%s AND (%s::uuid IS NULL OR (i.updated_at,i.id)>(%s,%s::uuid))
                   AND (i.status='cancelled' OR (i.status='needs_review' AND EXISTS (
                       SELECT 1 FROM app.ingestion_files linked JOIN app.ingestion_items child ON child.id=linked.item_id
                       WHERE linked.supersedes=i.id AND child.status='staged')))
                   ORDER BY i.updated_at,i.id LIMIT 100""",
                    (
                        self.strategy,
                        recover is not None,
                        until,
                        cursor and cursor["item"],
                        cursor and cursor["updated_at"],
                        cursor and cursor["item"],
                    ),
                )
            for row in rows:
                yield row
            if len(rows) < 100:
                return
            cursor = rows[-1]

    async def dispose_cancelled(self, remove, recover=None):
        count = 0
        async for row in self._detached(recover):
            item = row["item"]
            dataset = row["dataset_id"] or (await recover(item) if recover else None)
            if not dataset:
                continue
            async with transaction(self.pool) as db:
                await _dataset_lock(db, dataset)
                ready = await one(
                    db,
                    """SELECT 1 FROM app.ingestion_files WHERE item_id=%s AND release_id IS NULL
                   AND disposed_at IS NULL AND (dataset_id=%s OR dataset_id IS NULL)
                   AND NOT EXISTS(SELECT FROM app.ingestion_files WHERE item_id<>%s AND dataset_id=%s)
                   AND NOT EXISTS(SELECT FROM app.release_versions WHERE ref->>'datasetId'=%s)
                   FOR UPDATE""",
                    (item, dataset, item, dataset, dataset),
                )
                if ready and await remove(item, dataset) is not False:
                    await db.execute(
                        """UPDATE app.ingestion_files SET dataset_id=%s,disposed_at=clock_timestamp()
                        WHERE item_id=%s""",
                        (dataset, item),
                    )
                    count += 1
        return count

    async def quality(self, c, snapshot=None):
        """Each save commits one complete, replayable milestone under the current lease."""
        key = action_hash(
            [self.strategy, "quality-v1", c["itemId"], c["sourceKey"], c["contentHash"]]
        )
        async with transaction(self.pool) as db:
            if not await self._held(db, c):
                raise Fault("CANCELLED")
            owner = await one(
                db,
                "SELECT dataset_id FROM app.ingestion_files WHERE item_id=%s AND release_id IS NULL AND disposed_at IS NULL FOR UPDATE",
                (c["itemId"],),
            )
            check(owner is not None, "Invalid document owner")
            reading = snapshot is None
            if reading:
                row = await one(
                    db,
                    """SELECT input_hash,output FROM app.ingestion_steps
                    WHERE item_id=%s AND stage='quality' AND status='completed' ORDER BY attempt DESC LIMIT 1""",
                    (c["itemId"],),
                )
                if not row:
                    return None
                payload = _restore(row["output"])
                check(row["input_hash"] == key == payload["key"], "Different quality input")
                snapshot = payload["snapshot"]
            check(
                owner["dataset_id"] and snapshot["target"]["datasetId"] == owner["dataset_id"],
                "Unowned quality snapshot",
            )
            if reading:
                return snapshot
            # The schema forbids non-null output on a running step. Replace the
            # last complete milestone of this attempt, preserving older attempts.
            saved = await db.execute(
                """INSERT INTO app.ingestion_steps
                (item_id,attempt,stage,input_hash,status,output,finished_at)
                VALUES (%s,%s,'quality',%s,'completed',%s,clock_timestamp())
                ON CONFLICT (item_id,attempt,stage) DO UPDATE
                SET output=EXCLUDED.output,finished_at=EXCLUDED.finished_at
                WHERE app.ingestion_steps.input_hash=EXCLUDED.input_hash AND app.ingestion_steps.status='completed'""",
                (c["itemId"], c["attempt"], key, _artifact({"key": key, "snapshot": snapshot})),
            )
            check(saved.rowcount == 1, "Quality checkpoint conflict")

    async def stage(self, c, stage, inputs, call, *, validate=None):
        check(stage in STEPS, "Unknown stage")
        key = action_hash([self.strategy, c["contentHash"], stage, inputs])
        if stage == "lot_extract":
            check(
                validate is not None and c["sourceKey"].startswith("lot:"),
                "Verified extraction required",
            )
            # An embedding version change invalidates indexing, not the extraction.
            key = action_hash([self.strategy, c["sourceKey"], stage, inputs])
            # Serialize identical rows from concurrent jobs without holding a business
            # transaction during model inference. Closing the connection drops the lock.
            async with await AsyncConnection.connect(**settings()) as guard:
                await configure(guard)
                await guard.execute("SELECT pg_advisory_lock(hashtextextended(%s,151305))", (key,))
                return await self._stage(c, stage, inputs, call, key, validate)
        return await self._stage(c, stage, inputs, call, key, validate)

    async def _stage(self, c, stage, inputs, call, key, validate):
        if stage == "lot_stage":
            ref = LotRef.model_validate(inputs)
            check(c["sourceKey"] == "lot:" + ref.lot_id, "Lot source mismatch")
            key = ref.record_version
        async with transaction(self.pool) as db:
            if not await self._held(db, c):
                raise Fault("CANCELLED")
            if stage == "lot_stage":
                await lock_source(db, c["sourceKey"])
            else:
                saved = await one(
                    db,
                    """SELECT output FROM app.ingestion_steps WHERE item_id=%s AND stage=%s
                   AND input_hash=%s AND status='completed' ORDER BY attempt DESC LIMIT 1""",
                    (c["itemId"], stage, key),
                )
                if saved:
                    value = _restore(saved["output"])
                    if validate:
                        validate(value)
                    return value
                if stage == "lot_extract":
                    prior = await one(
                        db,
                        """SELECT s.output FROM app.ingestion_steps s
                        JOIN app.ingestion_items i ON i.id=s.item_id
                        JOIN app.ingestion_jobs j ON j.id=i.job_id
                        JOIN app.ingestion_files f ON f.item_id=i.id
                        WHERE s.stage='lot_extract' AND s.input_hash=%s AND s.status='completed'
                          AND i.source_key=%s AND j.strategy=%s AND i.id<>%s
                          AND i.status NOT IN ('cancelled','needs_review') AND j.cancelled_at IS NULL
                          AND f.input->'row'=%s AND f.input->>'kind'='lot'
                          AND s.output->'value'->'review'='null'::jsonb
                        ORDER BY s.finished_at DESC LIMIT 1""",
                        (key, c["sourceKey"], self.strategy, c["itemId"], Jsonb(c["input"]["row"])),
                    )
                    if prior:
                        value = _restore(prior["output"])
                        validate(value)
                        await db.execute(
                            """INSERT INTO app.ingestion_steps
                            (item_id,attempt,stage,input_hash,status,output,finished_at)
                            VALUES (%s,%s,'lot_extract',%s,'completed',%s,clock_timestamp())""",
                            (c["itemId"], c["attempt"], key, _artifact(value)),
                        )
                        return value
            started = await db.execute(
                """INSERT INTO app.ingestion_steps (item_id,attempt,stage,input_hash,status)
                SELECT %s,%s,%s,%s,'running' WHERE NOT EXISTS (SELECT FROM app.ingestion_steps
                WHERE item_id=%s AND status='running' AND NOT (stage='lot_stage' AND %s='lot_embed'))
                ON CONFLICT DO NOTHING""",
                (c["itemId"], c["attempt"], stage, key, c["itemId"], stage),
            )
            check(started.rowcount == 1, "Stage already running or completed")
        try:
            if not await self.renew(c):
                raise Fault("CANCELLED")
            result = await call()
            if validate:
                validate(result)
            output = _artifact(result)
        except BaseException:
            async with transaction(self.pool) as db:
                if await self._held(db, c):
                    await db.execute(
                        """UPDATE app.ingestion_steps SET status='failed',finished_at=clock_timestamp()
                      WHERE item_id=%s AND attempt=%s AND stage=%s AND status='running'""",
                        (c["itemId"], c["attempt"], stage),
                    )
            raise
        async with transaction(self.pool) as db:
            if not await self._held(db, c):
                raise Fault("CANCELLED")
            finished = await db.execute(
                """UPDATE app.ingestion_steps SET status='completed',output=%s,
                finished_at=clock_timestamp() WHERE item_id=%s AND attempt=%s AND stage=%s AND status='running'""",
                (output, c["itemId"], c["attempt"], stage),
            )
            check(finished.rowcount == 1, "Invalid stage completion")
        return result

    @asynccontextmanager
    async def limited(self, resource, limit=1):
        check(
            resource in RESOURCES and type(limit) is int and 1 <= limit <= 32,
            "Invalid offline concurrency",
        )
        # Dedicated connection releases session locks even after cancellation. A
        # busy pool must still leave connections for renewal and cancellation.
        async with await AsyncConnection.connect(**settings()) as db:
            await configure(db)
            while True:
                for slot in range(limit):
                    row = await one(
                        db,
                        "SELECT pg_try_advisory_lock(%s::int,%s::int) AS held",
                        (RESOURCES[resource], slot),
                    )
                    if row["held"]:
                        yield
                        await db.execute("SELECT 1")
                        return
                await asyncio.sleep(0.1)

    def journal(self, c):
        async def invoke(event, callback):
            owner = event["owner"]
            if (
                event.get("agent") != "ingestion"
                or owner.get("job_id") != c["jobId"]
                or owner.get("item_id") != c["itemId"]
            ):
                raise Fault("OWNER_MISMATCH")
            kind, name = event["kind"], event["name"]
            if kind == "model":
                resource = "model"
            elif name in {"parse_document", "ocr_page", "reextract_table"}:
                resource = "parse"
            elif name == "embed_lot":
                resource = "embedding"
            else:
                resource = "index"
            limit = int(os.getenv("INGESTION_" + resource.upper() + "_CONCURRENCY", "1"))
            async with self.limited(resource, limit):
                return await self.perform(
                    c,
                    kind,
                    name,
                    [owner, event.get("promptVersion"), event["attempt"]],
                    lambda: callback(event),
                    cache=False,
                    usage=event,
                )

        return invoke

    async def perform(self, c, kind, operation, inputs, call, *, cache=True, usage=None):
        check(
            kind in self.limits and bool(re.fullmatch(r"[a-zA-Z0-9_.-]{1,80}", operation)),
            "Invalid operation",
        )
        signature = action_hash([c["contentHash"], kind, operation, inputs])
        async with transaction(self.pool) as db:
            if not await self._held(db, c):
                raise Fault("CANCELLED")
            if cache:
                hit = await one(
                    db,
                    """SELECT artifact,finished_at FROM app.ingestion_actions WHERE item_id=%s
                    AND input_hash=%s AND (result_code='ok' OR finished_at IS NULL)
                    ORDER BY sequence DESC LIMIT 1""",
                    (c["itemId"], signature),
                )
                if hit:
                    if not hit["finished_at"]:
                        raise Fault("DUPLICATE_CALL")
                    return _restore(hit["artifact"])
            action = await one(
                db,
                """INSERT INTO app.ingestion_actions
                (item_id,sequence,attempt,kind,operation,input_hash)
                SELECT %s,coalesce(max(sequence),0)+1,%s,%s,%s,%s FROM app.ingestion_actions WHERE item_id=%s
                HAVING count(*) FILTER (WHERE kind=%s)<%s RETURNING sequence""",
                (
                    c["itemId"],
                    c["attempt"],
                    kind,
                    operation,
                    signature,
                    c["itemId"],
                    kind,
                    self.limits[kind],
                ),
            )
            if not action:
                raise Fault("BUDGET_EXHAUSTED")
        artifact = None
        result_code = "error"
        try:
            if not await self.renew(c):
                raise Fault("CANCELLED")
            result = await call()
            if cache:
                artifact = _artifact(result)
            result_code = "ok"
        except Fault as error:
            result_code = error.code
            raise
        except asyncio.CancelledError:
            result_code = "cancelled"
            raise
        finally:
            record = usage or {}
            saved = False
            async with transaction(self.pool) as db:
                if await self._held(db, c):
                    saved = (
                        await db.execute(
                            """UPDATE app.ingestion_actions SET finished_at=clock_timestamp(),
                        result_code=%s,artifact=%s,input_tokens=%s,output_tokens=%s
                        WHERE item_id=%s AND sequence=%s AND attempt=%s AND finished_at IS NULL""",
                            (
                                result_code,
                                artifact,
                                record.get("input_tokens"),
                                record.get("output_tokens"),
                                c["itemId"],
                                action["sequence"],
                                c["attempt"],
                            ),
                        )
                    ).rowcount == 1
        if not saved:
            raise Fault("CANCELLED")
        return result

    async def finish(self, c, status="staged", *, candidate=None, report=None):
        check(status in {"staged", "needs_review"}, "Invalid completion status")
        report = report or {}
        check((status == "staged") == bool(candidate), "Expected one verified candidate")
        if candidate:
            check(
                report.get("passed") is True and not report.get("issues"), "Quality check required"
            )
        async with transaction(self.pool) as db:
            if not await self._held(db, c):
                return False
            check(
                not await one(
                    db,
                    """SELECT 1 FROM app.ingestion_steps WHERE item_id=%s AND status='running'
                UNION ALL SELECT 1 FROM app.ingestion_actions WHERE item_id=%s AND finished_at IS NULL""",
                    (c["itemId"], c["itemId"]),
                ),
                "Cannot finish with pending work",
            )
            if candidate:
                released = await stage_candidate(db, c["sourceKey"], candidate)
                dataset = released["ref"].get("datasetId")
                linked = await db.execute(
                    """UPDATE app.ingestion_files SET release_id=%s,dataset_id=%s
                    WHERE item_id=%s AND dataset_id IS NOT DISTINCT FROM %s AND disposed_at IS NULL""",
                    (released["id"], dataset, c["itemId"], dataset),
                )
                check(linked.rowcount == 1, "Wrong dataset")
            # No stale owner can commit a version after waiting behind a publisher.
            if not await self._held(db, c):
                raise Fault("CANCELLED")
            await db.execute(
                "UPDATE app.ingestion_actions SET artifact=NULL WHERE item_id=%s AND artifact IS NOT NULL",
                (c["itemId"],),
            )
            await db.execute(
                """INSERT INTO app.ingestion_actions
                (item_id,sequence,attempt,kind,operation,input_hash,result_code,artifact,finished_at)
                SELECT %s,coalesce(max(sequence),0)+1,%s,'event','completion_report',%s,%s,%s,clock_timestamp()
                FROM app.ingestion_actions WHERE item_id=%s""",
                (
                    c["itemId"],
                    c["attempt"],
                    action_hash(report),
                    status,
                    _artifact(report),
                    c["itemId"],
                ),
            )
            await _end(db, c["itemId"], status)
            return True

    async def status(self, job_id):
        async with transaction(self.pool) as db:
            items = await many(
                db,
                """SELECT i.id::text AS "itemId",i.source_key AS "sourceKey",
                i.document_index AS "documentIndex",i.attempts,i.status,i.error_code AS "errorCode",
                f.release_id AS "releaseId",r.status AS "releaseStatus",f.supersedes::text,
                (SELECT artifact FROM app.ingestion_actions a WHERE a.item_id=i.id
                    AND a.operation='completion_report' ORDER BY sequence DESC LIMIT 1) AS report
                FROM app.ingestion_items i JOIN app.ingestion_jobs j ON i.job_id=j.id
                JOIN app.ingestion_files f ON f.item_id=i.id LEFT JOIN app.release_versions r ON r.id=f.release_id
                WHERE i.job_id=%s AND j.strategy=%s ORDER BY i.document_index""",
                (job_id, self.strategy),
            )
            check(bool(items), "Unknown job")
            for item in items:
                if item["report"]:
                    item["report"] = _restore(item["report"])
            totals = Counter(i["status"] for i in items)
            if totals["cancelled"]:
                state = "cancelled"
            elif totals["queued"] or totals["processing"]:
                state = "active"
            elif totals["failed"]:
                state = "failed" if totals["failed"] == len(items) else "partial"
            else:
                state = "needs_review" if totals["needs_review"] else "staged"
            return {
                "jobId": str(job_id),
                "state": state,
                "total": len(items),
                "items": items,
                "needsReview": totals["needs_review"],
                **{k: totals[k] for k in ("queued", "processing", "staged", "failed", "cancelled")},
            }

    async def actions(self, job_id):
        async with transaction(self.pool) as db:
            return await many(
                db,
                """SELECT i.id::text AS "itemId",a.sequence,a.attempt,a.kind,a.operation,
                a.result_code AS result,a.input_tokens AS "inputTokens",a.output_tokens AS "outputTokens",
                a.started_at::text AS "startedAt",a.finished_at::text AS "finishedAt",
                round(extract(epoch FROM (a.finished_at-a.started_at))*1000)::int AS "durationMs"
                FROM app.ingestion_actions a JOIN app.ingestion_items i ON i.id=a.item_id
                JOIN app.ingestion_jobs j ON j.id=i.job_id
                WHERE i.job_id=%s AND j.strategy=%s ORDER BY i.document_index,a.sequence""",
                (job_id, self.strategy),
            )

    async def health(self):
        async with transaction(self.pool) as db:
            await db.execute("""SELECT j.input_hash,i.lease_token,s.output,a.operation,f.release_id
                FROM app.ingestion_jobs j JOIN app.ingestion_items i ON i.job_id=j.id
                JOIN app.ingestion_steps s ON i.id=s.item_id LEFT JOIN app.ingestion_actions a ON a.item_id=i.id
                JOIN app.ingestion_files f ON f.item_id=i.id LIMIT 0""")
            return {"ready": True}
