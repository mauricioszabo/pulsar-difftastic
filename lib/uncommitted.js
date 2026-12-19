'use strict';

const fs = require('fs').promises;
const path = require('path');
const os = require('os');
const {Emitter, watchPath} = require('atom');
const {randomUUID} = require('crypto');
const {run, decodeText, repositoryForRoot} = require('./git');
const {diffUiFor} = require('./diff-view');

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
  return parseStatus(await run('git', ['--no-optional-locks', '-C', root, 'status', '--porcelain', '-z', '--untracked-files=all']));
}

const empty = () => Buffer.alloc(0);

async function readGit(root, revision, pathname) {
  try {
    const stdout = await run('git', ['-C', root, 'show', `${revision}:${pathname}`], {encoding: 'buffer'});
    return Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout);
  } catch {
    return empty();
  }
}

async function readWorking(root, pathname) {
  try {
    return await fs.readFile(path.join(root, pathname));
  } catch (error) {
    if (error.code === 'ENOENT') return empty();
    throw error;
  }
}

// Each section compares a different pair: what staging would change, what committing would
// change, or a whole new file.
async function sideBytes(root, change) {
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

async function changeSides(root, change) {
  const {left, right} = await sideBytes(root, change);
  return {left: decodeText(left), right: decodeText(right)};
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

const keyOf = change => `${change.section}:${change.path}`;

const columnLabels = {
  unstaged: ['Staged', 'Working tree'],
  staged: ['HEAD', 'Staged'],
  untracked: ['Nothing', 'Working tree']
};

const gitState = ['index', 'HEAD', 'refs'];

function showsChange(root, repository, file) {
  const [top, below] = path.relative(root, file).split(path.sep);
  if (top === '.git') return gitState.includes(below);
  return !repository?.isPathIgnored(file);
}

const sameBytes = (side, bytes) => Boolean(side) && Buffer.isBuffer(side.text) && side.text.equals(bytes);

class WorktreeView {
  static uri = 'atom://difftastic/uncommitted';

  static newURI() { return `${WorktreeView.uri}/${randomUUID()}`; }

  constructor(state = {}) {
    this.uri = state.uri || WorktreeView.newURI();
    this.root = state.root || null;
    this.emitter = new Emitter();
    this.changes = [];
    this.bases = new Map();
    this.picks = new Map();
    this.element = diffUiFor({
      title: 'Difftastic uncommitted',
      reload: () => this.read(),
      sections: []
    });
    this.element.setAttribute('aria-label', 'Difftastic uncommitted changes');
    if (this.root) this.load();
  }

  getElement() { return this.element; }
  getTitle() { return 'Difftastic: Uncommitted'; }
  onDidChangeTitle(callback) { return this.emitter.on('did-change-title', callback); }
  getURI() { return this.uri; }
  getDefaultLocation() { return 'center'; }
  getAllowedLocations() { return ['center']; }
  serialize() { return {deserializer: 'DifftasticUncommitted', uri: this.uri, root: this.root}; }

  destroy() {
    this.unwatch();
    this.element.destroy();
    this.emitter.dispose();
  }

  watch() {
    if (this.watched === this.root) return;
    this.unwatch();
    const root = this.root;
    const repository = repositoryForRoot(root);
    this.watched = root;
    this.watcher = watchPath(root, {}, events => {
      if (events.some(event => showsChange(root, repository, event.path))) this.element.changed();
    });
  }

  unwatch() {
    this.watcher?.then(watcher => watcher.dispose());
    this.watcher = null;
    this.watched = null;
  }

  // A file whose two versions did not change keeps its entry, so its comparison and its picked
  // lines survive a reload.
  load() {
    const reading = this.read();
    this.element.update({title: `Uncommitted: ${this.root}`, sections: reading});
    return reading.then(() => {}, () => {});
  }

  async read() {
    const request = Symbol('read');
    this.request = request;
    const changes = await uncommittedChanges(this.root);
    const sides = await Promise.all(changes.map(change => sideBytes(this.root, change)));
    if (this.request !== request) return new Promise(() => {});
    this.watch();
    const bases = new Map(changes.map((change, index) => {
      const known = this.bases.get(keyOf(change));
      const {left, right} = sides[index];
      const kept = known && (known.old ? sameBytes(known.old, left) : !left.length) &&
        (known.new ? sameBytes(known.new, right) : change.status === 'D');
      return [keyOf(change), kept ? known : this.baseEntry(change, left, right)];
    }));
    for (const key of this.picks.keys()) {
      if (bases.get(key) !== this.bases.get(key)) this.picks.delete(key);
    }
    this.changes = changes;
    this.bases = bases;
    return this.sections();
  }

  baseEntry(change, left, right) {
    const [oldLabel, newLabel] = columnLabels[change.section];
    const added = change.section === 'untracked' || change.status === 'A';
    const oldPath = change.section === 'staged' ? change.original || change.path : change.path;
    return {
      key: keyOf(change),
      ...(added ? {} : {old: {path: oldPath, text: left, label: oldLabel}}),
      ...(change.status === 'D' ? {} : {new: {path: change.path, text: right, label: newLabel}}),
      open: () => atom.workspace.open(path.join(this.root, change.path), {searchAllPanes: true})
    };
  }

  sections() {
    return Object.entries(sections).map(([name, label]) => ({
      label,
      files: this.changes.filter(change => change.section === name).map(change => this.entry(change))
    }));
  }

  refresh() {
    this.element.update({sections: this.sections()});
  }

  entry(change) {
    const base = this.bases.get(keyOf(change));
    const staged = change.section === 'staged';
    const verb = staged ? 'Unstage' : 'Stage';
    const counterpart = this.changes.find(other => other.path === change.path && other.section !== change.section);
    const fileActions = [
      {label: `${verb} this file`, primary: true, title: staged ? 'git restore --staged this file' : 'git add this file',
        run: () => this.applyFile(change)},
      ...(counterpart ? [{
        label: counterpart.section === 'staged' ? 'also has staged changes' : 'also has unstaged changes',
        link: true, run: () => this.element.select(keyOf(counterpart))
      }] : [])
    ];
    if (change.section === 'untracked') return {...base, actions: fileActions};
    const pick = this.picks.get(keyOf(change));
    const lineActions = pick ? [{
      label: `${verb} ${pick.lines.length} ${pick.lines.length === 1 ? 'line' : 'lines'}`, primary: true,
      title: `${verb} only the selected lines`, run: () => this.applyRows(change, pick.fileRows, pick.rows)
    }] : [];
    return {
      ...base,
      actions: [...lineActions, ...fileActions],
      lines: {marker: staged ? '−' : '+', onPick: picked => this.pick(change, picked)},
      chunkActions: [{label: `${verb} this chunk`, run: chunk => this.applyRows(change, chunk.fileRows, chunk.rows)}]
    };
  }

  pick(change, picked) {
    if (picked.lines.length) this.picks.set(keyOf(change), picked);
    else this.picks.delete(keyOf(change));
    this.refresh();
  }

  async applyRows(change, fileRows, rows) {
    try {
      await applySelectedLines(this.root, change, fileRows, new Set(rows.map(rowKey)));
    } catch (error) {
      throw new Error(`Could not ${change.section === 'staged' ? 'unstage' : 'stage'} those lines in ${change.path}. ${error.message}`);
    }
    await this.loadFollowing(change);
  }

  async applyFile(change) {
    const staged = change.section === 'staged';
    try {
      await (staged ? unstageFile : stageFile)(this.root, change);
    } catch (error) {
      throw new Error(`Could not ${staged ? 'unstage' : 'stage'} ${change.path}. ${error.message}`);
    }
    await this.loadFollowing(change);
  }

  async loadFollowing(change) {
    await this.load();
    const moved = this.changes.find(other => other.path === change.path && other.section !== change.section);
    if (moved && !this.bases.has(keyOf(change))) this.element.select(keyOf(moved));
  }
}

module.exports = {
  WorktreeView, uncommittedChanges, changeSides, stageFile, unstageFile, applySelectedLines,
  mergeSelection, revertSelection, rowKey, parseStatus, sections
};
