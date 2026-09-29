"""Test-suite isolation: every test runs against a throwaway database.

Loaded by pytest before any test module imports the app, so `app.database`
binds its engine to a temporary file instead of `backend/audra.db`. On the
production machine that file is the live database; a test must never be able
to read or write it (one did, until 2026-09-29).
"""
from __future__ import annotations

import os
import tempfile

_tmp = tempfile.mkdtemp(prefix="audra-tests-")
os.environ["AUDRA_DB_PATH"] = os.path.join(_tmp, "test.db")

from app import models  # noqa: E402,F401 — registers every table
from app.database import DB_PATH, Base, engine  # noqa: E402

assert str(DB_PATH) == os.environ["AUDRA_DB_PATH"], "tests must not use the real database"
Base.metadata.create_all(engine)
