# Can I run PilotPatch on my office laptop?

The supported target is Windows 11 x64 with approved x64 CPython 3.11–3.13,
Git, Microsoft Edge 120 or newer and a local VS Code installation for the chat panel.
Your organization must allow the extension, the loopback connection, browser automation
and use of the intended Microsoft Copilot account for your project.

## Install it

Transfer the `PilotPatch-Office-0.6.2.zip` produced by `build.cmd` through your
approved route. Extract it to a local folder you can write to, such as
`%LOCALAPPDATA%\Programs\PilotPatch`. The bundle contains the Python dependency wheels,
the VSIX and the source build files. Set up a fresh environment and pairing on each laptop.

In PowerShell, from the extracted folder:

```powershell
.\setup-windows.ps1 -InstallEditor
```

Setup checks the bundle first and installs from the included wheels. If VS Code
cannot install the VSIX automatically, setup prints its full path so you can
install it through your organization's approved process. Edge setup is already
prepared at that point. When upgrading, reload PilotPatch at `edge://extensions`.
If the VS Code panel offers **Use Python from Windows setup**, select it to switch
from a manually configured backend to the new installation.
For script restrictions, see the [manual setup commands](../setup.md#2-install-the-python-backend).

## Select the work account and agent

In VS Code, open **PilotPatch → Work account settings** and enable
**Require Work Surface** in User Settings. The extension passes
`--copilot-surface work` when launching the backend. Repository settings cannot
change this preference. The CLI still uses its own configuration. The default
backend destination is personal unless configured below.

1. In `%LOCALAPPDATA%\PilotPatch\config.yaml`, set `copilot_surface: work` and
   `browser_connection: existing-edge`. If the file is missing, create it with
   `copilot.cmd config --init`. Save it outside the repository.
2. In your managed Edge profile, open [Microsoft Copilot for work](https://copilot.cloud.microsoft/)
   and confirm the organization and account shown by Microsoft.
3. For Copilot Studio, have the maker publish the agent to the **Teams and Microsoft
   Copilot** channel with Microsoft Copilot enabled and use the approved share link
   or Agent Store entry. Open the published agent's chat and confirm its name before
   selecting the tab in the PilotPatch popup. If the agent is missing, check its
   publication, sharing and tenant approval with the maker or administrator.
   [Microsoft publishing instructions](https://learn.microsoft.com/en-us/microsoft-copilot-studio/publication-add-bot-to-microsoft-teams)

PilotPatch uses the visible chat in the selected tab. An accessible work-host login
does not establish access to a specific tenant, license or published agent. Confirm
the agent before approving source sharing. Keep the chat dedicated to the task.

## Check the actual laptop

| Check | What it verifies |
| --- | --- |
| `copilot.cmd --project 'C:\Work\Project' doctor --offline` | Python dependencies, executable Git, project access and Edge installation. |
| **Open Edge setup** in VS Code | Opens Extensions and copies the folder path. The panel guides installation and pairing in the intended profile. |
| **Check readiness** in VS Code | Checks the tab and visible chat controls without sending a message. The current Edge extension also reports an unsent draft or an active reply. |
| `copilot.cmd --project 'C:\Work\Project' --copilot-surface work status` | Confirms the recognized account and chat controls on the work host without sending a prompt. |
| **Test connection**, or `copilot.cmd --project 'C:\Work\Project' --copilot-surface work probe` | Sends a random marker without project files and verifies the complete reply on the selected chat. |
| A repair task in an approved disposable repository | Confirms the agent can read files, request a correct patch, and return structured tool calls. Review and apply the draft and confirm a configured check exits zero. |

If Edge won't enable Developer mode or load the unpacked extension, check
`edge://policy` and use your organization's approved installation route. PilotPatch
uses extension ID `jhmhehhjehmldcehodmlbopiajhcghki` and loopback port `127.0.0.1:57423`.
[Microsoft Edge extension policies](https://learn.microsoft.com/en-us/deployedge/microsoft-edge-manage-extensions-policies)

If the work site opens but replies fail or stall, have IT check Microsoft Copilot
network connectivity, including WebSocket Secure access, proxy timeouts, TLS
inspection and Conditional Access. Run these checks from the managed Edge profile
and the office network or VPN where you will use PilotPatch.
[Microsoft Copilot network requirements](https://learn.microsoft.com/en-us/microsoft-365/copilot/microsoft-365-copilot-chat-requirements?view=o365-worldwide)

Use a normal local directory for your project. Managed sync folders and reparse
points can prevent repository reads and writes. Offline checks on the development
machine don't establish managed-device or account access.
