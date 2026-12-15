'use strict';
(() => {
  const api = acquireVsCodeApi();
  const element = id => document.getElementById(id);
  const prompt = element('prompt');
  const mode = element('mode');
  const dryRun = element('dry-run');
  let state = {busy: false, workspace: '', configured: false, trusted: true, remote: false};
  let submitted;
  let previousChat = '';
  let previousApproval;
  let selectedFiles = new Set();
  let selectedHunks = {};
  let previousAttachments;
  let usedPreset;
  let commandIndex = 0;
  const commands = element('commands');
  const recipes = {
    plan: ['Plan a change', 'plan', 'Plan the implementation and verification steps for '],
    explain: ['Explain code', 'read-only', 'Explain how this code works, including its inputs, control flow and edge cases.'],
    fix: ['Fix a bug', 'approve', 'Fix the bug in this code. Identify the root cause and add a regression test.'],
    tests: ['Write tests', 'approve', 'Add focused tests for this code using the project’s existing test patterns. Cover happy paths, errors and edge cases.'],
    refactor: ['Refactor code', 'approve', 'Refactor this code for clarity while preserving its behavior and public interface. Verify with tests.'],
    review: ['Review my changes', 'read-only', 'Review my working tree using Git status and diff. Identify regressions and missing tests with file and line references.'],
    implement: ['Implement plan', 'approve', 'Implement the preceding plan. Inspect the current files, make the changes and verify the result.'],
    repair: ['Fix failed check', 'approve', 'Fix the failure shown in the attached check output. Inspect the relevant code and tests, address the root cause and verify the fix.'],
  };

  function useRecipe(action, fromMenu = false) {
    if (state.busy || !Object.hasOwn(recipes, action)) return;
    const [, permission, task] = recipes[action];
    const existing = fromMenu ? '' : prompt.value;
    const next = existing ? task.trimEnd() + '\n' + existing : task;
    if (next.length > prompt.maxLength) {
      element('panel-error').hidden = false;
      element('panel-error').textContent = 'Shorten your draft before adding a shortcut.';
      return;
    }
    mode.value = permission;
    if (permission !== 'approve') dryRun.checked = false;
    prompt.value = next;
    commands.hidden = true;
    prompt.focus();
    renderDraft();
  }

  function suggestCommands() {
    commands.replaceChildren();
    commandIndex = 0;
    if (!state.busy && /^\/\w*$/.test(prompt.value)) {
      for (const [action, [label]] of Object.entries(recipes)) {
        if (['implement', 'repair'].includes(action) || !('/' + action).startsWith(prompt.value)) continue;
        const button = add(commands, 'button', '/' + action);
        button.type = 'button';
        add(button, 'span', label);
        button.addEventListener('click', () => useRecipe(action, true));
      }
    }
    commands.hidden = !commands.childElementCount;
    commands.firstChild?.classList.add('selected');
  }
  const draft = api.getState();
  if (draft && typeof draft.prompt === 'string') prompt.value = draft.prompt.slice(0, 16000);
  if (draft && ['approve', 'plan', 'read-only', 'auto-edit'].includes(draft.mode)) mode.value = draft.mode;
  dryRun.checked = draft?.dryRun === true;

  function renderDraft() {
    element('counter').textContent = `${prompt.value.length.toLocaleString()} / 16,000`;
    const testing = state.busy && state.operation === 'probe';
    element('run').textContent = testing ? 'Connection test running…' : 'Send';
    element('stop').textContent = testing ? 'Stop connection test' : state.operation === 'status' ? 'Stop check' :
      state.operation === 'chat' ? 'Stop message' : 'Stop';
    element('run').disabled = state.busy || !state.workspace || !state.configured ||
      !state.trusted || state.remote || !prompt.value.trim();
    dryRun.disabled = state.busy || mode.value === 'plan';
    element('mode-label').textContent = dryRun.checked && mode.value !== 'plan' ? 'Preview only' : mode.selectedOptions[0].text;
    element('mode-label').classList.toggle('automatic', mode.value === 'auto-edit' && !dryRun.checked);
    if (state.busy) commands.hidden = true;
    prompt.readOnly = Boolean(state.approval?.source);
    element('mode-note').textContent = mode.value === 'plan' ? 'Explore the project and outline changes and verification.' :
      dryRun.checked ? 'Preview edits only. Commands will not run.' :
      mode.value === 'read-only' ? 'Explore source only. Edits and commands are denied.' :
      mode.value === 'auto-edit' ? 'File edits apply automatically. Commands require approval unless preauthorized.' :
      'PilotPatch prepares the edits and presents one review before applying them.';
    api.setState({prompt: prompt.value, mode: mode.value, dryRun: dryRun.checked,
      project: state.project || draft?.project, review: state.approval?.files ?
        {id: state.approval.id, selected: [...selectedFiles], hunks: selectedHunks} : undefined});
  }
  function send(type) { api.postMessage({type}); }
  function submit(event) {
    event?.preventDefault();
    if (element('run').disabled) return;
    if (!commands.hidden) {
      commands.children[commandIndex].click();
      return;
    }
    element('run').disabled = true;
    submitted = {text: prompt.value, project: state.project, last: state.chat?.at(-1)?.id};
    api.postMessage({type: 'chat', prompt: prompt.value, mode: mode.value,
      dryRun: mode.value !== 'plan' && dryRun.checked});
  }

  function add(parent, tag, text, style) {
    const node = document.createElement(tag);
    node.textContent = text;
    if (style) node.className = style;
    parent.append(node);
    return node;
  }

  function attachmentLabel({path, start, end}) {
    return start ? `${path}:${start}${start === end ? '' : `–${end}`}` : path;
  }

  function renderAttachments() {
    const list = element('attachments');
    const attachments = state.attachments || [];
    const snapshot = JSON.stringify([attachments, state.terminal, state.busy]);
    if (snapshot === previousAttachments) return;
    previousAttachments = snapshot;
    list.hidden = !attachments.length && !state.terminal;
    list.replaceChildren();
    for (const [file, attachment] of attachments.entries()) {
      const label = attachmentLabel(attachment);
      const item = add(list, 'li', '');
      add(item, 'span', label);
      const remove = add(item, 'button', 'Remove', 'text-button');
      remove.type = 'button';
      remove.disabled = state.busy;
      remove.setAttribute('aria-label', `Remove ${label}`);
      remove.addEventListener('click', () => api.postMessage({type: 'detach', file}));
    }
    if (state.terminal) {
      const item = add(list, 'li', '');
      add(item, 'span', `Terminal · ${state.terminal}`);
      const remove = add(item, 'button', 'Remove', 'text-button');
      remove.type = 'button';
      remove.disabled = state.busy;
      remove.setAttribute('aria-label', 'Remove terminal output');
      remove.addEventListener('click', () => send('detach-terminal'));
    }
  }

  function inline(parent, text) {
    for (const part of text.split(/(`[^`\n]+`|\*\*[^*\n]+\*\*)/)) {
      if (part.startsWith('`') && part.endsWith('`') && part.length > 2) add(parent, 'code', part.slice(1, -1));
      else if (part.startsWith('**') && part.endsWith('**') && part.length > 4) add(parent, 'strong', part.slice(2, -2));
      else parent.append(document.createTextNode(part));
    }
  }

  function copyButton(parent, turn, label, text) {
    const button = add(parent, 'button', label, 'text-button copy');
    button.type = 'button';
    button.addEventListener('click', () => api.postMessage({type: 'copy-reply', id: turn.id, text: text()}));
  }

  function markdown(parent, turn) {
    let code, list, paragraph;
    for (const line of turn.reply.split(/\r?\n/)) {
      if (/^\s*```/.test(line)) {
        if (code) code = undefined;
        else {
          const block = add(parent, 'div', '', 'snippet');
          const bar = add(block, 'div', '', 'snippet-heading');
          add(bar, 'span', line.trim().slice(3, 35).trim() || 'Code');
          const snippet = add(add(block, 'pre', ''), 'code', '');
          copyButton(bar, turn, 'Copy code', () => snippet.textContent);
          code = snippet;
        }
        list = paragraph = undefined;
      } else if (code) {
        code.append(document.createTextNode((code.hasChildNodes() ? '\n' : '') + line));
      } else if (!line.trim()) {
        list = paragraph = undefined;
      } else {
        const heading = /^\s*#{1,6}\s+(.*)$/.exec(line);
        const bullet = /^\s*([-*+]|\d+\.)\s+(.*)$/.exec(line);
        if (heading) {
          inline(add(parent, 'h3', ''), heading[1]);
          list = paragraph = undefined;
        } else if (bullet) {
          const tag = /^\d/.test(bullet[1]) ? 'ol' : 'ul';
          if (list?.localName !== tag) list = add(parent, tag, '');
          inline(add(list, 'li', ''), bullet[2]);
          paragraph = undefined;
        } else {
          list = undefined;
          if (paragraph) paragraph.append(document.createTextNode('\n'));
          else paragraph = add(parent, 'p', '');
          inline(paragraph, line);
        }
      }
    }
  }

  function highlightDiff(parent, diff) {
    let before, after, hunk = false;
    for (const line of diff.split(/\r\n|\r|\n/)) {
      if (!line && !hunk) continue;
      const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      if (match) {
        [before, after] = match.slice(1).map(Number);
        hunk = true;
      }
      if (!line && hunk) continue;
      const added = hunk && line.startsWith('+');
      const removed = hunk && line.startsWith('-');
      const context = hunk && line.startsWith(' ');
      const row = add(parent, 'div', '', `diff-row ${added ? 'diff-added' : removed ?
        'diff-removed' : context ? 'diff-context' : 'diff-header'}`);
      for (const number of [removed || context ? before++ : '', added || context ? after++ : '']) {
        add(row, 'span', number, 'diff-number').setAttribute('aria-hidden', 'true');
      }
      add(row, 'code', line);
    }
  }

  function renderReviewFiles(parent, files, approvalId) {
    parent.replaceChildren();
    for (const [index, file] of files.entries()) {
      const card = add(parent, 'div', '', 'review-file');
      if (approvalId) {
        const box = add(card, 'input', '', 'review-include');
        box.type = 'checkbox';
        box.dataset.file = String(file.id);
        box.setAttribute('aria-label', `Include ${file.path}`);
        box.addEventListener('change', () => {
          for (const item of files) {
            if (item.id === file.id || (file.group != null && item.group === file.group)) {
              if (box.checked) selectedFiles.add(item.id);
              else selectedFiles.delete(item.id);
              delete selectedHunks[item.id];
            }
          }
          renderSelection();
          renderDraft();
        });
      }
      const details = add(card, 'details', '');
      const header = add(details, 'summary', '', 'review-file-header');
      add(header, 'span', file.path, 'review-path');
      const stats = add(header, 'span', '', 'review-stats');
      const kinds = {added: 'Added', modified: 'Modified', deleted: 'Deleted'};
      add(stats, 'span', file.group == null ? kinds[file.kind] : 'Linked rename', 'review-kind');
      if (file.added) add(stats, 'span', `+${file.added}`, 'review-added');
      if (file.removed) add(stats, 'span', `−${file.removed}`, 'review-removed');
      if (approvalId) {
        const button = add(details, 'button', 'Open diff', 'text-button review-open');
        button.type = 'button';
        button.setAttribute('aria-label', `Open diff for ${file.path}`);
        button.addEventListener('click', () =>
          api.postMessage({type: 'review-open', id: approvalId, file: file.id}));
      }
      const diff = add(details, 'div', '', 'review-diff');
      diff.tabIndex = 0;
      diff.setAttribute('role', 'region');
      diff.setAttribute('aria-label', `Changes in ${file.path}`);
      function showLines() {
        if (details.open && !diff.childElementCount) {
          if (approvalId && file.hunks?.length) {
            const hunks = file.diff.split(/(?=^@@ -)/m).slice(1);
            for (const [index, hunk] of hunks.entries()) {
              const block = add(diff, 'div', '', 'review-hunk');
              const label = add(block, 'label', '', 'review-selection');
              const box = add(label, 'input', '');
              box.type = 'checkbox';
              box.dataset.hunkFile = String(file.id);
              box.dataset.hunk = String(index);
              add(label, 'span', `Include change ${index + 1}`);
              box.setAttribute('aria-label', `Include change ${index + 1} in ${file.path}`);
              box.addEventListener('change', () => {
                const picked = new Set(selectedHunks[file.id] ||
                  (selectedFiles.has(file.id) ? file.hunks.map((_, id) => id) : []));
                if (box.checked) picked.add(index);
                else picked.delete(index);
                if (picked.size) selectedFiles.add(file.id);
                else selectedFiles.delete(file.id);
                if (picked.size && picked.size < file.hunks.length) selectedHunks[file.id] = [...picked];
                else delete selectedHunks[file.id];
                renderSelection();
                renderDraft();
              });
              highlightDiff(block, hunk);
            }
            renderSelection();
          } else highlightDiff(diff, file.diff);
          if (file.clipped) add(diff, 'p', approvalId ? 'Open diff to review the remaining lines.' :
            'Inline preview clipped.', 'subtle review-clip');
        }
      }
      details.addEventListener('toggle', showLines);
      if (index === 0 && approvalId) {
        details.open = true;
        showLines();
      }
    }
  }

  function renderSelection() {
    const files = state.approval?.files;
    if (!files) return;
    const size = selectedFiles.size;
    const all = element('review-all');
    const partial = Object.keys(selectedHunks).length;
    all.checked = size === files.length && !partial;
    all.indeterminate = size > 0 && !all.checked;
    element('verification').disabled = !all.checked;
    element('check-note').textContent = all.checked ? 'Optional checks run local code with your permissions.' :
      'Checks are skipped for partial changes.';
    element('review-count').textContent = `${size} of ${files.length} files selected${partial ? ` · ${partial} partial` : ''}`;
    element('approve').textContent = `Apply ${size} ${size === 1 ? 'file' : 'files'}`;
    element('approve').disabled = size === 0;
    for (const box of element('review-files').querySelectorAll('input[data-file]')) {
      box.checked = selectedFiles.has(Number(box.dataset.file)) && !selectedHunks[box.dataset.file];
      box.indeterminate = Boolean(selectedHunks[box.dataset.file]);
    }
    for (const box of element('review-files').querySelectorAll('input[data-hunk-file]')) {
      box.checked = selectedFiles.has(Number(box.dataset.hunkFile)) &&
        (!selectedHunks[box.dataset.hunkFile] || selectedHunks[box.dataset.hunkFile].includes(Number(box.dataset.hunk)));
    }
  }

  function showProgress(details, steps) {
    details.hidden = !steps?.length;
    const list = details.querySelector('ol');
    list.replaceChildren();
    if (!steps?.length) return;
    details.querySelector('summary').textContent = `Task activity · ${steps.length} recent ${steps.length === 1 ? 'event' : 'events'}`;
    for (const step of steps) add(list, 'li', step);
  }

  function renderChat(chat, canRun) {
    const log = element('messages'), scroll = log.closest('main');
    element('conversation').hidden = !canRun || !chat.length;
    element('clear-chat').disabled = state.busy;
    element('starters').hidden = !canRun || state.busy || chat.length > 0 || (state.prepared && !state.ready && !state.verified);
    for (const button of log.querySelectorAll('.follow-up')) {
      button.disabled = state.busy || Boolean(button.dataset.check && state.terminal);
    }
    const snapshot = JSON.stringify(chat);
    if (snapshot === previousChat) return;
    previousChat = snapshot;
    log.replaceChildren();
    for (const turn of chat) {
      const row = add(log, 'article', '', 'turn');
      add(row, 'p', turn.user, 'utterance user-text');
      if (turn.attachments?.length) {
        add(row, 'p', `Attached ${turn.attachments.map(attachmentLabel).join(', ')}`, 'subtle');
      }
      if (turn.terminal) add(row, 'p', `Terminal · ${turn.terminal}`, 'subtle');
      if (turn.progress?.length) {
        const activity = add(row, 'details', '', 'progress');
        add(activity, 'summary', '');
        add(activity, 'ol', '');
        showProgress(activity, turn.progress);
      }
      if (turn.reply) {
        const heading = add(row, 'div', '', 'reply-heading');
        add(heading, 'strong', turn.plan ? 'Copilot plan' : 'Copilot');
        copyButton(heading, turn, 'Copy reply', () => turn.reply.replace(/\r\n/g, '\n'));
        markdown(add(row, 'div', '', 'utterance reply'), turn);
        if (turn.plan && turn === chat.at(-1)) {
          const implement = add(row, 'button', 'Implement plan', 'secondary follow-up');
          implement.disabled = state.busy;
          implement.addEventListener('click', () => useRecipe('implement'));
        }
      }
      if (turn.audit) {
        const audit = turn.audit;
        const label = audit.status === 'complete' ? 'Audit coverage' : 'Partial audit';
        add(row, 'p', `${label} · ${audit.files_supplied} of ${audit.files_discovered} eligible files supplied`, 'review-status');
        const limits = {
          step_limit: 'The audit reached the session’s step limit.',
          inventory_limit: 'The repository scan stopped before it could inventory every file.',
          no_source: 'No eligible source files were found.',
          unreadable_source: 'Some files could not be supplied within the audit limits.',
          provider_reply: 'Copilot did not finish a usable audit report.',
        };
        if (limits[audit.reason]) add(row, 'p', limits[audit.reason], 'subtle');
        if (audit.files_redacted) add(row, 'p', `${audit.files_redacted} files supplied with redactions.`, 'subtle');
        if (audit.files_skipped) {
          const skipped = add(row, 'details', '');
          add(skipped, 'summary', `${audit.files_skipped} eligible files skipped`);
          for (const file of audit.skipped || []) add(skipped, 'p', `${file.path} · ${file.reason}`);
        }
      }
      if (turn.error) add(row, 'p', turn.error, 'turn-error');
      if (turn.uncertainFile) add(row, 'p', `Check ${turn.uncertainFile} on disk. Its write outcome is unknown.`, 'subtle');
      const reviewStatus = {preview: 'Preview only', discarded: 'Draft discarded',
        applied: 'Changes applied', partially_applied: 'Selected changes applied',
        no_draft: 'No changes drafted'}[turn.reviewStatus];
      if (reviewStatus) add(row, 'p', reviewStatus, 'review-status');
      const current = turn.checks?.filter(check => check.current !== false) || [];
      if (current.length && !turn.checkErrors?.length && current.every(check => check.exit_code === 0 && !check.timed_out)) {
        add(row, 'p', current.length === 1 ? '1 check passed' : `${current.length} checks passed`, 'check-ok');
      } else if (turn.files?.length && !current.length && !turn.error && !turn.checkErrors?.length) {
        add(row, 'p', 'No checks ran against the final changes.', 'subtle');
      }
      if (turn.locations?.length || turn.files?.length || turn.proposed?.length || turn.checks?.length || turn.skippedChecks?.length ||
          turn.checkErrors?.length || turn.notes?.length || turn.previews?.length || turn.dryRun) {
        const details = add(row, 'details', '');
        if ((turn.error && turn.files?.length) || turn.checks?.some(check => check.timed_out || check.exit_code !== 0) ||
            turn.checkErrors?.length) details.open = true;
        add(details, 'summary', turn.dryRun ? 'Preview and details' : 'Changes and details');
        if (turn.locations?.length) {
          for (const [file, location] of turn.locations.entries()) {
            const label = `${location.path}${location.line ? `:${location.line}` : ''}`;
            const item = add(details, 'p', `${location.changed ? 'Changed' : 'Inspected'} `);
            const button = add(item, 'button', label, 'text-button source-location');
            button.type = 'button';
            button.addEventListener('click', () => api.postMessage({type: 'open-source', id: turn.id, file}));
          }
        } else {
          for (const file of turn.files || []) add(details, 'p', `Changed ${file}`);
        }
        if (turn.reviewStatus === 'preview' && !turn.reviewFiles) {
          for (const file of turn.proposed || []) add(details, 'p', `Proposed ${file}`);
        }
        if (turn.reviewStatus === 'partially_applied') {
          for (const file of turn.partialFiles || []) add(details, 'p', `Selected changes applied in ${file}`);
          const applied = new Set(turn.files);
          for (const file of turn.proposed || []) {
            if (!applied.has(file)) add(details, 'p', `Skipped ${file}`);
          }
        }
        if (turn.reviewFiles) renderReviewFiles(add(details, 'div', '', 'preview-files'), turn.reviewFiles);
        for (const [index, check] of (turn.checks || []).entries()) {
          const status = check.timed_out ? 'Timed out' : `Exit ${check.exit_code}`;
          const freshness = check.current === false ? ' · Before later edits' : '';
          const failed = check.timed_out || check.exit_code !== 0;
          add(details, 'p', `${status}${freshness} · ${check.name || check.argv?.join(' ') || 'Command'}`,
            failed ? 'turn-error' : 'check-ok');
          if (check.output) add(details, 'pre', check.output);
          if (check.truncated) add(details, 'p', 'Output clipped.', 'subtle');
          if (failed && !freshness && turn === chat.at(-1) && (check.timed_out || Number.isInteger(check.exit_code))) {
            const fix = add(details, 'button', 'Fix failed check', 'secondary follow-up');
            fix.dataset.check = 'true';
            fix.disabled = state.busy || Boolean(state.terminal);
            fix.addEventListener('click', () => api.postMessage({type: 'attach-check', id: turn.id, check: index}));
          }
        }
        for (const name of turn.skippedChecks || []) add(details, 'p', `Skipped check ${name}`);
        for (const check of turn.checkErrors || []) add(details, 'p', `${check.name} · ${check.message}`);
        if ((turn.files?.length || turn.proposed?.length) &&
            !turn.checks?.length && !turn.skippedChecks?.length && !turn.checkErrors?.length) {
          add(details, 'p', 'No verification commands ran.');
        }
        for (const note of turn.notes || []) add(details, 'p', note);
        for (const diff of turn.previews || []) add(details, 'pre', diff);
      }
    }
    if (chat.length) log.lastElementChild?.scrollIntoView({block: 'end'});
    else scroll.scrollTop = 0;
  }

  function renderApproval(approval, allowed) {
    element('approval').hidden = !allowed || !approval;
    element('file-review').hidden = !approval?.files;
    element('approval-title').textContent = approval?.source ? 'Share with Microsoft Copilot Web' :
      approval?.review ? 'Review changes' : 'Review proposed action';
    element('outgoing').hidden = !approval?.source || !approval.prompt;
    element('outgoing').querySelector('p').textContent = approval?.prompt || '';
    element('approval-message').textContent = approval?.message || '';
    element('approval-diff').textContent = approval?.diff || '';
    element('approval-diff').hidden = !approval?.diff;
    const terminal = approval?.terminal;
    element('approval-terminal').hidden = !terminal;
    element('approval-terminal').textContent = terminal ? [
      `${terminal.name} · ${terminal.cwd} · Exit ${terminal.exit_code ?? 'unknown'}`,
      terminal.command, terminal.output,
      terminal.clipped ? '[Output clipped]' : '',
    ].filter(Boolean).join('\n') : '';
    element('approve').textContent = approval?.source ? 'Share and send' : approval?.review ? 'Apply changes' : 'Approve';
    element('decline').textContent = approval?.review ? 'Discard draft' : 'Decline';
    for (const id of ['approve', 'decline']) element(id).disabled = !approval;
    if (allowed && approval && approval.id !== previousApproval) {
      if (approval.files) {
        const checks = element('checks');
        checks.replaceChildren();
        element('verification').hidden = !approval.checks?.length;
        for (const [index, name] of (approval.checks || []).entries()) {
          const label = add(checks, 'label', '', 'checkbox');
          const box = add(label, 'input', '');
          box.type = 'checkbox';
          box.value = index;
          add(label, 'span', name);
        }
        const saved = draft?.review?.id === approval.id ? draft.review.selected : null;
        selectedFiles = new Set(approval.files.map(file => file.id).filter(id => !saved || saved.includes(id)));
        selectedHunks = saved ? draft.review.hunks || {} : {};
        renderReviewFiles(element('review-files'), approval.files, approval.id);
      } else {
        element('review-files').replaceChildren();
      }
      element('approval').scrollIntoView({block: 'nearest'});
    }
    if (approval?.files) renderSelection();
    previousApproval = approval?.id;
  }

  function decide(approved) {
    if (!state.approval) return;
    if (approved && state.approval.files) {
      if (!selectedFiles.size) return;
      const request = {type: 'review-apply', id: state.approval.id, files: [...selectedFiles]};
      if (Object.keys(selectedHunks).length) request.hunks = selectedHunks;
      const checks = [...element('checks').querySelectorAll('input:checked')].map(box => Number(box.value));
      if (checks.length && element('review-all').checked) request.checks = checks;
      api.postMessage(request);
    } else {
      api.postMessage({type: 'decision', id: state.approval.id, approved});
    }
    element('approve').disabled = element('decline').disabled = true;
  }
  element('approve').addEventListener('click', () => decide(true));
  element('decline').addEventListener('click', () => decide(false));
  element('review-all').addEventListener('change', event => {
    selectedFiles = new Set(event.currentTarget.checked ? state.approval.files.map(file => file.id) : []);
    selectedHunks = {};
    renderSelection();
    renderDraft();
  });
  element('task-form').addEventListener('submit', submit);
  for (const button of document.querySelectorAll('#starters button')) {
    button.addEventListener('click', () => useRecipe(button.dataset.action));
  }
  element('jump').addEventListener('click', () => element('approval').scrollIntoView({block: 'start'}));
  prompt.addEventListener('input', suggestCommands);
  prompt.addEventListener('keydown', event => {
    if (event.isComposing) return;
    if (!commands.hidden) {
      const items = commands.children;
      if (event.key === 'Escape') commands.hidden = true;
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault();
        items[commandIndex].click();
        return;
      }
      if (['ArrowDown', 'ArrowUp'].includes(event.key)) {
        event.preventDefault();
        items[commandIndex].classList.remove('selected');
        commandIndex = (commandIndex + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
        items[commandIndex].classList.add('selected');
        items[commandIndex].scrollIntoView({block: 'nearest'});
      }
    }
    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') submit(event);
  });
  for (const input of [prompt, mode, dryRun]) input.addEventListener('input', renderDraft);
  for (const id of ['login', 'probe', 'doctor', 'workspace', 'open-folder',
    'stop', 'configure', 'use-setup-python', 'copy-extension', 'copy-pairing', 'clear-chat',
    'attach-active', 'attach-files', 'attach-terminal']) {
    element(id).addEventListener('click', () => send(id));
  }
  for (const id of ['connect', 'setup-again']) element(id).addEventListener('click', () => send('edge-setup'));
  for (const id of ['check', 'check-again']) element(id).addEventListener('click', () => send('status'));
  element('quick-pair').addEventListener('click', () => send('copy-pairing'));
  element('quick-folder').addEventListener('click', () => send('copy-extension'));
  element('repair').addEventListener('click', () => send('connect'));
  element('retest').addEventListener('click', () => send('probe'));
  element('verify-ready').addEventListener('click', () => send('probe'));
  element('settings').addEventListener('click', () => send('configure'));
  for (const id of ['work-settings', 'work-preference']) {
    element(id).addEventListener('click', () => send('work-settings'));
  }
  function renderConnection(canRun) {
    const ready = state.verified || state.ready;
    const checking = ['probe', 'status'].includes(state.operation);
    const hasFiles = state.prepared || state.setupFiles;
    element('connection').hidden = !canRun || Boolean(ready) || state.operation === 'chat';
    element('last-check').hidden = !canRun || !ready;
    const time = state.checkedAt ? new Date(state.checkedAt).toLocaleTimeString([], {hour: '2-digit', minute: '2-digit'}) : '';
    element('last-check').querySelector('span').textContent =
      (state.verified ? 'Reply verified' : 'Chat controls ready') + (time ? ' · ' + time : '');
    element('work-preference').hidden = !ready;
    element('retest').hidden = !state.verified;
    element('verify-ready').hidden = !ready || state.verified;
    element('setup-again').hidden = !ready && !state.prepared;
    element('setup-title').textContent = checking ? 'Checking Copilot' : state.prepared ?
      'Finish setup in Edge' : hasFiles ? 'Use your Copilot tab' : 'Connect Copilot in Edge';
    element('connect-intro').hidden = state.prepared;
    element('edge-steps').hidden = !state.prepared;
    const returning = Boolean(state.setupFiles && !state.prepared);
    const options = element('setup-options');
    if (options.dataset.returning !== String(returning)) {
      options.dataset.returning = String(returning);
      options.open = !returning;
    }
    options.querySelector('summary').hidden = !returning;
    element('returning').hidden = !returning;
    element('connect').hidden = state.prepared;
    element('connect').className = hasFiles ? 'secondary' : 'primary';
    element('direct-start').hidden = checking || state.prepared;
    element('connection-steps').hidden = !checking;
    const stage = ['edge', 'account', 'reply'].indexOf(state.stage);
    for (const [index, step] of [...element('connection-steps').children].entries()) {
      step.hidden = index === 2 && state.operation === 'status';
      step.className = index === stage ? 'current' : index < stage ? 'done' : '';
    }
    for (const id of ['copy-extension', 'copy-pairing', 'quick-pair', 'quick-folder']) {
      element(id).disabled = state.busy && !checking;
    }
    for (const id of ['check', 'check-again', 'verify-ready', 'setup-again', 'work-settings', 'work-preference']) {
      element(id).disabled = state.busy;
    }
  }
  window.addEventListener('message', event => {
    if (event.data?.type !== 'state') return;
    const lastProject = state.project || draft?.project;
    const wasChecking = ['status', 'probe'].includes(state.operation);
    state = event.data;
    if (lastProject && state.project !== lastProject) {
      prompt.value = '';
      mode.value = 'approve';
      dryRun.checked = false;
      commands.hidden = true;
    }
    const lastTurn = state.chat?.at(-1);
    const lastMode = state.chat?.filter(turn => turn.reasoningMode).at(-1)?.reasoningMode;
    const label = {think_deeper: 'Think Deeper', auto: 'Auto', current: 'Mode unverified'}[lastMode];
    element('reasoning').textContent = label ? `Microsoft Copilot Web · ${label}` : 'Microsoft Copilot Web';
    if (lastTurn && submitted && submitted.project === state.project && lastTurn.id !== submitted.last &&
        lastTurn.user === submitted.text.trim()) {
      if (prompt.value === submitted.text) prompt.value = '';
      submitted = undefined;
    }
    if (!state.busy) submitted = undefined;
    element('workspace-name').textContent = state.workspace || 'No project open';
    element('workspace-name').title = state.project || '';
    const surface = state.approval?.surface || state.destination || lastTurn?.surface;
    const badge = element('surface');
    badge.hidden = !surface && !state.workOnly;
    badge.textContent = state.approval?.surface === 'personal' ? 'Personal' :
      state.workOnly ? 'Work only' : surface === 'work' ? 'Work' : 'Personal';
    badge.title = state.workOnly ? 'Work site required. Verify your account in Edge.' :
      'Destination of the current request or last turn. Verify the selected account in Edge.';
    const allowed = state.trusted && !state.remote;
    const canRun = allowed && Boolean(state.workspace) && state.configured;
    element('workspace').hidden = !allowed || !state.multiRoot;
    element('project-setup').hidden = !allowed || Boolean(state.workspace);
    element('backend-setup').hidden = !allowed || !state.workspace || state.configured;
    element('backend-override').hidden = !canRun || !state.backendOverride;
    element('use-setup-python').disabled = state.busy;
    renderConnection(canRun);
    element('task-form').hidden = !canRun;
    element('tools').hidden = !canRun;
    element('status').dataset.phase = state.phase;
    element('status').textContent = !state.trusted ? 'Trust this workspace before running local tools.' :
      state.remote ? 'Use a local editor window for the Windows Edge backend.' : state.message;
    element('panel-error').hidden = !state.error;
    element('panel-error').textContent = state.error || '';
    element('stop').hidden = !state.busy;
    element('jump').hidden = !canRun || !state.approval;
    element('stop').disabled = state.phase === 'preparing' || state.phase === 'stopping';
    renderChat(state.chat || [], canRun);
    showProgress(element('progress'), state.progress);
    renderApproval(state.approval, canRun);
    renderAttachments();
    for (const id of ['connect', 'login', 'probe', 'doctor', 'workspace', 'settings',
      'configure', 'mode', 'dry-run', 'repair', 'retest', 'open-folder',
      'attach-active', 'attach-files', 'attach-terminal']) {
      element(id).disabled = state.busy;
    }
    const list = element('activity');
    list.replaceChildren();
    for (const item of state.activity || []) {
      const row = document.createElement('li');
      const label = document.createElement('strong');
      label.textContent = `${item.label} · ${item.project}`;
      const status = document.createElement('span');
      status.textContent = `${item.phase} · ${new Date(item.time).toLocaleTimeString([], {hour: '2-digit', minute: '2-digit'})}`;
      row.append(label, status);
      list.append(row);
    }
    element('activity-section').hidden = !list.childElementCount;
    if (canRun && !state.busy && state.preset && state.preset.id !== usedPreset) {
      usedPreset = state.preset.id;
      if (state.preset.action === 'attachActive') prompt.focus();
      else useRecipe(state.preset.action);
      api.postMessage({type: 'preset-used', id: usedPreset});
    }
    renderDraft();
    if (canRun && wasChecking && !state.busy && state.ready) prompt.focus();
  });
  renderDraft();
  send('ready');
})();
