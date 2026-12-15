import asyncio
import hashlib
import json
from collections import Counter

from pilotpatch.agent.audit import BLOCKED, AuditEvidence, audit_request
from pilotpatch.agent.context import ContextBuilder, edit_request
from pilotpatch.agent.protocol import FinalAnswer, ProtocolError, parse_message
from pilotpatch.agent.state import SessionStore
from pilotpatch.providers.base import CopilotProvider
from pilotpatch.security.redaction import redact_value
from pilotpatch.tools.registry import EFFECTS, MUTATIONS, ToolRegistry


class AgentStopped(RuntimeError):
    pass


def fingerprint(action) -> str:
    return hashlib.sha256(
        json.dumps(
            dict(tool=action.tool, arguments=action.arguments), sort_keys=True, ensure_ascii=False
        ).encode()
    ).hexdigest()


class AgentLoop:
    def __init__(
        self,
        provider: CopilotProvider,
        registry: ToolRegistry,
        store: SessionStore,
        state: dict,
        event=lambda _: None,
        *,
        review=None,
    ):
        self.provider, self.registry, self.store, self.state = provider, registry, store, state
        self.context = ContextBuilder(registry.files.repo, review=review is not None)
        self.config = registry.files.repo.config
        self.event = event
        self.review = review

    def _inspected_files(self) -> list[dict]:
        files = {}
        changed = set(self.state["changes"])
        for result in self.store.results(self.state):
            if not result["success"]:
                continue
            data = result["result"]
            match result["tool"]:
                case "read_file" | "read_file_range":
                    entries = [data]
                case "read_files":
                    entries = data["files"]
                case "search_content":
                    entries = data["matches"]
                case _:
                    continue
            for entry in entries:
                path = entry["path"]
                if path in changed or not ("content" in entry or "text" in entry):
                    continue
                line = entry.get("start", entry.get("line"))
                if path in files:
                    if line and "line" not in files[path]:
                        files[path]["line"] = line
                elif len(files) < 12:
                    files[path] = dict(path=path, **({"line": line} if line else {}))
        return list(files.values())

    def finish(self, answer: FinalAnswer, **details) -> dict:
        state = self.state
        checks = [
            dict(check, current=check.get("change_count") == len(state["changes"]))
            if "change_count" in check
            else check
            for check in state["checks"]
        ]
        report = dict(
            copilot=redact_value(answer.model_dump()),
            files_changed=list(dict.fromkeys(state["changes"])),
            files_inspected=self._inspected_files(),
            checks=checks,
            dry_run=state["dry_run"],
            reasoning_mode=getattr(self.provider, "reasoning_mode", None),
            verification="Commands actually executed are listed under checks; "
            "Copilot's narrative is not independent verification.",
            **details,
        )
        state["status"], state["final"] = "completed", report
        self.store.save(state)
        self.store.audit(state, "completed", steps=state["steps"])
        return report

    def _record_check(self, result: dict, **details):
        check = {
            key: result.get(key) for key in ("argv", "cwd", "exit_code", "timed_out", "truncated")
        }
        failed = check["exit_code"] != 0 or check["timed_out"]
        if failed:
            output = result.get("output", "")
            check["output"] = output[:3000]
            if len(output) > 3000:
                check["truncated"] = True
        self.state["checks"].append(
            redact_value(dict(check, change_count=len(self.state["changes"]), **details))
        )

    async def _verify_review(self, review: dict):
        tests = self.registry.deferred_tests
        if review.get("review_status") != "applied":
            if tests:
                review["skipped_checks"] = list(tests)
            return
        state = self.state
        for name, action in tests.items():
            state["pending"] = dict(id=action.id, tool=action.tool, fingerprint=fingerprint(action))
            state["status"] = "awaiting_action"
            self.store.save(state)
            self.store.audit(state, "tool_started", id=action.id, tool=action.tool)
            self.event(f"Running {name} against the applied changes…")
            result = await self.registry.execute(action, after_review=True)
            if result["success"]:
                actual = result["result"]
                if actual.get("executed"):
                    self._record_check(actual, name=name)
            else:
                review.setdefault("check_errors", []).append(dict(name=name, **result["error"]))
            # A check chosen in the editor has no earlier model tool receipt.
            state["receipts"][action.id] = dict(
                fingerprint=fingerprint(action), result=redact_value(result)
            )
            state["pending"] = None
            self.store.audit(
                state, "tool_finished", id=action.id, tool=action.tool, success=result["success"]
            )
            self.store.save(state)

    async def run(
        self,
        *,
        resume: bool = False,
        resolve_pending: bool = False,
        conversation: list[dict] | None = None,
        editor_context: list[dict] | None = None,
        terminal_context: dict | None = None,
        plan: bool = False,
    ) -> dict:
        state = self.state
        if state["status"] == "completed":
            return state["final"]
        if resume:
            # Verify archived evidence before clearing pending state or sending a new turn.
            for receipt in state["receipts"].values():
                if "result_sha256" in receipt:
                    self.store.result(state, receipt)
        if state["pending"]:
            if not resolve_pending:
                raise AgentStopped(
                    "Interrupted action has unknown outcome. Inspect diff/audit and use "
                    "resume --resolve-pending skip after reconciling it manually"
                )
            pending = state["pending"]
            result = dict(
                type="tool_result",
                id=pending["id"],
                tool=pending["tool"],
                success=False,
                error=dict(
                    code="UnknownOutcome",
                    message="Operator skipped interrupted action; "
                    "it may have executed. Inspect current files; do not replay commands.",
                ),
            )
            if pending["tool"] == "apply_review":
                # An interrupted local approval has no Copilot tool-call fingerprint.
                result["error"]["message"] += f" Check {pending['path']} on disk."
            else:
                state["receipts"][pending["id"]] = dict(
                    fingerprint=pending["fingerprint"], result=result
                )
            state["messages"].append(dict(role="tool", content=result))
            state["pending"] = None
            self.store.save(state)
        audit = (
            AuditEvidence(self.registry.files.repo, state["task"], editor_context, terminal_context)
            if not plan and audit_request(state["task"])
            else None
        )
        if audit:
            prompt = audit.next_prompt()
        else:
            prompt = (
                self.context.resume(state, plan=plan)
                if resume
                else self.context.initial(
                    state["task"],
                    conversation,
                    editor_context=editor_context,
                    terminal_context=terminal_context,
                    plan=plan,
                )
            )
        counts = Counter(r["fingerprint"] for r in state["receipts"].values())
        corrections = 0
        edit_retries = 0
        editing = (
            not resume
            and edit_request(state["task"])
            and (self.config.permission_mode != "read-only" or state["dry_run"])
        )
        operator_declined = False
        try:
            while state["steps"] < self.config.max_steps:
                state["steps"] += 1
                state["status"] = "awaiting_response"
                state["messages"].append(dict(role="user", content=prompt))
                state["messages"] = state["messages"][-30:]
                self.store.save(state)
                if audit:
                    coverage = f"{len(audit.supplied)}/{len(audit.paths)} eligible files supplied."
                    phase = (
                        "Preparing the audit report"
                        if audit.summary_phase
                        else f"Reviewing source batch {audit.batch_count}"
                    )
                    self.event(f"{phase} · {coverage}")
                else:
                    self.event(f"[{state['steps']}] Sending context to Microsoft Copilot")
                self.store.audit(state, "prompt_attempted", step=state["steps"])
                response = await self.provider.send(prompt)
                if audit:
                    audit.delivered()
                state["conversation_url"] = getattr(self.provider, "conversation_url", None)
                try:
                    action = parse_message(response, self.config.max_response_bytes)
                except ProtocolError as exc:
                    corrections += 1
                    self.store.audit(state, "format_error", step=state["steps"])
                    if audit:
                        if corrections > self.config.format_retries:
                            return self.finish(
                                audit.partial_answer(),
                                audit=audit.coverage(reason="provider_reply"),
                            )
                        prompt = audit.prompt(
                            "Return one valid JSON object for the current audit stage. "
                            "Use the source evidence supplied with this message or earlier batches."
                        )
                        continue
                    if corrections > self.config.format_retries:
                        raise AgentStopped(
                            "Repeated invalid protocol from Copilot; session saved"
                        ) from exc
                    reminder = (
                        "The previous response was invalid. PilotPatch runs local tools on your "
                        "behalf. Request a tool with one tool_call JSON object, without prose."
                    )
                    if state["receipts"]:
                        recent = self.store.result(
                            state, next(reversed(state["receipts"].values()))
                        )
                        prompt = self.context.result(recent, reminder=reminder)
                    else:
                        prompt = self.context.initial(
                            state["task"],
                            conversation,
                            reminder=reminder,
                            editor_context=editor_context,
                            terminal_context=terminal_context,
                            plan=plan,
                        )
                    self.store.save(state)
                    continue
                corrections = 0
                state["messages"].append(
                    dict(role="assistant", content=redact_value(action.model_dump()))
                )
                if isinstance(action, FinalAnswer):
                    if audit:
                        if not audit.summary_phase:
                            audit.record(action)
                            if state["steps"] == self.config.max_steps:
                                break
                            prompt = audit.next_prompt(
                                synthesis=state["steps"] == self.config.max_steps - 1
                            )
                            continue
                        if not action.summary.strip() or BLOCKED.search(action.summary):
                            if state["steps"] < self.config.max_steps and not audit.summary_retry:
                                audit.summary_retry = True
                                prompt = audit.prompt(
                                    "PilotPatch supplied source below and in earlier batches. "
                                    "Use it to produce the report, or request a specific read tool."
                                )
                                continue
                            return self.finish(
                                audit.partial_answer(),
                                audit=audit.coverage(reason="provider_reply"),
                            )
                        return self.finish(action, audit=audit.coverage())
                    edited = any(
                        result.get("result", {}).get(flag)
                        for result in self.store.results(state)
                        if result["tool"] in MUTATIONS
                        for flag in ("applied", "staged", "dry_run")
                    )
                    if (
                        editing
                        and not edited
                        and not operator_declined
                        and edit_retries < 2
                        and state["steps"] < self.config.max_steps
                    ):
                        edit_retries += 1
                        self.event(
                            "Continuing to inspect the project and prepare the requested edits…"
                        )
                        reminder = (
                            "PilotPatch runs repository tools for you. No requested edit has been "
                            "prepared yet. Use read_files or search_content to obtain source, then "
                            "request a concrete edit with replace_in_file, apply_patch "
                            "or write_file. "
                            "If a tool was denied, respect that decision."
                        )
                        if state["receipts"]:
                            recent = self.store.result(
                                state, next(reversed(state["receipts"].values()))
                            )
                            prompt = self.context.result(recent, reminder=reminder)
                        else:
                            prompt = self.context.initial(
                                state["task"],
                                conversation,
                                reminder=reminder,
                                editor_context=editor_context,
                                terminal_context=terminal_context,
                                plan=plan,
                            )
                        continue
                    review = await self.review(action.summary) if self.review else {}
                    if self.review:
                        if editing and not review:
                            review["review_status"] = "no_draft"
                        await self._verify_review(review)
                    return self.finish(action, **review)
                key = fingerprint(action)
                prior = state["receipts"].get(action.id)
                if prior:
                    if prior["fingerprint"] != key:
                        raise AgentStopped("Tool-call ID reused with different arguments")
                    counts[key] += 1
                    result = self.store.result(state, prior)
                    self.event(
                        f"[{state['steps']}] Replaying receipt for {action.tool} ({action.id})"
                    )
                else:
                    counts[key] += 1
                    if counts[key] > 3:
                        raise AgentStopped("Repeated identical action detected; session saved")
                    state["pending"] = dict(id=action.id, tool=action.tool, fingerprint=key)
                    state["status"] = "awaiting_action"
                    self.store.save(state)
                    self.event(f"[{state['steps']}] Copilot requested {action.tool}")
                    self.store.audit(state, "tool_started", id=action.id, tool=action.tool)
                    if (audit or plan) and action.tool in EFFECTS:
                        result = dict(
                            type="tool_result",
                            id=action.id,
                            tool=action.tool,
                            success=False,
                            error=dict(
                                code="PermissionError",
                                message="Plan mode is read only."
                                if plan
                                else "This audit is read only.",
                            ),
                        )
                    else:
                        result = await self.registry.execute(action)
                    if (
                        result.get("error", {}).get("message")
                        == "Operator declined the proposed operation"
                    ):
                        operator_declined = True
                    state["receipts"][action.id] = dict(
                        fingerprint=key, result=redact_value(result)
                    )
                    state["pending"] = None
                    if result["success"]:
                        actual = result["result"]
                        if action.tool in MUTATIONS and actual.get("applied"):
                            state["changes"].append(actual["path"])
                            if actual.get("destination"):
                                state["changes"].append(actual["destination"])
                        if action.tool in {"run_tests", "run_command"} and actual.get("executed"):
                            self._record_check(actual)
                    self.store.audit(
                        state,
                        "tool_finished",
                        id=action.id,
                        tool=action.tool,
                        success=result["success"],
                    )
                if counts[key] > 3:
                    raise AgentStopped("Repeated identical action detected; session saved")
                state["messages"].append(dict(role="tool", content=redact_value(result)))
                # Bound storage growth; receipts and changes remain separate and durable.
                if len(state["messages"]) > 30:
                    state["messages"] = state["messages"][-30:]
                self.store.save(state)
                reminder = ""
                if audit:
                    stage = "final audit report" if audit.summary_phase else "current source batch"
                    reminder = f"Continue the read-only audit and report on the {stage}."
                prompt = self.context.result(result, reminder=reminder)
            if audit:
                return self.finish(
                    audit.partial_answer(), audit=audit.coverage(reason="step_limit")
                )
            raise AgentStopped("Maximum agent steps reached; increase max_steps to resume")
        except (asyncio.CancelledError, KeyboardInterrupt):
            state["status"] = "cancelled"
            self.store.save(state)
            self.store.audit(state, "cancelled", pending=state["pending"] is not None)
            raise
        except Exception:
            state["status"] = "interrupted"
            self.store.save(state)
            self.store.audit(state, "interrupted", pending=state["pending"] is not None)
            raise
