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

async function withTempFiles(texts, action) {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'difftastic-conflict-'));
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

async function remerge(base, ours, theirs, root) {
  const remerged = await withTempFiles({ours, base: base || '', theirs},
    files => gitOutput([...(root ? ['-C', root] : []), 'merge-file', '-p', ...files]));
  return {...conflictRegions(remerged), base: base || null};
}

async function fileBlocks(root, pathname) {
  let text;
  try {
    text = await fs.readFile(path.join(root, pathname), 'utf8');
  } catch {
    return {lines: null, blocks: []};
  }
  const lines = text.split('\n');
  const blocks = [];
  let side = null;
  lines.forEach((line, index) => {
    if (line.startsWith('<<<<<<<')) {
      blocks.push({line: index + 1, end: 0, labels: {ours: line.slice(7).trim()}, ours: [], base: [], theirs: []});
      side = 'ours';
    } else if (side && line.startsWith('|||||||')) {
      side = 'base';
    } else if (side && line === '=======') {
      side = 'theirs';
    } else if (side && line.startsWith('>>>>>>>')) {
      blocks.at(-1).labels.theirs = line.slice(7).trim();
      blocks.at(-1).end = index + 1;
      side = null;
    } else if (side) {
      blocks.at(-1)[side].push(line);
    }
  });
  return {lines, blocks};
}

function settledLines(lines, blocks) {
  const settled = [];
  let index = 0;
  const keepUntil = limit => {
    for (; index < limit; index++) settled.push({text: lines[index], line: index + 1});
  };
  for (const block of [...blocks].sort((left, right) => left.line - right.line)) {
    keepUntil(block.line - 1);
    block.ours.forEach((text, offset) => settled.push({text, line: block.line + 1 + offset}));
    index = block.end;
  }
  keepUntil(lines.length);
  return settled;
}

async function lineChanges(before, after) {
  const output = await withTempFiles({before, after},
    files => gitOutput(['diff', '--no-index', '--no-color', '--no-ext-diff', '--unified=0', ...files]));
  const span = (start, count) => (count ? [start - 1, start - 1 + count] : [start, start]);
  return [...output.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)]
    .map(([, oldStart, oldCount = '1', newStart, newCount = '1']) => ({
      old: span(Number(oldStart), Number(oldCount)), new: span(Number(newStart), Number(newCount))
    }));
}

function movedRange(changes, [from, to]) {
  const [start, end] = [from - 1, to];
  const growth = list => list.reduce((total, change) =>
    total + (change.new[1] - change.new[0]) - (change.old[1] - change.old[0]), 0);
  const near = changes.filter(change => change.old[0] <= end && change.old[1] >= start);
  const before = start + growth(changes.filter(change => change.old[1] < start));
  const after = before + (end - start) + growth(near);
  return near.length ? [Math.min(before, near[0].new[0]), Math.max(after, near.at(-1).new[1])] : [before, after];
}

function resolvedPart(settled, changes, region) {
  const [from, to] = movedRange(changes, region.ranges.ours);
  const part = settled.slice(from, to);
  if (part.some(({text}) => text.startsWith('<<<<<<<') || text.startsWith('>>>>>>>'))) return null;
  return {
    text: part.map(({text}) => text).join('\n'),
    range: [from + 1, to],
    line: (settled[from] || settled.at(-1)).line
  };
}

async function conflictStages(root, pathname) {
  const sides = await Promise.all(Object.values(stages).map(stage => readStage(root, pathname, stage)));
  const [base, ours, theirs] = sides;
  const unreadable = sides.find(side => side && side.reason);
  if (unreadable) return {path: pathname, reason: unreadable.reason};
  if (!ours || !theirs) return {path: pathname, reason: 'One side deleted this file.'};

  const merged = await remerge(base && base.text, ours.text, theirs.text, root);
  if (!merged.regions.length) return {path: pathname, reason: 'Git reports this file as conflicted but found no conflicting region.'};
  const {lines, blocks} = await fileBlocks(root, pathname);
  const found = merged.regions.map(region => {
    const at = blocks.findIndex(block =>
      block.ours.join('\n') === region.ours && block.theirs.join('\n') === region.theirs);
    return at < 0 ? null : blocks.splice(at, 1)[0];
  });
  const settled = lines && found.includes(null) ? settledLines(lines, found.filter(Boolean)) : null;
  const resolved = settled ? settled.map(({text}) => text).join('\n') : null;
  const changes = settled ? await lineChanges(merged.ours, resolved) : [];
  const regions = merged.regions.map((region, index) => {
    const block = found[index];
    return {
      ...region, path: pathname, line: block ? block.line : 0, labels: block ? block.labels : {},
      resolved: block || !settled ? null : resolvedPart(settled, changes, region)
    };
  });
  return {...merged, path: pathname, regions, resolved};
}

async function workingTreeConflicts(root) {
  const names = await conflictedFiles(root);
  const state = names.length ? await mergeState(root) : 'merge';
  const conflicts = await Promise.all(names.map(name => conflictStages(root, name)));
  const named = conflicts.flatMap(file => file.regions || []).find(region => region.labels.ours && region.labels.theirs);
  const labels = named ? named.labels : {ours: 'Ours', theirs: 'Theirs'};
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

module.exports = {gitRoot, mergeState, conflictedFiles, conflictStages, workingTreeConflicts, remoteConflicts, movedRange};
