'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const {promisify} = require('node:util');

// No git process is started: every call is answered from the table below.
test('reads the three stages of each conflicted file from the index', async () => {
  const original = childProcess.execFile;
  const modules = ['../lib/command', '../lib/conflicts'].map(name => require.resolve(name));
  const previous = modules.map(key => require.cache[key]);
  const blobs = {
    ':1:f.clj': '(defn a [a b]\n  (+ a b))\n',
    ':2:f.clj': '(defn a [a b]\n  (/ (+ a b)\n     2))\n',
    ':3:f.clj': '(defn sum [p1 p2]\n  (+ p1 p2))\n',
    ':2:added.txt': 'ours\n',
    ':3:added.txt': 'theirs\n',
    ':1:binary.bin': 'a\0b',
    ':2:binary.bin': 'a\0c',
    ':3:binary.bin': 'a\0d'
  };
  // merge-file is the one call made in callback form. It is answered with a re-merge written by
  // hand, so no git process is started.
  childProcess.execFile = (binary, args, options, callback) => {
    assert.equal(binary, 'git');
    assert.deepEqual(args.slice(0, 4), ['-C', '/repo', 'merge-file', '-p']);
    const [ours, base, theirs] = args.slice(4).map(file => require('fs').readFileSync(file, 'utf8'));
    // With a common version the conflicting line of each side is its second one and the first is
    // shared context; without one the two sides conflict as a whole.
    const remerged = base
      ? [base.split('\n')[0], '<<<<<<< ours', ours.split('\n')[1], '=======', theirs.split('\n')[1], '>>>>>>> theirs', '']
      : ['<<<<<<< ours', ours.trimEnd(), '=======', theirs.trimEnd(), '>>>>>>> theirs', ''];
    callback({code: 1}, remerged.join('\n'), '');
    return {kill() {}};
  };
  childProcess.execFile[promisify.custom] = async (binary, args) => {
    assert.equal(binary, 'git');
    assert.equal(args[0], '-C');
    assert.equal(args[1], '/repo');
    const verb = args[2];
    if (verb === 'diff') return {stdout: 'f.clj\0added.txt\0binary.bin\0', stderr: ''};
    if (verb === 'rev-parse') {
      if (args.at(-1) === 'MERGE_HEAD') return {stdout: 'abc\n', stderr: ''};
      throw new Error('no such ref');
    }
    if (verb === 'show') {
      const key = args[3];
      if (!(key in blobs)) throw new Error(`no ${key}`);
      return {stdout: Buffer.from(blobs[key]), stderr: ''};
    }
    throw new Error(`unexpected git ${verb}`);
  };
  try {
    modules.forEach(key => delete require.cache[key]);
    const {workingTreeConflicts} = require('../lib/conflicts');
    const {state, labels, conflicts} = await workingTreeConflicts('/repo');
    assert.equal(state, 'merge');
    assert.deepEqual(labels, {ours: 'Ours', theirs: 'Theirs'});
    assert.deepEqual(conflicts.map(conflict => conflict.path), ['f.clj', 'added.txt', 'binary.bin']);
    // Each region holds only its conflicting lines and says where they sit in the two whole
    // versions, which differ in nothing but the regions.
    assert.deepEqual(conflicts[0].regions, [{
      path: 'f.clj', line: 0, labels: {},
      ours: '  (/ (+ a b)', theirs: '  (+ p1 p2))',
      ranges: {ours: [2, 2], theirs: [2, 2]}
    }]);
    assert.equal(conflicts[0].ours, '(defn a [a b]\n  (/ (+ a b)\n');
    assert.equal(conflicts[0].theirs, '(defn a [a b]\n  (+ p1 p2))\n');
    assert.equal(conflicts[0].base, blobs[':1:f.clj']);
    // Add/add has no stage 1, so its two sides are compared without a common version.
    assert.equal(conflicts[1].base, null);
    assert.deepEqual(conflicts[1].regions.map(region => [region.ours, region.theirs, region.ranges]),
      [['ours', 'theirs', {ours: [1, 1], theirs: [1, 1]}]]);
    // A binary file has no text to merge.
    assert.match(conflicts[2].reason, /Binary/);
  } finally {
    childProcess.execFile = original;
    modules.forEach((key, index) => {
      if (previous[index]) require.cache[key] = previous[index];
      else delete require.cache[key];
    });
  }
});

test('picks remote conflict candidates by comparing blob ids at the merge base and the target head', async () => {
  const modules = ['../lib/command', '../lib/conflicts'].map(name => require.resolve(name));
  const previous = modules.map(key => require.cache[key]);
  const mergeBase = 'b'.repeat(40);
  const head = 'h'.repeat(40);
  const targetHead = 't'.repeat(40);
  // changed.rb moved on the target branch; untouched.rb did not.
  const ids = {
    [`${mergeBase}:changed.rb`]: 'id-1', [`${targetHead}:changed.rb`]: 'id-2',
    [`${mergeBase}:untouched.rb`]: 'id-3', [`${targetHead}:untouched.rb`]: 'id-3'
  };
  const texts = {
    [`${mergeBase}:changed.rb`]: 'base\n',
    [`${head}:changed.rb`]: 'ours\n',
    [`${targetHead}:changed.rb`]: 'theirs\n'
  };
  const analysis = {
    mergeBase, head,
    metadata: {base: {ref: 'main'}},
    files: [
      {filename: 'changed.rb', status: 'modified'},
      {filename: 'untouched.rb', status: 'modified'},
      {filename: 'new.rb', status: 'added'}
    ],
    readAt: async (commit, pathname) => ({text: texts[`${commit}:${pathname}`], bytes: Buffer.alloc(0)})
  };
  const asked = [];
  const provider = {
    branchHead: async (ref, branch) => { asked.push(`head:${branch}`); return targetHead; },
    blobId: async (ref, commit, pathname) => { asked.push(`blob:${pathname}`); return ids[`${commit}:${pathname}`]; }
  };
  try {
    modules.forEach(key => delete require.cache[key]);
    const {remoteConflicts} = require('../lib/conflicts');
    const {state, labels, conflicts} = await remoteConflicts(analysis, provider, {}, 'gh');
    assert.equal(state, 'remote');
    assert.deepEqual(labels, {ours: 'This branch', theirs: 'main'});
    // Only the file whose blob moved is a candidate; the added file is never asked about.
    assert.deepEqual(conflicts.map(conflict => conflict.path), ['changed.rb']);
    assert.deepEqual(conflicts[0].regions, [{
      path: 'changed.rb', line: 0, labels: {}, ours: 'ours', theirs: 'theirs',
      ranges: {ours: [1, 1], theirs: [1, 1]}
    }]);
    assert.deepEqual([conflicts[0].base, conflicts[0].ours, conflicts[0].theirs], ['base\n', 'ours\n', 'theirs\n']);
    assert.equal(asked.includes('blob:new.rb'), false);
    assert.equal(asked.filter(call => call.startsWith('head:')).length, 1);
  } finally {
    modules.forEach((key, index) => {
      if (previous[index]) require.cache[key] = previous[index];
      else delete require.cache[key];
    });
  }
});
