'use strict';
const vscode = require('vscode');
const {Controller} = require('./controller');
const {renderPanel} = require('./panel');
const {createReviewDiffs} = require('./review-diff');
const {trackTerminals} = require('./terminal-context');

function activate(context) {
  let view;
  const diffs = createReviewDiffs(vscode);
  const terminals = trackTerminals(vscode);
  const controller = new Controller(vscode, state => view?.webview.postMessage({type: 'state', ...state}),
    undefined, undefined, diffs.show, terminals);
  context.subscriptions.push(controller, diffs, terminals);
  context.subscriptions.push(vscode.window.registerWebviewViewProvider('pilotpatch.promptView', {
    resolveWebviewView(resolved) {
      view = resolved;
      view.webview.options = {enableScripts: true,
        localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'media')]};
      view.webview.html = renderPanel(view.webview, context.extensionUri, vscode.Uri);
      context.subscriptions.push(view.webview.onDidReceiveMessage(message => controller.handle(message)));
      context.subscriptions.push(view.onDidChangeVisibility(() => controller.publish()));
    },
  }));
  for (const [command, type] of Object.entries({
    'pilotpatch.configure': 'configure', 'pilotpatch.login': 'login', 'pilotpatch.connect': 'edge-setup',
    'pilotpatch.probe': 'probe', 'pilotpatch.checkReady': 'status', 'pilotpatch.doctor': 'doctor',
  })) context.subscriptions.push(vscode.commands.registerCommand(command, async () => {
    if (type === 'status' || type === 'probe') await vscode.commands.executeCommand('pilotpatch.open');
    await controller.handle({type});
  }));
  context.subscriptions.push(vscode.commands.registerCommand('pilotpatch.open', async () => {
    await vscode.commands.executeCommand('workbench.view.extension.pilotpatch');
    controller.publish();
  }));
  for (const action of ['attachActive', 'explain', 'fix', 'tests', 'refactor']) {
    context.subscriptions.push(vscode.commands.registerCommand(`pilotpatch.${action}`, async () => {
      if (await controller.handle({type: 'attach-active'})) {
        controller.suggest(action);
        await vscode.commands.executeCommand('workbench.view.extension.pilotpatch');
      } else {
        const error = controller.state.error || (controller.state.phase === 'error' && controller.state.message);
        if (error) void vscode.window.showWarningMessage(error);
      }
    }));
  }
  context.subscriptions.push(vscode.commands.registerCommand('pilotpatch.attachTerminal', async () => {
    await vscode.commands.executeCommand('workbench.view.extension.pilotpatch');
    await controller.handle({type: 'attach-terminal'});
  }));
  return {controller};
}

module.exports = {activate};
