# PilotPatch for VS Code

PilotPatch lets you chat about a local project with Microsoft Copilot Web through
the Edge profile and tab you choose. Replies, source-sharing confirmations, proposed
changes and command approvals all appear in the sidebar.

## Start on Windows

From the PilotPatch folder in PowerShell, run:

```powershell
.\setup-windows.ps1 -InstallEditor -OpenEdgeSetup
```

Open your project folder in VS Code, click **PilotPatch** in the activity bar,
and choose **Open Edge setup** if the extension still needs installing. It opens
Edge Extensions and copies the folder path. The panel also lets you copy the pairing
file path. In the Edge extension,
click **Use this tab**. Back in VS Code, describe your task and press **Ctrl+Enter**.
To start from selected lines in a saved file, press **Ctrl+Alt+P**.
Click **Share and send** to confirm source sharing for that message.

## Connection checks

- **Check readiness** checks the selected tab, sign-in and message box without
  sending a prompt or project files. On success the composer gets focus.
- **Test connection** sends a random marker without project files and verifies
  the full reply. The time in the sidebar records the last check or successful
  turn. The local connection closes when each operation ends.
- If VS Code waits for Edge, open the PilotPatch popup in the correct profile.
  Confirm the site and account, then choose **Use this tab** or **Check connection**.
  After an Edge restart, confirm the tab again. Under **Edge setup and pairing**,
  copy the pairing file path if the popup asks for it.

You can skip both checks. Sending a task checks the connection after consent.
If the initial check fails, your prompt and attachments stay in the composer.
Inspect Edge and local files before repeating a task that may already have started.

If the panel cannot find the backend, rerun Windows setup. For a manually installed
backend, choose **Select installed Python** and pick its `.venv\Scripts\python.exe`.
You can override the registered backend in User Settings with `pilotpatch.pythonPath`.

For Cursor or another compatible local desktop fork, build with `build.cmd`, run
`setup-windows.ps1` to register the backend, then use **Extensions → … → Install from VSIX…**
and choose the VSIX in `artifacts`. Windows local workspaces must be trusted.

Read the full setup guide for troubleshooting, managed laptop checks and CLI usage.
[PilotPatch setup guide](https://github.com/Dinesh-Das/PilotPatch/blob/main/setup.md)

## Chat controls

Select **Work account settings** to open the VS Code user preference
`pilotpatch.requireWorkSurface`. Enable it to restrict editor tasks to the work
site. With the setting off, the backend configuration controls the destination.
Always verify the selected account and organization in Edge. When switching between
personal and work sites, clear the local conversation and start a new chat in Edge.

Type `/` and use the arrow keys and Enter to prepare a prompt. You can still edit it
and change permissions before sending. Right-click saved code and open the
**PilotPatch** submenu for selection-aware actions.

| Shortcut | Starting mode | Use it to |
| --- | --- | --- |
| `/plan` | Plan | Outline a change and its verification steps |
| `/explain` | Read only | Trace control flow and edge cases |
| `/review` | Read only | Inspect the Git working tree |
| `/fix` | Review and apply | Fix a bug and add a regression test |
| `/tests` | Review and apply | Write tests using existing conventions |
| `/refactor` | Review and apply | Simplify code while preserving behavior |

**Task activity** shows up to 40 recent backend events. **Copy code** copies one
code block and **Copy reply** copies the Markdown answer. Neither runs the code.

Use **Attach active editor** to add the saved file or selected lines, and **Attach files**
to choose other files in the current project. You can also right-click a selection and choose
**PilotPatch: Attach File or Selection**. Save the file first. PilotPatch shows the attachments
in the source-sharing confirmation and supplies bounded, redacted excerpts after approval.
The agent can request additional project context through the usual tools. For repository-wide
audits, attachments identify which eligible files the audit should inspect first.

With terminal shell integration enabled, run a command in the current project and choose
**Attach terminal output**. PilotPatch holds a bounded excerpt of the last completed command
from each eligible terminal in memory. The source-sharing confirmation shows the command,
working directory, exit status and redacted output before sending.

Choose **Plan** under **Permissions and preview** to have Copilot inspect the project and
outline an implementation and verification steps. **Implement plan** prepares a
follow-up in **Review and apply**. Review it before sending.

**Review and apply** is the default under **Permissions and preview**. Copilot requests
local reads and edits as it works. When the draft is ready, expand each file to see
highlighted lines or use **Open diff** for the native editor comparison. Choose
which files and individual changes to apply, or click **Discard draft**. Additions, deletions,
linked renames, and diffs that exceed the inline review limit use file-level selection.
For a full draft, select optional checks under **Run after applying all changes**.
These come from the operator's `test_commands` configuration. Already queued
checks appear in the review message. All checks are skipped for partial drafts.
After a failure, **Fix failed check** attaches the latest turn’s failure evidence
for a new request. Review the excerpt in the sharing prompt. **Preview only** shows per-file
diffs for inspection. **Changes and details** links to changed files and files inspected through
repository tools. Failed checks expand this section and show a bounded excerpt of their output.
**Change project** appears
in multi-root workspaces. **Stop message** stops the active turn. Inspect Edge and
your project before retrying an interrupted turn.

The sidebar holds a recent conversation per project while the VS Code window is open.
Follow-ups include recent successful exchanges within the context budget. **Clear
conversation** clears the sidebar history and pending attachments for the current project. Start a new chat
in the selected Copilot tab to clear the remote conversation too. Drafts are stored
in the editor’s local webview state. Chat messages travel to the backend through a
local pipe. The backend applies source-sharing consent before sending project context.

Send **“Audit the codebase and suggest improvements”** to start a read-only audit.
After you approve source sharing, PilotPatch continues across source batches and
collects Copilot’s findings. The sidebar shows the file coverage and marks a
partial audit when a limit or an unusable Copilot response prevents completion.

## Build and test

From the repository root, run `build.cmd`. It produces the VSIX under `artifacts`.
Run `node --test editors/vscode/test/*.test.js` with Node.js 20 or newer for editor
unit tests. Use the Python suite for real-browser webview checks.
