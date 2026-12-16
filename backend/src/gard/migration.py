"""Explicit commands: app DDL (Alembic), saver setup, import and repeatable verification."""

import asyncio
import json
import sys

import psycopg

from .db import checkpoint, snapshot
from .db.connections import check, source, target, target_config


def reference():
    config = target_config()
    config["dbname"] = "gard_e2e_baseline"
    with psycopg.connect(**config) as db:
        db.read_only = True
        check(
            db.execute(
                "SELECT count(*),max(created_at) FROM drizzle.__drizzle_migrations"
            ).fetchone()
            == (15, 1797238727189),
            "Not the Node 0014 reference",
        )
        return snapshot.describe(snapshot.schema(db))


def main(command):
    if command == "reference":
        return reference()
    if command == "checkpoints":
        asyncio.run(checkpoint.setup(), loop_factory=asyncio.SelectorEventLoop)
        return {"initialized": "workflow"}
    if command == "ready":
        with target() as db:
            db.read_only = True
            shape = snapshot.ready(db)
            return {
                "ready": True,
                "version": "m1_0014",
                "app": {k: len(v) for k, v in shape.items()},
            }
    check(command in {"import", "verify"}, "Unknown operation")
    credentials = json.load(sys.stdin)
    with source(credentials["database"]) as original, target() as db:
        db.read_only = command == "verify"
        db.isolation_level = psycopg.IsolationLevel.REPEATABLE_READ
        report, versions = snapshot.compare(original, db, write=command == "import")
        if command == "verify":
            sessions = dict(db.execute("SELECT id,event_id FROM app.auctions").fetchall())
    if command == "verify":
        from .probes import inspect_indexes

        report.update(inspect_indexes(versions, sessions, credentials))
    return report


if __name__ == "__main__":
    print(json.dumps(main(sys.argv[1]), ensure_ascii=False, indent=2))
