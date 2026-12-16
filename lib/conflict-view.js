'use strict';

const fs = require('fs').promises;
const path = require('path');
const {Emitter} = require('atom');
const {randomUUID} = require('crypto');
const ReviewView = require('./review-view');
const {diffRows} = require('./diff');
const {difference, sides, changes, suggestion, toggle, basePicks, blockRows} = require('./conflict-solver');
const {workingTreeConflicts} = require('./conflicts');
const {repositoryForRoot, watchRepository} = require('./workspace-repo');

const {el, button} = ReviewView;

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
    this.render();
    this.compare();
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
    for (const file of files) {
      file.comparison = [file.path, file.base, file.ours, file.theirs].join('\0');
      wanted.add(file.comparison);
      const known = this.comparisons.get(file.comparison);
      if (known && !(known.pending && known.request?.signal.aborted)) continue;
      const entry = {pending: true, request};
      this.comparisons.set(file.comparison, entry);
      const side = text => ({text, bytes: Buffer.from(text, 'utf8')});
      const run = (left, right) => diffRows({filename: file.path, status: 'modified'},
        side(left), side(right), difft, request?.signal);
      const settle = result => {
        if (this.comparisons.get(file.comparison) !== entry || request?.signal.aborted) return;
        this.comparisons.set(file.comparison, result);
        this.render();
      };
      Promise.all([
        run(file.theirs, file.ours),
        ...(file.base === null ? [] : [run(file.base, file.ours), run(file.base, file.theirs)])
      ]).then(
        ([rows, oursFromBase, theirsFromBase]) => settle({rows, oursFromBase, theirsFromBase}),
        error => settle({error: error.message}));
    }
    for (const key of this.comparisons.keys()) {
      if (!wanted.has(key)) this.comparisons.delete(key);
    }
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
    return {lines, sides: conflict.solved.sides, list, owners, chosen, ...suggestion(lines, picks)};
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
    const complete = this.conflicts.filter(conflict => !conflict.reason && this.solve(conflict).open === 0).length;
    const meta = el('div', 'dpr-meta');
    meta.append(el('span', null, `${this.conflicts.length} ${this.conflicts.length === 1 ? 'conflict' : 'conflicts'}`),
      el('span', 'dpr-added-text', `${complete} with a complete suggestion`));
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
      item.title = conflict.line ? `${conflict.path}:${conflict.line}` : conflict.path;
      if (conflict === this.selected) item.setAttribute('aria-current', 'true');
      const [name] = conflict.path.split('/').reverse();
      const label = el('span', 'dpr-file-label');
      label.append(el('span', 'dpr-file-name', name));
      const where = conflict.line ? `line ${conflict.line}`
        : conflict.total > 1 ? `conflict ${conflict.index + 1} of ${conflict.total}` : '';
      if (where) label.append(el('span', 'dpr-dir', where));
      item.append(this.statusMark(conflict), label);
      row.append(item);
      list.append(row);
    }
    this.sidebar.append(title, list);
    this.sidebar.scrollTop = scrollTop;
  }

  statusMark(conflict) {
    const solved = conflict.reason ? {} : this.solve(conflict);
    const complete = solved.open === 0;
    const mark = el('span', `dpr-file-badge ${complete ? 'dpr-file-A' : 'dpr-file-D'}`, complete ? '✓' : '!');
    if (complete) mark.title = 'Has a complete suggestion';
    else if (solved.open) mark.title = `${solved.open} ${solved.open === 1 ? 'spot needs' : 'spots need'} a choice`;
    else if (solved.pending) mark.title = 'Comparing the two sides';
    else mark.title = 'Needs a manual merge';
    mark.setAttribute('aria-label', mark.title);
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
    if (this.root && conflict.line) {
      const link = button(`${conflict.path}:${conflict.line}`, 'dpr-conflict-link',
        () => this.openInEditor(conflict));
      link.title = 'Open this conflict in the editor';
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

    const names = this.names(conflict);
    const solved = this.solve(conflict);
    const both = el('div', 'dpr-conflict-sides');
    both.append(this.sideText(conflict, solved, 'theirs', names.theirs),
      this.sideText(conflict, solved, 'ours', names.ours));
    this.content.append(both);

    if (solved.pending) this.content.append(el('p', 'dpr-muted', 'Comparing the two sides...'));
    else if (solved.error) this.content.append(el('p', 'dpr-muted', solved.error));
    else this.content.append(this.suggestionBlock(conflict, solved, names));
  }

  sideText(conflict, solved, side, title) {
    const wrapper = el('div', `dpr-conflict-side dpr-${side}`);
    wrapper.append(el('h4', 'dpr-conflict-side-title', title));
    const [from, to] = conflict.ranges[side];
    if (to < from) {
      wrapper.append(el('p', 'dpr-muted dpr-merge-nothing', 'Nothing here on this side.'));
    } else if (!solved.sides) {
      wrapper.append(el('pre', 'dpr-merge-text', conflict[side]));
    } else {
      const text = el('div', 'dpr-merge-text');
      for (const line of solved.sides[side]) {
        const node = el('div', 'dpr-merge-line');
        for (const part of line) {
          node.append(part.piece
            ? this.markNode(solved, side, solved.owners.get(part.piece.join(':')), part.text)
            : el('span', null, part.text));
        }
        text.append(node);
      }
      wrapper.append(text);
    }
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
    if (index in solved.chosen) node.classList.add('is-chosen');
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
        {initialLine: Math.max(0, conflict.line - 1), initialColumn: 0, searchAllPanes: true});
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

module.exports = ConflictView;
