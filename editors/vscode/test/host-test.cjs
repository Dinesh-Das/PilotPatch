'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vscode = require('vscode');

async function waitFor(read, label, timeout = 30000) {
  const deadline = Date.now() + timeout;
  do {
    const value = read();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  throw new Error(`Timed out waiting for ${label}`);
}

const marker = 'pilotpatch-terminal-acceptance';

async function captureTerminal(controller, folder) {
  const python = controller.python();
  const terminal = vscode.window.createTerminal({name: 'PilotPatch acceptance', cwd: folder.uri});
  try {
    terminal.show();
    const shell = await waitFor(() => terminal.shellIntegration?.cwd && terminal.shellIntegration,
      'terminal shell integration');
    shell.executeCommand(python, ['-c', `print('${marker}'); raise SystemExit(1)`]);
    await waitFor(() => !controller.state.busy, 'editor readiness');
    const key = folder.uri.toString();
    const deadline = Date.now() + 15000;
    while (!controller.terminalAttachments.has(key) && Date.now() < deadline) {
      await controller.handle({type: 'attach-terminal'});
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    const captured = controller.terminalAttachments.get(key);
    assert.match(captured?.output || '', new RegExp(marker));
    assert.equal(captured.exit_code, 1);
  } finally {
    terminal.dispose();
  }
}

async function runLiveReview(controller, folder) {
  const target = path.join(folder.uri.fsPath, 'live_sample.py');
  const before = fs.readFileSync(target, 'utf8');
  const prompt = 'Read live_sample.py and change FIRST from 1 to 2 and LAST from 10 to 20. ' +
    'Preserve the lines between these two assignments. The attached failing terminal command ' +
    'is synthetic test evidence. Mention its printed marker in your final summary.';
  await controller.handle({type: 'chat', prompt, mode: 'approve', dryRun: false});
  const source = await waitFor(() => controller.active?.approval?.source && controller.active.approval,
    'source sharing confirmation');
  assert.equal(source.terminal.exit_code, 1);
  assert.match(source.terminal.output, new RegExp(marker));
  await controller.handle({type: 'decision', id: source.id, approved: true});
  const review = await waitFor(() => controller.active?.approval?.files && controller.active.approval,
    'Copilot draft', 210000);
  const file = review.files.find(item => item.path === 'live_sample.py');
  assert.equal(file?.hunks?.length, 2);
  await controller.handle({type: 'review-open', id: review.id, file: file.id});
  await waitFor(() => vscode.window.tabGroups.activeTabGroup.activeTab?.label.includes('live_sample.py'),
    'live draft in the native diff editor');
  assert.equal(fs.readFileSync(target, 'utf8'), before);
  await controller.handle({type: 'review-apply', id: review.id, files: [file.id], hunks: {[file.id]: [0]}});
  await waitFor(() => !controller.state.busy, 'approved changes on disk');
  const turn = controller.chats.get(folder.uri.toString()).at(-1);
  assert.match(turn.reply, new RegExp(marker));
  assert.equal(turn.reviewStatus, 'partially_applied');
  assert.equal(fs.readFileSync(target, 'utf8'), before.replace('FIRST = 1', 'FIRST = 2'));
}

exports.run = async function () {
  const extension = vscode.extensions.getExtension('pilotpatch-local.pilotpatch');
  assert.ok(extension, 'PilotPatch must be registered in the actual editor host');
  const api = await extension.activate();
  assert.ok(api.controller);
  assert.equal(vscode.workspace.isTrusted, true);
  const commands = await vscode.commands.getCommands(true);
  assert.ok(commands.includes('pilotpatch.open'));
  assert.ok(commands.includes('pilotpatch.connect'));
  assert.ok(commands.includes('pilotpatch.checkReady'));
  assert.ok(commands.includes('pilotpatch.attachActive'));
  assert.ok(commands.includes('pilotpatch.attachTerminal'));
  for (const action of ['explain', 'fix', 'refactor', 'tests']) {
    assert.ok(commands.includes(`pilotpatch.${action}`));
  }
  await vscode.commands.executeCommand('pilotpatch.open');
  const live = process.env.PILOTPATCH_LIVE_EDITOR === '1';
  await api.controller.handle({type: live ? 'probe' : 'connect'});
  await waitFor(() => !api.controller.state.busy, 'connection result', live ? 250000 : 60000);
  assert.ok(live ? api.controller.state.verified : api.controller.state.prepared);
  assert.equal(api.controller.state.phase, 'finished');
  if (!live) {
    await vscode.commands.executeCommand('pilotpatch.checkReady');
    await waitFor(() => api.controller.state.stage === 'edge', 'Edge waiting stage');
    await api.controller.handle({type: 'stop'});
    await waitFor(() => !api.controller.state.busy, 'readiness cancellation');
    assert.equal(api.controller.state.phase, 'stopped');
    assert.equal(api.controller.state.verified, false);
  }
  await api.controller.openReviewDiff('e'.repeat(32), {id: 0, path: 'src/sample.py'},
    {before: 'value = 1\n', after: 'value = 2\n'});
  const diff = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
  assert.ok(diff instanceof vscode.TabInputTextDiff, 'Review opens the native diff editor');
  assert.equal(diff.modified.scheme, 'pilotpatch-review');
  assert.equal((await vscode.workspace.openTextDocument(diff.original)).getText(), 'value = 1\n');
  assert.equal((await vscode.workspace.openTextDocument(diff.modified)).getText(), 'value = 2\n');
  const folder = api.controller.currentFolder();
  const source = await vscode.workspace.openTextDocument(vscode.Uri.joinPath(folder.uri, 'calculator.py'));
  const editor = await vscode.window.showTextDocument(source);
  editor.selection = new vscode.Selection(3, 0, 4, 0);
  await vscode.commands.executeCommand('pilotpatch.attachActive');
  await vscode.commands.executeCommand('pilotpatch.tests');
  assert.equal(api.controller.state.busy, false);
  assert.deepEqual(api.controller.attachments.get(folder.uri.toString()),
    [{path: 'calculator.py', start: 4, end: 4}]);
  const turnId = 'c'.repeat(32);
  api.controller.chats.set(folder.uri.toString(), [{id: turnId, locations: [{path: 'calculator.py', line: 5}]}]);
  await api.controller.handle({type: 'open-source', id: turnId, file: 0});
  assert.equal(vscode.window.activeTextEditor?.document.uri.toString(), source.uri.toString());
  assert.equal(vscode.window.activeTextEditor?.selection.start.line, 4);
  await captureTerminal(api.controller, folder);
  if (live) await runLiveReview(api.controller, folder);
  const report = {editor: vscode.env.appName, version: vscode.version,
    activated: true, commandRegistered: true, connectExitCode: 0, verifiedReviewDiff: true,
    readinessCancellation: !live,
    verifiedEditorSelection: true, verifiedSourceNavigation: true, verifiedTerminalCapture: true,
    liveTerminalAndReview: live,
    phase: api.controller.state.phase, workspace: api.controller.currentFolder().uri.fsPath};
  if (process.env.PILOTPATCH_EDITOR_REPORT) fs.writeFileSync(process.env.PILOTPATCH_EDITOR_REPORT, JSON.stringify(report, null, 2));
};
