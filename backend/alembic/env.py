"""Alembic may only manage the dedicated local Python database."""

from sqlalchemy import create_engine
from sqlalchemy.pool import NullPool

from alembic import context
from gard.db.connections import guard_target, target

engine = create_engine("postgresql+psycopg://", creator=target, poolclass=NullPool)
with engine.begin() as connection:
    guard_target(connection.connection.driver_connection)
    context.configure(connection=connection)
    context.run_migrations()
