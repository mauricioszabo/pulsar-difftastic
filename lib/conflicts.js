'use strict';

const fs = require('fs').promises;
const path = require('path');
const {Emitter} = require('atom');
const {randomUUID} = require('crypto');
const {diffRows} = require('./diff');
const {difference, sides, resolution, changes, suggestion, toggle, basePicks, blockRows} = require('./conflict-solver');
const {run, decodeText, withTempFiles, gitOutput, repositoryForRoot, watchRepository} = require('./git');
const {el, button} = require('./diff-view');

const stages = {base: 1, ours: 2, theirs: 3};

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

const stateLabels = {merge: 'Merge', rebase: 'Rebase', 'cherry-pick': 'Cherry-pick', remote: 'Pull request'};

class ConflictView {
  static uri = 'atom://difftastic/conflicts';

  static newURI() { return `${ConflictView.uri}/${randomUUID()}`; }

  constructor(state = {}) {
    this.uri = state.uri || ConflictView.newURI();
    this.root = state.root || null;
    this.emitter = new Emitter();
    this.element = el('section', 'difftastic');
    this.element.setAttribute('aria-label', 'Difftastic conflicts');
    this.conflicts = [];
    this.labels = {ours: 'Ours', theirs: 'Theirs'};
    this.comparisons = new Map();
    this.picks = new Map();
    this.selected = null;

    const header = el('header', 'dpr-header');
    const brand = el('div', 'dpr-brand');
    const mark = el('span', 'dpr-mark', '±');
    mark.setAttribute('aria-hidden', 'true');
    brand.append(mark, el('span', null, 'Difftastic conflicts'));
    this.actions = el('div', 'dpr-actions');
    header.append(brand, el('div', 'dpr-address-form'), this.actions);

    this.summary = el('div', 'dpr-summary');
    this.error = el('div', 'dpr-error');
    this.error.setAttribute('role', 'alert');
    this.error.hidden = true;
    const layout = el('div', 'dpr-layout');
    this.sidebar = el('nav', 'dpr-sidebar');
    this.sidebar.setAttribute('aria-label', 'Conflicted files');
    this.content = el('main', 'dpr-content');
    layout.append(this.sidebar, this.content);
    this.element.append(header, this.summary, this.error, layout);
    this.render();
    if (this.root) this.load();
  }

  getElement() { return this.element; }
  getTitle() { return 'Difftastic: Conflicts'; }
  onDidChangeTitle(callback) { return this.emitter.on('did-change-title', callback); }
  getURI() { return this.uri; }
  getDefaultLocation() { return 'center'; }
  getAllowedLocations() { return ['center']; }
  serialize() { return {deserializer: 'DifftasticConflicts', uri: this.uri, root: this.root}; }

  destroy() {
    this.request?.abort();
    this.unwatch();
    this.emitter.dispose();
    this.element.remove();
  }

  // Resolving a conflict from the editor or the terminal should empty this view on its own. A
  // remote conflict has no working tree behind it, so there is nothing to watch.
  watch() {
    const repository = !this.remote && this.root && repositoryForRoot(this.root);
    if (!repository || repository === this.watched) return;
    this.watcher?.dispose();
    this.watched = repository;
    this.watcher = watchRepository(repository, () => this.reloadSoon());
  }

  unwatch() {
    clearTimeout(this.reloadTimer);
    this.reloadTimer = null;
    this.watcher?.dispose();
    this.watcher = null;
    this.watched = null;
  }

  reloadSoon() {
    clearTimeout(this.reloadTimer);
    this.reloadTimer = setTimeout(() => {
      this.reloadTimer = null;
      this.load({quiet: true});
    }, 250);
  }

  showError(message = '') {
    this.error.textContent = message;
    this.error.hidden = !message;
  }

  // A remote PR/MR supplies its conflicts directly; the working tree reads them from git.
  adopt({state, labels, conflicts, title}) {
    this.state = state;
    this.labels = labels;
    this.remote = state === 'remote';
    this.title = title;
    this.loading = false;
    const previous = this.selected?.key;
    const seen = new Map();
    // One entry per conflicting region, not per file: a file can hold several unrelated ones.
    this.conflicts = conflicts.flatMap(file => (file.reason
      ? [{key: file.path, path: file.path, reason: file.reason}]
      : file.regions.map((region, index) => {
        const text = [file.path, region.ours, region.theirs].join('\0');
        seen.set(text, (seen.get(text) || 0) + 1);
        return {...region, file, key: `${text}\0${seen.get(text)}`, index, total: file.regions.length};
      })));
    this.selected = this.conflicts.find(conflict => conflict.key === previous) ||
      this.conflicts.find(conflict => !conflict.reason) || this.conflicts[0] || null;
    this.compare();
    this.render();
  }

  async load({quiet = false} = {}) {
    this.request?.abort();
    const request = new AbortController();
    this.request = request;
    this.loading = !quiet;
    this.showError();
    if (!quiet) this.render();
    try {
      const result = await workingTreeConflicts(this.root);
      if (request.signal.aborted) return;
      this.adopt(result);
      this.watch();
    } catch (error) {
      if (request.signal.aborted) return;
      this.loading = false;
      this.showError(error.message);
      this.render();
    }
  }

  compare() {
    const request = this.request;
    const difft = atom.config.get('difftastic.difftPath');
    const files = new Set(this.conflicts.map(conflict => conflict.file).filter(Boolean));
    const wanted = new Set();
    const side = text => ({text, bytes: Buffer.from(text, 'utf8')});
    const start = (key, file, pairs, named) => {
      wanted.add(key);
      const known = this.comparisons.get(key);
      if (known && !(known.pending && known.request?.signal.aborted)) return;
      const entry = {pending: true, request};
      this.comparisons.set(key, entry);
      const settle = result => {
        if (this.comparisons.get(key) !== entry || request?.signal.aborted) return;
        this.comparisons.set(key, result);
        this.render();
      };
      Promise.all(pairs.map(([left, right]) => diffRows({filename: file.path, status: 'modified'},
        side(left), side(right), difft, request?.signal)))
        .then(results => settle(named(results)), error => settle({error: error.message}));
    };
    for (const file of files) {
      file.comparison = [file.path, file.base, file.ours, file.theirs].join('\0');
      start(file.comparison, file,
        [[file.theirs, file.ours], ...(file.base === null ? [] : [[file.base, file.ours], [file.base, file.theirs]])],
        ([rows, oursFromBase, theirsFromBase]) => ({rows, oursFromBase, theirsFromBase}));
      if (typeof file.resolved !== 'string') continue;
      file.resolution = ['resolved', file.path, file.ours, file.theirs, file.resolved].join('\0');
      start(file.resolution, file, [[file.theirs, file.resolved], [file.ours, file.resolved]],
        ([fromTheirs, fromOurs]) => ({fromTheirs, fromOurs}));
    }
    for (const key of this.comparisons.keys()) {
      if (!wanted.has(key)) this.comparisons.delete(key);
    }
  }

  resolve(conflict) {
    const comparison = this.comparisons.get(conflict.file.resolution) || {pending: true};
    if (!comparison.fromTheirs) return comparison;
    conflict.resolution ||= resolution(
      blockRows(comparison.fromTheirs, conflict.ranges.theirs, conflict.resolved.range),
      blockRows(comparison.fromOurs, conflict.ranges.ours, conflict.resolved.range));
    return conflict.resolution;
  }

  solve(conflict) {
    const comparison = this.comparisons.get(conflict.file.comparison) || {pending: true};
    if (!comparison.rows) return comparison;
    if (!conflict.solved) {
      const rows = blockRows(comparison.rows, conflict.ranges.theirs, conflict.ranges.ours);
      conflict.solved = {
        lines: difference(rows),
        sides: sides(rows),
        settled: comparison.oursFromBase ? basePicks(rows, comparison.oursFromBase, comparison.theirsFromBase) : {}
      };
    }
    const {lines, settled} = conflict.solved;
    const chosen = this.picks.get(conflict.key) || {};
    const picks = {...settled, ...chosen};
    const list = changes(lines, picks);
    const owners = new Map();
    list.forEach((change, index) => {
      for (const [row, column] of change.pieces) owners.set(`${row}:${column}`, index);
    });
    return {lines, sides: conflict.solved.sides, list, owners, settled, ...suggestion(lines, picks)};
  }

  pick(conflict, index, value) {
    this.picks.set(conflict.key, {...this.picks.get(conflict.key), [index]: value});
    const top = this.content.scrollTop;
    this.render();
    this.content.scrollTop = top;
  }

  names(conflict) {
    return {
      ours: conflict.labels?.ours || this.labels.ours,
      theirs: conflict.labels?.theirs || this.labels.theirs
    };
  }

  render() {
    this.renderHeader();
    this.renderFiles();
    this.renderContent();
  }

  renderHeader() {
    this.actions.replaceChildren();
    if (this.root) this.actions.append(button('Reload', 'dpr-button', () => this.load()));
    this.summary.replaceChildren();
    this.summary.hidden = this.loading || !this.conflicts.length;
    if (this.summary.hidden) return;
    const titleRow = el('div', 'dpr-summary-title');
    const kind = stateLabels[this.state] || 'Merge';
    titleRow.append(el('span', 'dpr-state dpr-state-open', kind),
      el('h2', null, this.title || this.root || 'Conflicts'));
    const resolved = this.conflicts.filter(conflict => this.isResolved(conflict)).length;
    const complete = this.conflicts.filter(conflict =>
      !conflict.reason && !this.isResolved(conflict) && this.solve(conflict).open === 0).length;
    const meta = el('div', 'dpr-meta');
    meta.append(el('span', null, `${this.conflicts.length} ${this.conflicts.length === 1 ? 'conflict' : 'conflicts'}`),
      el('span', 'dpr-added-text', `${complete} with a complete suggestion`));
    if (resolved) meta.append(el('span', 'dpr-muted', `${resolved} already resolved in the file`));
    this.summary.append(titleRow, meta);
  }

  renderFiles() {
    const scrollTop = this.sidebar.scrollTop;
    this.sidebar.replaceChildren();
    this.sidebar.hidden = !this.conflicts.length;
    if (this.sidebar.hidden) return;
    const title = el('div', 'dpr-sidebar-title');
    title.append(el('span', null, 'Conflicts'), el('span', 'dpr-count', this.conflicts.length));
    const list = el('ul', 'dpr-file-list');
    for (const conflict of this.conflicts) {
      const row = el('li');
      const item = button('', 'dpr-file', () => {
        this.selected = conflict;
        this.content.scrollTop = 0;
        this.render();
      });
      const line = this.lineOf(conflict);
      item.title = line ? `${conflict.path}:${line}` : conflict.path;
      if (conflict === this.selected) item.setAttribute('aria-current', 'true');
      const [name] = conflict.path.split('/').reverse();
      const label = el('span', 'dpr-file-label');
      label.append(el('span', 'dpr-file-name', name));
      const where = line ? `line ${line}`
        : conflict.total > 1 ? `conflict ${conflict.index + 1} of ${conflict.total}` : '';
      if (where) label.append(el('span', 'dpr-dir', where));
      item.append(this.statusMark(conflict), label);
      row.append(item);
      list.append(row);
    }
    this.sidebar.append(title, list);
    this.sidebar.scrollTop = scrollTop;
  }

  isResolved(conflict) {
    return Boolean(conflict.resolved);
  }

  lineOf(conflict) {
    return conflict.line || conflict.resolved?.line || 0;
  }

  statusMark(conflict) {
    if (this.isResolved(conflict)) return this.badge('dpr-file-A icon icon-check', '', 'Already resolved in the file');
    const solved = conflict.reason ? {} : this.solve(conflict);
    if (solved.open === 0) return this.badge('dpr-file-M icon icon-gist-fork', '', 'Can be resolved with the suggestion');
    if (solved.open) return this.badge('dpr-file-D', '!', `${solved.open} ${solved.open === 1 ? 'spot needs' : 'spots need'} a choice`);
    return this.badge('dpr-file-D', '!', solved.pending ? 'Comparing the two sides' : 'Needs a manual merge');
  }

  badge(className, text, title) {
    const mark = el('span', `dpr-file-badge ${className}`, text);
    mark.title = title;
    mark.setAttribute('aria-label', title);
    return mark;
  }

  renderContent() {
    this.content.replaceChildren();
    if (this.loading) return this.message('Reading conflicts...');
    if (!this.conflicts.length) {
      return this.message('No conflicts', this.root ? 'This repository has no conflicted files.' : '');
    }
    if (!this.selected) return this.message('Select a conflict');
    this.renderConflict(this.selected);
  }

  message(title, description = '') {
    const empty = el('div', 'dpr-empty');
    empty.append(el('h3', null, title));
    if (description) empty.append(el('p', null, description));
    this.content.append(empty);
  }

  renderConflict(conflict) {
    const toolbar = el('div', 'dpr-file-toolbar');
    const name = el('div', 'dpr-current-file');
    const line = this.lineOf(conflict);
    if (this.root && line) {
      const link = button(`${conflict.path}:${line}`, 'dpr-conflict-link', () => this.openInEditor(conflict));
      link.title = 'Open this spot in the editor';
      name.append(link);
    } else {
      name.append(el('code', null, conflict.path));
    }
    if (conflict.total > 1) {
      name.append(el('span', 'dpr-muted', ` conflict ${conflict.index + 1} of ${conflict.total}`));
    }
    toolbar.append(name);
    this.content.append(toolbar);

    if (conflict.reason) return this.message('Manual merge', conflict.reason);
    if (this.isResolved(conflict)) return this.renderResolved(conflict);

    const names = this.names(conflict);
    const solved = this.solve(conflict);
    const paint = side => part => (part.piece
      ? this.markNode(solved, side, solved.owners.get(part.piece.join(':')), part.text)
      : el('span', null, part.text));
    const both = el('div', 'dpr-conflict-sides');
    both.append(this.sideText(conflict, 'theirs', names.theirs, solved.sides?.theirs, paint('theirs')),
      this.sideText(conflict, 'ours', names.ours, solved.sides?.ours, paint('ours')));
    this.content.append(both);

    if (solved.pending) this.content.append(el('p', 'dpr-muted', 'Comparing the two sides...'));
    else if (solved.error) this.content.append(el('p', 'dpr-muted', solved.error));
    else this.content.append(this.suggestionBlock(conflict, solved, names));
  }

  renderResolved(conflict) {
    const names = this.names(conflict);
    const result = this.resolve(conflict);
    const paint = part => ('dropped' in part
      ? el('span', 'dpr-merge-mark is-dropped', part.dropped)
      : el('span', null, part.kept));
    const both = el('div', 'dpr-conflict-sides');
    both.append(this.sideText(conflict, 'theirs', names.theirs, result.theirs, paint),
      this.sideText(conflict, 'ours', names.ours, result.ours, paint));
    this.content.append(both);

    const section = el('section', 'dpr-merge');
    const bar = el('div', 'dpr-conflict-apply');
    bar.append(el('h4', 'dpr-merge-title', 'Resolved as'), el('span', 'dpr-muted', 'This is what the file has now.'));
    section.append(bar);
    const [from, to] = conflict.resolved.range;
    if (to < from) {
      section.append(el('p', 'dpr-muted dpr-merge-nothing', 'Nothing: the file has no text in this spot.'));
    } else if (result.error) {
      section.append(el('p', 'dpr-muted dpr-merge-nothing', result.error));
    } else if (!result.lines) {
      section.append(el('pre', 'dpr-merge-text', conflict.resolved.text));
    } else {
      section.append(this.textLines(result.lines, piece => this.originNode(names, piece)));
    }
    this.content.append(section);
  }

  originNode(names, piece) {
    const [[origin, text]] = Object.entries(piece);
    if (origin === 'both') return el('span', null, text);
    const node = el('span', `dpr-merge-from dpr-merge-from-${origin}`, text);
    node.title = origin === 'new' ? 'In neither side' : `Only in ${names[origin]}`;
    return node;
  }

  textLines(lines, paint) {
    const text = el('div', 'dpr-merge-text');
    for (const line of lines) {
      const node = el('div', 'dpr-merge-line');
      for (const part of line) node.append(paint(part));
      text.append(node);
    }
    return text;
  }

  sideText(conflict, side, title, lines, paint) {
    const wrapper = el('div', `dpr-conflict-side dpr-${side}`);
    wrapper.append(el('h4', 'dpr-conflict-side-title', title));
    const [from, to] = conflict.ranges[side];
    if (to < from) wrapper.append(el('p', 'dpr-muted dpr-merge-nothing', 'Nothing here on this side.'));
    else if (!lines) wrapper.append(el('pre', 'dpr-merge-text', conflict[side]));
    else wrapper.append(this.textLines(lines, paint));
    return wrapper;
  }

  suggestionBlock(conflict, solved, names) {
    const section = el('section', 'dpr-merge');
    const bar = el('div', 'dpr-conflict-apply');
    const status = solved.open
      ? `${solved.open} ${solved.open === 1 ? 'spot needs' : 'spots need'} a choice: click the version to keep.`
      : 'Click a colored piece to leave it out or put it back.';
    bar.append(el('h4', 'dpr-merge-title', 'Suggested merge'), el('span', 'dpr-muted', status),
      this.useButton(conflict, solved));

    const text = el('div', 'dpr-merge-text');
    solved.lines.forEach((line, row) => {
      const node = el('div', 'dpr-merge-line');
      line.forEach((piece, column) => {
        node.append(this.pieceNode(conflict, solved, names, piece, solved.owners.get(`${row}:${column}`)));
      });
      text.append(node);
    });
    section.append(bar, text);
    return section;
  }

  isKept(change, side) {
    return change.pick === side || change.pick === 'both';
  }

  markNode(solved, side, index, text) {
    const change = solved.list[index];
    const node = el('span', `dpr-merge-mark dpr-merge-${side}`, text);
    if (change.pick === null) node.classList.add('is-open');
    else if (!this.isKept(change, side)) node.classList.add('is-dropped');
    if (change.kind === 'clash' && !(index in solved.settled)) node.classList.add('is-choice');
    return node;
  }

  pieceNode(conflict, solved, names, piece, index) {
    const [[kind, text]] = Object.entries(piece);
    if (index === undefined) return el('span', kind === 'moved' ? 'dpr-merge-moved' : null, text);

    const change = solved.list[index];
    const side = kind === 'added' ? 'ours' : 'theirs';
    const kept = this.isKept(change, side);
    const node = this.markNode(solved, side, index, text);
    node.classList.add('dpr-merge-piece');
    if (change.pick === null) node.title = `Use ${names[side]} version`;
    else if (kept) node.title = `Only in ${names[side]}. Click to leave it out.`;
    else node.title = `Only in ${names[side]}, left out. Click to put it back.`;
    node.setAttribute('role', 'button');
    node.setAttribute('aria-pressed', String(kept));
    node.tabIndex = 0;
    const choose = () => this.pick(conflict, index, toggle(change.pick, side));
    node.addEventListener('click', choose);
    node.addEventListener('keydown', event => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      choose();
    });
    return node;
  }

  useButton(conflict, solved) {
    if (this.remote) {
      const copy = button('Copy suggestion', 'dpr-button', () => atom.clipboard.write(solved.text));
      copy.title = 'Resolve this in your checkout: nothing is written to the server.';
      copy.disabled = solved.open > 0;
      return copy;
    }
    const use = button(conflict.line ? 'Use this suggestion' : 'No longer in the file', 'dpr-button dpr-primary',
      () => this.apply(conflict, solved.text));
    use.title = conflict.line
      ? 'Replaces just this conflict block in the file and leaves the file unstaged.'
      : 'The file no longer holds this block as shown here. It was resolved or edited.';
    use.disabled = !conflict.line || solved.open > 0;
    return use;
  }

  async openInEditor(conflict) {
    try {
      await atom.workspace.open(path.join(this.root, conflict.path),
        {initialLine: Math.max(0, this.lineOf(conflict) - 1), initialColumn: 0, searchAllPanes: true});
    } catch (error) {
      this.showError(error.message);
    }
  }

  // Only this conflict's markers are replaced; any other conflict in the file is left alone.
  async apply(conflict, text) {
    const file = path.join(this.root, conflict.path);
    try {
      const lines = (await fs.readFile(file, 'utf8')).split('\n');
      const start = conflict.line - 1;
      const end = lines.findIndex((line, index) => index > start && line.startsWith('>>>>>>>'));
      const block = end < 0 ? [] : lines.slice(start + 1, end);
      const middle = block.indexOf('=======');
      const base = block.findIndex(line => line.startsWith('|||||||'));
      const ours = block.slice(0, base < 0 ? middle : base).join('\n');
      const theirs = block.slice(middle + 1).join('\n');
      if (!lines[start]?.startsWith('<<<<<<<') || middle < 0 || ours !== conflict.ours || theirs !== conflict.theirs) {
        throw new Error('The file no longer holds this conflict as shown here.');
      }
      lines.splice(start, end - start + 1, ...(text ? text.split('\n') : []));
      await fs.writeFile(file, lines.join('\n'));
      this.showError('');
      await this.load();
    } catch (error) {
      this.showError(`Could not update ${conflict.path}. ${error.message}`);
    }
  }
}

module.exports = {
  ConflictView, mergeState, conflictedFiles, conflictStages, workingTreeConflicts, remoteConflicts, movedRange
};
