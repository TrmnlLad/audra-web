#!/usr/bin/env python3
"""Audra continuous deployment agent — runs on the production machine.

Pull-based on purpose. GitHub never reaches into this machine and no workflow
code runs here: every minute this agent asks GitHub what `main` is, and ships
it only when all of these hold:

  1. It is a fast-forward of what production runs now (no rewritten history,
     no local commits being discarded).
  2. Production's working tree has no uncommitted edits to tracked files
     (a hand-fix in progress is never overwritten — the agent waits).
  3. CI (`.github/workflows/ci.yml`: the `backend` and `frontend` jobs) passed
     on exactly that commit.
  4. The same tests pass *again here*, in a separate staging worktree, against
     this machine's own Python and Node — the environment it will run in.

Then it deploys with the least disruption the change allows: the backend is
restarted only when backend code changed, and only between songs when it can
(deferred while someone is listening, up to a limit); the frontend is built
into a side directory and swapped in atomically, and open apps pick it up the
next time they are idle. A failed health check rolls back automatically.

Every outcome is posted to the commit on GitHub as the `deploy/production`
status, and logged to /tmp/audra-deploy.log.

Controls:
  touch ~/.audra-deploy/PAUSED    stop deploying (remove the file to resume)
  deployer.py --once --dry-run    show what would happen, change nothing
  deployer.py --retry             forget the last failed commit and try again
"""
from __future__ import annotations

import argparse
import fcntl
import hashlib
import json
import os
import shutil
import sqlite3
import subprocess
import sys
import time
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

# ── Configuration ───────────────────────────────────────────────────────────
PROD = Path("/Users/chato/Desktop/Audra")
REPO_SLUG = "TrmnlLad/audra-web"
SSH_URL = f"git@github.com:{REPO_SLUG}.git"
BRANCH = "main"
HOME = Path.home() / ".audra-deploy"
STAGE = HOME / "stage"
STATE_FILE = HOME / "state.json"
LOCK_FILE = HOME / "lock"
PAUSE_FILE = HOME / "PAUSED"
DEPLOY_KEY = HOME / "deploy_key"
LOG_FILE = Path("/tmp/audra-deploy.log")

#: The interpreter production's venv is built on (uv-managed CPython), so the
#: staging copy tests on exactly what production runs.
PYTHON = str(Path.home() / ".local/share/uv/python/cpython-3.14-macos-aarch64-none/bin/python3.14")
UV = "/opt/homebrew/bin/uv"
NODE_BIN = "/opt/homebrew/opt/node@24/bin"
GH = "/opt/homebrew/bin/gh"

REQUIRED_CHECKS = {"backend", "frontend"}
STATUS_CONTEXT = "deploy/production"
BACKEND_LABEL = f"gui/{os.getuid()}/com.audra.backend"
HEALTH_URL = "http://127.0.0.1:8234/api/health"
FRONTEND_URL = "http://127.0.0.1:4173/"
PROD_DB = PROD / "backend" / "audra.db"

#: While someone is listening, a backend restart waits — at most this long.
MAX_LISTENER_DEFER_SEC = 15 * 60
#: How long the restarted backend gets to report healthy.
HEALTH_TIMEOUT_SEC = 45

ENV = {
    **os.environ,
    "PATH": f"{NODE_BIN}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
    "GIT_SSH_COMMAND": (
        f"ssh -i {DEPLOY_KEY} -o IdentitiesOnly=yes "
        "-o StrictHostKeyChecking=accept-new -o BatchMode=yes"
    ),
    "GIT_TERMINAL_PROMPT": "0",
    "CI": "1",
}

DRY_RUN = False


# ── Plumbing ────────────────────────────────────────────────────────────────
def log(msg: str) -> None:
    line = f"{datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')} {msg}"
    print(line, flush=True)
    with LOG_FILE.open("a") as fh:
        fh.write(line + "\n")


class StepFailed(Exception):
    """A deploy step failed; the message says which and why."""


def run(cmd: list[str], cwd: Path, *, timeout: int = 900, check: bool = True) -> str:
    proc = subprocess.run(
        cmd, cwd=cwd, env=ENV, capture_output=True, text=True, timeout=timeout
    )
    if check and proc.returncode != 0:
        tail = (proc.stdout + proc.stderr).strip().splitlines()[-25:]
        raise StepFailed(f"`{' '.join(cmd)}` failed in {cwd}:\n  " + "\n  ".join(tail))
    return proc.stdout.strip()


def git(*args: str, cwd: Path = PROD, check: bool = True) -> str:
    return run(["git", *args], cwd, timeout=180, check=check)


def load_state() -> dict:
    try:
        return json.loads(STATE_FILE.read_text())
    except (OSError, ValueError):
        return {}


def save_state(state: dict) -> None:
    tmp = STATE_FILE.with_suffix(".tmp")
    tmp.write_text(json.dumps(state, indent=2))
    tmp.replace(STATE_FILE)


def file_hash(path: Path) -> str:
    try:
        return hashlib.sha256(path.read_bytes()).hexdigest()
    except OSError:
        return ""


def post_status(sha: str, state: str, description: str) -> None:
    """Show the deploy outcome on the commit in GitHub. Never fatal."""
    if DRY_RUN:
        log(f"[dry-run] status {state}: {description}")
        return
    try:
        run(
            [GH, "api", f"repos/{REPO_SLUG}/statuses/{sha}",
             "-f", f"state={state}", "-f", f"context={STATUS_CONTEXT}",
             "-f", f"description={description[:139]}"],
            PROD, timeout=30,
        )
    except Exception as exc:  # noqa: BLE001 — reporting must not break a deploy
        log(f"could not post commit status ({state}): {exc}")


def http_ok(url: str, timeout: float = 5.0) -> bool:
    try:
        with urllib.request.urlopen(url, timeout=timeout) as resp:
            return 200 <= resp.status < 300
    except Exception:  # noqa: BLE001
        return False


# ── Gates ───────────────────────────────────────────────────────────────────
def ci_state(sha: str) -> str:
    """`success`, `pending` or `failure` for the required CI jobs on `sha`."""
    raw = run(
        [GH, "api", f"repos/{REPO_SLUG}/commits/{sha}/check-runs?per_page=100",
         "--jq", "[.check_runs[] | {name, status, conclusion}]"],
        PROD, timeout=30,
    )
    runs = json.loads(raw or "[]")
    latest: dict[str, dict] = {}
    for r in runs:  # newest first: keep the first seen per name
        latest.setdefault(r["name"], r)
    missing = REQUIRED_CHECKS - latest.keys()
    if missing:
        return "pending"
    for name in REQUIRED_CHECKS:
        r = latest[name]
        if r["status"] != "completed":
            return "pending"
        if r["conclusion"] != "success":
            return "failure"
    return "success"


def listeners_now() -> int:
    """Devices playing right now, from production's own database (read-only)."""
    try:
        con = sqlite3.connect(f"file:{PROD_DB}?mode=ro", uri=True, timeout=2)
        try:
            return int(con.execute(
                "SELECT COUNT(*) FROM devices WHERE is_playing = 1 "
                "AND last_seen > datetime('now', '-45 seconds')"
            ).fetchone()[0])
        finally:
            con.close()
    except sqlite3.Error:
        return 0


def ensure_python_env(root: Path, *, with_tests: bool) -> None:
    """Create/refresh `backend/.venv` when requirements changed.

    Uses uv, as production's venv was built: the venvs carry no pip of their
    own. Staging also gets pytest; production does not need it.
    """
    backend = root / "backend"
    venv = backend / ".venv"
    stamp = venv / ".requirements-sha256"
    want = file_hash(backend / "requirements.txt")
    if venv.exists() and stamp.exists() and stamp.read_text() == want:
        return
    if not venv.exists():
        run([UV, "venv", "-q", "--python", PYTHON, ".venv"], backend)
    extra = ["pytest"] if with_tests else []
    run([UV, "pip", "install", "-q", "--python", str(venv / "bin/python"),
         "-r", "requirements.txt", *extra], backend)
    stamp.write_text(want)


def ensure_node_env(root: Path) -> None:
    """`npm ci` when the lockfile changed."""
    frontend = root / "frontend"
    stamp = frontend / "node_modules" / ".lock-sha256"
    want = file_hash(frontend / "package-lock.json")
    if stamp.exists() and stamp.read_text() == want:
        return
    run(["npm", "ci", "--no-audit", "--no-fund"], frontend)
    stamp.write_text(want)


def verify_in_stage(sha: str) -> None:
    """Run the full suite on `sha` in a separate worktree, on this machine."""
    if not STAGE.exists():
        git("worktree", "add", "--detach", str(STAGE), sha)
    else:
        git("checkout", "--detach", "--force", sha, cwd=STAGE)
        git("clean", "-fdx", "-e", "backend/.venv", "-e", "frontend/node_modules", cwd=STAGE)
    ensure_python_env(STAGE, with_tests=True)
    ensure_node_env(STAGE)
    backend, frontend = STAGE / "backend", STAGE / "frontend"
    run([str(backend / ".venv/bin/python"), "-m", "pytest", "-q"], backend)
    run(["npm", "test"], frontend)
    run(["npx", "tsc", "-b"], frontend)
    run(["npx", "vite", "build", "--outDir", "dist", "--emptyOutDir"], frontend)


# ── Deploy steps ────────────────────────────────────────────────────────────
def build_frontend_atomically() -> None:
    """Build into dist.next, then swap it in; the old build stays as dist.prev."""
    frontend = PROD / "frontend"
    run(["npx", "tsc", "-b"], frontend)
    run(["npx", "vite", "build", "--outDir", "dist.next", "--emptyOutDir"], frontend)
    dist, nxt, prev = frontend / "dist", frontend / "dist.next", frontend / "dist.prev"
    if not (nxt / "index.html").exists():
        raise StepFailed("frontend build produced no index.html")
    shutil.rmtree(prev, ignore_errors=True)
    if dist.exists():
        dist.rename(prev)
    nxt.rename(dist)


def restore_previous_frontend() -> None:
    frontend = PROD / "frontend"
    dist, prev = frontend / "dist", frontend / "dist.prev"
    if prev.exists():
        shutil.rmtree(dist, ignore_errors=True)
        prev.rename(dist)


def restart_backend() -> None:
    run(["launchctl", "kickstart", "-k", BACKEND_LABEL], PROD, timeout=60)


def wait_healthy() -> bool:
    deadline = time.monotonic() + HEALTH_TIMEOUT_SEC
    time.sleep(2)
    while time.monotonic() < deadline:
        if http_ok(HEALTH_URL):
            return True
        time.sleep(1.5)
    return False


def changed_paths(old: str, new: str) -> list[str]:
    out = git("diff", "--name-only", old, new)
    return [p for p in out.splitlines() if p]


def deploy(current: str, target: str, state: dict) -> None:
    paths = changed_paths(current, target)
    backend_changed = any(p.startswith("backend/") for p in paths)
    frontend_changed = any(p.startswith("frontend/") for p in paths)
    deps_py = "backend/requirements.txt" in paths
    deps_js = "frontend/package-lock.json" in paths
    if any(p.startswith("deploy/") for p in paths):
        log("note: deploy/ changed — service definitions are NOT reinstalled "
            "automatically; run deploy/install-services.sh if needed")

    if DRY_RUN:
        log(f"[dry-run] would deploy {target[:8]}: backend={backend_changed} "
            f"frontend={frontend_changed} deps_py={deps_py} deps_js={deps_js}")
        return

    post_status(target, "pending", "Deploying to production")
    git("merge", "--ff-only", target)
    try:
        if deps_py:
            ensure_python_env(PROD, with_tests=False)
        if deps_js:
            ensure_node_env(PROD)
        if frontend_changed:
            build_frontend_atomically()
        if backend_changed:
            restart_backend()
        if not wait_healthy():
            raise StepFailed("backend did not report healthy after the deploy")
        if not http_ok(FRONTEND_URL):
            raise StepFailed("frontend did not answer after the deploy")
    except Exception as exc:
        log(f"deploy of {target[:8]} FAILED — rolling back to {current[:8]}: {exc}")
        rollback(current, backend_changed, frontend_changed, deps_py, deps_js)
        state["last_failed"] = target
        save_state(state)
        post_status(target, "failure", f"Deploy failed and was rolled back: {str(exc)[:80]}")
        return

    state.update(last_deployed=target, last_deployed_at=int(time.time()))
    state.pop("pending_since", None)
    save_state(state)
    post_status(target, "success", "Deployed to production")
    log(f"deployed {target[:8]} (backend={'restarted' if backend_changed else 'untouched'}, "
        f"frontend={'rebuilt' if frontend_changed else 'untouched'})")


def rollback(previous: str, backend_changed: bool, frontend_changed: bool,
             deps_py: bool, deps_js: bool) -> None:
    """Put production back exactly as it was. Untracked files (the database,
    credentials, uploads) are never touched by `reset --hard`."""
    try:
        git("reset", "--hard", previous)
        if deps_py:
            ensure_python_env(PROD, with_tests=False)
        if deps_js:
            ensure_node_env(PROD)
        if frontend_changed:
            restore_previous_frontend()
        if backend_changed:
            restart_backend()
        log("rollback complete — production healthy again" if wait_healthy()
            else "ROLLBACK DID NOT RESTORE HEALTH — manual attention needed")
    except Exception as exc:  # noqa: BLE001
        log(f"ROLLBACK FAILED — manual attention needed: {exc}")


# ── Main ────────────────────────────────────────────────────────────────────
def once(retry: bool = False) -> None:
    state = load_state()
    if retry:
        state.pop("last_failed", None)
        save_state(state)
    if PAUSE_FILE.exists():
        return

    git("fetch", "--quiet", SSH_URL, f"+refs/heads/{BRANCH}:refs/remotes/origin/{BRANCH}")
    target = git("rev-parse", f"origin/{BRANCH}")
    current = git("rev-parse", "HEAD")
    if target == current:
        return
    if state.get("last_failed") == target:
        return  # already failed; wait for a new commit (or --retry)
    fast_forward = subprocess.run(
        ["git", "merge-base", "--is-ancestor", current, target], cwd=PROD, env=ENV
    ).returncode == 0
    if not fast_forward:
        log(f"main ({target[:8]}) is not a fast-forward of production ({current[:8]}) "
            "— refusing to deploy; reconcile manually")
        state["last_failed"] = target
        save_state(state)
        post_status(target, "error", "Not a fast-forward of production — not deployed")
        return
    if git("status", "--porcelain", "--untracked-files=no"):
        if state.get("dirty_logged") != target:
            log("production tree has uncommitted edits to tracked files — waiting")
            state["dirty_logged"] = target
            save_state(state)
        return

    ci = ci_state(target)
    if ci == "pending":
        return
    if ci == "failure":
        log(f"CI failed on {target[:8]} — not deploying")
        state["last_failed"] = target
        save_state(state)
        post_status(target, "failure", "CI failed — not deployed")
        return

    # Defer a restart while someone is listening — but not forever.
    backend_changes = any(p.startswith("backend/") for p in changed_paths(current, target))
    if backend_changes and listeners_now() > 0:
        since = state.setdefault("pending_since", {}).setdefault(target, int(time.time()))
        save_state(state)
        waited = int(time.time()) - since
        if waited < MAX_LISTENER_DEFER_SEC:
            if waited == 0:
                log(f"{target[:8]} ready; waiting for a quiet moment to restart the backend")
            return
        log(f"{target[:8]} waited {waited // 60} min for a quiet moment — deploying anyway")

    log(f"verifying {target[:8]} in staging ({STAGE})")
    try:
        verify_in_stage(target)
    except StepFailed as exc:
        log(f"staging verification FAILED for {target[:8]}: {exc}")
        state["last_failed"] = target
        save_state(state)
        post_status(target, "failure", "Tests failed on the production machine — not deployed")
        return
    deploy(current, target, state)


def main() -> int:
    global DRY_RUN
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--once", action="store_true", help="run one cycle (default)")
    parser.add_argument("--dry-run", action="store_true", help="change nothing")
    parser.add_argument("--retry", action="store_true", help="retry the last failed commit")
    args = parser.parse_args()
    DRY_RUN = args.dry_run
    HOME.mkdir(parents=True, exist_ok=True)
    with LOCK_FILE.open("w") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return 0  # a deploy is already running
        try:
            once(retry=args.retry)
        except Exception as exc:  # noqa: BLE001 — the next cycle retries
            log(f"deploy cycle error: {exc}")
            return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
