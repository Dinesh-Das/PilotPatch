'use strict';
const path = require('node:path');
const clip = (text, size) => text.slice(0, size).replace(/[\uD800-\uDBFF]$/, '');

function trackTerminals(vscode) {
  const {window, workspace} = vscode;
  const running = new Map();
  const completed = new Map();
  const disposables = [];
  if (window.onDidStartTerminalShellExecution && window.onDidEndTerminalShellExecution) {
    disposables.push(window.onDidStartTerminalShellExecution(({terminal, execution}) => {
      running.delete(terminal);
      completed.delete(terminal);
      if (!workspace.isTrusted || vscode.env.remoteName || execution.cwd?.scheme !== 'file') return;
      const folder = workspace.getWorkspaceFolder(execution.cwd);
      if (folder?.uri.scheme !== 'file') return;
      const cwd = path.relative(folder.uri.fsPath, execution.cwd.fsPath).split(path.sep).join('/') || '.';
      if (cwd.length > 512 || !execution.commandLine.value) return;
      const record = {key: folder.uri.toString(), terminal, execution, cwd, ended: false, drained: false,
        data: {name: clip(terminal.name, 120) || 'Terminal', cwd,
          command: clip(execution.commandLine.value, 2000), output: '', clipped: false}};
      running.set(terminal, record);
      void capture(record);
    }), window.onDidEndTerminalShellExecution(({terminal, execution, exitCode}) => {
      const record = running.get(terminal);
      if (record?.execution !== execution) return;
      record.ended = true;
      record.data.exit_code = exitCode ?? null;
      save(record);
    }), window.onDidCloseTerminal(terminal => {
      completed.delete(terminal);
      running.delete(terminal);
    }));
  }

  async function capture(record) {
    try {
      for await (const chunk of record.execution.read()) {
        if (running.get(record.terminal) !== record) return;
        const room = 8000 - record.data.output.length;
        if (chunk.length > room) record.data.clipped = true;
        if (room > 0) record.data.output += chunk.slice(0, room);
      }
      record.drained = true;
      save(record);
    } catch {
      if (running.get(record.terminal) === record) running.delete(record.terminal);
    }
  }

  function save(record) {
    if (!record.ended || !record.drained || running.get(record.terminal) !== record) return;
    record.data.output = clip(record.data.output, 8000);
    running.delete(record.terminal);
    completed.set(record.terminal, record);
  }

  return {
    async pick(key) {
      const available = [...completed.values()].filter(item => item.key === key);
      if (!available.length) {
        throw new Error('Run a command in a terminal inside this project with shell integration enabled.');
      }
      if (available.length === 1) return available[0].data;
      const item = await window.showQuickPick(available.map(record => ({
        label: record.data.name,
        description: `${record.cwd} · ${record.data.exit_code == null ? 'Exit unknown' : `Exit ${record.data.exit_code}`}`,
        record,
      })), {title: 'Attach the last command from a terminal'});
      return item?.record.data;
    },
    dispose() {
      disposables.forEach(item => item.dispose());
      running.clear();
      completed.clear();
    },
  };
}

module.exports = {trackTerminals};
