'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const {promisify} = require('node:util');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const {setup, settle, all, withClass, text, lineOf, numbered, until} = require('./fake-dom');

const load = Module._load;
Module._load = function(request, parent, isMain) {
  if (request === 'atom') return {Emitter: class {}};
  return load.call(this, request, parent, isMain);
};

// `git status -z` separates every field with a NUL, and a rename is two fields in a row.
const statusOutput = [
  ' M tracked.rb',
  'A  staged-only.txt',
  'MM both.rb',
  'RM renamed.rb', 'old-name.rb',
  ' D gone.txt',
  '?? fresh.txt',
  '?? sub/deep.txt',
  '!! ignored.log',
  ''
].join('\0');

test('splits the two status columns into unstaged, staged and untracked', () => {
  delete require.cache[require.resolve('../lib/uncommitted')];
  const {parseStatus} = require('../lib/uncommitted');
  const changes = parseStatus(statusOutput);
  const inSection = name => changes.filter(change => change.section === name).map(change => change.path);

  // A file edited both ways is listed twice, because each column is a different pair of versions.
  assert.deepEqual(inSection('unstaged'), ['both.rb', 'gone.txt', 'renamed.rb', 'tracked.rb']);
  assert.deepEqual(inSection('staged'), ['both.rb', 'renamed.rb', 'staged-only.txt']);
  assert.deepEqual(inSection('untracked'), ['fresh.txt', 'sub/deep.txt']);
  // Sections stay in order, and an ignored file is never listed.
  assert.deepEqual([...new Set(changes.map(change => change.section))],
    ['unstaged', 'staged', 'untracked']);
  assert.equal(changes.some(change => change.path === 'ignored.log'), false);

  // Each half of a doubly-edited file carries its own status letter.
  assert.equal(changes.find(c => c.path === 'both.rb' && c.section === 'staged').status, 'M');
  assert.equal(changes.find(c => c.path === 'renamed.rb' && c.section === 'staged').status, 'R');
  assert.equal(changes.find(c => c.path === 'renamed.rb' && c.section === 'staged').original, 'old-name.rb');
  assert.equal(changes.find(c => c.path === 'gone.txt').status, 'D');
});

test('compares the right pair of versions per section and stages both ways', async () => {
  const original = childProcess.execFile;
  const modules = ['../lib/git', '../lib/uncommitted'].map(name => require.resolve(name));
  const previous = modules.map(key => require.cache[key]);
  const calls = [];
  childProcess.execFile = () => assert.fail('execFile must be promisified');
  childProcess.execFile[promisify.custom] = async (binary, args) => {
    assert.equal(binary, 'git');
    assert.deepEqual(args.slice(0, 2), ['-C', '/repo']);
    calls.push(args.slice(2).join(' '));
    if (args[2] === 'show') return {stdout: Buffer.from(`${args[3]}\n`), stderr: ''};
    return {stdout: '', stderr: ''};
  };
  try {
    modules.forEach(key => delete require.cache[key]);
    const {changeSides, stageFile, unstageFile} = require('../lib/uncommitted');
    const renamed = {path: 'renamed.rb', original: 'old-name.rb', status: 'M'};

    // Unstaged compares the index against the working tree; the index is keyed by the NEW path.
    await changeSides('/repo', {...renamed, section: 'unstaged'});
    assert.equal(calls.at(-1), 'show :renamed.rb');

    // Staged compares HEAD against the index, and HEAD still knows the file by its old path.
    await changeSides('/repo', {...renamed, section: 'staged'});
    assert.deepEqual(calls.slice(-2), ['show HEAD:old-name.rb', 'show :renamed.rb']);

    // An untracked file has no committed or indexed version, so git is never asked for one.
    const before = calls.length;
    const fresh = await changeSides('/repo', {path: 'fresh.txt', status: 'A', section: 'untracked'});
    assert.equal(calls.length, before);
    assert.equal(fresh.left.text, '');

    await stageFile('/repo', renamed);
    assert.equal(calls.at(-1), 'add -- renamed.rb');
    // Unstaging a rename has to release both names, or the old path stays staged as a deletion.
    await unstageFile('/repo', renamed);
    assert.equal(calls.at(-1), 'restore --staged -- renamed.rb old-name.rb');
  } finally {
    childProcess.execFile = original;
    modules.forEach((key, index) => {
      if (previous[index]) require.cache[key] = previous[index];
      else delete require.cache[key];
    });
  }
});

// Staging and unstaging a subset of lines both rewrite the index; these are the pure text
// halves of that, with no git involved.
test('stages and unstages individual lines, leaving the rest of the file alone', () => {
  const {mergeSelection, revertSelection, rowKey} = require('../lib/uncommitted');
  const head = 'a\nb\nc\nd\n';
  const worktree = 'a\nB2\nc\nNEW\nd\n';
  const rows = [
    [{number: 1, text: 'a'}, {number: 1, text: 'a'}],
    [{number: 2, text: 'b'}, {number: 2, text: 'B2'}],
    [{number: 3, text: 'c'}, {number: 3, text: 'c'}],
    [null, {number: 4, text: 'NEW'}],
    [{number: 4, text: 'd'}, {number: 5, text: 'd'}]
  ];
  const pick = (...indexes) => new Set(indexes.map(index => rowKey(rows[index])));

  // Staging builds the index from HEAD plus the chosen lines.
  assert.equal(mergeSelection(head, worktree, rows, pick()), head);
  assert.equal(mergeSelection(head, worktree, rows, pick(1, 3)), worktree);
  assert.equal(mergeSelection(head, worktree, rows, pick(1)), 'a\nB2\nc\nd\n');
  assert.equal(mergeSelection(head, worktree, rows, pick(3)), 'a\nb\nc\nNEW\nd\n');

  // Unstaging is the mirror: the chosen lines go back, everything else stays staged.
  assert.equal(revertSelection(head, worktree, rows, pick()), worktree);
  assert.equal(revertSelection(head, worktree, rows, pick(1, 3)), head);
  assert.equal(revertSelection(head, worktree, rows, pick(3)), 'a\nB2\nc\nd\n');

  // A deleted line is a row with no right side, and it travels in both directions.
  const shorter = [
    [{number: 1, text: 'a'}, {number: 1, text: 'a'}],
    [{number: 2, text: 'b'}, null],
    [{number: 3, text: 'c'}, {number: 2, text: 'c'}]
  ];
  const deletion = new Set([rowKey(shorter[1])]);
  assert.equal(mergeSelection('a\nb\nc\n', 'a\nc\n', shorter, deletion), 'a\nc\n');
  assert.equal(revertSelection('a\nb\nc\n', 'a\nc\n', shorter, deletion), 'a\nb\nc\n');

  // The final newline belongs to whichever side supplied the last line.
  const ending = [
    [{number: 1, text: 'a'}, {number: 1, text: 'a'}],
    [{number: 2, text: 'b'}, {number: 2, text: 'Z'}]
  ];
  const last = new Set([rowKey(ending[1])]);
  assert.equal(mergeSelection('a\nb\n', 'a\nZ', ending, last), 'a\nZ');
  assert.equal(mergeSelection('a\nb\n', 'a\nZ', ending, new Set()), 'a\nb\n');
});

test('the uncommitted screen stages picked lines, unstages a chunk and stages a whole file', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dpr-uncommitted-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const git = (...args) => childProcess.execFileSync('git',
    ['-C', root, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], {encoding: 'utf8'});
  git('init', '-q');
  fs.writeFileSync(path.join(root, 'a.txt'), numbered(12));
  git('add', 'a.txt');
  git('commit', '-q', '-m', 'start');
  fs.writeFileSync(path.join(root, 'a.txt'), numbered(12, line => line === 2 || line === 11));
  fs.writeFileSync(path.join(root, 'b.txt'), 'new\n');
  git('add', 'b.txt');
  fs.writeFileSync(path.join(root, 'd.txt'), 'untracked\n');

  const {loaded: [{WorktreeView}], watched, document} = setup('../lib/uncommitted');
  global.atom.project = {getRepositories: () => []};
  const view = new WorktreeView({root});
  const {element} = view;
  const files = () => withClass(element.ui.sidebar, 'dpr-file');
  const press = label => all(element, node => node.tagName === 'button' && node.textContent === label)[0].fire('click');
  const pressable = label => all(element, node => node.tagName === 'button' && node.textContent === label).length > 0;

  await until(() => files().length === 3 && lineOf(element.ui.content, 'new', 2), 'the changed files');
  assert.deepEqual(withClass(element.ui.sidebar, 'dpr-sidebar-title').map(text),
    ['Unstaged files1', 'Staged files1', 'Untracked files1']);
  assert.deepEqual(withClass(element.ui.sidebar, 'dpr-file-badge').map(text), ['M', 'A', 'A']);
  await until(() => text(element.ui.summary).includes('+'), 'the totals');
  assert.deepEqual(withClass(element.ui.summary, 'dpr-meta').map(meta => meta.children.map(text)),
    [['1 unstaged file', '1 staged file', '1 untracked file', '+4', '−2']]);
  assert.deepEqual(['dpr-added-text', 'dpr-removed-text'].map(name =>
    text(withClass(element.ui.content, name)[0])), ['+2', '−2']);

  lineOf(element.ui.content, 'new', 2).fire('mousedown', {button: 0});
  document.fire('mouseup');
  await settle();
  press('Stage 1 line');
  await until(() => git('show', ':a.txt') === numbered(12, line => line === 2), 'line 2 in the index');

  await until(() => files().length === 4, 'a.txt listed as staged too');
  element.select('staged:a.txt');
  await until(() => pressable('Unstage this chunk'), 'the staged diff of a.txt');
  press('Unstage this chunk');
  await until(() => git('show', ':a.txt') === numbered(12), 'a.txt back to HEAD in the index');

  await until(() => files().length === 3, 'a.txt unstaged again');
  element.select('untracked:d.txt');
  press('Stage this file');
  await until(() => git('diff', '--cached', '--name-only').split('\n').includes('d.txt'), 'd.txt staged');
  await until(() => element.ui.selected === 'staged:d.txt', 'd.txt followed into the staged section');
  assert.equal(element.ui.title.textContent, `Uncommitted: ${root}`);

  assert.deepEqual(watched.map(watch => watch.folder), [root]);
  element.select('unstaged:a.txt');
  await until(() => lineOf(element.ui.content, 'new', 11), 'the unstaged diff of a.txt');
  fs.writeFileSync(path.join(root, 'a.txt'), numbered(12, line => line === 2 || line === 11 || line === 7));
  watched[0].callback([{action: 'modified', path: path.join(root, '.git', 'objects', 'ab')}]);
  await new Promise(resolve => setTimeout(resolve, 400));
  assert.ok(!text(lineOf(element.ui.content, 'new', 7)).includes('changed'));
  watched[0].callback([{action: 'modified', path: path.join(root, 'a.txt')}]);
  await until(() => text(lineOf(element.ui.content, 'new', 7)).includes('changed 7'), 'line 7 edited on disk');
  fs.writeFileSync(path.join(root, 'e.bin'), Buffer.from('a\0b'));
  watched[0].callback([{action: 'created', path: path.join(root, 'e.bin')}]);
  await until(() => files().length === 4, 'e.bin listed as untracked');
  element.select('untracked:e.bin');
  await until(() => text(element.ui.content).includes('Binary file'), 'the binary note');
  view.destroy();
  await settle();
  assert.equal(watched[0].disposed, true);
});
