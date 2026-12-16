"""The Python saver owns workflow. The app baseline never stamps it."""

from langgraph.checkpoint.postgres.aio import AsyncPostgresSaver
from psycopg import AsyncConnection
from psycopg.rows import dict_row

from .connections import OWNER, TARGET, check, target_config


async def connect():
    conn = await AsyncConnection.connect(
        **target_config(), autocommit=True, prepare_threshold=0, row_factory=dict_row
    )
    try:
        state = await (
            await conn.execute(
                "SELECT current_database() AS db, current_user AS role, to_regnamespace('drizzle') AS legacy"
            )
        ).fetchone()
        check(state == {"db": TARGET, "role": OWNER, "legacy": None}, "Wrong saver target")
        await conn.execute("SET search_path TO workflow")
        return conn
    except BaseException:
        await conn.close()
        raise


async def setup():
    async with await connect() as conn:
        await conn.execute("CREATE SCHEMA IF NOT EXISTS workflow")
        await AsyncPostgresSaver(conn).setup()


def check_ready(db):
    versions = db.execute("SELECT v FROM workflow.checkpoint_migrations ORDER BY v").fetchall()
    check(
        [v for (v,) in versions] == list(range(len(AsyncPostgresSaver.MIGRATIONS))),
        "Saver version mismatch",
    )
    db.execute(
        "SELECT thread_id,checkpoint_ns,checkpoint_id,parent_checkpoint_id,type,checkpoint,metadata FROM workflow.checkpoints LIMIT 0"
    )
    db.execute(
        "SELECT thread_id,checkpoint_ns,checkpoint_id,task_path,task_id,idx,channel,type,blob FROM workflow.checkpoint_writes LIMIT 0"
    )
    db.execute(
        "SELECT thread_id,checkpoint_ns,channel,version,type,blob FROM workflow.checkpoint_blobs LIMIT 0"
    )
