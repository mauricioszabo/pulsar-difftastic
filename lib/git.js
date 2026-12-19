'use strict';

const fs = require('fs').promises;
const os = require('os');
const path = require('path');
const {execFile, spawn} = require('child_process');
const {promisify, TextDecoder} = require('util');
const runFile = promisify(execFile);
const maxBlobBytes = 1024 * 1024;

async function run(binary, args, options = {}) {
  try {
    const {stdout} = await runFile(binary, args, {
      maxBuffer: 24 * 1024 * 1024, timeout: 60000, windowsHide: true, ...options
    });
    return stdout;
  } catch (error) {
    if (options.signal?.aborted) throw error;
    if (error.code === 'ENOENT') {
      throw new Error(`Could not find ${binary}. Check the executable path in package settings.`);
    }
    if (error.killed) throw new Error(`${binary} timed out.`);
    const detail = String(error.stderr || '').trim().slice(0, 800);
    throw new Error(detail || `${binary} failed (${error.code || 'unknown error'}).`);
  }
}

// Send JSON over stdin so comment bodies never appear in process arguments or on disk.
function sendJSON(binary, args, data, {signal, env, service}) {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, {signal, timeout: 60000, windowsHide: true, env});
    let output = '';
    let errorOutput = '';
    let failed = false;
    child.stdout.on('data', chunk => {
      output += chunk;
      if (output.length > 1024 * 1024) { failed = true; child.kill(); }
    });
    child.stderr.on('data', chunk => { errorOutput = (errorOutput + chunk).slice(-4096); });
    child.stdin.on('error', () => {}); // A failed request may close stdin early; 'close' reports the error.
    child.on('error', error => {
      if (error.code === 'ENOENT') reject(new Error(`Could not find ${binary}. Check the executable path in package settings.`));
      else reject(error);
    });
    child.on('close', code => {
      if (signal?.aborted) return reject(new Error(`Request cancelled. Check ${service} before retrying.`));
      if (failed) return reject(new Error(`${service} returned an oversized response. Check ${service} before retrying.`));
      if (code !== 0) return reject(new Error(errorOutput.trim().slice(0, 800) ||
        `${service} CLI failed (${code}). Check ${service} before retrying.`));
      try { resolve(JSON.parse(output)); }
      catch { reject(new Error(`Invalid ${service} response. Check ${service} before retrying.`)); }
    });
    child.stdin.end(JSON.stringify(data));
  });
}

function decodeText(bytes) {
  if (bytes.length > maxBlobBytes) return {reason: 'File exceeds the 1 MiB structural diff limit'};
  if (bytes.includes(0)) return {reason: 'Binary file'};
  try {
    return {bytes, text: new TextDecoder('utf-8', {fatal: true, ignoreBOM: true}).decode(bytes)};
  } catch {
    return {reason: 'File is not UTF-8 text'};
  }
}

async function withTempFiles(texts, action) {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'difftastic-'));
  try {
    const files = await Promise.all(Object.entries(texts).map(async ([name, text]) => {
      const file = path.join(temp, name);
      await fs.writeFile(file, text);
      return file;
    }));
    return await action(files);
  } finally {
    await fs.rm(temp, {recursive: true, force: true});
  }
}

function gitOutput(args) {
  return new Promise(resolve => {
    execFile('git', args, {maxBuffer: 24 * 1024 * 1024, timeout: 60000, windowsHide: true},
      (error, stdout) => resolve(stdout || ''));
  });
}

function textPatch(before, after) {
  return withTempFiles({old: before, new: after},
    files => gitOutput(['diff', '--no-index', '--no-color', '--no-ext-diff', '--', ...files]));
}

async function gitRoot(file) {
  const cwd = path.dirname(file);
  try {
    return (await run('git', ['-C', cwd, 'rev-parse', '--show-toplevel'])).trim();
  } catch {
    throw new Error('The active editor is not in a Git repository.');
  }
}

async function pullRequestsForEditor(editor, listForBranch) {
  const file = editor?.getPath();
  if (!file) throw new Error('Open a file on a Git branch first.');
  const root = await gitRoot(file);
  let branch;
  try {
    branch = (await run('git', ['-C', root, 'symbolic-ref', '--quiet', '--short', 'HEAD'])).trim();
  } catch {
    throw new Error('The active editor’s Git repository has no current branch.');
  }
  return {branch, prs: await listForBranch(root, branch)};
}

// Pulsar keeps `getRepositories()` aligned with the project folders, with a null for any folder
// that is not a repository. A repository's working directory is what git calls the root, which
// is not always the project folder itself.
function repositories() {
  return (atom.project.getRepositories() || []).filter(Boolean);
}

// A repository's working directory may or may not carry a trailing separator, so every
// comparison goes through the same normal form.
const normalize = directory => path.resolve(directory);

function within(root, file) {
  const relative = path.relative(normalize(root), file);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

// The open file decides which repository the command acts on. With one project folder this is
// the same answer as before; with several it is the one the file belongs to, and the first
// repository when the file belongs to none.
function repositoryForFile(file) {
  const found = repositories();
  if (!found.length) return null;
  if (!file) return found[0];
  // The innermost match wins, so a file inside a submodule belongs to the submodule.
  const containing = found
    .filter(repository => within(repository.getWorkingDirectory(), file))
    .sort((left, right) =>
      normalize(right.getWorkingDirectory()).length - normalize(left.getWorkingDirectory()).length);
  return containing[0] || null;
}

// A view knows its root as a path, so it finds its repository by working directory.
function repositoryForRoot(root) {
  return repositories().find(repository =>
    normalize(repository.getWorkingDirectory()) === normalize(root)) || repositoryForFile(root);
}

// With no file to go on, or a file that belongs to none of them, the first project repository
// is the one the command acts on.
function currentRepository() {
  const file = atom.workspace.getActiveTextEditor()?.getPath();
  return repositoryForFile(file) || repositories()[0] || null;
}

// Both halves of a status change matter: one file saved, and the sweep Pulsar runs when the
// window regains focus.
function watchRepository(repository, callback) {
  const subscriptions = [
    repository.onDidChangeStatus(callback),
    repository.onDidChangeStatuses(callback)
  ];
  return {dispose() { for (const subscription of subscriptions) subscription.dispose(); }};
}

async function localFilesForReview(analysis, projectPaths) {
  const head = analysis.metadata?.head;
  if (!head?.ref || !head.sha || analysis.head !== head.sha) return new Map();
  for (const root of projectPaths || []) {
    let branch;
    let sha;
    try {
      [branch, sha] = await Promise.all([
        run('git', ['-C', root, 'symbolic-ref', '--quiet', '--short', 'HEAD']),
        run('git', ['-C', root, 'rev-parse', '--verify', 'HEAD'])
      ]).then(([branch_, sha_]) => [branch_.trim(), sha_.trim()]);
    } catch {
      continue;
    }
    if (branch !== head.ref || sha.toLowerCase() !== head.sha.toLowerCase()) continue;
    const matched = new Map();
    for (const file of analysis.files) {
      try {
        const record = await run('git', ['-C', root, 'ls-tree', '-r', '-z', '--name-only', 'HEAD', '--', file.filename]);
        if (record.split('\0').includes(file.filename)) matched.set(file.filename, path.join(root, file.filename));
      } catch {
        // A deleted, untracked, or otherwise unavailable HEAD path is not a valid editor target.
      }
    }
    return matched;
  }
  return new Map();
}

module.exports = {
  run, sendJSON, decodeText, maxBlobBytes, withTempFiles, gitOutput, textPatch, gitRoot, pullRequestsForEditor,
  repositoryForFile, repositoryForRoot, currentRepository, watchRepository, within, localFilesForReview
};
