import hashlib
import json
import re
import shutil
import time
import uuid
from datetime import UTC, datetime
from heapq import nlargest
from pathlib import Path

from filelock import FileLock, Timeout

from pilotpatch.security.storage import atomic_bytes

STATE_LIMIT = 20_000_000
# Older releases wrote unbounded snapshots. Allow bounded recovery on the next save.
LEGACY_LIMIT = 64_000_000


def _encode(value) -> bytes:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode("utf-8")


def _read(path: Path, limit: int) -> bytes:
    size = path.stat().st_size
    if path.is_symlink() or size > limit:
        raise ValueError("Unsafe or oversized session file")
    with path.open("rb") as stream:
        data = stream.read(size + 1)
    if len(data) != size:
        raise ValueError("Session file changed while reading")
    return data


class SessionStore:
    def __init__(self, home: Path):
        self.home = home
        self.sessions = home / "sessions"
        self.sessions.mkdir(parents=True, exist_ok=True)
        self.locks = home / "session-locks"
        self.locks.mkdir(parents=True, exist_ok=True)

    def directory(self, session_id: str) -> Path:
        if not re.fullmatch(r"[a-f0-9]{32}", session_id):
            raise ValueError("Session ID must be the 32-character ID from history")
        directory = self.sessions / session_id
        if directory.is_symlink() or not directory.resolve().is_relative_to(
            self.sessions.resolve()
        ):
            raise ValueError("Unsafe session directory")
        return directory

    def create(self, project: Path, task: str, dry_run: bool = False) -> dict:
        state = dict(
            version=1,
            id=uuid.uuid4().hex,
            project=str(project.resolve()),
            task=task,
            created_at=datetime.now(UTC).isoformat(),
            updated_at=datetime.now(UTC).isoformat(),
            status="created",
            steps=0,
            messages=[],
            receipts={},
            pending=None,
            changes=[],
            checks=[],
            final=None,
            dry_run=dry_run,
            conversation_url=None,
        )
        self.save(state)
        return state

    def task_lock(self, session_id: str) -> FileLock:
        self.directory(session_id)  # Validate ownership path before constructing a lease.
        # Keep the lease outside the directory so Windows can prune it while locked.
        return FileLock(self.locks / f"{session_id}.lock", timeout=0)

    def save(self, state: dict):
        state["updated_at"] = datetime.now(UTC).isoformat()
        directory = self.directory(state["id"])
        data = _encode(state)
        if len(data) <= STATE_LIMIT:
            atomic_bytes(directory / "state.json", data)
            return
        # Keep the previous snapshot valid until all referenced results are durable.
        # Version 1 readers must reject snapshots with external receipts.
        snapshot = dict(state, version=2, messages=[], receipts={})
        remaining = STATE_LIMIT // 4
        for message in reversed(state["messages"][-6:]):
            remaining -= len(_encode(message)) + 1
            if remaining < 0:
                break
            snapshot["messages"].insert(0, message)
        for key, receipt in state["receipts"].items():
            snapshot["receipts"][key] = self._archive(directory, receipt)
        data = _encode(snapshot)
        if len(data) > STATE_LIMIT:
            raise ValueError("Session metadata is too large. Previous snapshot preserved.")
        atomic_bytes(directory / "state.json", data)
        state.update(snapshot)

    @staticmethod
    def _archive(directory: Path, receipt: dict) -> dict:
        if "result" not in receipt:
            return receipt
        payload = _encode(receipt["result"])
        if len(payload) <= 8192:
            return receipt
        if len(payload) > STATE_LIMIT:
            raise ValueError("Single tool result is too large to save")
        digest = hashlib.sha256(payload).hexdigest()
        path = directory / f"result-{digest}.json"
        if not path.exists() or _read(path, STATE_LIMIT) != payload:
            atomic_bytes(path, payload)
        return dict(fingerprint=receipt["fingerprint"], result_sha256=digest)

    def result(self, state: dict, receipt: dict) -> dict:
        if "result" in receipt:
            return receipt["result"]
        digest = receipt.get("result_sha256")
        if not isinstance(digest, str) or not re.fullmatch(r"[a-f0-9]{64}", digest):
            raise ValueError("Invalid session receipt reference")
        path = self.directory(state["id"]) / f"result-{digest}.json"
        data = _read(path, STATE_LIMIT)
        if hashlib.sha256(data).hexdigest() != digest:
            raise ValueError("Stored tool result failed its integrity check")
        return json.loads(data)

    def results(self, state: dict):
        for receipt in state["receipts"].values():
            yield self.result(state, receipt)

    def load(self, session_id: str) -> dict:
        path = self.directory(session_id) / "state.json"
        data = _read(path, LEGACY_LIMIT)
        state = json.loads(data)
        if (
            not isinstance(state, dict)
            or state.get("id") != session_id
            or state.get("version") not in (1, 2)
            or (state["version"] == 2 and len(data) > STATE_LIMIT)
        ):
            raise ValueError("Unsupported or mismatched session state")
        return state

    def _state_files(self):
        for path in self.sessions.glob("*/state.json"):
            try:
                yield path.stat().st_mtime, path
            except OSError:
                continue  # The task may have been pruned from another process.

    def history(self) -> list[dict]:
        entries = []
        for _, path in nlargest(100, self._state_files(), key=lambda item: item[0]):
            try:
                state = self.load(path.parent.name)
                entries.append({k: state[k] for k in ("id", "status", "project", "updated_at")})
            except (ValueError, OSError, KeyError):
                continue
        return entries

    def audit(self, state: dict, event: str, **metadata):
        # Metadata only: never store prompt text, cookies, auth tokens or tool content here.
        line = dict(time=datetime.now(UTC).isoformat(), event=event, **metadata)
        with (self.directory(state["id"]) / "audit.jsonl").open("a", encoding="utf-8") as stream:
            stream.write(json.dumps(line) + "\n")

    def prune(self, retention_days: int):
        cutoff = time.time() - retention_days * 86400
        # History is a 100-entry UI view; retention must inspect older sessions too.
        for modified, path in self._state_files():
            if modified >= cutoff:
                continue
            try:
                session_id = path.parent.name
                with self.task_lock(session_id):
                    if path.stat().st_mtime >= cutoff:
                        continue  # Another process may have resumed it before we locked.
                    state = self.load(session_id)
                    if state["status"] != "completed":
                        continue
                    directory = self.directory(session_id)
                    # Respect an active pre-upgrade task too. Merely finding its old
                    # lock file is insufficient: a crashed process can leave it behind.
                    if (directory / "task.lock").exists():
                        with FileLock(directory / "task.lock", timeout=0):
                            pass
                    shutil.rmtree(directory)
            except (OSError, ValueError, KeyError, Timeout):
                continue
