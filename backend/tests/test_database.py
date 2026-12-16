from uuid import uuid4

import psycopg
import pytest
from langgraph.checkpoint.base import empty_checkpoint
from langgraph.checkpoint.postgres.aio import AsyncPostgresSaver

from gard.db import checkpoint, snapshot
from gard.db.connections import guard_target, target


def test_m1_whitelist_and_no_runtime_data():
    with target() as db:
        db.read_only = True
        shape = snapshot.ready(db)
        snapshot.empty_runtime(db, shape)
        data = snapshot.load(db)
        assert [len(rows) for rows in data.values()] == [1, 44, 56, 56]
        live = snapshot.live(db, snapshot.MANIFEST["asOf"])
        assert list(live) == snapshot.MANIFEST["live"]
        assert len(live) == 54
        hidden = db.execute(
            "SELECT id FROM app.release_versions WHERE status='approved' AND expires_at<=%s",
            (snapshot.MANIFEST["asOf"],),
        ).fetchall()
        assert len(hidden) == 2 and not any(key in live for (key,) in hidden)


def test_unapproved_withdrawn_expired_future_and_wrong_pointer():
    # All changes are local synthetic rows, rolled back even if an assertion fails.
    with target() as db, db.transaction(force_rollback=True):
        guard_target(db)
        db.execute(
            "INSERT INTO app.release_heads(source_key,current_id) VALUES ('example','synthetic')"
        )
        db.execute("""INSERT INTO app.release_versions(id,source_key,kind,ref,metadata,revision,status,
                    effective_at,expires_at) VALUES ('synthetic','example','document','{}','{}',0,'verified',
                    '2026-01-01T00:00Z','2026-02-01T00:00Z')""")
        start = "2026-01-01T00:00Z"
        assert "synthetic" not in snapshot.live(db, start)
        for status in ("approved", "published", "withdrawn", "superseded"):
            db.execute(
                "UPDATE app.release_versions SET status=%s,approved_at=now() WHERE id='synthetic'",
                (status,),
            )
            assert ("synthetic" in snapshot.live(db, start)) == (status == "published")
            if status == "published":
                assert "synthetic" not in snapshot.live(db, "2025-12-31T23:59Z")
                assert "synthetic" not in snapshot.live(db, "2026-02-01T00:00Z")
        db.execute("UPDATE app.release_heads SET current_id=NULL WHERE source_key='example'")
        db.execute("UPDATE app.release_versions SET status='published' WHERE id='synthetic'")
        assert "synthetic" not in snapshot.live(db, start)
        with pytest.raises(ValueError, match="allowlist mismatch"):
            snapshot.load(db)


def test_schema_drift_blocks_readiness():
    with target() as db, db.transaction(force_rollback=True):
        guard_target(db)
        db.execute("ALTER TABLE app.release_heads ADD COLUMN test_column text")
        with pytest.raises(ValueError, match="schema drift"):
            snapshot.ready(db)


async def test_saver_real_round_trip_rolled_back():
    config = {"configurable": {"thread_id": str(uuid4()), "checkpoint_ns": ""}}
    async with await checkpoint.connect() as conn:
        async with conn.transaction(force_rollback=True):
            saver = AsyncPostgresSaver(conn)
            data = empty_checkpoint()
            data["channel_values"] = {"sample": ["图录", 2608]}
            data["channel_versions"] = {"sample": "1"}
            saved = await saver.aput(config, data, {"source": "input", "step": 0}, {"sample": "1"})
            await saver.aput_writes(saved, [("result", "ok")], str(uuid4()))
            loaded = await saver.aget_tuple(saved)
            assert loaded.checkpoint["channel_values"] == data["channel_values"]
            assert loaded.pending_writes[0][1:] == ("result", "ok")
        assert await saver.aget_tuple(config) is None


@pytest.mark.parametrize(
    "table,column",
    [
        ("checkpoints", "parent_checkpoint_id"),
        ("checkpoint_writes", "idx"),
        ("checkpoint_blobs", "channel"),
    ],
)
def test_saver_missing_column_stops_ready(table, column):
    with (
        target() as db,
        pytest.raises(psycopg.errors.UndefinedColumn),
        db.transaction(force_rollback=True),
    ):
        guard_target(db)
        db.execute(
            psycopg.sql.SQL("ALTER TABLE workflow.{} RENAME COLUMN {} TO test_missing").format(
                psycopg.sql.Identifier(table), psycopg.sql.Identifier(column)
            )
        )
        snapshot.ready(db)


def test_unexpected_data_aborts_transaction():
    with pytest.raises(ValueError, match="allowlist mismatch"), target() as db:
        guard_target(db)
        db.execute("INSERT INTO app.release_heads(source_key) VALUES ('example-rollback')")
        snapshot.load(db)
    with target() as db:
        db.read_only = True
        assert not db.execute(
            "SELECT FROM app.release_heads WHERE source_key='example-rollback'"
        ).fetchall()
        snapshot.load(db)
