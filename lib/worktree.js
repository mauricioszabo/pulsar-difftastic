'use strict';

const fs = require('fs').promises;
const path = require('path');
const os = require('os');
const {run, decodeText} = require('./command');

const descriptions = {
  M: 'Modified', D: 'Deleted', A: 'Added', R: 'Renamed', C: 'Copied', T: 'Type changed', U: 'Conflicted'
};

const sections = {
  unstaged: 'Unstaged files',
  staged: 'Staged files',
  untracked: 'Untracked files'
};

// `git status` reports two columns: the index against HEAD, then the working tree against the
// index. A file can be listed in both, because each column is a different pair of versions.
function parseStatus(output) {
  const fields = output.split('\0');
  const changes = [];
  for (let index = 0; index < fields.length; index++) {
    const field = fields[index];
    if (!field) continue;
    const [staged, worktree] = field;
    const pathname = field.slice(3);
    const original = staged === 'R' || staged === 'C' ? fields[++index] : null;
    if (staged === '?') {
      changes.push({section: 'untracked', path: pathname, original: null, status: 'A'});
      continue;
    }
    if (staged === '!') continue;
    if (staged !== ' ') {
      changes.push({section: 'staged', path: pathname, original, status: staged});
    }
    if (worktree !== ' ') {
      changes.push({section: 'unstaged', path: pathname, original, status: worktree});
    }
  }
  const order = Object.keys(sections);
  return changes.sort((left, right) =>
    order.indexOf(left.section) - order.indexOf(right.section) ||
    left.path.localeCompare(right.path));
}

async function uncommittedChanges(root) {
  return parseStatus(await run('git', ['-C', root, 'status', '--porcelain', '-z', '--untracked-files=all']));
}

const empty = () => ({text: '', bytes: Buffer.alloc(0)});

async function readGit(root, revision, pathname) {
  try {
    const stdout = await run('git', ['-C', root, 'show', `${revision}:${pathname}`], {encoding: 'buffer'});
    return decodeText(Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout));
  } catch {
    return empty();
  }
}

async function readWorking(root, pathname) {
  try {
    return decodeText(await fs.readFile(path.join(root, pathname)));
  } catch (error) {
    if (error.code === 'ENOENT') return empty();
    return {reason: error.message};
  }
}

// Each section compares a different pair: what staging would change, what committing would
// change, or a whole new file.
async function changeSides(root, change) {
  if (change.section === 'untracked') {
    return {left: empty(), right: await readWorking(root, change.path)};
  }
  if (change.section === 'staged') {
    const left = change.status === 'A' ? empty() : await readGit(root, 'HEAD', change.original || change.path);
    const right = change.status === 'D' ? empty() : await readGit(root, '', change.path);
    return {left, right};
  }
  const left = change.status === 'A' ? empty() : await readGit(root, '', change.path);
  const right = change.status === 'D' ? empty() : await readWorking(root, change.path);
  return {left, right};
}

function diffStatus(change, left) {
  if (change.status === 'D') return 'removed';
  return left.text ? 'modified' : 'added';
}

function stageFile(root, change) {
  return run('git', ['-C', root, 'add', '--', change.path]);
}

const rowKey = row => `${row[0] ? row[0].number : ''}:${row[1] ? row[1].number : ''}`;

// Writing a third version of the file: the left side as it is, with only the selected lines
// taken from the right. The rows pair a left line with a right line, so a selected row says
// which left lines to drop and which right lines to put in their place.
function mergeSelection(leftText, rightText, rows, selected) {
  const indexLines = splitLines(leftText);
  const worktreeLines = splitLines(rightText);
  const replacement = new Map();
  const dropped = new Set();
  const appended = new Map();
  let lastIndexLine = 0;
  for (const row of rows) {
    const [left, right] = row;
    if (left) lastIndexLine = left.number;
    if (!selected.has(rowKey(row))) continue;
    if (left && right) replacement.set(left.number, worktreeLines[right.number - 1]);
    else if (left) dropped.add(left.number);
    else if (right) {
      const after = appended.get(lastIndexLine) || [];
      after.push(worktreeLines[right.number - 1]);
      appended.set(lastIndexLine, after);
    }
  }
  const merged = [];
  for (const line of appended.get(0) || []) merged.push(line);
  for (let number = 1; number <= indexLines.length; number++) {
    if (replacement.has(number)) merged.push(replacement.get(number));
    else if (!dropped.has(number)) merged.push(indexLines[number - 1]);
    for (const line of appended.get(number) || []) merged.push(line);
  }
  return merged.join('\n') + (endsWithNewline(leftText, rightText, rows, selected) ? '\n' : '');
}

// Undoing the same choice: the right side as it is, with the selected lines put back to the
// left. Selecting every changed row gives the left side exactly, selecting none gives the right.
function revertSelection(leftText, rightText, rows, selected) {
  const inverse = new Set();
  for (const row of rows) {
    const changed = !row[0] || !row[1] || row[0].text !== row[1].text;
    if (changed && !selected.has(rowKey(row))) inverse.add(rowKey(row));
  }
  return mergeSelection(leftText, rightText, rows, inverse);
}

// A file's last line and its trailing newline travel together: staging the final line takes the
// working tree's ending, and leaving it alone keeps the index's.
function endsWithNewline(indexText, worktreeText, rows, selected) {
  const last = rows.filter(row => row[1]).at(-1);
  const stagingLastLine = last && selected.has(rowKey(last)) &&
    last[1].number === splitLines(worktreeText).length;
  return stagingLastLine ? worktreeText.endsWith('\n') : indexText.endsWith('\n');
}

const splitLines = text => {
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  return lines;
};


async function fileMode(root, pathname) {
  const listed = await run('git', ['-C', root, 'ls-files', '--stage', '--', pathname]);
  return listed.slice(0, 6) || '100644';
}

// The index is rewritten the same way in both directions. In the unstaged section the sides are
// index and working tree, so a selected row moves that line into the index; in the staged section
// they are HEAD and index, so a selected row takes the line back out again.
async function applySelectedLines(root, change, rows, selected) {
  const {left, right} = await changeSides(root, change);
  if (left.reason || right.reason) throw new Error(left.reason || right.reason);
  const merged = change.section === 'staged'
    ? revertSelection(left.text, right.text, rows, selected)
    : mergeSelection(left.text, right.text, rows, selected);
  const mode = await fileMode(root, change.path);
  const scratch = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'difftastic-')), 'blob');
  try {
    await fs.writeFile(scratch, merged);
    const blob = (await run('git',
      ['-C', root, 'hash-object', '-w', '--path', change.path, '--', scratch])).trim();
    await run('git', ['-C', root, 'update-index', '--cacheinfo', `${mode},${blob},${change.path}`]);
  } finally {
    await fs.rm(path.dirname(scratch), {recursive: true, force: true});
  }
}

function unstageFile(root, change) {
  const paths = [change.path, ...(change.original ? [change.original] : [])];
  return run('git', ['-C', root, 'restore', '--staged', '--', ...paths]);
}

module.exports = {
  uncommittedChanges, changeSides, diffStatus, stageFile, unstageFile, applySelectedLines,
  mergeSelection, revertSelection, rowKey, parseStatus, descriptions, sections
};
