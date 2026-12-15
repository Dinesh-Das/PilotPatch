'use strict';
const fs = require('node:fs/promises');
const {existsSync, readFileSync} = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const {execFile} = require('node:child_process');
const {promisify} = require('node:util');
const {parseRequest, buildInvocation} = require('./request');
const {startChat} = require('./chat');
const execute = promisify(execFile);
const normalized = value => process.platform === 'win32' ? path.normalize(value).toLowerCase() : path.normalize(value);

function relativeFile(root, filename) {
  const relative = path.relative(root, filename);
  if (!relative || path.isAbsolute(relative) || relative === '..' || relative.startsWith(`..${path.sep}`)) {
    throw new Error('Choose a file inside the selected project.');
  }
  return relative.split(path.sep).join('/');
}

class Controller {
  constructor(vscode, notify, home = path.join(process.env.LOCALAPPDATA ||
    path.join(os.homedir(), '.local', 'share'), 'PilotPatch'), launchChat = startChat,
    openReviewDiff, terminals) {
    this.vscode = vscode;
    this.notify = notify;
    this.home = home;
    this.setupFiles = existsSync(path.join(home, 'edge-pairing.json')) &&
      existsSync(path.join(home, 'edge-extension', 'manifest.json'));
    this.folder = undefined;
    this.active = undefined;
    this.chats = new Map();
    this.attachments = new Map();
    this.terminalAttachments = new Map();
    this.terminals = terminals;
    this.launchChat = launchChat;
    this.openReviewDiff = openReviewDiff;
    this.state = {phase: 'idle', message: '', busy: false, prepared: false, verified: false, activity: []};
    this.disposables = [
      vscode.tasks.onDidStartTaskProcess(event => this.started(event)),
      vscode.tasks.onDidEndTaskProcess(event => this.ended(event)),
      vscode.tasks.onDidEndTask(event => this.closed(event)),
      vscode.workspace.onDidChangeWorkspaceFolders(() => {
        if (this.active?.transport && this.active.key !== this.currentFolder()?.uri.toString()) {
          this.stopPipe();
        }
        this.publish();
      }),
      vscode.workspace.onDidChangeConfiguration(event => {
        if (event.affectsConfiguration('pilotpatch')) {
          this.state.prepared = false;
          this.resetConnection();
          if (this.active?.transport && this.active.type !== 'chat') this.stopPipe();
          this.publish();
        }
      }),
    ];
  }

  configuredPython() {
    // Workspace settings are untrusted and must never select an executable.
    const value = this.vscode.workspace.getConfiguration('pilotpatch').inspect('pythonPath')?.globalValue;
    return typeof value === 'string' ? value : '';
  }

  registeredPython() {
    try {
      const registration = path.join(this.home, 'editor-backend.json');
      const python = JSON.parse(readFileSync(registration, 'utf8')).python;
      return typeof python === 'string' && path.isAbsolute(python) ? python : '';
    } catch { return ''; }
  }

  python() { return this.configuredPython() || this.registeredPython(); }

  workOnly() {
    return this.vscode.workspace.getConfiguration('pilotpatch').inspect('requireWorkSurface')?.globalValue === true;
  }

  resetConnection() {
    this.state.verified = false;
    this.state.ready = false;
    this.state.checkedAt = this.state.destination = this.state.stage = undefined;
  }

  currentFolder() {
    const folders = this.vscode.workspace.workspaceFolders || [];
    return folders.find(folder => folder.uri.toString() === this.folder) || folders[0];
  }

  publish() {
    const folder = this.currentFolder();
    const key = folder?.uri.toString();
    const configured = this.configuredPython();
    const registered = this.registeredPython();
    this.notify({...this.state, workspace: folder?.name || '', project: folder?.uri.fsPath || '',
      operation: this.active?.type, setupFiles: this.setupFiles,
      workOnly: this.workOnly(), preset: this.preset?.key === key ? this.preset : undefined,
      progress: this.active?.key === key ? this.active?.progress : undefined,
      chat: this.chats.get(key) || [], approval: this.active?.key === key ? this.active?.approval : undefined,
      attachments: this.attachments.get(key) || [],
      terminal: this.terminalAttachments.get(key)?.name,
      multiRoot: (this.vscode.workspace.workspaceFolders || []).length > 1,
      configured: Boolean(configured || registered), trusted: this.vscode.workspace.isTrusted,
      backendOverride: Boolean(configured && registered && path.relative(configured, registered)),
      remote: Boolean(this.vscode.env.remoteName)});
  }

  update(phase, message, busy = this.state.busy) {
    this.state = {...this.state, phase, message, busy, error: undefined};
    this.publish();
  }

  async configure() {
    if (!this.vscode.workspace.isTrusted || this.vscode.env.remoteName) {
      throw new Error('Open a trusted local editor window to select Python.');
    }
    const files = await this.vscode.window.showOpenDialog({
      title: 'Select Python from the PilotPatch virtual environment',
      openLabel: 'Use this Python', canSelectMany: false, canSelectFolders: false,
      filters: process.platform === 'win32' ? {'Python executable': ['exe']} : undefined,
    });
    if (files?.[0]) {
      if (files[0].scheme !== 'file') throw new Error('Select a local Python executable.');
      try {
        const {stdout} = await execute(files[0].fsPath, ['-I', '-m', 'pilotpatch', '--version'],
          {cwd: os.tmpdir(), timeout: 8000, maxBuffer: 8192, windowsHide: true});
        if (!stdout.startsWith('PilotPatch ')) throw new Error();
      } catch {
        throw new Error('PilotPatch could not start with that Python. Run Windows setup or select its .venv Python.');
      }
      await this.vscode.workspace.getConfiguration('pilotpatch').update('pythonPath', files[0].fsPath,
        this.vscode.ConfigurationTarget.Global);
      this.publish();
    }
  }

  async useSetupPython() {
    if (!this.vscode.workspace.isTrusted || this.vscode.env.remoteName) {
      throw new Error('Open a trusted local editor window to select Python.');
    }
    this.update('preparing', 'Switching to the Python registered by Windows setup…', true);
    try {
      const registered = this.registeredPython();
      const file = registered && await fs.stat(registered).catch(() => undefined);
      if (!file || !file.isFile()) throw new Error('Run Windows setup to register a working backend.');
      await this.vscode.workspace.getConfiguration('pilotpatch').update(
        'pythonPath', undefined, this.vscode.ConfigurationTarget.Global);
      this.state.prepared = false;
      this.resetConnection();
      this.update('finished', 'Using the Python registered by Windows setup.', false);
    } catch (error) {
      this.update('error', error.message, false);
    }
  }

  async chooseWorkspace() {
    const folders = this.vscode.workspace.workspaceFolders || [];
    if (!folders.length) throw new Error('Open a local project folder in the editor first.');
    if (folders.length === 1) return folders[0];
    const selected = await this.vscode.window.showQuickPick(folders.map(folder => ({
      label: folder.name, description: folder.uri.fsPath, folder,
    })), {title: 'Choose the project PilotPatch should work on'});
    if (selected) this.folder = selected.folder.uri.toString();
    this.publish();
    return selected?.folder;
  }

  requireLocalFolder() {
    const folder = this.currentFolder();
    if (!this.vscode.workspace.isTrusted || this.vscode.env.remoteName || folder?.uri.scheme !== 'file') {
      throw new Error('Open a trusted local project first.');
    }
    return folder;
  }

  dirtyFiles() {
    return new Set((this.vscode.workspace.textDocuments || [])
      .filter(document => document.isDirty && document.uri.scheme === 'file')
      .map(document => normalized(document.uri.fsPath)));
  }

  async attach(type, file) {
    if (this.state.busy) throw new Error('Wait for the current message before changing attachments.');
    const folder = this.requireLocalFolder();
    const key = folder.uri.toString();
    const previous = this.attachments.get(key) || [];
    if (type === 'detach') {
      this.attachments.set(key, previous.filter((_, index) => index !== file));
    } else {
      const {window} = this.vscode;
      const editor = type === 'attach-active' ? window.activeTextEditor : undefined;
      if (type === 'attach-active' && !editor) throw new Error('Open a saved source file in the editor first.');
      const uris = editor ? [editor.document.uri] : await window.showOpenDialog({
        title: 'Attach files from the selected project', openLabel: 'Attach', canSelectMany: true,
        canSelectFolders: false, defaultUri: folder.uri,
      });
      if (!uris?.length) return false;
      if (this.state.busy || this.currentFolder()?.uri.toString() !== key) {
        throw new Error('The composer changed. Select files again in the intended project.');
      }
      const selection = editor?.selection;
      const range = selection && !selection.isEmpty ? {
        start: selection.start.line + 1,
        end: selection.end.line + Number(selection.end.character > 0),
      } : {};
      if (range.end > 100000 || range.end - range.start >= 200) {
        throw new Error('Select up to 200 lines within the first 100,000 lines, or attach the file.');
      }
      const dirty = this.dirtyFiles();
      const next = [...(this.attachments.get(key) || [])];
      for (const uri of uris) {
        if (uri.scheme !== 'file') throw new Error('Attach a saved local file.');
        const name = relativeFile(folder.uri.fsPath, uri.fsPath);
        if (name.length > 512) throw new Error('The attachment path is too long.');
        if (editor?.document.isDirty || dirty.has(normalized(uri.fsPath))) {
          throw new Error(`Save ${name} before attaching it.`);
        }
        if (!next.some(item => item.path === name && item.start === range.start && item.end === range.end)) {
          next.push({path: name, ...range});
        }
      }
      if (next.length > 5) throw new Error('Attach up to five files or selections per message.');
      this.attachments.set(key, next);
    }
    this.state.error = undefined;
    if (this.state.phase === 'error') this.update('idle', '', false);
    else this.publish();
    return true;
  }

  async attachTerminal(type) {
    if (this.state.busy) throw new Error('Wait for the current message before changing attachments.');
    const key = this.requireLocalFolder().uri.toString();
    if (type === 'detach-terminal') this.terminalAttachments.delete(key);
    else {
      const terminal = await this.terminals?.pick(key);
      if (!terminal) return;
      if (this.state.busy || this.currentFolder()?.uri.toString() !== key) return;
      this.terminalAttachments.set(key, terminal);
    }
    if (this.state.phase === 'error') this.update('idle', '', false);
    else this.publish();
  }

  suggest(action) {
    this.preset = {id: crypto.randomBytes(16).toString('hex'), key: this.requireLocalFolder().uri.toString(), action};
    this.publish();
  }

  attachCheck({id, check}) {
    const key = this.requireLocalFolder().uri.toString();
    if (this.state.busy || this.terminalAttachments.has(key)) {
      throw new Error('Finish the current task and remove any attached terminal output first.');
    }
    const turn = this.chats.get(key)?.at(-1);
    const result = turn?.id === id && turn.checks?.[check];
    if (!result || result.current === false || !(result.timed_out || Number.isInteger(result.exit_code) && result.exit_code !== 0)) {
      throw new Error('Choose a failed check from the latest turn.');
    }
    // Reuse the terminal evidence preview and redaction path. Keep argv local.
    this.terminalAttachments.set(key, {
      name: 'Failed check', cwd: result.cwd || '.', exit_code: result.exit_code ?? null,
      command: (result.timed_out ? 'Timed out · ' : '') + (result.name || 'Previous project command'),
      output: result.output || '', clipped: Boolean(result.truncated),
    });
    this.suggest('repair');
  }

  async openSource({id, file}) {
    const folder = this.requireLocalFolder();
    const turn = this.chats.get(folder.uri.toString())?.find(item => item.id === id);
    const source = turn?.locations?.[file];
    if (!source) return;
    const name = source.path;
    if (typeof name !== 'string' || name.split('/').some(part =>
      !part || part === '.' || part === '..' || /[\\:\x00-\x1f]/.test(part))) return;
    const root = await fs.realpath(folder.uri.fsPath);
    const requested = path.join(root, name);
    const actual = await fs.realpath(requested).catch(() => undefined);
    if (!actual || normalized(actual) !== normalized(requested) || !(await fs.stat(actual)).isFile()) {
      throw new Error(`The saved file ${name} is unavailable.`);
    }
    const {workspace, window, Uri, Range} = this.vscode;
    const key = folder.uri.toString();
    if (this.currentFolder()?.uri.toString() !== key) return;
    const document = await workspace.openTextDocument(Uri.file(path.join(folder.uri.fsPath, name)));
    if (!this.vscode.workspace.isTrusted || this.currentFolder()?.uri.toString() !== key) return;
    const line = Math.max(0, Math.min(document.lineCount - 1, (source.line || 1) - 1));
    await window.showTextDocument(document, {preview: true, selection: new Range(line, 0, line, 0)});
  }

  async handle(input) {
    try {
      const request = parseRequest(input);
      if (request.type === 'ready') return this.publish();
      if (request.type === 'work-settings') {
        return await this.vscode.commands.executeCommand('workbench.action.openSettings', 'pilotpatch.requireWorkSurface');
      }
      if (request.type === 'preset-used') {
        if (this.preset?.id === request.id) this.preset = undefined;
        return;
      }
      if (request.type === 'attach-check') return this.attachCheck(request);
      if (request.type === 'copy-reply') {
        const key = this.requireLocalFolder().uri.toString();
        const turn = this.chats.get(key)?.find(item => item.id === request.id);
        if (request.text && turn?.reply?.replace(/\r\n/g, '\n').includes(request.text)) {
          await this.vscode.env.clipboard.writeText(request.text);
          this.vscode.window.setStatusBarMessage('PilotPatch · Copied to clipboard', 1800);
        }
        return;
      }
      if (request.type === 'decision') return this.decide(request);
      if (request.type === 'review-open' || request.type === 'review-apply') return this.review(request);
      if (request.type === 'open-source') return await this.openSource(request);
      if (['attach-active', 'attach-files', 'detach'].includes(request.type)) {
        return await this.attach(request.type, request.file);
      }
      if (['attach-terminal', 'detach-terminal'].includes(request.type)) return await this.attachTerminal(request.type);
      if (request.type === 'clear-chat') {
        if (this.state.busy) throw new Error('Stop the current operation before clearing the conversation.');
        const key = this.currentFolder()?.uri.toString();
        this.chats.delete(key);
        this.terminalAttachments.delete(key);
        this.attachments.delete(key);
        this.preset = undefined;
        return this.update('idle', 'Conversation cleared in VS Code. For a fresh Copilot chat, start one in Edge.');
      }
      if (this.state.busy && ['configure', 'use-setup-python', 'workspace', 'open-folder'].includes(request.type)) {
        throw new Error('Wait for the current task before changing its workspace or backend.');
      }
      if (request.type === 'open-folder') return await this.vscode.commands.executeCommand('vscode.openFolder');
      if (request.type === 'configure') return await this.configure();
      if (request.type === 'use-setup-python') return await this.useSetupPython();
      if (request.type === 'workspace') return await this.chooseWorkspace();
      if (request.type === 'copy-extension' || request.type === 'copy-pairing') {
        if (this.state.busy && !['status', 'probe'].includes(this.active?.type)) {
          throw new Error('Wait for the current task before changing Edge setup.');
        }
        if (!this.state.prepared && !this.setupFiles) throw new Error('Set up Copilot first.');
        const name = request.type === 'copy-extension' ? 'edge-extension' : 'edge-pairing.json';
        await this.vscode.env.clipboard.writeText(path.join(this.home, name));
        this.update(this.state.busy ? 'running' : 'finished', request.type === 'copy-extension' ?
          'Folder path copied. Paste it in Edge’s Load unpacked picker.' :
          'Pairing file path copied. Paste it into the PilotPatch popup’s file picker.');
        return;
      }
      if (request.type === 'stop') {
        if (this.active?.transport) return this.stopPipe();
        if (this.active?.execution) {
          this.active.stopping = true;
          this.update('stopping', 'Stopping. Review the terminal and saved session before resuming.');
          this.active.execution.terminate();
        }
        return;
      }
      await this.launch(request);
    } catch (error) {
      if (this.state.busy) {
        this.state = {...this.state, error: error.message};
        this.publish();
      } else this.update('error', error.message, false);
    }
  }

  async launch(request) {
    if (this.state.busy) throw new Error('A PilotPatch task is already running in this window.');
    const api = this.vscode;
    if (!api.workspace.isTrusted) throw new Error('Trust this workspace before running local tools.');
    if (api.env.remoteName) throw new Error('Use a local editor window. Remote/WSL hosts are not supported by this Windows Edge backend.');
    const starting = {
      connect: 'Preparing your Edge extension files…',
      'edge-setup': 'Preparing the extension folder and opening Edge setup…',
      status: 'Checking Edge without sending a message…',
      probe: 'Starting the Copilot reply test…',
      doctor: 'Checking this laptop, project and Edge connection…',
      chat: 'Preparing your message…',
    };
    this.update('preparing', starting[request.type] || 'Preparing the local task…', true);
    try {
      const folder = this.currentFolder();
      if (!folder || folder.uri.scheme !== 'file') throw new Error('Open a local project folder first.');
      const python = this.python();
      if (!python) throw new Error('Select the Python executable from your PilotPatch installation.');
      const invocation = buildInvocation(python, folder.uri.fsPath, request, this.workOnly());
      if (!(await fs.stat(python)).isFile()) {
        throw new Error('Backend Python is not a file. Rerun Windows setup or select installed Python.');
      }
      if (['chat', 'status', 'probe'].includes(request.type)) {
        if (this.currentFolder()?.uri.toString() !== folder.uri.toString()) {
          throw new Error('The selected project changed. Send again from the intended project.');
        }
        if (request.type === 'chat') this.beginChat(invocation, request, folder);
        else this.beginCheck(invocation, request.type, folder);
        return;
      }
      const id = crypto.randomUUID();
      const label = request.type === 'edge-setup' ? 'Edge setup' : request.type[0].toUpperCase() + request.type.slice(1);
      const execution = new api.ProcessExecution(invocation.executable, invocation.args,
        {cwd: invocation.cwd, env: {PYTHONUTF8: '1'}});
      const task = new api.Task({type: 'pilotpatch', runId: id}, folder,
        `${label} · ${folder.name}`, 'PilotPatch', execution, []);
      task.presentationOptions = {reveal: api.TaskRevealKind.Always, focus: true,
        panel: api.TaskPanelKind.Dedicated, clear: false, showReuseMessage: false};
      this.active = {id, execution: undefined, stopping: false, label, type: request.type,
        project: folder.name, starting: starting[request.type]};
      const running = await api.tasks.executeTask(task);
      if (this.active?.id === id) this.active.execution = running;
    } catch (error) {
      this.active = undefined;
      this.update('error', error.code === 'ENOENT' ?
        'Backend Python was not found. Rerun Windows setup or select installed Python.' : error.message, false);
    }
  }

  beginCheck(invocation, type, folder) {
    this.resetConnection();
    const active = {type, key: folder.uri.toString()};
    this.active = active;
    active.transport = this.launchChat(invocation, undefined, message => {
      if (this.active !== active || active.stopping) return;
      if (message.type === 'connection') this.connectionProgress(message);
      if (message.type === 'checked' || message.type === 'error') active.outcome = message;
    }, code => {
      if (this.active !== active) return;
      this.active = undefined;
      this.state.stage = undefined;
      const result = active.outcome;
      if (active.stopping) {
        this.update('stopped', type === 'probe' ? 'Test stopped. Check Edge before repeating the test.' :
          'Readiness check stopped. Your draft is saved.', false);
      } else if (code === 0 && result?.type === 'checked' && result.verified === (type === 'probe') &&
          ['work', 'personal'].includes(result.surface) && (!this.workOnly() || result.surface === 'work')) {
        this.markReady(result.surface, result.verified);
        this.update('finished', result.verified ? 'Copilot replied. You can start coding.' :
          'Chat controls ready. No message was sent.', false);
      } else {
        this.update('error', result?.type === 'error' ? result.message :
          'Connection check did not finish. Check your backend version and configuration.', false);
      }
    });
    this.update('running', this.state.message);
  }

  connectionProgress(message) {
    this.state.stage = message.stage;
    this.state.destination = message.surface;
    this.update('running', message.message);
  }

  markReady(surface, verified) {
    this.state.destination = surface;
    this.state.ready = true;
    this.state.verified = verified;
    this.state.checkedAt = Date.now();
  }

  beginChat(invocation, request, folder) {
    const key = folder.uri.toString();
    const chat = this.chats.get(key) || [];
    const conversation = chat.filter(turn => turn.reply).slice(-8).map(turn => ({
      user: turn.user, assistant: turn.reply, changed_files: turn.files,
    }));
    // The protocol's first line is at most one MiB, including JSON escapes.
    const payload = {prompt: request.prompt, conversation, review_ui: true};
    if (chat.at(-1)?.surface) payload.conversation_surface = chat.at(-1).surface;
    if (request.mode === 'plan') payload.plan = true;
    const attachments = this.attachments.get(key) || [];
    const dirty = this.dirtyFiles();
    const unsaved = attachments.find(item => dirty.has(normalized(path.join(folder.uri.fsPath, item.path))));
    if (unsaved) throw new Error(`Save ${unsaved.path} before sending its attachment.`);
    if (attachments.length) payload.attachments = attachments;
    const terminal = this.terminalAttachments.get(key);
    if (terminal) payload.terminal = terminal;
    while (conversation.length && Buffer.byteLength(JSON.stringify(payload)) > 1000000) conversation.shift();
    const active = {type: 'chat', key, chat, user: request.prompt, attachments, terminal: terminal?.name,
      plan: payload.plan, openDiffs: new Set(), progress: []};
    this.active = active;
    active.transport = this.launchChat(invocation, payload,
      message => this.chatMessage(active, message),
      code => this.chatClosed(active, code));
    this.publish();
  }

  currentApproval(id) {
    const active = this.active;
    if (!active?.approval || active.approval.id !== id || active.stopping ||
        active.key !== this.currentFolder()?.uri.toString() || !this.vscode.workspace.isTrusted) return;
    return active;
  }

  decide({id, approved}) {
    const active = this.currentApproval(id);
    if (!active || (approved && active.approval.files)) return;
    if (approved && active.approval.source && this.workOnly() && active.approval.surface !== 'work') {
      throw new Error('Work Copilot is required. Decline and retry with the matching backend and work tab.');
    }
    active.approval = undefined;
    active.transport.decide({id, approved});
    this.update('running', approved ? 'Approved. Continuing…' : 'Declined. Waiting for Copilot…');
  }

  review(request) {
    const active = this.currentApproval(request.id);
    const entries = active?.approval.files;
    if (!entries) return;
    if (request.type === 'review-open') {
      if (!entries.some(file => file.id === request.file) || active.openDiffs.has(request.file)) return;
      active.openDiffs.add(request.file);
      active.transport.decide({id: request.id, open_file: request.file});
      return;
    }
    const selected = new Set(request.files);
    const files = entries.filter(file => selected.has(file.id));
    if (request.checks && (files.length !== entries.length || request.hunks ||
        request.checks.some(index => !active.approval.checks?.[index]))) {
      throw new Error('Choose configured checks only when applying the full draft.');
    }
    if (files.length !== selected.size || entries.some(file => file.group != null &&
        selected.has(file.id) !== selected.has(file.group))) {
      throw new Error('Keep linked rename files together and select from this review.');
    }
    if (Object.entries(request.hunks || {}).some(([id, items]) => {
      const file = files.find(entry => String(entry.id) === id);
      return !file?.hunks || file.group != null || items.length >= file.hunks.length ||
        items.some(item => item >= file.hunks.length);
    })) throw new Error('Select changes from the current review.');
    const folder = this.currentFolder().uri.fsPath;
    const dirty = this.dirtyFiles();
    const unsaved = files.find(file => dirty.has(normalized(path.join(folder, file.path))));
    if (unsaved) throw new Error(`Save or discard unsaved edits in ${unsaved.path} before applying.`);
    active.approval = undefined;
    active.transport.decide({id: request.id, selected: request.files,
      ...(request.checks ? {checks: request.checks} : {}),
      ...(request.hunks ? {hunks: request.hunks} : {})});
    this.update('running', 'Applying the selected changes…');
  }

  stopPipe() {
    const active = this.active;
    if (!active?.transport || active.stopping) return;
    active.stopping = true;
    active.approval = undefined;
    active.transport.stop();
    this.update('stopping', active.type === 'chat' ? 'Stopping the current message…' : 'Stopping the connection check…');
  }

  chatMessage(active, message) {
    if (this.active !== active || (active.stopping && !['error', 'stopped'].includes(message.type))) return;
    if (message.type === 'connection') {
      this.connectionProgress(message);
    } else if (message.type === 'approval' && typeof message.id === 'string') {
      active.approval = message.source ? {...message, prompt: active.user} : message;
      active.openDiffs.clear();
      this.update('running', message.source ? 'Approve source sharing to send.' :
        message.review ? 'The draft is ready to review.' : 'Review Copilot’s request below.');
    } else if (message.type === 'review_document' && this.currentApproval(message.id) &&
               active.openDiffs.delete(message.file)) {
      const file = active.approval.files?.find(item => item.id === message.file);
      if (file && typeof message.before === 'string' && typeof message.after === 'string' && this.openReviewDiff) {
        void this.openReviewDiff(message.id, file, message).catch(() => {
          if (this.currentApproval(message.id)) {
            this.state = {...this.state, error: 'Could not open the VS Code diff. You can still review the inline changes.'};
            this.publish();
          }
        });
      }
    } else if (message.type === 'review_error' && this.currentApproval(message.id)) {
      active.openDiffs.clear();
      this.state = {...this.state, error: message.message};
      this.publish();
    } else if (message.type === 'session' && !active.turn) {
      this.state.stage = undefined;
      active.turn = {id: message.id, surface: message.surface, user: active.user, attachments: active.attachments,
        terminal: active.terminal, plan: active.plan, previews: []};
      this.attachments.delete(active.key);
      this.terminalAttachments.delete(active.key);
      active.chat.push(active.turn);
      if (active.chat.length > 24) active.chat.shift();
      this.chats.set(active.key, active.chat);
      this.publish();
    } else if (message.type === 'progress') {
      if (active.progress.at(-1) !== message.message) {
        active.progress.push(message.message);
        if (active.progress.length > 40) active.progress.shift();
      }
      this.update('running', message.message);
    } else if (message.type === 'preview' && active.turn) {
      const previews = active.turn.previews;
      if (previews.length < 4) {
        previews.push(message.diff.length > 40000 ? `${message.diff.slice(0, 40000)}\n[Preview truncated]` : message.diff);
        this.publish();
      }
    } else if (['reply', 'declined', 'error', 'stopped'].includes(message.type)) {
      active.outcome = message;
    }
  }

  chatClosed(active, code) {
    if (this.active !== active) return;
    const outcome = active.outcome;
    if (active.turn) active.turn.progress = active.progress;
    this.active = undefined;
    if (code === 0 && active.turn && outcome?.type === 'reply') {
      const result = outcome.result;
      Object.assign(active.turn, {reply: result.copilot.summary, notes: result.copilot.remaining_issues,
        files: result.files_changed, checks: result.checks, dryRun: result.dry_run,
        skippedChecks: result.skipped_checks, checkErrors: result.check_errors,
        proposed: result.proposed_files, reviewStatus: result.review_status, reasoningMode: result.reasoning_mode,
        audit: result.audit, reviewFiles: result.review_files, partialFiles: result.partial_files});
      active.turn.locations = [...(result.files_changed || []).map(path => ({path, changed: true})),
        ...(result.files_inspected || [])];
      this.markReady(active.turn.surface, true);
      this.update('finished', '', false);
      return;
    }
    const stopped = active.stopping || outcome?.type === 'stopped';
    const declined = outcome?.type === 'declined';
    if (!declined && (this.state.stage || active.turn)) this.resetConnection();
    const message = stopped ? (active.turn ? 'Stopped. Review the selected Edge chat and local changes.' :
      'Stopped. Your message is still in the composer.') : outcome?.message ||
      (active.turn ? 'The backend closed before returning a reply. Review Edge and local changes.' :
        'PilotPatch could not start chat. Rerun setup to update the selected backend.');
    if (active.turn) Object.assign(active.turn, {
      error: message, files: outcome?.files_changed, uncertainFile: outcome?.uncertain_file,
    });
    this.update(stopped ? 'stopped' : declined ? 'idle' : 'error', message, false);
  }

  matches(event) {
    const task = event.execution.task.definition;
    return Boolean(this.active?.id && task.type === 'pilotpatch' && task.runId === this.active.id);
  }
  started(event) {
    if (this.matches(event)) this.update('running', this.active.starting ||
      'Running a setup or diagnostic task in the terminal.', true);
  }
  ended(event) {
    if (!this.matches(event)) return;
    const {stopping: stopped, type} = this.active;
    const succeeded = !stopped && event.exitCode === 0;
    const phase = stopped ? 'stopped' : succeeded ? 'finished' : 'error';
    const success = {
      connect: 'Edge setup files are ready. Follow the steps in this panel.',
      'edge-setup': 'Next, click Load unpacked in Edge and paste the extension folder path.',
      login: 'Microsoft sign-in detected. Test the connection to verify a reply.',
      doctor: 'Laptop, project and Copilot chat checks passed. Test connection to verify a reply.',
    };
    const failure = {
      connect: 'Edge setup could not prepare its files. See the terminal for the failed step.',
      'edge-setup': 'Edge setup could not prepare its files. See the terminal for the failed step.',
      doctor: 'A setup check failed. See the terminal for the result and next step.',
    };
    const message = stopped ? 'Stopped. Inspect the saved session before resuming.' :
      succeeded ? (success[type] || 'Finished. See the terminal for results and any checks.') :
        failure[type] ||
        `Process ended${Number.isInteger(event.exitCode) ? ` with exit ${event.exitCode}` : ''}. Check the terminal for details.`;
    if (['connect', 'edge-setup'].includes(type) && succeeded) {
      this.state.prepared = true;
      this.setupFiles = true;
      this.resetConnection();
    }
    this.state.activity = [{label: this.active.label, project: this.active.project, phase,
      time: new Date().toISOString()}, ...this.state.activity].slice(0, 8);
    this.active = undefined;
    this.update(phase, message, false);
  }
  closed(event) {
    if (this.matches(event)) this.ended({...event, exitCode: undefined});
  }
  dispose() {
    this.active?.transport?.stop();
    for (const item of this.disposables) item.dispose();
  }
}

module.exports = {Controller};
