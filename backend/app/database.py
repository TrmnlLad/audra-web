"""SQLAlchemy engine, session factory, and declarative base for SQLite."""
from __future__ import annotations

import os
from collections.abc import Generator
from pathlib import Path

from sqlalchemy import create_engine, event
from sqlalchemy.engine import Engine
from sqlalchemy.orm import DeclarativeBase, Session, sessionmaker
from sqlalchemy.pool import QueuePool

# Store the SQLite file next to the backend package, unless AUDRA_DB_PATH says
# otherwise. The test suite sets it (tests/conftest.py) so tests can never
# read or write a real database.
DB_PATH = Path(
    os.environ.get("AUDRA_DB_PATH")
    or Path(__file__).resolve().parent.parent / "audra.db"
)
DATABASE_URL = f"sqlite:///{DB_PATH}"

# check_same_thread=False is required for SQLite under a threaded ASGI server.
# A small connection pool lets the threadpool-backed sync endpoints serve
# several profiles concurrently; WAL mode (below) allows concurrent readers
# alongside a single writer.
engine = create_engine(
    DATABASE_URL,
    connect_args={"check_same_thread": False, "timeout": 30},
    poolclass=QueuePool,
    pool_size=10,
    max_overflow=20,
    pool_pre_ping=True,
)


@event.listens_for(Engine, "connect")
def _set_sqlite_pragmas(dbapi_connection, _connection_record) -> None:
    """Enable WAL + sane concurrency pragmas on every SQLite connection."""
    cursor = dbapi_connection.cursor()
    cursor.execute("PRAGMA journal_mode=WAL")
    cursor.execute("PRAGMA synchronous=NORMAL")
    cursor.execute("PRAGMA foreign_keys=ON")
    cursor.execute("PRAGMA busy_timeout=30000")
    cursor.close()

SessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)


class Base(DeclarativeBase):
    """Declarative base for all ORM models."""


def get_db() -> Generator[Session, None, None]:
    """FastAPI dependency that yields a scoped DB session."""
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()
