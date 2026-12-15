import argparse
import asyncio
import importlib.metadata
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from uuid import uuid4

import yaml
from filelock import FileLock, Timeout

from pilotpatch import __version__
from pilotpatch.agent.audit import audit_request
from pilotpatch.agent.context import edit_request
from pilotpatch.agent.loop import AgentLoop
from pilotpatch.agent.protocol import ToolCall
from pilotpatch.agent.state import SessionStore
from pilotpatch.browser.bridge import DEFAULT_PORT, pairing
from pilotpatch.browser.diagnostics import loopback_listener_status
from pilotpatch.config import Config, default_home, load_config
from pilotpatch.providers.base import ProviderError
from pilotpatch.providers.existing_edge import CopilotExistingEdge
from pilotpatch.providers.factory import browser_provider
from pilotpatch.security.permissions import Permissions
from pilotpatch.security.redaction import redact
from pilotpatch.security.storage import atomic_bytes, atomic_json, private_directory
from pilotpatch.security.system import windows_binary
from pilotpatch.tools.command_runner import CommandRunner
from pilotpatch.tools.filesystem import FileTools
from pilotpatch.tools.registry import ToolRegistry
from pilotpatch.tools.repository import Repository
from pilotpatch.tools.review import ReviewRepository, review_entries
from pilotpatch.ui import terminal as ui
from pilotpatch.ui.editor import EditorConsole

COMMANDS = {
    "login",
    "logout",
    "status",
    "probe",
    "run",
    "resume",
    "diff",
    "history",
    "config",
    "doctor",
    "connect",
    "register-editor",
    "editor-chat",
}


def parser() -> argparse.ArgumentParser:
    result = argparse.ArgumentParser(
        prog="copilot-agent", description="PilotPatch — Microsoft Copilot-only local coding agent"
    )
    result.add_argument("--version", action="version", version=f"PilotPatch {__version__}")
    result.add_argument("--editor-events", action="store_true", help=argparse.SUPPRESS)
    # One parser permits options before or after a subcommand and supports a quoted
    # task directly: copilot-agent --project path "Implement a health endpoint".
    result.add_argument("--project", type=Path, default=Path.cwd())
    result.add_argument(
        "--home", type=Path, default=default_home(), help="Private local state directory"
    )
    result.add_argument(
        "--config", dest="config_path", type=Path, help="Explicit operator-owned YAML"
    )
    result.add_argument("--mode", choices=["read-only", "approve", "auto-edit"])
    result.add_argument(
        "--browser-connection",
        choices=["existing-edge", "managed-edge"],
        help="Default: existing Edge tab through the PilotPatch extension",
    )
    result.add_argument(
        "--copilot-surface", choices=["personal", "work"], help="Require the matching Edge tab"
    )
    result.add_argument(
        "--dry-run",
        action="store_true",
        help="Preview edits; do not write project files or run commands",
    )
    result.add_argument(
        "--share-code",
        action="store_true",
        help="Explicitly authorize this task's source context to Microsoft Copilot",
    )
    result.add_argument("--max-steps", type=int)
    result.add_argument(
        "--resolve-pending",
        choices=["skip"],
        help="After manual review, mark an interrupted action unknown; never replay it",
    )
    result.add_argument(
        "--offline", action="store_true", help="doctor: skip network/browser navigation"
    )
    result.add_argument(
        "--open-edge",
        action="store_true",
        help="connect: open Edge Extensions and copy the unpacked extension folder on Windows",
    )
    result.add_argument("--init", action="store_true", help="config: write a default global config")
    result.add_argument("command_or_task", nargs="?")
    result.add_argument("arguments", nargs="*")
    return result


def _consent(args, config, confirm, *, audit=False):
    scope = (
        "Eligible source, tests and configuration will be shared in successive audit batches. "
        if audit
        else ""
    )
    if not args.share_code and not confirm(
        "Send selected repository source, project instructions and tool results for this task to "
        f"{config.copilot_destination} using the account in the selected "
        "Edge connection? "
        + scope
        + "Confirm your organization permits this destination and account"
    ):
        raise PermissionError(
            "Source sharing declined. Use --share-code only when explicitly authorized"
        )


async def _task(
    args,
    config,
    store,
    state,
    *,
    resume=False,
    output=ui,
    conversation=None,
    editor_context=None,
    terminal_context=None,
):
    permissions = Permissions(config.permission_mode, output.confirm)
    session_dir = store.directory(state["id"])
    lock = store.task_lock(state["id"])
    provider = None

    async def review_changes(summary):
        changes = sorted(review_repo.changes.values(), key=lambda item: item.after is None)
        full_draft = changes
        if not changes:
            return {}
        names = [item.name for item in changes]
        if state["dry_run"]:
            if not output.supports_file_review:
                output.preview("".join(item.diff() for item in changes))
                return dict(proposed_files=names, review_status="preview")
            return dict(
                proposed_files=names,
                review_status="preview",
                review_files=review_entries(changes, review_repo.review_groups(changes)),
            )
        state["status"] = "awaiting_review"
        store.save(state)
        if tools.deferred_tests:
            names_to_run = ", ".join(tools.deferred_tests)
            summary += f"\n\nAfter all files are applied, PilotPatch will run {names_to_run}."
        if output.supports_file_review:
            available = [
                name
                for name, argv in config.test_commands.items()
                if argv
                and 0 < len(name) <= 100
                and name not in tools.deferred_tests
                and redact(name) == name
                and name.isprintable()
            ][:100]
            changes, selected_checks = output.review_files(
                summary, changes, review_repo.review_groups(changes), available
            )
            for name in selected_checks:
                tools.deferred_tests[name] = ToolCall(
                    type="tool_call", tool="run_tests", id=uuid4().hex, arguments={"name": name}
                )
        else:
            output.preview("".join(item.diff() for item in changes))
            if not output.confirm(
                f"{summary}\n\nApply {len(names)} proposed file changes to your project?",
                review=True,
            ):
                changes = []
        if not changes:
            store.audit(state, "review_declined", file_count=len(names))
            return dict(proposed_files=names, review_status="discarded")
        store.audit(state, "review_approved", file_count=len(changes))
        for change in changes:
            if change.after is not None:
                repo.validate_text(change.after)
            if repo.existing(change.name) != change.before:
                raise ValueError(
                    f"{change.name} changed during review. Start a new review with the latest "
                    "files."
                )
        target = FileTools(repo, session_dir, permissions)
        output.event("Applying the approved changes…")
        for change in changes:
            state["pending"] = dict(
                id="apply_review",
                tool="apply_review",
                path=change.name,
            )
            store.save(state)
            target.apply_change(change)
            state["changes"].append(change.name)
            state["pending"] = None
            store.save(state)
            await asyncio.sleep(0)
        status = "applied" if changes == full_draft else "partially_applied"
        proposed = {change.name: change for change in full_draft}
        partial = [change.name for change in changes if proposed[change.name] != change]
        return dict(proposed_files=names, review_status=status, partial_files=partial)

    try:
        with lock:
            if resume:
                state = store.load(state["id"])
                if state["status"] == "completed":
                    return state["final"]
                if state.get("copilot_surface", "personal") != config.copilot_surface:
                    raise ValueError("Resume with the original copilot_surface or start a new task")
            plan = state.get("editor_plan", False)
            if plan and config.permission_mode != "read-only":
                raise ValueError("Resume this plan with --mode read-only")
            if output is ui:
                _consent(args, config, ui.confirm, audit=not plan and audit_request(state["task"]))
                ui.banner(state["project"], config.copilot_destination)
                ui.event(f"Session: {state['id']}")
            repo = Repository(Path(state["project"]), config)
            review_repo = (
                ReviewRepository(repo) if output is not ui and state.get("editor_review") else None
            )
            if not resume:
                state["copilot_surface"] = config.copilot_surface
                store.save(state)
            provider = browser_provider(args.home, config)
            if output is ui:
                await provider.open()
                status = await provider.status()
                ui.event(f"Microsoft session: {status}")
                if not status["chat_ready"]:
                    raise ProviderError(_connection_hint(status, config))
            else:
                await _editor_ready(provider, config, output)
                # The editor keeps the draft and attachments until preflight succeeds.
                output.emit("session", id=state["id"], surface=config.copilot_surface)
            files = FileTools(
                review_repo or repo,
                session_dir,
                permissions,
                dry_run=state["dry_run"],
                preview=output.preview,
            )
            tools = ToolRegistry(
                files,
                CommandRunner(repo, permissions, state["dry_run"]),
                preparing_edits=review_repo is not None and edit_request(state["task"]),
            )
            loop = AgentLoop(
                provider,
                tools,
                store,
                state,
                output.event,
                review=review_changes if review_repo is not None else None,
            )
            result = await loop.run(
                resume=resume,
                resolve_pending=args.resolve_pending == "skip",
                conversation=conversation,
                editor_context=editor_context,
                terminal_context=terminal_context,
                plan=plan,
            )
    except Timeout as exc:
        raise RuntimeError("This task is already running in another process") from exc
    finally:
        if provider is not None:
            await provider.close()
    return result


async def _editor_chat(args, config, store) -> int:
    output = EditorConsole(dry_run=args.dry_run)
    state = None

    def interruption(kind, message):
        pending = state["pending"] if state else None
        output.emit(
            kind,
            message=message,
            files_changed=list(dict.fromkeys(state["changes"])) if state else [],
            uncertain_file=pending.get("path") if pending else None,
        )

    try:
        if args.arguments or args.share_code:
            raise ValueError("Editor messages and source approvals must come from the editor")
        request = output.start()
        if request.conversation_surface and request.conversation_surface != config.copilot_surface:
            raise ValueError(
                "Copilot destination changed. Clear the conversation and start a fresh chat "
                "in Edge before sharing with a different destination."
            )
        if request.plan and (config.permission_mode != "read-only" or args.dry_run):
            raise ValueError("Plan mode requires read-only permissions")
        repo = Repository(args.project, config)
        request.validate_attachments(repo)
        terminal = request.terminal.evidence(repo) if request.terminal else None
        audit_scope = (
            " Eligible source, tests and configuration will be shared in successive audit batches."
            if not request.plan and audit_request(request.prompt)
            else ""
        )
        attachment_scope = (
            "\n\nEditor context: " + ", ".join(item.label() for item in request.attachments)
            if request.attachments
            else ""
        )
        if not output.confirm(
            "Send your message, recent conversation, selected project files, instructions and "
            f"tool results to {config.copilot_destination}? Confirm your organization permits "
            "sharing with this destination and the account in the selected Edge chat."
            + audit_scope
            + attachment_scope
            + ("\n\nReview the attached terminal command and output below." if terminal else ""),
            source=True,
            surface=config.copilot_surface,
            terminal=terminal,
        ):
            output.emit("declined", message="Message was not sent. Source sharing was declined.")
            return 0
        editor_context = request.read_attachments(repo)
        state = store.create(args.project, request.prompt, args.dry_run)
        if request.plan:
            state["editor_plan"] = True
        state["editor_review"] = config.permission_mode == "approve" or (
            args.dry_run and config.permission_mode != "read-only"
        )
        store.save(state)
        result = await _task(
            args,
            config,
            store,
            state,
            output=output,
            conversation=[exchange.model_dump() for exchange in request.conversation],
            editor_context=editor_context,
            terminal_context=terminal,
        )
        output.emit("reply", result=result)
        return 0
    except asyncio.CancelledError:
        interruption("stopped", "Stopped. Review the selected Edge chat and local changes.")
        return 130
    except Exception as exc:
        # Validation errors can embed the full input including a user's draft.
        from pydantic import ValidationError

        message = "Invalid editor chat request" if isinstance(exc, ValidationError) else str(exc)
        interruption("error", message)
        return 1


def _connection_hint(status, config):
    return {
        "wrong_copilot_surface": (
            f"Select a tab for {config.copilot_destination} in the PilotPatch Edge popup."
        ),
        "sign_in_required": "Sign in to Microsoft in the selected Edge tab, then check again.",
        "manual_authentication_required": "Finish sign-in and return to Copilot in the same tab.",
        "account_control_not_recognized": (
            "Open the Copilot account menu in Edge to confirm sign-in, then check again."
        ),
        "service_error": "Copilot shows a service error. Check the page in Edge before retrying.",
        "multiple_chat_inputs": "Open a Copilot chat with a single message box.",
        "multiple_copilot_tabs": "Keep only the intended signed-in Copilot tab open.",
    }.get(status.get("state"), "Open the selected chat and wait for the Copilot message box.")


async def _editor_ready(provider, config, output):
    def stage(name, message):
        output.emit("connection", stage=name, surface=config.copilot_surface, message=message)

    stage(
        "edge",
        "Waiting for Edge. Open the PilotPatch popup and click Use this tab or Check connection."
        if config.browser_connection == "existing-edge"
        else "Opening managed Edge…",
    )
    await provider.open()
    stage("account", "Checking sign-in and the Copilot message box…")
    status = await provider.status()
    if not status["chat_ready"] or status.get("authenticated") is not True:
        raise ProviderError(_connection_hint(status, config))
    if status.get("has_draft"):
        raise ProviderError("The selected tab has an unsent draft. Save or clear it in Edge first.")
    if status.get("generating"):
        raise ProviderError("Copilot is still responding. Wait for it to finish, then check again.")


async def _verify_probe(provider):
    from secrets import token_hex

    token = f"PILOTPATCH_OK_{token_hex(8)}"
    response = await provider.send(
        f"Harmless connectivity test. Reply with this exact token and no other text:\n{token}"
    )
    if response.strip() not in (token, token + "."):
        raise RuntimeError("Received a live response but it did not match the probe nonce")
    return not isinstance(provider, CopilotExistingEdge) or await provider.record_probe_success()


async def _editor_connection(command, args, config):
    output = EditorConsole(dry_run=False)
    output.watch_input()
    provider = browser_provider(args.home, config)
    try:
        await _editor_ready(provider, config, output)
        if command == "probe":
            output.emit(
                "connection",
                stage="reply",
                surface=config.copilot_surface,
                message="Checking for a complete reply to the test message…",
            )
            await _verify_probe(provider)
        output.emit("checked", verified=command == "probe", surface=config.copilot_surface)
        return 0
    except asyncio.CancelledError:
        return 130
    except (ProviderError, RuntimeError) as exc:
        output.emit("error", message=str(exc))
        return 1
    finally:
        await provider.close()


async def _browser_command(command, args, config):
    provider = browser_provider(args.home, config)
    try:
        if config.browser_connection == "existing-edge":
            ui.event(
                "Connecting to your selected Copilot tab in existing Edge. "
                "Keep it open; the PilotPatch extension connects automatically."
            )
        await provider.open()
        if command == "login":
            ui.event(
                "Checking your selected Copilot tab. If needed, sign in manually there, "
                "including MFA. Waiting up to 10 minutes."
            )

            def login_progress(status):
                messages = {
                    "manual_authentication_required": (
                        "Waiting for Microsoft sign-in to return to Copilot…"
                    ),
                    "sign_in_required": (
                        "Copilot still shows Sign in. Complete sign-in in this Edge profile."
                    ),
                    "waiting_for_copilot_chat": (
                        "Waiting for the Copilot page and account controls to load…"
                    ),
                    "account_control_not_recognized": (
                        "Copilot chat is visible. If already signed in, open Copilot's account "
                        "menu so its signed-in controls can be detected."
                    ),
                    "multiple_copilot_tabs": (
                        "Multiple signed-in Copilot tabs found. Keep only the intended tab open."
                    ),
                }
                message = messages.get(status["state"])
                if message:
                    ui.event(message)

            status = await provider.login(on_status=login_progress)
            ui.event("Microsoft sign-in detected. Your Edge connection is ready.")
            if status["state"] == "service_error":
                ui.event(
                    "Copilot is signed in but shows a request/service error. After the login "
                    "task ends, use Test connection to check whether the service has recovered."
                )
            elif not status["chat_ready"]:
                ui.event(
                    "The account is signed in, but the chat input is not ready or recognized. "
                    "Check the page and selectors.composer before running a task."
                )
            else:
                ui.event(
                    "Chat controls are ready. Use Test connection to verify a real Copilot reply."
                )
            ui.event(str(status))
        elif command == "status":
            # Give the client-rendered page a short, bounded opportunity to initialize.
            for _ in range(10):
                status = await provider.status()
                if status["authenticated"]:
                    break
                await asyncio.sleep(0.5)
            ui.event(json.dumps(status, indent=2))
            return 0 if status["chat_ready"] else 2
        elif command == "probe":
            ui.event(f"Edge connected. Testing {config.copilot_destination}.")
            recorded = await _verify_probe(provider)
            ui.event(
                "Live Copilot communication verified: submitted a nonce and retrieved "
                "its complete response."
            )
            if not recorded:
                ui.event(
                    "The reply was verified here. If the Edge popup does not show it, "
                    "update and reload the PilotPatch Edge extension."
                )
    finally:
        await provider.close()
    return 0


def _logout(home: Path, config: Config):
    if config.browser_connection == "existing-edge":
        with FileLock(home / "browser.lock", timeout=0):
            (home / "edge-pairing.json").unlink(missing_ok=True)
        ui.event(
            "Removed PilotPatch pairing. Disconnect in the Edge extension too. "
            "Your Edge tabs and Microsoft sign-in were left intact."
        )
        return
    root = home.resolve()
    profile = home / "edge-profile"
    marker = profile / "pilotpatch-owned.json"
    with FileLock(home / "browser.lock", timeout=0):
        if not profile.exists():
            ui.event("No local PilotPatch browser profile exists.")
            return
        if (
            profile.is_symlink()
            or not profile.resolve().is_relative_to(root)
            or profile.resolve() == root
            or not marker.is_file()
            or json.loads(marker.read_text())["owner"] != "PilotPatch"
        ):
            raise ValueError("Refusing to delete an unrecognized browser profile")
        shutil.rmtree(profile)
    ui.event(
        "Removed the dedicated local Edge profile. Manage server-side session revocation "
        "in your Microsoft account."
    )


async def _doctor(args, config):
    results = {
        "python": sys.version.split()[0],
        "git": False,
        "project_readable": args.project.is_dir() and os.access(args.project, os.R_OK),
        "project_writable": None,
        "provider": config.provider,
        "browser_connection": config.browser_connection,
        "copilot_destination": config.copilot_destination,
        "alternative_models": False,
        "telemetry": False,
    }
    try:
        # Use the same trusted Git resolution as repository operations, and actually
        # start it so a PATH entry blocked by laptop policy cannot pass this check.
        results["git_version"] = Repository(args.project, config)._git(["--version"]).strip()
        results["git"] = True
    except (OSError, ValueError, subprocess.SubprocessError) as exc:
        results["git_error"] = redact(str(exc))
    if config.permission_mode != "read-only":
        # os.access on Windows does not establish NTFS ACL write permission. Probe
        # only a uniquely owned temporary file; never overwrite project content.
        results["project_writable"] = False
        if os.access(args.project, os.W_OK):
            try:
                with tempfile.TemporaryFile(
                    dir=args.project, prefix=".pilotpatch-doctor-"
                ) as probe:
                    probe.write(b"PilotPatch write check")
                    probe.flush()
                results["project_writable"] = True
            except OSError:
                pass
    for name in ["playwright", "pydantic", "rich", "pathspec", "filelock", "PyYAML"]:
        results[name] = importlib.metadata.version(name)
    results["edge_found"] = _installed_edge() is not None or bool(shutil.which("msedge"))
    if config.browser_connection == "existing-edge":
        results["proxy_settings_source"] = "selected Edge profile and browser policy"
        if config.proxy_server:
            results["proxy_server_ignored"] = True
        if args.offline:
            try:
                port = (
                    pairing(args.home)["port"]
                    if (args.home / "edge-pairing.json").exists()
                    else DEFAULT_PORT
                )
                results["loopback_listener"] = loopback_listener_status(port)
            except (OSError, ValueError, ProviderError):
                results["loopback_listener"] = dict(state="pairing_unavailable")
    else:
        results["proxy_settings_source"] = (
            "PilotPatch managed-edge configuration" if config.proxy_server else "Edge defaults"
        )
    if not args.offline:
        session = browser_provider(args.home, config)
        try:
            await session.open()
            results["edge_initialization"] = True
            status = await session.status()
            results["chat_ready"] = status["chat_ready"]
            results["copilot_state"] = status.get("state")
            results["live_reply_verified"] = False
            results["copilot_host"] = status.get("environment")
        except Exception as exc:
            results["browser_error"] = redact(str(exc))
        finally:
            await session.close()
    ui.event(json.dumps(results, indent=2))
    return (
        0
        if results["git"]
        and results["project_readable"]
        and (results["project_writable"] or config.permission_mode == "read-only")
        and results["edge_found"]
        and results.get("loopback_listener", {}).get("state", "available") == "available"
        and "browser_error" not in results
        and (args.offline or results.get("chat_ready") is True)
        else 2
    )


def _installed_edge() -> Path | None:
    roots = (
        os.environ.get("PROGRAMFILES(X86)", "C:/Program Files (x86)"),
        os.environ.get("PROGRAMFILES", "C:/Program Files"),
        os.environ.get("LOCALAPPDATA", ""),
    )
    paths = (Path(root) / "Microsoft/Edge/Application/msedge.exe" for root in roots)
    return next((path for path in paths if path.is_absolute() and path.is_file()), None)


def _registered_edge() -> Path | None:
    # Use Windows' application registration for launch. The project and PATH
    # cannot provide a replacement executable.
    import winreg

    key = r"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\msedge.exe"
    for registry in (winreg.HKEY_LOCAL_MACHINE, winreg.HKEY_CURRENT_USER):
        try:
            with winreg.OpenKey(registry, key) as entry:
                value, _ = winreg.QueryValueEx(entry, "")
            if isinstance(value, str):
                path = Path(value)
                if path.is_absolute() and path.is_file():
                    return path
        except OSError:
            continue
    return None


def _open_edge_setup(folder: Path):
    if sys.platform != "win32":
        ui.event("Open edge://extensions and use the folder printed above.")
        return
    try:
        subprocess.run(
            [windows_binary("clip.exe")],
            input=str(folder).encode("utf-16"),
            capture_output=True,
            check=True,
            timeout=5,
        )
        ui.event(
            "Folder copied. In the Load unpacked dialog, press Ctrl+L, Ctrl+V and Enter. "
            "Then click Select Folder."
        )
    except (OSError, subprocess.SubprocessError):
        ui.event("Clipboard unavailable. Paste the folder printed above into Load unpacked.")

    edge = _registered_edge()
    if edge is None:
        ui.event("Open your Edge profile yourself and go to edge://extensions.")
        return
    try:
        subprocess.Popen(
            [str(edge), "edge://extensions/"],
            cwd=edge.parent,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            creationflags=subprocess.DETACHED_PROCESS,
        )
    except OSError:
        ui.event("Edge could not open from here. Go to edge://extensions in your intended profile.")


def _connect(home: Path, *, open_edge: bool = False):
    try:
        with FileLock(home / "browser.lock", timeout=0):
            _prepare_connection(home)
    except Timeout as exc:
        raise RuntimeError("Stop the active PilotPatch task before preparing Edge setup.") from exc
    if open_edge:
        _open_edge_setup(home / "edge-extension")


def _prepare_connection(home: Path):
    pairing(home, create=True)
    source = Path(__file__).resolve().parent / "edge_extension"
    if not source.is_dir():
        source = Path(__file__).resolve().parent.parent / "editors" / "edge"
    destination = home / "edge-extension"
    # Copy only packaged extension assets to a stable location for Load unpacked.
    destination.mkdir(exist_ok=True)
    for name in (
        "manifest.json",
        "background.js",
        "connection.js",
        "content.js",
        "mode.js",
        "popup.html",
        "popup.css",
        "popup.js",
    ):
        atomic_bytes(destination / name, (source / name).read_bytes())
    ui.console.print(
        "In the Edge profile you want to use:\n"
        "1. Go to edge://extensions, enable Developer mode and click Load unpacked.\n"
        "   Paste this folder path into the picker. It contains manifest.json.\n"
        f"   {destination}\n"
        "   If PilotPatch is already installed from this folder, click Reload on its card.\n"
        "2. Open PilotPatch from Edge's Extensions menu. If asked for a pairing file, use:\n"
        f"   {home / 'edge-pairing.json'}\n"
        "3. Open Copilot in this Edge profile and sign in. In the extension, click Use this tab.\n"
        "   Choose the intended tab if several are open.\n"
        "4. Keep the tab open. Start a task or use Check readiness in VS Code.\n"
        "Keep the pairing file private.",
        markup=False,
        soft_wrap=True,
    )


async def dispatch(args) -> int:
    command = args.command_or_task
    if command is None:
        parser().print_help()
        return 0
    if args.open_edge and command != "connect":
        raise ValueError("--open-edge is available with connect")
    args.home = args.home.expanduser().resolve()
    # State must not be placed inside a repository which the agent can read/share.
    project = args.project.expanduser().resolve()
    args.project = project
    if args.home.is_relative_to(project):
        raise ValueError(
            "--home must be outside the project to isolate browser credentials and backups"
        )
    private_directory(args.home)
    if command == "register-editor":
        registration = args.home / "editor-backend.json"
        atomic_json(registration, {"python": str(Path(sys.executable))})
        ui.console.print(
            f"Saved VS Code backend registration to {registration}", markup=False, soft_wrap=True
        )
        return 0
    config = load_config(args.config_path or args.home / "config.yaml")
    overrides = config.model_dump()
    if args.browser_connection:
        overrides["browser_connection"] = args.browser_connection
    if args.copilot_surface:
        overrides["copilot_surface"] = args.copilot_surface
    if args.mode:
        overrides["permission_mode"] = args.mode
    if args.max_steps is not None:
        overrides["max_steps"] = args.max_steps
    config = Config.model_validate(overrides)
    if args.editor_events:
        if command not in {"status", "probe"} or args.arguments or args.share_code:
            raise ValueError("Editor connection checks take no message or source approval")
        return await _editor_connection(command, args, config)
    if command in {"login", "status", "probe"}:
        return await _browser_command(command, args, config)
    if command == "logout":
        _logout(args.home, config)
        return 0
    if command == "connect":
        _connect(args.home, open_edge=args.open_edge)
        return 0
    if command == "doctor":
        return await _doctor(args, config)
    if command == "config":
        target = args.config_path or args.home / "config.yaml"
        if args.init:
            if target.exists():
                raise ValueError("Configuration already exists; edit it explicitly")
            atomic_bytes(
                target,
                yaml.safe_dump(Config().model_dump(), sort_keys=False).encode(),
                exclusive=True,
            )
            ui.event(f"Created operator configuration: {target}")
        else:
            ui.event(redact(yaml.safe_dump(config.model_dump(), sort_keys=False)))
        return 0
    store = SessionStore(args.home)
    store.prune(config.retention_days)
    if command == "editor-chat":
        return await _editor_chat(args, config, store)
    if command == "history":
        ui.event(json.dumps(store.history(), indent=2))
    elif command == "diff":
        if args.arguments:
            state = store.load(args.arguments[0])
            for receipt in state["receipts"].values():
                result = receipt["result"].get("result", {})
                if result.get("diff"):
                    ui.preview(result["diff"])
        else:
            ui.preview(Repository(project, config).git_diff()["output"])
    elif command == "resume":
        if len(args.arguments) != 1:
            raise ValueError("Usage: copilot-agent resume SESSION_ID")
        state = store.load(args.arguments[0])
        if state.get("editor_review") and state["status"] != "completed":
            raise ValueError(
                "This editor review was interrupted. Check the working tree and start a new "
                "editor turn. Approved writes that already happened are recorded in history."
            )
        resumed_project = await asyncio.to_thread(Path(state["project"]).resolve)
        if args.home.is_relative_to(resumed_project):
            raise ValueError("State directory must be outside resumed project")
        ui.report(await _task(args, config, store, state, resume=True))
    else:
        task = " ".join(args.arguments if command == "run" else [command, *args.arguments]).strip()
        if not task:
            raise ValueError("Provide a task instruction")
        Repository(project, config)  # Validate before creating persistent task state.
        state = store.create(project, task, args.dry_run)
        ui.report(await _task(args, config, store, state))
    return 0


def main(argv=None):
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="replace")
    try:
        args = parser().parse_intermixed_args(argv)
        code = asyncio.run(dispatch(args))
    except KeyboardInterrupt:
        ui.event("Cancelled. Local state was saved; inspect history before resuming.")
        code = 130
    except Exception as exc:
        ui.console.print(f"PilotPatch: {redact(str(exc))}", style="red", markup=False)
        code = 1
    raise SystemExit(code)
