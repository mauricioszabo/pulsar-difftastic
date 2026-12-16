'use strict';

const fs = require('fs').promises;
const os = require('os');
const path = require('path');
const {execFile} = require('child_process');
const {run, decodeText} = require('./command');

const stages = {base: 1, ours: 2, theirs: 3};

async function gitRoot(file) {
  const cwd = path.dirname(file);
  try {
    return (await run('git', ['-C', cwd, 'rev-parse', '--show-toplevel'])).trim();
  } catch {
    throw new Error('The active editor is not in a Git repository.');
  }
}

async function mergeState(root) {
  const head = async name => {
    try {
      return (await run('git', ['-C', root, 'rev-parse', '--verify', '--quiet', name])).trim();
    } catch {
      return '';
    }
  };
  if (await head('REBASE_HEAD')) return 'rebase';
  if (await head('CHERRY_PICK_HEAD')) return 'cherry-pick';
  if (await head('MERGE_HEAD')) return 'merge';
  return 'merge';
}

async function conflictedFiles(root) {
  const output = await run('git', ['-C', root, 'diff', '--name-only', '--diff-filter=U', '-z']);
  return output.split('\0').filter(Boolean);
}

async function readStage(root, pathname, stage) {
  try {
    const stdout = await run('git', ['-C', root, 'show', `:${stage}:${pathname}`], {encoding: 'buffer'});
    return decodeText(Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout));
  } catch {
    return null;
  }
}

// git merge-file --diff3 re-merges the three index stages and reports every conflicting region
// with all three sides, which is what the view shows instead of the whole file.
function conflictRegions(remerged) {
  const regions = [];
  let current = null;
  let side = null;
  for (const line of remerged.split('\n')) {
    if (line.startsWith('<<<<<<<')) {
      current = {ours: [], base: [], theirs: []};
      side = 'ours';
    } else if (current && line.startsWith('|||||||')) {
      side = 'base';
    } else if (current && line === '=======') {
      side = 'theirs';
    } else if (current && line.startsWith('>>>>>>>')) {
      regions.push({
        ours: current.ours.join('\n'), base: current.base.join('\n'), theirs: current.theirs.join('\n')
      });
      current = null;
      side = null;
    } else if (current) {
      current[side].push(line);
    }
  }
  return regions;
}

async function remergeRegions(base, ours, theirs) {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'difftastic-conflict-'));
  try {
    const files = await Promise.all(['ours', 'base', 'theirs'].map(async (name, index) => {
      const file = path.join(temp, name);
      await fs.writeFile(file, [ours, base, theirs][index]);
      return file;
    }));
    // merge-file exits non-zero for every conflict, which is the normal case here, so its
    // stdout matters more than its status.
    const remerged = await new Promise(resolve => {
      execFile('git', ['merge-file', '-p', '--diff3', ...files],
        {maxBuffer: 24 * 1024 * 1024, timeout: 60000, windowsHide: true},
        (error, stdout) => resolve(stdout || ''));
    });
    return conflictRegions(remerged);
  } finally {
    await fs.rm(temp, {recursive: true, force: true});
  }
}

// Where each conflict starts in the file on disk, so the view can link into the editor.
async function markerLines(root, pathname) {
  let text;
  try {
    text = await fs.readFile(path.join(root, pathname), 'utf8');
  } catch {
    return [];
  }
  return text.split('\n')
    .map((line, index) => (line.startsWith('<<<<<<<') ? index + 1 : 0))
    .filter(Boolean);
}

async function conflictStages(root, pathname) {
  const sides = await Promise.all(Object.values(stages).map(stage => readStage(root, pathname, stage)));
  const [base, ours, theirs] = sides;
  if (!base) return {path: pathname, reason: 'Both sides added this file, so there is no common version to merge from.'};
  const unreadable = sides.find(side => side && side.reason);
  if (unreadable) return {path: pathname, reason: unreadable.reason};
  if (!ours || !theirs) return {path: pathname, reason: 'One side deleted this file.'};

  const regions = await remergeRegions(base.text, ours.text, theirs.text);
  if (!regions.length) return {path: pathname, reason: 'Git reports this file as conflicted but found no conflicting region.'};
  const lines = await markerLines(root, pathname);
  return {
    path: pathname,
    regions: regions.map((region, index) => ({...region, path: pathname, line: lines[index] || 0}))
  };
}

async function workingTreeConflicts(root) {
  const names = await conflictedFiles(root);
  const state = names.length ? await mergeState(root) : 'merge';
  const labels = state === 'rebase'
    ? {ours: 'Upstream', theirs: 'Your commit'}
    : {ours: 'Ours', theirs: 'Theirs'};
  const conflicts = await Promise.all(names.map(name => conflictStages(root, name)));
  return {state, labels, conflicts};
}

async function remoteConflicts(analysis, provider, ref, binary, signal) {
  const target = analysis.metadata?.base?.ref;
  if (!target || !analysis.mergeBase) return {labels: {}, conflicts: []};
  const head = await provider.branchHead(ref, target, binary, signal);
  if (!head || head === analysis.mergeBase) return {labels: {}, conflicts: []};

  const candidates = [];
  for (const file of analysis.files) {
    if (file.status === 'added' || file.submodule) continue;
    const name = file.previous_filename || file.filename;
    const [before, after] = await Promise.all([
      provider.blobId(ref, analysis.mergeBase, name, binary, signal),
      provider.blobId(ref, head, name, binary, signal)
    ]);
    if (before && after && before !== after) candidates.push(file);
  }

  const conflicts = await Promise.all(candidates.map(async file => {
    const name = file.previous_filename || file.filename;
    try {
      const [base, ours, theirs] = await Promise.all([
        analysis.readAt(analysis.mergeBase, name),
        analysis.readAt(analysis.head, file.filename),
        analysis.readAt(head, name)
      ]);
      const blocked = [base, ours, theirs].find(side => side.reason);
      if (blocked) return {path: file.filename, reason: blocked.reason};
      const regions = await remergeRegions(base.text, ours.text, theirs.text);
      if (!regions.length) return null;
      return {path: file.filename, regions: regions.map(region => ({...region, path: file.filename, line: 0}))};
    } catch (error) {
      return {path: file.filename, reason: error.message};
    }
  }));
  return {state: 'remote', labels: {ours: 'This branch', theirs: target}, conflicts: conflicts.filter(Boolean)};
}

module.exports = {gitRoot, mergeState, conflictedFiles, conflictStages, workingTreeConflicts, remoteConflicts};
