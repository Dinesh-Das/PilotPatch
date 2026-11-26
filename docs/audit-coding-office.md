# PilotPatch coding and office readiness audit

## Findings by priority

| Priority | Finding | Disposition |
| --- | --- | --- |
| P1 | The allowlist excluded the official Copilot work host. A developer could select a personal tab while intending to use a work account. | Added `copilot_surface: work` and checked it against the selected tab before sending. A Studio agent can be used through its published Microsoft Copilot chat if the tenant permits it. The tenant account, published chat and tool protocol need live acceptance. [Publish to Microsoft Copilot](https://learn.microsoft.com/en-us/microsoft-copilot-studio/publication-add-bot-to-microsoft-teams) |
| P1 | A tab can remain selected while its conversation changes. A later turn could send local tool results into the new conversation. | Require the preceding PilotPatch turn to remain the latest user message before submitting a continuation. Scope the popup's verified reply to the page that answered it. |
| P1 | VS Code review blocked checks against drafts and had no path to run them once the files were applied. CLI reports also showed results from before later edits without labeling them. | Queue operator-configured named checks and run them after the full approved draft is applied. Show executed checks, failure output and results that predate later edits. |
| P1 | Combined audit and edit requests could enter the read-only workflow or finish after returning prose. | Keep explicit implementation on the edit path. Prompt for concrete repository work when an edit task ends early in the CLI or in the editor. |
| P1 | `doctor --offline` could pass while another process held the Edge bridge port. Managed Edge could also treat an HTTP error page as a successful navigation. | Doctor now checks whether it can open the configured IPv4 loopback listener and reports the source of proxy settings. Managed Edge reports HTTP access, proxy authentication, rate limits, and service errors, with specific hints for DNS and Edge policy blocks. |
| P1 | A read-only audit could report complete coverage when Copilot skipped a batch. On the last turn, the loop could also discard the result of a read that Copilot explicitly requested. | Mark multi-batch coverage partial when Copilot did not review a batch, and deliver the read result on the remaining turn. |
| P2 | Directory listing consumed the global scan budget before reaching the requested folder. Search and initial context could present a capped inventory without telling Copilot. | Scope listing to the requested subtree, preserve inherited ignores, and propagate scan limits and skipped search files. Draft additions and deletions are visible to the same tools. |
| P2 | A byte-identical edit could trigger an approval, write a backup, and count as a successful change. | Return an unchanged receipt before preview, approval, staging, or writing. |
| P2 | Session loading rejects files over 20 MB, while saving has no matching size bound. High step and context limits can create a session that cannot resume. | Open. A bounded journal or state compaction needs to retain action fingerprints and pending-action recovery data. |

Audit coverage measures source offered to Copilot and whether it returned a usable batch reply.
It cannot measure whether Copilot understood each file. Whole-repo Git diff reports filtered
working-tree text against `HEAD` and omits deleted and untracked files. Git status remains
necessary for identifying those paths.

## Office acceptance

1. Install the offline bundle and run `copilot.cmd --project 'C:\Work\Project' doctor --offline`
   with other PilotPatch tasks idle. `loopback_listener.state` should be `available`. A denied
   listener needs IT review. An occupied port needs to be freed before pairing can work.
2. Set `copilot_surface: work`. In the managed Edge profile, verify the work Copilot URL, extension permission and
   interactive Microsoft sign-in. For the normal `existing-edge` connection, Edge controls proxy
   routing and certificate trust. The `proxy_server` setting only applies to `managed-edge`.
   IT can use the applicable Microsoft endpoint guidance and Edge policy reference for the selected
   service. [Edge proxy policy](https://learn.microsoft.com/en-us/deployedge/microsoft-edge-policies/proxysettings) · [Microsoft 365 Copilot network requirements](https://learn.microsoft.com/en-us/microsoft-365/copilot/microsoft-365-copilot-requirements) · [Power Platform endpoints](https://learn.microsoft.com/en-us/power-platform/admin/online-requirements)
3. Pair the extension and run **Test connection** from VS Code. It sends a nonce without project
   source and requires a complete reply. A successful connection establishes the selected chat can
   reply. For a Studio acceptance run, select the tenant's published agent, verify its identity
   and entitlement, and repeat the check with that agent.
4. In an approved disposable repository, confirm source consent, a reviewed edit, command approval,
   a successful test, and reconnect behavior after a permitted interruption. Use test data the tenant
   approves for that destination.

## Coding quality acceptance

The offline regression suite checks harness behavior using repository fixtures, real local tools,
and test-only provider replies. To compare PilotPatch with Codex and Antigravity, run the same
prompts on identical clean copies of approved repositories with the same tool permissions and
attempt limits. Include cross-file bug fixes, failed-test repairs, and read-only audits. Score
hidden-test passes, changes outside the requested scope, unsupported claims about execution,
and wall time. Record the model or mode for each run and repeat tasks to capture variation.
Live coding quality, managed-device connectivity and Studio compatibility require those tests.
