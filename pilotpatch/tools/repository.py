import difflib
import fnmatch
import hashlib
import json
import os
import shutil
import subprocess
import time
from pathlib import Path

from pathspec import GitIgnoreSpec

from pilotpatch.config import Config
from pilotpatch.security.paths import EXCLUDED, PathGuard, SafetyError, sensitive
from pilotpatch.security.redaction import redact, redact_private_key_line


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


class Repository:
    def __init__(self, root: Path, config: Config):
        self.guard = PathGuard(root)
        self.root = self.guard.root
        self.config = config

    def _ignore_specs(self, directory: Path, cache: dict[Path, GitIgnoreSpec | None]):
        specs = []
        ancestors = reversed(directory.relative_to(self.root).parents)
        for parent in [*(self.root / ancestor for ancestor in ancestors), directory]:
            if parent not in cache:
                ignore = parent / ".gitignore"
                cache[parent] = None
                try:
                    if (
                        not ignore.is_symlink()
                        and ignore.is_file()
                        and ignore.stat().st_size < 64000
                    ):
                        cache[parent] = GitIgnoreSpec.from_lines(
                            ignore.read_text(encoding="utf-8").splitlines()
                        )
                except (OSError, ValueError):
                    pass
            if cache[parent] is not None:
                specs.append((parent, cache[parent]))
        return specs

    def files(self, pattern: str = "*", limit: int = 2000) -> list[str]:
        return self.scan_files(pattern, limit)[0]

    def scan_files(
        self, pattern: str = "*", limit: int = 2000, *, directory: str = "."
    ) -> tuple[list[str], bool]:
        scan_root = self.guard.resolve(directory, directory=True)
        if not scan_root.exists():
            return [], False
        result = []
        visited = 0
        deadline = time.monotonic() + 10
        limited = False
        ignore_cache: dict[Path, GitIgnoreSpec | None] = {}

        def unreadable(_):
            nonlocal limited
            limited = True

        def allowed(path: Path, relative: str, is_dir: bool, specs) -> bool:
            if path.name.lower() in EXCLUDED or sensitive(relative):
                return False
            for parent, spec in reversed(specs):
                decision = spec.check_file(
                    path.relative_to(parent).as_posix() + ("/" if is_dir else "")
                ).include
                if decision is not None:
                    if decision:
                        return False
                    break
            try:
                self.guard.resolve(relative, directory=is_dir)
            except SafetyError:
                return False
            except OSError as exc:
                unreadable(exc)
                return False
            return True

        # A scoped scan must still honor ignored ancestors that a root walk would prune.
        parent = self.root
        for part in scan_root.relative_to(self.root).parts:
            child = parent / part
            if not allowed(
                child,
                child.relative_to(self.root).as_posix(),
                True,
                self._ignore_specs(parent, ignore_cache),
            ):
                return [], limited
            parent = child

        for current, dirs, files in os.walk(scan_root, followlinks=False, onerror=unreadable):
            if time.monotonic() > deadline:
                return result, True
            base = Path(current)
            specs = self._ignore_specs(base, ignore_cache)
            prefix = base.relative_to(self.root).as_posix()
            prefix = "" if prefix == "." else prefix + "/"
            dirs[:] = sorted(d for d in dirs if allowed(base / d, prefix + d, True, specs))
            for name in sorted(files):
                visited += 1
                if visited > 50000 or time.monotonic() > deadline:
                    return result, True
                relative = prefix + name
                if (
                    fnmatch.fnmatchcase(relative, pattern) or Path(relative).match(pattern)
                ) and allowed(base / name, relative, False, specs):
                    if len(result) >= limit:
                        return result, True
                    result.append(relative)
        return result, limited

    def raw(self, name: str) -> bytes:
        path = self.guard.resolve(name)
        if not path.is_file():
            raise ValueError("File does not exist or is not a regular file")
        with path.open("rb") as stream:
            data = stream.read(self.config.max_file_bytes + 1)
        return self.validate_text(data)

    def validate_text(self, data: bytes) -> bytes:
        if len(data) > self.config.max_file_bytes:
            raise ValueError("File too large; use read_file_range")
        if b"\x00" in data:
            raise ValueError("Binary files are excluded")
        data.decode("utf-8-sig")
        return data

    def existing(self, name: str) -> bytes | None:
        return self.raw(name) if self.guard.resolve(name).exists() else None

    def open_text_bytes(self, name: str):
        path = self.guard.resolve(name)
        if not path.is_file():
            raise ValueError("File does not exist or is not a regular file")
        return path.open("rb")

    def read(self, name: str) -> dict:
        data = self.raw(name)
        content = data.decode("utf-8-sig")
        safe = redact(content)
        return dict(
            path=name, content=safe, sha256=sha256(data), truncated=False, redacted=safe != content
        )

    def read_range(self, name: str, start: int, end: int) -> dict:
        if start < 1 or end < start or end - start > 500:
            raise ValueError("Request 1-based inclusive ranges of at most 501 lines")
        lines = []
        total_bytes = 0
        range_bytes = 0
        inside_key = False
        # Bounded scanning even if a file contains extremely long lines.
        with self.open_text_bytes(name) as stream:
            for number in range(1, min(end + 1, 100001)):
                line = stream.readline(self.config.max_file_bytes + 1)
                total_bytes += len(line)
                if (
                    len(line) > self.config.max_file_bytes
                    or total_bytes > 8000000
                    or b"\x00" in line
                ):
                    raise ValueError("Range exceeds scan/line limits")
                if not line:
                    break
                safe_line, inside_key = redact_private_key_line(line, inside_key)
                if number >= start:
                    range_bytes += len(line)
                    if range_bytes > self.config.max_file_bytes:
                        raise ValueError("Range too large; request fewer lines")
                    lines.append(safe_line.decode("utf-8-sig"))
        return dict(
            path=name,
            start=start,
            end=end,
            content=redact("".join(lines)),
            truncated=True,
            note="Range only; read_file supplies whole-file SHA256",
        )

    def listing(self, name: str = ".") -> dict:
        directory = self.guard.resolve(name, directory=True)
        prefix = "" if name == "." else directory.relative_to(self.root).as_posix() + "/"
        paths, limited = self.scan_files(directory=name)
        entries = set()
        for file in paths:
            first, separator, _ = file[len(prefix) :].partition("/")
            entries.add(first + ("/" if separator else ""))
        return dict(
            path=name, entries=sorted(entries)[:500], truncated=limited or len(entries) > 500
        )

    def search(self, query: str, pattern: str = "*") -> dict:
        if not query or len(query) > 500:
            raise ValueError("Search query must contain 1 to 500 characters")
        matches = []
        files, limited = self.scan_files(pattern)
        query = query.casefold()
        skipped = 0
        for file in files:
            try:
                content = redact(self.raw(file).decode("utf-8-sig"), preserve_lines=True)
            except (OSError, ValueError):
                skipped += 1
                continue
            for line, text in enumerate(content.splitlines(), 1):
                if query in text.casefold():
                    matches.append(dict(path=file, line=line, text=text[:1000]))
                    if len(matches) >= 100:
                        return dict(matches=matches, truncated=True, files_skipped=skipped)
        return dict(matches=matches, truncated=limited or skipped > 0, files_skipped=skipped)

    def _git_bytes(self, arguments: list[str], *, input_data: bytes | None = None) -> bytes:
        executable = shutil.which("git")
        if not executable or Path(executable).resolve().is_relative_to(self.root):
            raise ValueError("Git must be installed outside the untrusted target repository")
        result = subprocess.run(
            [
                executable,
                "--no-optional-locks",
                "--no-replace-objects",
                "-c",
                "core.fsmonitor=false",
                *arguments,
            ],
            cwd=self.root,
            capture_output=True,
            input=input_data,
            timeout=15,
        )
        if result.returncode:
            raise ValueError("Git operation failed; ensure the project is a Git repository")
        return result.stdout

    def _git(self, arguments: list[str]) -> str:
        return self._git_bytes(arguments)[: self.config.max_file_bytes + 1].decode(
            "utf-8", errors="replace"
        )

    def git_status(self) -> dict:
        prefix = self._git_bytes(["rev-parse", "--show-prefix"]).removesuffix(b"\n")
        # In normal mode Git can collapse an untracked selected subtree into its
        # root directory name, which carries no relative entry for this project.
        untracked = "-uall" if prefix else "-unormal"
        raw = self._git_bytes(
            ["status", "--porcelain=v1", "-z", untracked, "--ignore-submodules=dirty", "--", "."]
        )

        def status_name(path: bytes) -> str:
            if not path.startswith(prefix):
                raise SafetyError("Git name is outside the project")
            name = path[len(prefix) :].decode("utf-8")
            self.guard.resolve(name.removesuffix("/"), directory=name.endswith("/"))
            name = redact(name)
            return json.dumps(name, ensure_ascii=False) if any(c.isspace() for c in name) else name

        entries = iter(raw.split(b"\0"))
        output = bytearray()
        for entry in entries:
            if not entry:
                break
            code, path = entry[:2].decode("ascii"), entry[3:]
            source = next(entries, b"") if "R" in code or "C" in code else None
            try:
                name = status_name(path)
                if source is not None:
                    name = f"{status_name(source)} -> {name}"
            except (ValueError, OSError):
                continue
            line = f"{code} {name}\n".encode()
            if len(output) + len(line) > self.config.max_output_bytes:
                return dict(output=output.decode(), truncated=True)
            output.extend(line)
        return dict(output=output.decode(), truncated=False)

    def git_diff(self, name: str | None = None) -> dict:
        if name:
            names = [self.guard.resolve(name).relative_to(self.root).as_posix()]
            truncated = False
        else:
            names, truncated = self.scan_files(limit=1000)
        revisions = "".join(f"HEAD:./{relative}\n" for relative in names).encode()
        try:
            metadata = (
                self._git_bytes(
                    ["cat-file", "--batch-check", "--buffer"], input_data=revisions
                ).splitlines()
                if names
                else []
            )
        except (ValueError, OSError, subprocess.TimeoutExpired):
            metadata = []
            truncated = bool(names)
        output = bytearray()
        cap = self.config.max_output_bytes
        for batch in self._changed_blob_batches(names, metadata):
            try:
                originals = self._read_blob_batch(batch)
            except (ValueError, OSError, subprocess.TimeoutExpired):
                truncated = True
                continue
            for (relative, data, _, _), original in zip(batch, originals, strict=True):
                try:
                    self.validate_text(original)
                except ValueError:
                    continue  # The text-only tools exclude binary or non-UTF-8 revisions.
                # Redact complete files before diffing so removed private key fragments
                # cannot appear without their delimiters.
                diff = "".join(
                    difflib.unified_diff(
                        redact(original.decode("utf-8-sig")).splitlines(keepends=True),
                        redact(data.decode("utf-8-sig")).splitlines(keepends=True),
                        fromfile=f"a/{relative}",
                        tofile=f"b/{relative}",
                    )
                )
                safe = redact(diff).encode()
                remaining = cap - len(output)
                output.extend(safe[:remaining])
                if len(safe) > remaining:
                    truncated = True
                    break
            if len(output) == cap:
                break
        return dict(
            output=output.decode("utf-8", errors="ignore"),
            truncated=truncated or len(output) == cap,
            note="Filtered text diff against HEAD; untracked/deleted files use local session diff",
        )

    def _changed_blob_batches(self, names, metadata):
        batch, total = [], 0
        for relative, entry in zip(names, metadata, strict=False):
            fields = entry.split()
            if len(fields) != 3 or fields[1] != b"blob" or not fields[2].isdigit():
                continue
            oid = fields[0]
            if len(oid) not in {40, 64} or any(c not in b"0123456789abcdef" for c in oid):
                continue
            size = int(fields[2])
            if size > self.config.max_file_bytes:
                continue
            try:
                data = self.raw(relative)
                algorithm = "sha1" if len(oid) == 40 else "sha256"
                digest = hashlib.new(algorithm, usedforsecurity=False)
                digest.update(f"blob {len(data)}\0".encode())
                digest.update(data)
                if digest.hexdigest().encode() == oid:
                    continue
            except (ValueError, OSError):
                continue
            cost = size + len(data) + 100
            if batch and (len(batch) >= 32 or total + cost > 2_000_000):
                yield batch
                batch, total = [], 0
            batch.append((relative, data, oid, size))
            total += cost
        if batch:
            yield batch

    def _read_blob_batch(self, batch):
        # The inputs are object IDs from HEAD metadata. Validate the exact response
        # lengths before associating any returned contents with a project path.
        response = self._git_bytes(
            ["cat-file", "--batch", "--buffer"],
            input_data=b"".join(oid + b"\n" for _, _, oid, _ in batch),
        )
        originals = []
        offset = 0
        for _, _, oid, size in batch:
            header = oid + f" blob {size}\n".encode()
            start = offset + len(header)
            end = start + size
            if response[offset:start] != header or response[end : end + 1] != b"\n":
                raise ValueError("Unexpected Git blob response")
            originals.append(response[start:end])
            offset = end + 1
        if offset != len(response):
            raise ValueError("Unexpected Git blob response")
        return originals
