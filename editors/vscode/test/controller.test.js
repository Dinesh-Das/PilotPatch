'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {Controller} = require('../src/controller');

function fixture(overrides = {}) {
  const listeners = {};
  const updates = [];
  const tasks = [];
  const chats = [];
  let terminated = 0;
  const listen = name => callback => {listeners[name] = callback; return {dispose() {}};};
  const folder = {name: 'Target project', uri: {scheme: 'file', fsPath: 'C:\\Target project', toString: () => 'file:///target'}};
  const api = {
    env: {remoteName: overrides.remote},
    workspace: {
      isTrusted: overrides.trusted !== false, workspaceFolders: overrides.noFolder ? [] : [folder],
      getConfiguration: () => ({inspect: () => ({globalValue: overrides.missingPython ? '' : process.execPath,
        workspaceValue: 'C:\\untrusted\\python.exe'})}),
      onDidChangeWorkspaceFolders: listen('folders'), onDidChangeConfiguration: listen('config'),
    },
    window: {},
    TaskRevealKind: {Always: 1}, TaskPanelKind: {Dedicated: 1},
    ProcessExecution: class {constructor(executable, args, options) {Object.assign(this, {executable, args, options});}},
    Task: class {constructor(definition, scope, name, source, execution) {Object.assign(this, {definition, scope, name, source, execution});}},
    tasks: {
      onDidStartTaskProcess: listen('start'), onDidEndTaskProcess: listen('end'), onDidEndTask: listen('close'),
      async executeTask(task) {
        const execution = {task, terminate() {terminated++;}};
        tasks.push(execution);
        listeners.start({execution, processId: 42});
        return execution;
      },
    },
  };
  const startChat = (invocation, request, message, close) => {
    const decisions = [];
    const chat = {invocation, request, message, close, decisions, stopped: false};
    chats.push(chat);
    return {decide: value => decisions.push(value), stop: () => {chat.stopped = true;}};
  };
  const controller = new Controller(api, state => updates.push(state), overrides.home || '', startChat,
    overrides.openReviewDiff);
  return {controller, api, updates, tasks, chats, listeners, terminated: () => terminated};
}
const chat = {type: 'chat', prompt: 'Explain the controls', mode: 'approve', dryRun: false};

test('ordinary editor task events cannot complete or interrupt an active chat', async () => {
  const f = fixture();
  await f.controller.handle(chat);
  const event = {execution: {task: {definition: {type: 'npm'}}}, exitCode: 0};
  for (const name of ['start', 'end', 'close']) f.listeners[name](event);
  assert.equal(f.controller.active.type, 'chat');
  assert.equal(f.controller.state.busy, true);
  assert.equal(f.controller.state.phase, 'preparing');
});

test('work-only comes from user settings and mismatched consent cannot be approved', async () => {
  const f = fixture();
  f.api.workspace.getConfiguration = () => ({
    inspect: name => ({globalValue: name === 'pythonPath' ? process.execPath : true, workspaceValue: false}),
  });
  await f.controller.handle(chat);
  const [first] = f.chats, id = 'c'.repeat(32);
  assert.ok(f.updates.at(-1).workOnly);
  assert.match(first.invocation.args.join(' '), /--copilot-surface work/);
  first.message({type: 'approval', id, source: true, surface: 'personal'});
  await f.controller.handle({type: 'decision', id, approved: true});
  assert.deepEqual(first.decisions, []);
  assert.match(f.updates.at(-1).error, /Work Copilot/);
  await f.controller.handle({type: 'decision', id, approved: false});
  assert.deepEqual(first.decisions, [{id, approved: false}]);
});

test('only checks offered for the current full draft can be selected', async () => {
  const f = fixture();
  await f.controller.handle(chat);
  const [first] = f.chats, id = 'd'.repeat(32);
  const files = [{id: 0, path: 'code.py', hunks: ['one', 'two']}, {id: 1, path: 'test.py'}];
  first.message({type: 'approval', id, files, checks: ['unit']});
  const request = {type: 'review-apply', id, files: [0, 1], checks: [0]};
  for (const invalid of [{files: [1]}, {hunks: {0: [1]}}, {checks: [1]}, {checks: [0, 0]}, {checks: ['test']}]) {
    await f.controller.handle({...request, ...invalid});
    assert.deepEqual(first.decisions, []);
  }
  await f.controller.handle(request);
  assert.deepEqual(first.decisions, [{id, selected: [0, 1], checks: [0]}]);
});

test('copy is limited to recorded reply text and preserves the current task outcome', async () => {
  const f = fixture(), id = 'b'.repeat(32);
  const writes = [];
  f.api.env.clipboard = {writeText: async value => writes.push(value)};
  f.api.window.setStatusBarMessage = () => {};
  f.controller.chats.set(f.controller.currentFolder().uri.toString(), [{id, reply: 'note\r\nline 1\r\nline 2'}]);
  f.controller.update('stopped', 'Check the interrupted write.');
  const request = {type: 'copy-reply', id, text: 'line 1\nline 2'};
  await f.controller.handle({...request, text: 'different'});
  await f.controller.handle({...request, id: 'f'.repeat(32)});
  await f.controller.handle(request);
  assert.deepEqual(writes, [request.text]);
  assert.equal(f.controller.state.message, 'Check the interrupted write.');
});

test('repair drafts use only current failed evidence and carry the destination to the next turn', async () => {
  const f = fixture();
  await f.controller.handle(chat);
  const [first] = f.chats, id = 'a'.repeat(32);
  first.message({type: 'session', id, surface: 'work'});
  for (let index = 0; index < 50; index++) first.message({type: 'progress', message: String(index)});
  first.message({type: 'reply', result: {
    copilot: {summary: 'Proposed change'}, files_changed: ['code.py'],
    checks: [{exit_code: 0}, {exit_code: 1, current: false},
      {exit_code: 1, current: true, name: 'unit', output: 'AssertionError', argv: ['private-args']}],
  }});
  first.close(0);
  assert.equal(f.updates.at(-1).chat[0].progress.length, 40);
  for (const check of [0, 1, 3]) {
    await f.controller.handle({type: 'attach-check', id, check});
    assert.equal(f.controller.terminalAttachments.size, 0);
  }
  await f.controller.handle({type: 'attach-check', id, check: 2});
  assert.equal(f.chats.length, 1);
  assert.equal(f.updates.at(-1).preset.action, 'repair');
  await f.controller.handle({...chat, prompt: 'Fix this failure.'});
  assert.equal(f.chats[1].request.conversation_surface, 'work');
  assert.equal(f.chats[1].request.terminal.output, 'AssertionError');
  assert.ok(!JSON.stringify(f.chats[1].request).includes('private-args'));
});

test('uses selected saved lines in the chat pipe and retains context until a session starts', async () => {
  const f = fixture();
  const root = f.controller.currentFolder().uri.fsPath;
  const document = {isDirty: false, uri: {scheme: 'file', fsPath: path.join(root, 'src', 'app.py')}};
  f.api.window.activeTextEditor = {document, selection: {isEmpty: false,
    start: {line: 4, character: 0}, end: {line: 7, character: 0}}};
  f.api.workspace.textDocuments = [document];
  await f.controller.handle({type: 'attach-active'});
  const context = [{path: 'src/app.py', start: 5, end: 7}];
  assert.deepEqual(f.updates.at(-1).attachments, context);
  document.isDirty = true;
  await f.controller.handle(chat);
  assert.equal(f.chats.length, 0);
  assert.match(f.updates.at(-1).message, /Save/);
  document.isDirty = false;
  await f.controller.handle(chat);
  assert.deepEqual(f.chats[0].request.attachments, context);
  assert.deepEqual(f.updates.at(-1).attachments, context);
  f.chats[0].message({type: 'session', id: 'a'.repeat(32)});
  assert.deepEqual(f.updates.at(-1).attachments, []);
  assert.deepEqual(f.updates.at(-1).chat[0].attachments, context);
});

test('opens only requested snapshots and applies a validated selection', async () => {
  const opened = [];
  const f = fixture({openReviewDiff: async (...args) => {opened.push(args);}});
  await f.controller.handle(chat);
  const first = f.chats[0], id = '1'.repeat(32);
  const a = {id: 0, path: 'app.py'}, b = {id: 1, group: 1, path: 'old.py'};
  const c = {id: 2, group: 1, path: 'new.py'};
  first.message({type: 'approval', id, message: 'Review', review: true, files: [a, b, c]});
  const snapshot = {type: 'review_document', id, file: 0, before: 'old', after: 'new'};
  first.message(snapshot);
  assert.deepEqual(opened, []);
  await f.controller.handle({type: 'review-open', id, file: 0});
  first.message(snapshot);
  assert.deepEqual(opened, [[id, a, snapshot]]);
  await f.controller.handle({type: 'decision', id, approved: true});
  await f.controller.handle({type: 'review-apply', id, files: [1]});
  assert.match(f.updates.at(-1).error, /linked rename/);
  const folder = f.controller.currentFolder().uri.fsPath;
  f.api.workspace.textDocuments = [{isDirty: true, uri: {scheme: 'file', fsPath: path.join(folder, a.path)}}];
  await f.controller.handle({type: 'review-apply', id, files: [0]});
  assert.match(f.updates.at(-1).error, /unsaved edits in app.py/);
  f.api.workspace.textDocuments = [];
  await f.controller.handle({type: 'review-apply', id, files: [0]});
  assert.deepEqual(first.decisions, [{id, open_file: 0}, {id, selected: [0]}]);
});

test('chat accepts only the current approval and includes the last answer in a follow-up', async () => {
  const f = fixture();
  await f.controller.handle(chat);
  const first = f.chats[0];
  assert.equal(first.request.prompt, chat.prompt);
  assert.equal(f.tasks.length, 0);
  assert.ok(!first.invocation.args.includes(chat.prompt));
  assert.ok(!first.invocation.args.includes('--share-code'));
  const id = 'a'.repeat(32);
  first.message({type: 'approval', id, message: 'Share project context?', source: true});
  assert.equal(f.updates.at(-1).approval.id, id);
  await f.controller.handle({type: 'decision', id: 'b'.repeat(32), approved: true});
  assert.deepEqual(first.decisions, []);
  await f.controller.handle({type: 'decision', id, approved: true});
  assert.deepEqual(first.decisions, [{id, approved: true}]);
  first.message({type: 'session', id});
  first.message({type: 'reply', result: {
    copilot: {summary: 'Space makes the bird jump.', remaining_issues: []}, files_changed: [], checks: [],
  }});
  first.close(0);
  assert.equal(f.updates.at(-1).chat[0].reply, 'Space makes the bird jump.');
  await f.controller.handle({...chat, prompt: 'Where is that handled?'});
  assert.deepEqual(f.chats[1].request.conversation, [
    {user: chat.prompt, assistant: 'Space makes the bird jump.', changed_files: []},
  ]);
  assert.match(f.updates.at(-1).message, /Preparing/);
});

test('starts a diagnostic with the selected project and shows its terminal', async () => {
  const f = fixture();
  await f.controller.handle({type: 'doctor'});
  const task = f.tasks[0].task;
  assert.equal(task.execution.executable, process.execPath);
  assert.equal(task.execution.options.cwd, 'C:\\Target project');
  assert.equal(task.execution.args.at(-1), 'doctor');
  assert.equal(task.presentationOptions.focus, true);
  assert.equal(f.updates.at(-1).phase, 'running');
  assert.ok(!task.execution.args.includes('--share-code'));
});

test('rejects untrusted, remote, missing-workspace and missing-backend launches', async () => {
  for (const override of [{trusted: false}, {remote: 'wsl'}, {noFolder: true}, {missingPython: true}]) {
    const f = fixture(override);
    await f.controller.handle(chat);
    assert.equal(f.tasks.length, 0);
    assert.equal(f.chats.length, 0);
    assert.equal(f.updates.at(-1).phase, 'error');
    assert.equal(f.updates.at(-1).busy, false);
  }
});

test('duplicate clicks do not launch another process or erase the workspace state', async () => {
  const f = fixture();
  await f.controller.handle(chat);
  await f.controller.handle(chat);
  assert.equal(f.chats.length, 1);
  assert.equal(f.updates.at(-1).workspace, 'Target project');
  assert.match(f.updates.at(-1).error, /already running/);
});

test('uses actual task exit events and does not label exit zero as tests passed', async () => {
  const f = fixture();
  await f.controller.handle({type: 'history'});
  f.listeners.end({execution: f.tasks[0], exitCode: 0});
  assert.equal(f.updates.at(-1).phase, 'finished');
  assert.equal(f.updates.at(-1).busy, false);
  assert.doesNotMatch(f.updates.at(-1).message, /tests passed/i);
  await f.controller.handle({type: 'login'});
  f.listeners.end({execution: f.tasks[1], exitCode: 2});
  assert.equal(f.updates.at(-1).phase, 'error');
  assert.match(f.updates.at(-1).message, /exit 2/);
});

test('stopping terminates only the owned task and waits for its end event', async () => {
  const f = fixture();
  await f.controller.handle({type: 'doctor'});
  await f.controller.handle({type: 'stop'});
  assert.equal(f.terminated(), 1);
  assert.equal(f.updates.at(-1).phase, 'stopping');
  f.listeners.end({execution: f.tasks[0], exitCode: undefined});
  assert.equal(f.updates.at(-1).phase, 'stopped');
  assert.equal(f.updates.at(-1).busy, false);
});

test('readiness uses no draft and only a verified probe can mark the reply tested', async () => {
  const f = fixture();
  await f.controller.handle({type: 'status'});
  const check = f.chats[0];
  assert.equal(check.request, undefined);
  assert.equal(f.tasks.length, 0);
  assert.deepEqual(check.invocation.args.slice(-2), ['--editor-events', 'status']);
  check.message({type: 'connection', stage: 'account', surface: 'work', message: 'Checking sign-in'});
  assert.equal(f.updates.at(-1).stage, 'account');
  check.message({type: 'checked', surface: 'work', verified: false});
  check.close(0);
  assert.equal(f.controller.state.ready, true);
  assert.equal(f.controller.state.verified, false);
  await f.controller.handle({type: 'probe'});
  f.chats[1].close(0);
  assert.equal(f.controller.state.phase, 'error');
  assert.equal(f.controller.state.verified, false);
  await f.controller.handle({type: 'probe'});
  await f.controller.handle({type: 'stop'});
  assert.ok(f.chats[2].stopped);
  f.chats[2].message({type: 'checked', surface: 'work', verified: true});
  f.chats[2].close(0);
  assert.equal(f.controller.state.phase, 'stopped');
  assert.equal(f.controller.state.verified, false);
});

test('connection failure before the first submit keeps attachments and clears stale verification', async () => {
  const f = fixture();
  f.controller.markReady('work', true);
  const key = f.controller.currentFolder().uri.toString();
  f.controller.attachments.set(key, [{path: 'app.py'}]);
  await f.controller.handle(chat);
  f.chats[0].message({type: 'connection', stage: 'edge', surface: 'work', message: 'Waiting'});
  f.chats[0].message({type: 'error', message: 'Select a work tab.'});
  f.chats[0].close(1);
  const state = f.updates.at(-1);
  assert.equal(state.message, 'Select a work tab.');
  assert.equal(state.verified, false);
  assert.deepEqual(state.attachments, [{path: 'app.py'}]);
  assert.deepEqual(state.chat, []);
  assert.equal(f.chats.length, 1);
});

test('stopping chat preserves recorded changes and the interrupted file', async () => {
  const f = fixture();
  await f.controller.handle(chat);
  const turn = f.chats[0];
  turn.message({type: 'session', id: 'a'.repeat(32)});
  await f.controller.handle({type: 'stop'});
  assert.equal(turn.stopped, true);
  turn.message({type: 'stopped', files_changed: ['answer.py'], uncertain_file: 'details.txt'});
  turn.close(130);
  const state = f.updates.at(-1);
  assert.equal(state.phase, 'stopped');
  assert.deepEqual(state.chat[0].files, ['answer.py']);
  assert.equal(state.chat[0].uncertainFile, 'details.txt');
});

test('uses the registered backend and copies only paths for successful setup', async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'pilotpatch-editor-'));
  t.after(() => fs.rm(home, {recursive: true, force: true}));
  await fs.writeFile(path.join(home, 'editor-backend.json'), JSON.stringify({python: process.execPath}));
  const f = fixture({missingPython: true, home});
  let clipboard;
  f.api.env.clipboard = {async writeText(value) {clipboard = value;}};
  await f.controller.handle({type: 'copy-pairing'});
  assert.equal(clipboard, undefined);
  await f.controller.handle({type: 'connect'});
  f.listeners.end({execution: f.tasks[0], exitCode: 0});
  assert.equal(f.updates.at(-1).prepared, true);
  assert.equal(f.updates.at(-1).verified, false);
  await f.controller.handle({type: 'copy-pairing'});
  assert.equal(clipboard, path.join(home, 'edge-pairing.json'));
  await f.controller.handle({type: 'probe'});
  assert.equal(f.updates.at(-1).operation, 'probe');
  f.chats[0].message({type: 'checked', surface: 'work', verified: true});
  f.chats[0].close(0);
  assert.equal(f.updates.at(-1).verified, true);
  assert.equal(f.updates.at(-1).busy, false);
});

test('offers the setup backend when a manual Python setting points elsewhere', async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'pilotpatch-editor-'));
  t.after(() => fs.rm(home, {recursive: true, force: true}));
  await fs.writeFile(path.join(home, 'editor-backend.json'), JSON.stringify({python: process.execPath}));
  const f = fixture({home});
  let manual = path.join(home, 'old', 'python.exe');
  f.api.ConfigurationTarget = {Global: 1};
  f.api.workspace.getConfiguration = () => ({
    inspect: () => ({globalValue: manual, workspaceValue: 'untrusted.exe'}),
    async update(key, value, target) {
      assert.deepEqual([key, value, target], ['pythonPath', undefined, f.api.ConfigurationTarget.Global]);
      manual = value;
    },
  });
  await f.controller.handle({type: 'ready'});
  assert.equal(f.updates.at(-1).backendOverride, true);
  await f.controller.handle({type: 'use-setup-python'});
  assert.equal(f.updates.at(-1).backendOverride, false);
  await f.controller.handle({type: 'probe'});
  assert.equal(f.chats[0].invocation.executable, process.execPath);
});
