"""The migration tool has one fixed destination. Never use DATABASE_URL for writes."""

import os
from pathlib import Path
from urllib.parse import unquote, urlsplit

import psycopg
from dotenv import dotenv_values

BACKEND = Path(__file__).resolve().parents[3]
ROOT = BACKEND.parent
DAILY = os.environ.get("GARD_DAILY") == "1"
TARGET = "gard_python_daily" if DAILY else "gard_python"
OWNER = "gard_python_owner"
HOST = "127.0.0.1"
CONTAINER = os.environ.get("GARD_MIGRATION_CONTAINER") == "1"


def check(ok: bool, message: str) -> None:
    if not ok:
        raise ValueError(message)


def secret(path: Path, name: str) -> str:
    value = dotenv_values(path, interpolate=False).get(name)
    if not value:
        raise ValueError(f"Missing {name} in {path.name}")
    return value


def target_config():
    check(not DAILY or CONTAINER, "Daily DB has no host endpoint")
    host = "gard-daily-db-postgres-1" if DAILY else "gard-python-postgres-1"
    return {
        "host": host if CONTAINER else HOST,
        "port": 5432 if CONTAINER else 55433,
        "dbname": TARGET,
        "user": OWNER,
        "password": secret(ROOT / ".local/migration.env", "GARD_MIGRATION_PASSWORD"),
        "connect_timeout": 4,
        "options": "-c timezone=UTC -c statement_timeout=15000 -c lock_timeout=3000",
    }


def target():
    return psycopg.connect(**target_config())


def guard_target(conn):
    name, user, drizzle = conn.execute(
        "SELECT current_database(), current_user, to_regnamespace('drizzle')"
    ).fetchone()
    check((name, user, drizzle) == (TARGET, OWNER, None), "Wrong target or Drizzle database")


def source(daily_url: str):
    url = urlsplit(daily_url)
    check(
        url.scheme in {"postgres", "postgresql"}
        and url.hostname == HOST
        and url.port == 5433
        and url.path == "/gard_agent"
        and url.username == "gard_dev"
        and not url.query
        and not url.fragment,
        "Unexpected daily database",
    )
    conn = psycopg.connect(
        host="gard-local-postgres-1" if CONTAINER else HOST,
        port=5432 if CONTAINER else 5433,
        dbname="gard_agent",
        user="gard_dev",
        password=unquote(url.password or ""),
        connect_timeout=4,
        options="-c default_transaction_read_only=on -c timezone=UTC -c statement_timeout=5000 -c lock_timeout=1000",
    )
    conn.isolation_level = psycopg.IsolationLevel.REPEATABLE_READ
    conn.read_only = True
    return conn
