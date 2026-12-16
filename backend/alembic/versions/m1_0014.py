"""Fresh application schema from the isolated Node 0014 reference database."""

from pathlib import Path

from alembic import op

revision = "m1_0014"
down_revision = None


def upgrade():
    ddl = Path(__file__).with_name("app_0014.sql").read_text(encoding="utf-8")
    # Send as a single simple query. PL/pgSQL trigger functions contain semicolons.
    op.get_bind().exec_driver_sql(ddl, execution_options={"no_parameters": True})


def downgrade():
    raise RuntimeError("Baseline cannot be dropped. Provision a separate empty database instead.")
