'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const {promisify} = require('node:util');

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
  delete require.cache[require.resolve('../lib/worktree')];
  const {parseStatus} = require('../lib/worktree');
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
  const modules = ['../lib/command', '../lib/worktree'].map(name => require.resolve(name));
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
    const {changeSides, stageFile, unstageFile, diffStatus} = require('../lib/worktree');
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
    assert.equal(diffStatus({status: 'A'}, fresh.left), 'added');
    assert.equal(diffStatus({status: 'D'}, {text: 'gone\n'}), 'removed');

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
  const {mergeSelection, revertSelection, rowKey} = require('../lib/worktree');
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
