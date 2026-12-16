"""M1 imports an exact, versioned allowlist, never a dump or an operational table."""

import json
from collections import Counter
from hashlib import sha256

from psycopg import sql

from gard.digests import release_hash

from .checkpoint import check_ready
from .connections import BACKEND, check, guard_target

TABLES = {
    "auction_events": "id",
    "auctions": "id",
    "release_heads": "source_key",
    "release_versions": "id",
}
SHADOW = ("knowledge_sources", "knowledge_versions", "knowledge_index_refs", "ingestion_files")
MANIFEST = json.loads((BACKEND / "baseline/manifest.json").read_text(encoding="utf8"))
VISIBLE = """SELECT v.id, to_jsonb(v) FROM app.release_heads h
 JOIN app.release_versions v ON v.id=h.current_id AND v.source_key=h.source_key
 WHERE v.status='published' AND v.approved_at IS NOT NULL
 AND v.effective_at<=%(at)s AND v.expires_at>%(at)s ORDER BY v.id"""


def schema(db):
    # Compare logical names and expressions instead of per-cluster OIDs.
    queries = {
        "tables": "SELECT relname FROM pg_class WHERE relnamespace='app'::regnamespace AND relkind='r'",
        "columns": """SELECT c.relname,a.attname,format_type(a.atttypid,a.atttypmod),a.attnotnull,
                     a.attidentity,a.attgenerated,pg_get_expr(d.adbin,d.adrelid)
                     FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid
                     LEFT JOIN pg_attrdef d ON d.adrelid=c.oid AND d.adnum=a.attnum
                     WHERE c.relnamespace='app'::regnamespace AND c.relkind='r'
                     AND a.attnum>0 AND NOT a.attisdropped""",
        "constraints": """SELECT c.relname,k.conname,k.contype,pg_get_constraintdef(k.oid),k.convalidated
                     FROM pg_constraint k JOIN pg_class c ON c.oid=k.conrelid
                     WHERE k.connamespace='app'::regnamespace""",
        "indexes": """SELECT c.relname,pg_get_indexdef(c.oid),i.indisvalid FROM pg_class c
                     JOIN pg_index i ON i.indexrelid=c.oid WHERE c.relnamespace='app'::regnamespace""",
        "functions": "SELECT proname,pg_get_functiondef(oid) FROM pg_proc WHERE pronamespace='app'::regnamespace",
        "triggers": """SELECT c.relname,t.tgname,t.tgenabled,pg_get_triggerdef(t.oid)
                     FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid
                     WHERE c.relnamespace='app'::regnamespace AND NOT t.tgisinternal""",
    }
    return {key: sorted(db.execute(query).fetchall()) for key, query in queries.items()}


def describe(shape):
    return {
        key: {"count": len(rows), "sha256": sha256(json.dumps(rows).encode()).hexdigest()}
        for key, rows in shape.items()
    }


def ready(db):
    guard_target(db)
    check(
        db.execute("SELECT version_num FROM public.alembic_version").fetchall() == [("m1_0014",)],
        "Not M1",
    )
    shape = schema(db)
    expected = json.loads((BACKEND / "baseline/schema.json").read_text(encoding="utf8"))
    check(describe(shape) == expected, "Target app schema drift")
    check_ready(db)
    for namespace in ("app", "workflow"):
        check(
            db.execute(
                "SELECT has_schema_privilege(current_user,%s,'USAGE')", (namespace,)
            ).fetchone()[0],
            "No schema access",
        )
        privileges = db.execute(
            """SELECT has_table_privilege(current_user,c.oid,'SELECT'),
            has_table_privilege(current_user,c.oid,'INSERT'),has_table_privilege(current_user,c.oid,'UPDATE'),
            has_table_privilege(current_user,c.oid,'DELETE') FROM pg_class c
            WHERE relnamespace=%s::regnamespace AND relkind='r'""",
            (namespace,),
        ).fetchall()
        check(bool(privileges) and all(all(row) for row in privileges), "Missing table permissions")
    return shape


def require_empty(db, namespace, table):
    result = db.execute(
        sql.SQL("SELECT EXISTS (SELECT FROM {}.{})").format(
            sql.Identifier(namespace), sql.Identifier(table)
        )
    ).fetchone()
    check(not result[0], f"Nonempty {namespace}.{table}")


def empty_runtime(db, shape):
    for (table,) in shape["tables"]:
        if table not in TABLES:
            require_empty(db, "app", table)
    for table in ("checkpoints", "checkpoint_blobs", "checkpoint_writes"):
        require_empty(db, "workflow", table)


def load(db):
    data = {}
    for table, key in TABLES.items():
        records = db.execute(
            sql.SQL("SELECT {},to_jsonb(t)::text FROM app.{} t").format(
                sql.Identifier(key), sql.Identifier(table)
            )
        ).fetchall()
        data[table] = dict(records)
        hashes = {identity: sha256(raw.encode()).hexdigest() for identity, raw in records}
        check(hashes == MANIFEST["rows"][table], f"M0 allowlist mismatch: {table}")
    for identity, raw in data["release_versions"].items():
        row = json.loads(raw)
        check(release_hash(row) == identity, "Release approval digest mismatch")
        if row["prior_id"]:
            prior = json.loads(data["release_versions"][row["prior_id"]])
            check(
                prior["source_key"] == row["source_key"] and prior["revision"] < row["revision"],
                "Invalid prior release",
            )
    return data


def live(db, instant):
    rows = db.execute(VISIBLE, {"at": instant}).fetchall()
    return {key: row for key, row in rows}


def compare(source, db, *, write=False):
    check(
        source.execute("SHOW transaction_read_only").fetchone() == ("on",),
        "Source must be read-only",
    )
    check(
        source.execute(
            "SELECT count(*),max(created_at) FROM drizzle.__drizzle_migrations"
        ).fetchone()
        == (15, 1797238727189),
        "Unexpected source migration",
    )
    shape = ready(db)
    original = schema(source)
    for part in shape:
        check(shape[part] == original[part], f"Source schema drift: {part}")
    for table in SHADOW:
        require_empty(source, "app", table)
    data = load(source)
    if write:
        db.execute(
            "LOCK TABLE app.auction_events, app.auctions, app.release_heads, app.release_versions IN SHARE ROW EXCLUSIVE MODE"
        )
    empty_runtime(db, shape)
    if write and not db.execute("SELECT EXISTS(SELECT FROM app.auction_events)").fetchone()[0]:
        for table, records in data.items():
            require_empty(db, "app", table)
            # Validated JSON text is a bound value, including original timestamps and nulls.
            db.execute(
                sql.SQL(
                    "INSERT INTO app.{0} SELECT * FROM jsonb_populate_recordset(NULL::app.{0},%s::jsonb)"
                ).format(sql.Identifier(table)),
                ("[" + ",".join(records.values()) + "]",),
            )
    check(data == load(db), "Target data differs")
    instant = MANIFEST["asOf"]
    current = live(db, instant)
    check(
        sorted(current) == MANIFEST["live"] and current == live(source, instant),
        "Effective set differs",
    )
    now = source.execute("SELECT transaction_timestamp()").fetchone()[0]
    check(
        live(source, now) == live(db, now) == current,
        "Effective window changed; review the snapshot",
    )
    empty_runtime(db, shape)
    summary = {
        "asOf": instant,
        "counts": {key: len(rows) for key, rows in data.items()},
        "live": dict(Counter(row["kind"] for row in current.values())),
        "emptyTables": len(shape["tables"]) - len(data) + 3,
    }
    return summary, list(current.values())
