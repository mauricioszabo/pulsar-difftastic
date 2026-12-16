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

function conflictRegions(remerged) {
  const versions = {ours: [], theirs: []};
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
      const range = name => [versions[name].length + 1, versions[name].length + current[name].length];
      regions.push({
        ours: current.ours.join('\n'), theirs: current.theirs.join('\n'),
        ranges: {ours: range('ours'), theirs: range('theirs')}
      });
      versions.ours.push(...current.ours);
      versions.theirs.push(...current.theirs);
      current = null;
      side = null;
    } else if (current) {
      current[side].push(line);
    } else {
      versions.ours.push(line);
      versions.theirs.push(line);
    }
  }
  return {regions, ours: versions.ours.join('\n'), theirs: versions.theirs.join('\n')};
}

async function remerge(base, ours, theirs, root) {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'difftastic-conflict-'));
  try {
    const files = await Promise.all(['ours', 'base', 'theirs'].map(async (name, index) => {
      const file = path.join(temp, name);
      await fs.writeFile(file, [ours, base || '', theirs][index]);
      return file;
    }));
    const remerged = await new Promise(resolve => {
      execFile('git', [...(root ? ['-C', root] : []), 'merge-file', '-p', ...files],
        {maxBuffer: 24 * 1024 * 1024, timeout: 60000, windowsHide: true},
        (error, stdout) => resolve(stdout || ''));
    });
    return {...conflictRegions(remerged), base: base || null};
  } finally {
    await fs.rm(temp, {recursive: true, force: true});
  }
}

async function fileBlocks(root, pathname) {
  let text;
  try {
    text = await fs.readFile(path.join(root, pathname), 'utf8');
  } catch {
    return [];
  }
  const blocks = [];
  let side = null;
  text.split('\n').forEach((line, index) => {
    if (line.startsWith('<<<<<<<')) {
      blocks.push({line: index + 1, labels: {ours: line.slice(7).trim()}, ours: [], base: [], theirs: []});
      side = 'ours';
    } else if (side && line.startsWith('|||||||')) {
      side = 'base';
    } else if (side && line === '=======') {
      side = 'theirs';
    } else if (side && line.startsWith('>>>>>>>')) {
      blocks.at(-1).labels.theirs = line.slice(7).trim();
      side = null;
    } else if (side) {
      blocks.at(-1)[side].push(line);
    }
  });
  return blocks;
}

async function conflictStages(root, pathname) {
  const sides = await Promise.all(Object.values(stages).map(stage => readStage(root, pathname, stage)));
  const [base, ours, theirs] = sides;
  const unreadable = sides.find(side => side && side.reason);
  if (unreadable) return {path: pathname, reason: unreadable.reason};
  if (!ours || !theirs) return {path: pathname, reason: 'One side deleted this file.'};

  const merged = await remerge(base && base.text, ours.text, theirs.text, root);
  if (!merged.regions.length) return {path: pathname, reason: 'Git reports this file as conflicted but found no conflicting region.'};
  const blocks = await fileBlocks(root, pathname);
  const regions = merged.regions.map(region => {
    const at = blocks.findIndex(block =>
      block.ours.join('\n') === region.ours && block.theirs.join('\n') === region.theirs);
    const [block] = at < 0 ? [] : blocks.splice(at, 1);
    return {...region, path: pathname, line: block ? block.line : 0, labels: block ? block.labels : {}};
  });
  return {...merged, path: pathname, regions};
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
      const merged = await remerge(base.text, ours.text, theirs.text);
      if (!merged.regions.length) return null;
      return {
        ...merged,
        path: file.filename,
        regions: merged.regions.map(region => ({...region, path: file.filename, line: 0, labels: {}}))
      };
    } catch (error) {
      return {path: file.filename, reason: error.message};
    }
  }));
  return {state: 'remote', labels: {ours: 'This branch', theirs: target}, conflicts: conflicts.filter(Boolean)};
}

module.exports = {gitRoot, mergeState, conflictedFiles, conflictStages, workingTreeConflicts, remoteConflicts};
