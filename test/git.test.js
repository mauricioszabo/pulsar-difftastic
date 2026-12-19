'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const childProcess = require('node:child_process');
const {execFileSync} = childProcess;
const {promisify} = require('node:util');
const {pullRequestsForEditor, decodeText} = require('../lib/git');
const {listForBranch} = require('../lib/github');

test('finds PRs for the active editor repository and branch, including closed PRs', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dpr-branch-test-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  execFileSync('git', ['init', '-q', root]);
  execFileSync('git', ['-C', root, 'checkout', '-q', '-b', 'feature/review']);
  const nested = path.join(root, 'src');
  fs.mkdirSync(nested);
  const file = path.join(nested, 'file.js');
  fs.writeFileSync(file, '');
  const gh = path.join(root, 'fake-gh');
  const argsPath = path.join(root, 'args.json');
  fs.writeFileSync(gh, `#!/usr/bin/env node\nrequire('fs').writeFileSync(${JSON.stringify(argsPath)}, JSON.stringify({args: process.argv.slice(2), cwd: process.cwd()}));\nconsole.log(JSON.stringify([{number: 12, title: 'Fix tests', url: 'https://github.com/a/b/pull/12', state: 'CLOSED', isDraft: false}]));\n`, {mode: 0o755});
  const result = await pullRequestsForEditor({getPath: () => file}, (root, branch) => listForBranch(root, branch, gh));
  assert.equal(result.branch, 'feature/review');
  assert.equal(result.prs[0].number, 12);
  const call = JSON.parse(fs.readFileSync(argsPath, 'utf8'));
  assert.equal(call.cwd, root);
  assert.deepEqual(call.args.slice(0, 7), ['pr', 'list', '--head', 'feature/review', '--state', 'all', '--limit']);
  assert.match(call.args.join(' '), /--json number,title,url,state,isDraft/);
});

test('reports missing editor paths and non-repository files', async t => {
  const list = async () => assert.fail('The provider must not be called');
  await assert.rejects(pullRequestsForEditor(null, list), /Open a file/);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dpr-no-git-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const file = path.join(root, 'file');
  fs.writeFileSync(file, '');
  await assert.rejects(pullRequestsForEditor({getPath: () => file}, list), /not in a Git repository/);
});

// Stub git commands so this test doesn't inspect or modify a real checkout.
test('exposes only files present at the exact PR head on the matching local branch', async () => {
  const gitPath = require.resolve('../lib/git');
  const oldGit = require.cache[gitPath];
  const original = childProcess.execFile;
  const calls = [];
  const head = 'a'.repeat(40);
  const filesAtHead = new Set(['src/current.js']);
  const answer = args => {
    if (args.includes('symbolic-ref')) return 'feature/abc\n';
    if (args.includes('rev-parse')) return `${head}\n`;
    const file = args.at(-1);
    return filesAtHead.has(file) ? `${file}\0` : '';
  };
  childProcess.execFile = () => assert.fail('execFile must be promisified');
  childProcess.execFile[promisify.custom] = async (_binary, args) => {
    calls.push(args);
    return {stdout: answer(args), stderr: ''};
  };
  delete require.cache[gitPath];
  try {
    const {localFilesForReview} = require('../lib/git');
    const analysis = {
      head, metadata: {head: {ref: 'feature/abc', sha: head}},
      files: [{filename: 'src/current.js'}, {filename: 'src/deleted.js'}]
    };
    const result = await localFilesForReview(analysis, ['/repo']);
    assert.deepEqual([...result], [['src/current.js', '/repo/src/current.js']]);
    assert.ok(calls.some(args => args.includes('--')));

    assert.equal((await localFilesForReview({...analysis,
      metadata: {head: {ref: 'other', sha: head}}}, ['/repo'])).size, 0);
    assert.equal((await localFilesForReview({...analysis,
      metadata: {head: {ref: 'feature/abc', sha: 'b'.repeat(40)}}}, ['/repo'])).size, 0);
  } finally {
    childProcess.execFile = original;
    if (oldGit) require.cache[gitPath] = oldGit;
    else delete require.cache[gitPath];
  }
});

const repository = directory => ({
  getWorkingDirectory: () => directory,
  onDidChangeStatus(callback) { this.status = callback; return {dispose: () => { this.status = null; }}; },
  onDidChangeStatuses(callback) { this.statuses = callback; return {dispose: () => { this.statuses = null; }}; }
});

test('matches the open file to one of several project repositories', () => {
  const modulePath = require.resolve('../lib/git');
  const previous = require.cache[modulePath];
  const original = global.atom;
  let repositories = [];
  let editor = null;
  global.atom = {
    project: {getRepositories: () => repositories},
    workspace: {getActiveTextEditor: () => editor}
  };
  try {
    delete require.cache[modulePath];
    const {repositoryForFile, repositoryForRoot, currentRepository, watchRepository} =
      require('../lib/git');
    const where = found => found && found.getWorkingDirectory();

    const first = repository('/work/one');
    const second = repository('/work/two');
    repositories = [first, second];

    // The file decides, not the order the folders were opened in.
    assert.equal(where(repositoryForFile('/work/two/app/model.rb')), '/work/two');
    assert.equal(where(repositoryForFile('/work/one/lib/thing.rb')), '/work/one');

    // A file belonging to none of them matches nothing, so the caller can look it up itself.
    assert.equal(repositoryForFile('/elsewhere/file.rb'), null);

    // The innermost repository wins, so a submodule is not mistaken for its parent.
    const nested = repository('/work/one/vendor/plugin');
    repositories = [first, nested];
    assert.equal(where(repositoryForFile('/work/one/vendor/plugin/a.rb')), '/work/one/vendor/plugin');
    assert.equal(where(repositoryForFile('/work/one/lib/a.rb')), '/work/one');

    // Folders that are not repositories come through as nulls and are skipped.
    repositories = [null, second];
    assert.equal(where(repositoryForFile('/work/two/x.rb')), '/work/two');

    // With no editor, or a file outside every repository, the first one is used.
    repositories = [first, second];
    editor = null;
    assert.equal(where(currentRepository()), '/work/one');
    editor = {getPath: () => '/elsewhere/file.rb'};
    assert.equal(where(currentRepository()), '/work/one');
    editor = {getPath: () => '/work/two/app/model.rb'};
    assert.equal(where(currentRepository()), '/work/two');

    // A trailing separator must not stop a root from matching its repository.
    repositories = [repository('/work/one/')];
    assert.equal(where(repositoryForRoot('/work/one')), '/work/one/');

    // Watching covers both the single-path event and the sweep on window focus, and stops on dispose.
    const watched = repository('/work/one');
    let fired = 0;
    const subscription = watchRepository(watched, () => fired++);
    watched.status();
    watched.statuses();
    assert.equal(fired, 2);
    subscription.dispose();
    assert.equal(watched.status, null);
    assert.equal(watched.statuses, null);
  } finally {
    global.atom = original;
    if (previous) require.cache[modulePath] = previous;
    else delete require.cache[modulePath];
  }
});

test('files become text exactly as written, and binary, oversized or non-UTF-8 files say why they are not', () => {
  assert.deepEqual(decodeText(Buffer.from('\uFEFFação\n', 'utf8')), {text: '\uFEFFação\n'});
  assert.deepEqual(decodeText(Buffer.from([0x63, 0x61, 0x66, 0xe9])), {reason: 'File is not UTF-8 text'});
  assert.deepEqual(decodeText(Buffer.from('a\0b')), {reason: 'Binary file'});
  assert.deepEqual(decodeText(Buffer.alloc(1024 * 1024 + 1, 'a')), {reason: 'File exceeds the 1 MiB structural diff limit'});
});
