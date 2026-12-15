'use strict';
const crypto = require('node:crypto');

function escapeAttribute(value) {
  return String(value).replace(/[&<>"']/g, character =>
    ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[character]));
}

function renderPanel(webview, extensionUri, Uri) {
  const nonce = crypto.randomBytes(24).toString('base64');
  const resource = name => escapeAttribute(webview.asWebviewUri(Uri.joinPath(extensionUri, 'media', name)));
  const source = escapeAttribute(webview.cspSource);
  const icon = path => `<svg aria-hidden="true" viewBox="0 0 24 24"><path d="${path}"/></svg>`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${source}; script-src 'nonce-${nonce}'; img-src ${source}; connect-src 'none'; base-uri 'none'; form-action 'none';">
<link rel="stylesheet" href="${resource('panel.css')}"><title>PilotPatch</title></head>
<body>
<header class="masthead">
  <div class="brand">${icon('M5 20V4h7a5 5 0 0 1 0 10H5M14 20l6-6m-5 0h5v5')}
    <h1>PilotPatch</h1><span id="surface" hidden></span></div>
  <p id="reasoning">Microsoft Copilot Web</p>
  <div class="workspace-section">
    ${icon('M3 6a1 1 0 0 1 1-1h6l2 2h8a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z')}
    <strong id="workspace-name">Checking workspace…</strong>
    <button id="workspace" class="text-button" hidden>Change project</button>
  </div>
</header>
<main>
  <section id="project-setup" class="setup" hidden>
    <p>Open the local folder you want PilotPatch to work in.</p>
    <button id="open-folder" class="primary">Open folder</button>
  </section>
  <section id="backend-setup" class="setup" hidden>
    <h2>Install the PilotPatch backend</h2>
    <p>Run <code>setup-windows.ps1</code> from your PilotPatch folder. If you installed it manually, select the Python executable in its <code>.venv</code> folder.</p>
    <button id="configure" class="secondary">Select installed Python</button>
  </section>
  <section id="backend-override" class="setup" hidden>
    <p>VS Code is using a manually selected Python. Windows setup registered a different installation.</p>
    <button id="use-setup-python" class="secondary">Use Python from Windows setup</button>
  </section>
  <section id="connection" aria-labelledby="setup-title" hidden>
    <h2 id="setup-title">Connect Copilot in Edge</h2>
    <p id="connect-intro">Open Copilot in Edge, sign in and choose <strong>Use this tab</strong> in the PilotPatch popup.</p>
    <details id="setup-options" open>
      <summary>Edge setup and pairing</summary>
      <div id="setup-actions">
        <button id="connect" class="secondary">Open Edge setup</button>
        <button id="work-settings" class="text-button">Work account settings</button>
      </div>
      <div id="returning" hidden>
        <button id="quick-pair" class="text-button">Copy pairing file path</button>
        <button id="quick-folder" class="text-button">Copy extension folder path</button>
      </div>
    </details>
    <ol class="setup-steps" id="edge-steps" hidden>
      <li>In your intended Edge profile, turn on <strong>Developer mode</strong> at <code>edge://extensions</code> and click <strong>Load unpacked</strong>. In the folder dialog, press <kbd>Ctrl+L</kbd>, paste the path, and press Enter. Click <strong>Select Folder</strong>. For an existing PilotPatch install, click <strong>Reload</strong> on its card.
        <button id="copy-extension" class="secondary">Copy extension folder path</button></li>
      <li>Open <strong>PilotPatch</strong> from Edge’s Extensions menu. If it asks for a pairing file, paste the file path in the picker. Open Copilot, sign in, and click <strong>Use this tab</strong> in PilotPatch.
        <button id="copy-pairing" class="secondary">Copy pairing file path</button></li>
    </ol>
    <ol id="connection-steps" hidden><li>Edge tab</li><li>Sign-in</li><li>Reply</li></ol>
    <div class="check-actions">
      <button id="check" class="primary">Check readiness</button>
      <button id="probe" class="secondary">Test connection</button>
    </div>
    <p class="subtle">Readiness sends no message. Test connection sends a marker without project files.</p>
    <p id="direct-start">Already paired? You can start coding right away.</p>
  </section>
  <div id="last-check" hidden><span></span>
    <button id="check-again" class="text-button">Check again</button>
    <button id="verify-ready" class="text-button" title="Send a test marker without project files" hidden>Test connection</button>
  </div>
  <section id="starters" hidden>
    <h2>What are we building?</h2>
    <button data-action="plan">${icon('M9 6h12M9 12h12M9 18h12M3 5l1 1 2-2M3 11l1 1 2-2M3 18h2')}Plan a change <kbd>/plan</kbd></button>
    <button data-action="tests">${icon('M9 3h6M10 3v7l-6 9q-1 2 2 2h12q3 0 2-2l-6-9V3M8 14h8')}Write tests <kbd>/tests</kbd></button>
    <button data-action="review">${icon('M16 10a6 6 0 1 1-12 0 6 6 0 0 1 12 0M15 15l6 6M8 10l2 2 3-4')}Review my changes <kbd>/review</kbd></button>
  </section>
  <section id="conversation" aria-labelledby="conversation-title" hidden>
    <div class="chat-header"><h2 id="conversation-title">Conversation</h2>
      <button id="clear-chat" type="button" class="text-button">Clear conversation</button></div>
    <div id="messages" role="log" aria-label="Chat messages" tabindex="0"></div>
  </section>
  <details id="progress" class="progress" hidden><summary>Task activity</summary><ol></ol></details>
  <section id="approval" class="approval" aria-labelledby="approval-title" hidden>
    <h2 id="approval-title"></h2>
    <details id="outgoing" hidden><summary>Review your message</summary><p></p></details>
    <p id="approval-message"></p>
    <pre id="approval-diff" aria-label="Proposed change" tabindex="0" hidden></pre>
    <pre id="approval-terminal" aria-label="Terminal evidence" tabindex="0" hidden></pre>
    <div id="file-review" hidden>
      <label class="review-selection"><input id="review-all" type="checkbox"> All files
        <span id="review-count" aria-live="polite"></span>
      </label>
      <div id="review-files" aria-label="Proposed files"></div>
      <fieldset id="verification" hidden>
        <legend>Run after applying all changes</legend>
        <div id="checks"></div>
        <p class="subtle" id="check-note"></p>
      </fieldset>
    </div>
    <div class="approval-actions"><button id="approve" type="button" class="primary">Approve</button>
      <button id="decline" type="button" class="secondary">Decline</button></div>
  </section>
  <footer id="tools" hidden><details><summary>Troubleshooting</summary><div class="tools">
    <button id="repair" class="text-button">Prepare Edge extension files</button>
    <button id="setup-again" class="text-button" hidden>Open Edge setup</button>
    <button id="retest" class="text-button" hidden>Test Copilot connection</button>
    <button id="login" class="text-button">Check Microsoft sign-in</button>
    <button id="doctor" class="text-button">Check this laptop</button>
    <button id="settings" class="text-button">Change backend Python</button>
    <button id="work-preference" class="text-button">Work account settings</button>
  </div>
  <section id="activity-section" class="activity" hidden><h2>Recent activity</h2><ol id="activity"></ol></section>
  </details></footer>
</main>
<section class="execution" aria-label="Execution status">
  <p id="status" role="status" aria-live="polite"></p>
  <p id="panel-error" role="alert" hidden></p>
  <button id="jump" type="button" class="text-button" hidden>View request</button>
  <button id="stop" type="button" class="secondary" hidden>Stop</button>
</section>
<form id="task-form" hidden>
  <div id="commands" aria-label="Prompt shortcuts" hidden></div>
  <div class="composer">
    <ul id="attachments" class="attachments" aria-label="Attached editor context" hidden></ul>
    <textarea id="prompt" rows="3" maxlength="16000" spellcheck="false" placeholder="Describe a task or type / for shortcuts" aria-label="Ask a question or request a change" aria-describedby="prompt-help"></textarea>
    <div class="context-actions">
      <button id="attach-active" type="button" title="Attach active editor" aria-label="Attach active editor">${icon('M8 5H4v14h4M16 5h4v14h-4M9 12h6M12 9v6')}Editor</button>
      <button id="attach-files" type="button" title="Attach files" aria-label="Attach files">${icon('M20 11L11 20A6 6 0 0 1 3 12L13 2A4 4 0 0 1 19 8L9 18A2 2 0 0 1 6 15L15 6')}Files</button>
      <button id="attach-terminal" type="button" title="Attach terminal output" aria-label="Attach terminal output">${icon('M4 6l6 6-6 6M12 18h8')}Terminal</button>
      <button id="run" type="submit" class="primary" title="Send (Ctrl+Enter)">Send</button>
    </div>
  </div>
    <details class="task-options"><summary><span>Permissions and preview</span><strong id="mode-label"></strong></summary><div class="options">
      <div class="mode"><label for="mode">Permissions</label><select id="mode">
        <option value="approve">Review and apply</option><option value="plan">Plan</option>
        <option value="read-only">Read only</option>
        <option value="auto-edit">Auto-edit files</option></select></div>
      <label class="checkbox"><input id="dry-run" type="checkbox"> Preview only</label>
    </div>
    <p id="mode-note" class="subtle">PilotPatch prepares the edits and presents one review before applying them.</p></details>
    <div class="composer-footer"><span id="prompt-help">Ctrl / ⌘ + Enter to send</span><span id="counter">0 / 16,000</span></div>
</form>
<script nonce="${nonce}" src="${resource('panel.js')}"></script></body></html>`;
}

module.exports = {renderPanel};
