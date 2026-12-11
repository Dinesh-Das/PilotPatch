'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const {trackTerminals} = require('../src/terminal-context');

test('captures only completed local commands in the chosen project and bounds the output', async () => {
  const events = {};
  const listener = name => callback => {events[name] = callback; return {dispose() {}};};
  const fsPath = path.resolve('project');
  const uri = {scheme: 'file', fsPath, toString: () => 'project-key'};
  const context = trackTerminals({env: {}, workspace: {isTrusted: true,
    getWorkspaceFolder: cwd => cwd.fsPath === fsPath ? {uri} : undefined}, window: {
    onDidStartTerminalShellExecution: listener('start'), onDidEndTerminalShellExecution: listener('end'),
    onDidCloseTerminal: listener('close'),
  }});
  const terminal = {name: 'PowerShell'};
  const execution = {cwd: uri, commandLine: {value: 'pytest'}, async *read() {
    yield 'failed\n';
    yield 'x'.repeat(9000);
  }};
  events.start({terminal, execution});
  await assert.rejects(context.pick('project-key'), /Run a command/);
  events.end({terminal, execution, exitCode: 1});
  await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(context.pick('other-project'), /Run a command/);
  const data = await context.pick('project-key');
  assert.equal(data.output.length, 8000);
  assert.equal(data.exit_code, 1);
  assert.equal(data.clipped, true);
  events.close(terminal);
  await assert.rejects(context.pick('project-key'), /Run a command/);
  context.dispose();
});
