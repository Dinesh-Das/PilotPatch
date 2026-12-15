"""Local JSON-lines transport for the VS Code extension. The backend owns approvals."""

import asyncio
import json
import os
import re
import sys
from queue import Queue
from threading import Thread
from typing import Literal
from uuid import uuid4

from pydantic import Field, model_validator

from pilotpatch.agent.protocol import StrictModel
from pilotpatch.security.redaction import redact, redact_value
from pilotpatch.tools.repository import Repository
from pilotpatch.tools.review import Change, review_entries


class Exchange(StrictModel):
    user: str = Field(max_length=16000)
    assistant: str = Field(max_length=20000)
    changed_files: list[str] = Field(max_length=500)


class Attachment(StrictModel):
    path: str = Field(min_length=1, max_length=512)
    start: int | None = Field(default=None, ge=1, le=100000)
    end: int | None = Field(default=None, ge=1, le=100000)

    @model_validator(mode="after")
    def validate_range(self):
        if (self.start is None) != (self.end is None) or (
            self.start is not None and not 0 <= self.end - self.start < 200
        ):
            raise ValueError("Select up to 200 consecutive source lines")
        return self

    def label(self) -> str:
        if self.start is None:
            return self.path
        suffix = f"–{self.end}" if self.start != self.end else ""
        return f"{self.path}:{self.start}{suffix}"


_TERMINAL_CONTROLS = re.compile(
    r"\x1b\][^\x07\x1b]*(?:\x07|\x1b\\|\Z)|\x1b\[[0-?]*[ -/]*[@-~]|[\x00-\x08\x0b-\x1f\x7f]"
)
_TERMINAL_FLAGS = re.compile(
    r"(?i)(--(?:password|passwd|token|api-key|access-token|client-secret)(?:=|\s+))"
    r"(?:\"[^\"\r\n]*\"|'[^'\r\n]*'|\S+)"
)


class TerminalContext(StrictModel):
    name: str = Field(min_length=1, max_length=120)
    cwd: str = Field(min_length=1, max_length=512)
    command: str = Field(max_length=2000)
    exit_code: int | None = None
    output: str = Field(max_length=8000)
    clipped: bool = False

    def evidence(self, repo: Repository) -> dict:
        repo.guard.resolve(self.cwd, directory=True)
        data = self.model_dump()
        if self.clipped:
            data["output"] = self.output.rpartition("\n")[0]
        for key in ("name", "cwd", "command", "output"):
            text = data[key].replace("\r\n", "\n")
            data[key] = redact(
                _TERMINAL_FLAGS.sub(r"\1[REDACTED]", _TERMINAL_CONTROLS.sub("", text))
            )
        return data


class ChatRequest(StrictModel):
    prompt: str = Field(min_length=1, max_length=16000)
    conversation: list[Exchange] = Field(max_length=8)
    conversation_surface: Literal["personal", "work"] | None = None
    review_ui: bool = False
    plan: bool = False
    attachments: list[Attachment] = Field(default_factory=list, max_length=5)
    terminal: TerminalContext | None = None

    def validate_attachments(self, repo: Repository):
        for item in self.attachments:
            if redact(item.path) != item.path or not repo.guard.resolve(item.path).is_file():
                raise ValueError("Attach an eligible local file in the selected project")

    def read_attachments(self, repo: Repository) -> list[dict]:
        evidence = []
        for item in self.attachments:
            start, end = item.start or 1, item.end or 80
            try:
                content = repo.read_range(item.path, start, end)["content"]
            except (OSError, ValueError) as exc:
                raise ValueError(f"Cannot read the saved attachment {item.label()}") from exc
            if item.start is not None and len(content.splitlines()) < end - start + 1:
                raise ValueError(f"The saved selection changed. Attach {item.path} again")
            raw = content.encode("utf-8")
            evidence.append(
                dict(
                    path=item.path,
                    start=start,
                    end=end,
                    content=raw[:1800].decode(errors="ignore"),
                    clipped=len(raw) > 1800,
                )
            )
        return evidence


class EditorConsole:
    def __init__(self, *, dry_run: bool):
        self.dry_run = dry_run
        self.diff = None
        self.decisions = Queue()
        self.cancelled_in_confirmation = False
        self.supports_file_review = False

    def start(self) -> ChatRequest:
        # The daemon owns this duplicate after the first read. It can wait on
        # Windows pipe input without keeping Python alive when the turn finishes.
        stream = os.fdopen(os.dup(sys.stdin.fileno()), "rb")
        try:
            line = stream.readline(1024 * 1024 + 1)
            if not line.endswith(b"\n") or len(line) > 1024 * 1024:
                raise ValueError("Invalid editor chat request")
            request = ChatRequest.model_validate_json(line)
            if not request.prompt.strip() or "\0" in request.prompt:
                raise ValueError("Enter a message before sending")
            self.supports_file_review = request.review_ui
        except BaseException:
            stream.close()
            raise
        self.watch_input(stream)
        return request

    def watch_input(self, stream=None):
        if stream is None:
            stream = os.fdopen(os.dup(sys.stdin.fileno()), "rb")
        loop = asyncio.get_running_loop()
        task = asyncio.current_task()

        def cancel_running_turn():
            if not self.cancelled_in_confirmation:
                task.cancel()

        def read_decisions():
            try:
                with stream:
                    while line := stream.readline(65537):
                        if len(line) > 65536 or not line.endswith(b"\n"):
                            break
                        message = json.loads(line)
                        if not isinstance(message, dict) or not isinstance(message.get("id"), str):
                            break
                        self.decisions.put(message)
            except (ValueError, OSError):
                pass
            finally:
                self.decisions.put(None)
                try:
                    loop.call_soon_threadsafe(cancel_running_turn)
                except RuntimeError:
                    pass  # EOF after the turn has already shut down.

        Thread(target=read_decisions, daemon=True).start()

    def emit(self, kind: str, **payload):
        print(json.dumps(dict(type=kind, **redact_value(payload)), ensure_ascii=True), flush=True)

    def event(self, message: str):
        self.diff = None
        self.emit("progress", message=message)

    def preview(self, diff: str):
        self.diff = diff
        if self.dry_run:
            suffix = "\n[Preview truncated]" if len(diff) > 200000 else ""
            self.emit("preview", diff=diff[:200000] + suffix)

    def confirm(
        self,
        message: str,
        *,
        source: bool = False,
        surface: str | None = None,
        review: bool = False,
        terminal: dict | None = None,
    ) -> bool:
        diff, self.diff = self.diff, None
        if diff and len(diff) > 200000:
            self.emit(
                "progress", message="The proposed diff is too large to review. Try smaller edits."
            )
            return False
        identifier = uuid4().hex
        self.emit(
            "approval",
            id=identifier,
            message=message,
            diff=diff,
            source=source,
            **({"surface": surface} if source else {}),
            review=review,
            **({"terminal": terminal} if terminal is not None else {}),
        )
        for decision in self._messages(identifier):
            if set(decision) == {"id", "approved"} and type(decision["approved"]) is bool:
                return decision["approved"]

    def review_files(
        self, message: str, changes: list[Change], groups: dict[int, int], checks: list[str]
    ) -> tuple[list[Change], list[str]]:
        identifier = uuid4().hex
        files = review_entries(changes, groups, selectable=True)
        self.emit(
            "approval",
            id=identifier,
            message=message,
            source=False,
            review=True,
            files=files,
            checks=checks,
        )
        indices = set(range(len(changes)))
        for decision in self._messages(identifier):
            if set(decision) == {"id", "approved"} and decision["approved"] is False:
                return [], []
            if set(decision) == {"id", "open_file"}:
                index = decision["open_file"]
                if type(index) is int and index in indices:
                    change = changes[index]
                    self.emit(
                        "review_document",
                        id=identifier,
                        file=index,
                        before=(change.before or b"").decode("utf-8-sig"),
                        after=(change.after or b"").decode("utf-8-sig"),
                    )
                    continue
            selected_checks = decision.pop("checks", [])
            if (
                set(decision) in ({"id", "selected"}, {"id", "selected", "hunks"})
                and isinstance(selected_checks, list)
                and len(selected_checks) <= len(checks)
                and all(type(i) is int and 0 <= i < len(checks) for i in selected_checks)
                and len(set(selected_checks)) == len(selected_checks)
            ):
                selection = decision["selected"]
                if (
                    isinstance(selection, list)
                    and 0 < len(selection) <= len(changes)
                    and all(type(index) is int and index in indices for index in selection)
                ):
                    selected = set(selection)
                    if all(
                        (index in selected) == (group in selected)
                        for index, group in groups.items()
                    ):
                        partial = decision.get("hunks", {})
                        allowed = {
                            str(index): len(files[index].get("hunks", [])) for index in selected
                        }
                        if (
                            isinstance(partial, dict)
                            and all(
                                isinstance(items, list)
                                and 0 < len(items) < allowed.get(file, 0)
                                and all(
                                    type(item) is int and 0 <= item < allowed[file]
                                    for item in items
                                )
                                and len(set(items)) == len(items)
                                for file, items in partial.items()
                            )
                            and (not selected_checks or (selected == indices and not partial))
                        ):
                            return [
                                change.select_hunks(change.hunks(), set(partial[str(index)]))
                                if str(index) in partial
                                else change
                                for index, change in enumerate(changes)
                                if index in selected
                            ], [checks[i] for i in selected_checks]
            self.emit(
                "review_error",
                id=identifier,
                message="Keep linked renames together. Select checks only for a full draft.",
            )

    def _messages(self, identifier: str):
        while True:
            decision = self.decisions.get()
            if decision is None:
                self.cancelled_in_confirmation = True
                raise asyncio.CancelledError
            if decision["id"] == identifier:
                yield decision
