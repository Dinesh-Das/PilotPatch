'use strict';
const path = require('node:path');
const actions = new Set(['ready', 'configure', 'use-setup-python', 'workspace', 'open-folder', 'stop',
  'connect', 'edge-setup', 'login', 'probe', 'status', 'doctor', 'history', 'copy-extension', 'copy-pairing',
  'clear-chat', 'work-settings', 'attach-active', 'attach-files', 'attach-terminal', 'detach-terminal']);
const modes = new Set(['approve', 'read-only', 'auto-edit', 'plan']);
const reviewId = value => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value);
const fileId = value => Number.isInteger(value) && value >= 0 && value < 1000;

function parseRequest(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid panel request.');
  if (input.type === 'chat') {
    if (Object.keys(input).some(key => !['type', 'prompt', 'mode', 'dryRun'].includes(key)) ||
        typeof input.prompt !== 'string' || !input.prompt.trim() || input.prompt.length > 16000 ||
        input.prompt.includes('\0') || !modes.has(input.mode) || typeof input.dryRun !== 'boolean') {
      throw new Error('Enter a message of up to 16,000 characters and select a valid permission mode.');
    }
    return {type: input.type, prompt: input.prompt.trim(), mode: input.mode, dryRun: input.dryRun};
  }
  if (input.type === 'decision') {
    if (Object.keys(input).length !== 3 || !reviewId(input.id) || typeof input.approved !== 'boolean') {
      throw new Error('Invalid approval decision.');
    }
    return {type: input.type, id: input.id, approved: input.approved};
  }
  if (input.type === 'detach' && Object.keys(input).length === 2 && fileId(input.file) && input.file < 5) {
    return {type: input.type, file: input.file};
  }
  if (input.type === 'open-source' && Object.keys(input).length === 3 &&
      reviewId(input.id) && fileId(input.file)) {
    return {type: input.type, id: input.id, file: input.file};
  }
  if (input.type === 'attach-check' && Object.keys(input).length === 3 &&
      reviewId(input.id) && fileId(input.check)) return input;
  if (input.type === 'preset-used' && Object.keys(input).length === 2 && reviewId(input.id)) return input;
  if (input.type === 'copy-reply' && Object.keys(input).length === 3 && reviewId(input.id) &&
      typeof input.text === 'string' && input.text.length <= 40000) return input;
  if (input.type === 'review-open' || input.type === 'review-apply') {
    if (reviewId(input.id)) {
      if (input.type === 'review-open' && Object.keys(input).length === 3 && fileId(input.file)) {
        return {type: input.type, id: input.id, file: input.file};
      }
      if (input.type === 'review-apply' && Object.keys(input).every(key => ['type', 'id', 'files', 'hunks', 'checks'].includes(key)) &&
          Array.isArray(input.files) &&
          input.files.length > 0 && input.files.length <= 1000 && input.files.every(fileId)) {
        const files = [...new Set(input.files)];
        const request = {type: input.type, id: input.id, files};
        if (input.checks !== undefined) {
          const checks = input.checks;
          if (!Array.isArray(checks) || !checks.length || checks.length > 100 ||
              !checks.every(id => fileId(id) && id < 100) || new Set(checks).size !== checks.length) {
            throw new Error('Invalid verification selection.');
          }
          request.checks = checks;
        }
        if (input.hunks === undefined) return request;
        if (input.hunks && typeof input.hunks === 'object' && !Array.isArray(input.hunks) &&
            Object.entries(input.hunks).every(([file, items]) => files.some(value => String(value) === file) &&
              Array.isArray(items) && items.length > 0 && items.length < 32 &&
              items.every(item => Number.isInteger(item) && item >= 0 && item < 32) &&
              new Set(items).size === items.length) && JSON.stringify(input.hunks).length < 54000) {
          return {...request, hunks: input.hunks};
        }
      }
    }
    throw new Error('Invalid file review request.');
  }
  if (!actions.has(input.type) || Object.keys(input).length !== 1) throw new Error('Unknown panel action.');
  return {type: input.type};
}

function buildInvocation(executable, project, request, workOnly = false) {
  for (const value of [executable, project]) {
    if (typeof value !== 'string' || value.includes('\0') ||
        !(path.isAbsolute(value) || path.win32.isAbsolute(value))) throw new Error('Select absolute local paths.');
  }
  // The target project's Python files and inherited PYTHONPATH cannot bootstrap
  // the backend before its consent and permission checks run.
  const args = ['-I', '-m', 'pilotpatch', '--project', project];
  if (workOnly) args.push('--copilot-surface', 'work');
  if (request.type === 'chat') {
    args.push('--mode', request.mode === 'plan' ? 'read-only' : request.mode);
    if (request.dryRun) args.push('--dry-run');
    args.push('editor-chat');
  } else if (request.type === 'edge-setup') {
    args.push('connect', '--open-edge');
  } else if (request.type === 'probe' || request.type === 'status') {
    args.push('--editor-events', request.type);
  } else if (['connect', 'login', 'doctor', 'history'].includes(request.type)) {
    args.push(request.type);
  } else throw new Error('This action does not launch a backend process.');
  return {executable, args, cwd: project};
}

module.exports = {parseRequest, buildInvocation};
