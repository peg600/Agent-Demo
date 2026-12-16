"""Async application pools. Never use the daily DATABASE_URL or the M1 snapshot."""

import os
from contextlib import asynccontextmanager

from psycopg.rows import dict_row
from psycopg_pool import AsyncConnectionPool

from .connections import DAILY, OWNER, TARGET, check, target_config

DATABASES = frozenset(
    "gard_python_" + s
    for s in ("dispatch", "api", "forms", "ingestion", "qa", "integration", "rehearsal")
)


def settings():
    name = os.environ["GARD_DATABASE"]
    check(name == TARGET if DAILY else name in DATABASES, "Dedicated application DB required")
    return {
        **target_config(),
        "dbname": name,
        "row_factory": dict_row,
        "autocommit": True,
        "prepare_threshold": 0,
    }


async def configure(conn):
    row = await (
        await conn.execute(
            "SELECT current_database() AS db, current_user AS role, to_regnamespace('drizzle') AS legacy"
        )
    ).fetchone()
    check(
        row == {"db": os.environ["GARD_DATABASE"], "role": OWNER, "legacy": None},
        "Unexpected target",
    )
    await conn.execute("SET search_path=workflow,public")


@asynccontextmanager
async def open_pool(max_size: int = 10):
    async with AsyncConnectionPool(
        kwargs=settings(), min_size=1, max_size=max_size, timeout=3, configure=configure, open=False
    ) as pool:
        await pool.wait(timeout=8)
        yield pool
