# PilotPatch editor workflow audit

## December 15 review in 0.6.0

| Priority | Finding | Change and remaining limit |
| --- | --- | --- |
| High | A change to the backend destination could carry forward the local conversation from the other site. | The editor records the site for each turn. The backend rejects a mismatch before consent. Users can require the work site in User Settings. The site alone cannot establish tenant or account identity. |
| High | Editor tasks without a run ID could match a chat whose ID was also undefined. A task ending could clear chat state during an approval. | Require a PilotPatch task and a matching nonempty run ID. Regression tests exercise unrelated start, exit and close events. |
| High | A saved selection could also contribute the first 80 lines of the same file through automatic ranking. | Exclude the attached path from inferred excerpts and prioritize matching tests or implementation files. Subsequent repository reads and full audits still have their stated scope. |
| Medium | A missed model request left no way to choose a configured test at review time. | Offer up to 100 additional configured checks. Resolve indices locally and validate the complete selection before writing. A partial draft skips checks. Failure follow-ups use the existing evidence preview and consent path. |
| Medium | Switching from code to chat required a manual prompt and hidden permission selection. | The editor submenu and slash shortcuts prepare editable requests. The composer shows the mode, and project changes reset it to review. |

The shortcuts use the existing Copilot Web tool loop. The activity log shows backend
events, including tool requests. Only recorded changes and check results establish
what actually ran. The local conversation remains window-scoped. A fresh Edge chat
is still needed to separate remote conversations. The live acceptance procedure
below covers the remaining account and comparative coding checks.

## December 12 follow-up in 0.5.6

PilotPatch attaches the last completed command from an integrated terminal in the selected
project. The source-sharing prompt previews the working directory, command, exit status and
bounded redacted output. Existing-file diffs with reviewable hunks let you include or exclude
individual changes. Additions, deletions, linked renames and clipped diffs use file-level review.
Configured verification still runs automatically when the full draft is applied.

VS Code 1.150.0 passed an isolated smoke test for backend setup, editor selections, native diff
opening, source navigation and real terminal capture. Its signed-in run stopped at the Copilot
reply probe. The backend timed out waiting for the selected Edge tab to connect. Cursor stopped
before PilotPatch loaded because the installed V8 binary and snapshot versions differed. Both
account-bound editing runs remain open.

## Original review from December 11, 2026

The comparison uses the VS Code extensions for Antigravity, Codex and Claude Code,
and Cursor’s local agent workflow. It covers context selection, planning, editing, review and
verification. The comparison is based on published product documentation. Model quality
requires a separate benchmark with the same tasks and repository snapshots.

| Workflow | PilotPatch 0.5.5 | Remaining difference |
| --- | --- | --- |
| Editor context | Attach saved project files or up to 200 selected lines per attachment. Each turn displays up to five attachments before source consent. PilotPatch redacts and bounds the source excerpts. | Antigravity also attaches terminal output. Codex can use open files and selections as editor context. Claude Code supports file mentions and selections. |
| Planning | Plan mode applies read-only permissions. It asks Copilot to inspect relevant files and outline changes and verification. A follow-up can implement the plan through Review and apply. | Antigravity offers interactive plans. PilotPatch’s plan appears as a chat reply. |
| Editing and review | Subsequent reads see staged edits. Reviewers can inspect native diffs, apply individual files, and keep rename pairs together. PilotPatch protects changed disk baselines and checks for unsaved buffers before applying a reviewed draft. | Antigravity and Claude Code offer more granular inline review. PilotPatch’s approval is per file. |
| Evidence and verification | The reply links to files read or found by repository tools and to applied files. Failed commands show actual exit status and redacted output. Configured checks run after a full draft is applied. | The initial inventory uses bounded filename scoring and repository search. Verification covers local commands. |
| Setup and recovery | The Windows bundle installs the Python backend and VSIX. PilotPatch reports connection-test errors and stops when the selected Copilot conversation changes. The CLI can resume a saved session after the operator reconciles an interrupted write. | Setup requires explicit Edge pairing and tab selection. Editor conversation history lasts for the window. |

[Antigravity for VS Code](https://antigravity.google/docs/ide/extensions/vscode/) ·
[Cursor agent workflows](https://cursor.com/en-US) ·
[Codex IDE extension](https://learn.chatgpt.com/docs/codex/ide) ·
[Claude Code for VS Code](https://code.claude.com/docs/en/vs-code)

## Environment checks

The offline suite passed 229 Python tests, including the local Edge fixtures. Four live account
tests and one Windows symlink test were skipped. All 20 JavaScript tests and Ruff passed.
The local wheelhouse produced the VSIX, Python wheel and source archive, Edge extension ZIP,
and Windows Office bundle. Windows PowerShell 5.1 setup passed using isolated application data
outside the extracted project. Dependency checks, backend registration, `doctor --offline` and
`connect` passed.

The isolated desktop host attempts stopped before PilotPatch could activate. VS Code reported
that its updater held a lock. Cursor reported a V8 binary and snapshot version mismatch.
The Microsoft account, live Copilot tool calls and comparative coding quality await live acceptance.

## Live acceptance

Use an approved disposable repository with one failing test, a required change across two
files and a configured check. Run **Test connection** in the intended Edge account. Select the
failing assertion, attach it, request a plan, then ask PilotPatch to implement the plan. Inspect
both diffs, apply the draft and confirm the check executes against the applied files. Repeat
with a changed draft baseline and with the Edge connection interrupted before retrying. Compare
hidden-test results, files modified outside scope and elapsed time on the same task for each
tool before drawing a model-quality conclusion.
