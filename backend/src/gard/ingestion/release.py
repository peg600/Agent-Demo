"""Versioned releases. Only isolated, verified Python candidates may be mutated."""

import re
from contextlib import asynccontextmanager
from datetime import UTC, datetime

from psycopg.types.json import Jsonb

from gard.db.connections import DAILY, OWNER, TARGET, check
from gard.digests import release_hash
from gard.schemas.catalogue import Source
from gard.schemas.lots import LotRef

PROJECT = "gard-python"
BEGIN = "1970-01-01T00:00:00Z"
END = "9999-12-31T00:00:00Z"


async def one(db, query, args=()):
    return await (await db.execute(query, args)).fetchone()


async def many(db, query, args=()):
    return await (await db.execute(query, args)).fetchall()


@asynccontextmanager
async def transaction(pool):
    async with pool.connection() as db, db.transaction():
        row = await one(
            db,
            "SELECT current_database() AS name,current_user AS role,to_regnamespace('drizzle') AS old",
        )
        check(
            (
                row["name"] == TARGET
                if DAILY
                else row["name"]
                in {
                    "gard_python_ingestion",
                    "gard_python_qa",
                    "gard_python_integration",
                    "gard_python_rehearsal",
                }
            )
            and row["role"] == OWNER
            and not row["old"],
            "Not an isolated ingestion database",
        )
        yield db


def _iso(value):
    if isinstance(value, str):
        value = datetime.fromisoformat(value)
    check(value.utcoffset() is not None, "Timezone required")
    return value.astimezone(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")


async def _get(db, identifier):
    row = await one(db, "SELECT * FROM app.release_versions WHERE id=%s", (identifier,))
    check(row is not None and row["metadata"].get("owner") == PROJECT, "Not a Python candidate")
    row["effective_at"] = _iso(row["effective_at"])
    row["expires_at"] = _iso(row["expires_at"])
    check(release_hash(row) == identifier, "Approval digest mismatch")
    return {
        "id": identifier,
        "sourceKey": row["source_key"],
        "kind": row["kind"],
        "status": row["status"],
        "ref": row["ref"],
        "metadata": row["metadata"],
        "catalogueKey": row["catalogue_key"],
        "effectiveAt": row["effective_at"],
        "expiresAt": row["expires_at"],
        "revision": row["revision"],
        "priorId": row["prior_id"],
    }


async def lock_source(db, key):
    """Never take over a source imported from M1, even one with no current pointer."""
    check(
        bool(re.fullmatch(r"(?:lot:[1-9][0-9]{0,29}|file:python-[a-f0-9]{64})", key)),
        "Invalid source",
    )
    await db.execute(
        "INSERT INTO app.release_heads(source_key) VALUES(%s) ON CONFLICT DO NOTHING", (key,)
    )
    head = await one(
        db,
        "SELECT current_id,revision FROM app.release_heads WHERE source_key=%s FOR UPDATE",
        (key,),
    )
    foreign = await one(
        db,
        """SELECT 1 FROM app.release_versions WHERE source_key=%s
        AND metadata->>'owner' IS DISTINCT FROM %s LIMIT 1""",
        (key, PROJECT),
    )
    check(not foreign, "Original source is read-only")
    if head["current_id"]:
        current = await _get(db, head["current_id"])
        check(current["sourceKey"] == key and current["status"] == "published", "Head mismatch")
    return head


async def _dataset_lock(db, dataset_id):
    check(bool(re.fullmatch(r"[a-zA-Z0-9_-]{1,100}", dataset_id)), "Invalid dataset")
    await db.execute(
        "SELECT pg_advisory_xact_lock(hashtextextended(%s,0))", ("gard:dataset:" + dataset_id,)
    )
    check(
        not await one(
            db,
            """SELECT 1 FROM app.release_versions WHERE kind='document'
        AND ref->>'datasetId'=%s AND metadata->>'owner' IS DISTINCT FROM %s""",
            (dataset_id, PROJECT),
        ),
        "Original dataset is read-only",
    )


def _candidate(key, kind, ref, metadata, catalogue, effective_at, expires_at):
    check(
        isinstance(metadata, dict) and metadata.get("owner", PROJECT) == PROJECT, "Unexpected owner"
    )
    metadata = {**metadata, "owner": PROJECT}
    catalogue_key = None
    if kind == "lot":
        ref = LotRef.model_validate(ref).wire()
        check(key == "lot:" + ref["lotId"], "Lot source mismatch")
        session, code = catalogue["sessionId"], catalogue["itemCode"]
        check(
            isinstance(session, str)
            and re.fullmatch(r"gd-\d{4}-[a-z]{2}\d{3}-\d{3}-\d{3}", session)
            and type(code) is int
            and code > 0,
            "Invalid catalogue",
        )
        catalogue_key = f"{session}:{code}"
    else:
        check(kind == "document" and key.startswith("file:python-"), "Invalid document source")
        ref = Source.model_validate(ref).wire()
        check(ref["approved"], "Source not approved")
        effective_at, expires_at = ref["effectiveAt"], ref["expiresAt"]
        locations = metadata.get("locations")
        check(
            isinstance(locations, list)
            and 0 < len(locations) <= 100
            and all(
                isinstance(entry, dict)
                and isinstance(entry.get("chunkId"), str)
                and entry["chunkId"]
                and re.fullmatch("[a-f0-9]{64}", entry.get("hash", ""))
                for entry in locations
            )
            and len({entry["chunkId"] for entry in locations}) == len(locations),
            "Invalid chunk mapping",
        )
    check(_iso(effective_at) < _iso(expires_at), "Empty publication window")
    return {
        "source_key": key,
        "kind": kind,
        "catalogue_key": catalogue_key,
        "ref": ref,
        "metadata": metadata,
        "effective_at": _iso(effective_at),
        "expires_at": _iso(expires_at),
    }


async def stage_candidate(db, key, candidate):
    check(candidate.get("sourceKey", key) == key, "Claim source mismatch")
    data = _candidate(
        key,
        candidate["kind"],
        candidate["ref"],
        candidate.get("metadata", {}),
        candidate.get("catalogue"),
        candidate.get("effectiveAt", BEGIN),
        candidate.get("expiresAt", END),
    )
    head = await lock_source(db, key)
    if data["kind"] == "document":
        await _dataset_lock(db, data["ref"]["datasetId"])
    if head["current_id"]:
        current = await _get(db, head["current_id"])
        if (
            release_hash({**data, "revision": current["revision"], "prior_id": current["priorId"]})
            == current["id"]
        ):
            return current
    data.update(revision=head["revision"], prior_id=head["current_id"])
    data["id"] = release_hash(data)
    await db.execute(
        """INSERT INTO app.release_versions
        (id,source_key,kind,ref,metadata,revision,prior_id,catalogue_key,effective_at,expires_at)
        VALUES (%(id)s,%(source_key)s,%(kind)s,%(ref)s,%(metadata)s,%(revision)s,%(prior_id)s,
            %(catalogue_key)s,%(effective_at)s,%(expires_at)s) ON CONFLICT (id) DO NOTHING""",
        {**data, "ref": Jsonb(data["ref"]), "metadata": Jsonb(data["metadata"])},
    )
    return await _get(db, data["id"])


async def _locked(db, identifier):
    item = await _get(db, identifier)
    head = await lock_source(db, item["sourceKey"])
    item = await _get(db, identifier)
    check(
        head["current_id"] == identifier
        or (head["revision"] == item["revision"] and head["current_id"] == item["priorId"]),
        "Stale release",
    )
    return item


async def _writing(db, key):
    return bool(
        await one(
            db,
            """SELECT 1 FROM app.ingestion_items i WHERE i.source_key=%s
        AND i.status='processing' AND i.lease_until>clock_timestamp() LIMIT 1""",
            (key,),
        )
    )


async def _shared(db, row):
    ref = row["ref"]
    if row["kind"] == "document":
        await _dataset_lock(db, ref["datasetId"])
    return await one(
        db,
        """SELECT 1 FROM app.release_versions v JOIN app.release_heads h USING(source_key)
        WHERE v.id<>%s AND (v.status='published' OR
         (v.status IN ('approved','verified') AND v.revision=h.revision))
        AND (v.ref=%s OR (v.kind='document' AND v.ref->>'datasetId'=%s)) LIMIT 1""",
        (row["id"], Jsonb(ref), ref.get("datasetId")),
    )


class Releases:
    def __init__(self, pool):
        self.pool = pool

    async def stage_lot(self, ref, catalogue, *, metadata=None, effective_at=BEGIN, expires_at=END):
        """Caller has verified the candidate. Worker uses Store.finish instead for fencing."""
        async with transaction(self.pool) as db:
            return await stage_candidate(
                db,
                "lot:" + ref["lotId"],
                {
                    "kind": "lot",
                    "ref": ref,
                    "catalogue": catalogue,
                    "metadata": metadata or {},
                    "effectiveAt": effective_at,
                    "expiresAt": expires_at,
                },
            )

    async def stage_document(self, source_key, ref, metadata):
        async with transaction(self.pool) as db:
            return await stage_candidate(
                db, source_key, {"kind": "document", "ref": ref, "metadata": metadata}
            )

    async def get(self, identifier):
        async with transaction(self.pool) as db:
            return await _get(db, identifier)

    async def approve(self, identifier):
        async with transaction(self.pool) as db:
            row = await _locked(db, identifier)
            if row["status"] in ("approved", "published"):
                return row
            check(row["status"] == "verified", "Unverified release")
            await db.execute(
                """UPDATE app.release_versions SET status='approved',approved_at=clock_timestamp()
                 WHERE id=%s""",
                (identifier,),
            )
            return await _get(db, identifier)

    async def publish(self, identifier, verify):
        # No transaction remains open while probing the external index. Repeat all
        # identity checks under the source lock after the probe has succeeded.
        row = await self.get(identifier)
        check(row["status"] in ("approved", "published"), "Approval required")
        check(await verify(row) is not False, "Index verification failed")
        async with transaction(self.pool) as db:
            row = await _locked(db, identifier)
            if row["status"] == "published":
                return row
            switched = await db.execute(
                """UPDATE app.release_heads SET current_id=%s,revision=revision+1
                  WHERE source_key=%s AND revision=%s AND current_id IS NOT DISTINCT FROM %s""",
                (identifier, row["sourceKey"], row["revision"], row["priorId"]),
            )
            check(switched.rowcount == 1, "Stale release")
            if row["priorId"]:
                old = await db.execute(
                    """UPDATE app.release_versions SET status='superseded',withdrawn_at=clock_timestamp()
                  WHERE id=%s AND source_key=%s AND status='published' AND metadata->>'owner'=%s""",
                    (row["priorId"], row["sourceKey"], PROJECT),
                )
                check(old.rowcount == 1, "Head mismatch")
            new = await db.execute(
                """UPDATE app.release_versions SET status='published',published_at=clock_timestamp()
                  WHERE id=%s AND status='approved' AND approved_at IS NOT NULL AND cleanup_at IS NULL
                  AND effective_at<=clock_timestamp() AND expires_at>clock_timestamp()""",
                (identifier,),
            )
            check(new.rowcount == 1, "Outside publication window")
            return await _get(db, identifier)

    async def withdraw(self, identifier):
        async with transaction(self.pool) as db:
            row = await _get(db, identifier)
            head = await lock_source(db, row["sourceKey"])
            if head["current_id"] != identifier:
                return False
            await db.execute(
                """UPDATE app.release_versions SET status='withdrawn',withdrawn_at=clock_timestamp()
                WHERE id=%s""",
                (identifier,),
            )
            await db.execute(
                """UPDATE app.release_heads SET current_id=NULL,revision=revision+1
                WHERE source_key=%s""",
                (row["sourceKey"],),
            )
            return True

    async def cleanup(self, kind, remove, *, source_key=None):
        check(kind in {"lot", "document"}, "Invalid cleanup kind")
        async with transaction(self.pool) as db:
            pending = await many(
                db,
                """SELECT v.id FROM app.release_versions v JOIN app.release_heads h USING(source_key)
                WHERE v.kind=%s AND v.metadata->>'owner'=%s AND v.cleanup_at IS NULL AND (%s::text IS NULL OR v.source_key=%s)
                AND (v.status IN ('superseded','withdrawn') OR
                    (v.status IN ('verified','approved') AND v.revision<h.revision))
                ORDER BY v.withdrawn_at,v.created_at,v.id""",
                (kind, PROJECT, source_key, source_key),
            )
        count = 0
        for entry in pending:
            async with transaction(self.pool) as db:
                row = await _get(db, entry["id"])
                head = await lock_source(db, row["sourceKey"])
                ready = await one(
                    db,
                    """SELECT 1 FROM app.release_versions WHERE id=%s AND cleanup_at IS NULL
                    AND (status IN ('superseded','withdrawn') OR
                        (status IN ('verified','approved') AND revision<%s))""",
                    (row["id"], head["revision"]),
                )
                if (
                    not ready
                    or head["current_id"] == row["id"]
                    or await _writing(db, row["sourceKey"])
                ):
                    continue
                if not await _shared(db, row) and await remove(row) is False:
                    continue
                await db.execute(
                    "UPDATE app.release_versions SET cleanup_at=clock_timestamp() WHERE id=%s",
                    (row["id"],),
                )
                count += 1
        return count

    async def cleanup_lot_orphans(self, remove, *, source_key=None):
        # PUT intents stay replayable for writes that arrive after a negative lookup.
        async with transaction(self.pool) as db:
            intents = await many(
                db,
                """SELECT DISTINCT i.source_key,s.input_hash FROM app.ingestion_steps s
                JOIN app.ingestion_items i ON i.id=s.item_id WHERE s.stage='lot_stage' AND (%s::text IS NULL OR i.source_key=%s)
                AND i.source_key ~ '^lot:[1-9][0-9]{0,29}$' AND s.input_hash ~ '^[a-f0-9]{64}$'
                AND (s.status IN ('cancelled','failed','interrupted') OR
                     (s.status='running' AND i.lease_until<=clock_timestamp()) OR
                     (s.status='completed' AND i.status IN ('failed','cancelled','needs_review')))
                ORDER BY i.source_key,s.input_hash""",
                (source_key, source_key),
            )
        count = 0
        for intent in intents:
            key = intent["source_key"]
            ref = {"lotId": key[4:], "recordVersion": intent["input_hash"]}
            async with transaction(self.pool) as db:
                await lock_source(db, key)
                owned = await one(
                    db,
                    """SELECT 1 FROM app.release_versions WHERE source_key=%s AND ref=%s
                    AND (status='published' OR cleanup_at IS NULL)""",
                    (key, Jsonb(ref)),
                )
                if not owned and not await _writing(db, key):
                    count += int(bool(await remove(ref)))
        return count
