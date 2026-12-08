'use strict';

const fs = require('fs').promises;
const {Emitter} = require('atom');
const {randomUUID} = require('crypto');
const ReviewView = require('./review-view');
const {diffTexts, segments} = require('./diff');
const {proposeMerge} = require('./merge');
const {workingTreeConflicts} = require('./conflicts');
const {repositoryForRoot, watchRepository} = require('./workspace-repo');

const {el, button, sides} = ReviewView;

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
    this.proposals = new Map();
    this.tabs = new Map();
    this.selected = null;
    this.applied = new Set();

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
    // One entry per conflicting region, not per file: a file can hold several unrelated ones.
    this.conflicts = conflicts.flatMap(file => file.reason
      ? [{key: file.path, path: file.path, reason: file.reason}]
      : file.regions.map((region, index) => ({
        ...region,
        key: `${file.path}#${index}`,
        index,
        total: file.regions.length
      })));
    this.selected = this.conflicts.find(conflict => !conflict.reason) || this.conflicts[0] || null;
    this.render();
    this.propose();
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

  propose() {
    const request = this.request;
    const difft = atom.config.get('difftastic.difftPath');
    for (const conflict of this.conflicts) {
      if (conflict.reason || this.proposals.has(conflict.key)) continue;
      this.proposals.set(conflict.key, {pending: true});
      proposeMerge(conflict, conflict.path, difft, request?.signal)
        .then(result => {
          if (request && request.signal.aborted) return;
          this.proposals.set(conflict.key, result);
          this.render();
        })
        .catch(error => {
          if (request && request.signal.aborted) return;
          this.proposals.set(conflict.key, {status: 'unverified', reason: error.message});
          this.render();
        });
    }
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
    const clean = this.conflicts.filter(conflict => this.proposals.get(conflict.path)?.status === 'clean').length;
    const meta = el('div', 'dpr-meta');
    meta.append(el('span', null, `${this.conflicts.length} conflicted ${this.conflicts.length === 1 ? 'file' : 'files'}`),
      el('span', 'dpr-added-text', `${clean} can be merged`));
    this.summary.append(titleRow, meta);
  }

  renderFiles() {
    const scrollTop = this.sidebar.scrollTop;
    this.sidebar.replaceChildren();
    this.sidebar.hidden = !this.conflicts.length;
    if (this.sidebar.hidden) return;
    const title = el('div', 'dpr-sidebar-title');
    title.append(el('span', null, 'Conflicted files'), el('span', 'dpr-count', this.conflicts.length));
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
    const proposal = conflict.reason ? null : this.proposals.get(conflict.key);
    const clean = proposal?.status === 'clean';
    const mark = el('span', `dpr-file-badge ${clean ? 'dpr-file-A' : 'dpr-file-D'}`, clean ? '✓' : '!');
    mark.title = clean ? 'Can be merged automatically' : 'Needs a manual merge';
    mark.setAttribute('aria-label', mark.title);
    return mark;
  }

  renderContent() {
    this.content.replaceChildren();
    if (this.loading) return this.message('Reading conflicts...');
    if (!this.conflicts.length) {
      return this.message('No conflicts', this.root ? 'This repository has no conflicted files.' : '');
    }
    if (!this.selected) return this.message('Select a conflicted file');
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
      name.append(el('span', 'dpr-muted', `conflict ${conflict.index + 1} of ${conflict.total}`));
    }
    toolbar.append(name);
    this.content.append(toolbar);

    if (conflict.reason) return this.message('Manual merge', conflict.reason);

    const proposal = this.proposals.get(conflict.key) || {pending: true};
    // What each side did is the comparison that settles a conflict, so it leads and shows both.
    const panes = [
      ['changes', 'What each side changed'],
      ['compare', `${this.labels.ours} vs ${this.labels.theirs}`, conflict.ours, conflict.theirs]
    ];
    if (proposal.status === 'clean') panes.push(['merged', 'Proposed', conflict.ours, proposal.text]);

    const active = this.tabs.get(conflict.key) && panes.some(pane => pane[0] === this.tabs.get(conflict.key))
      ? this.tabs.get(conflict.key) : 'changes';
    const strip = el('div', 'dpr-conflict-tabs');
    for (const [key, label] of panes) {
      const tab = button(label, 'dpr-button', () => {
        this.tabs.set(conflict.key, key);
        this.renderContent();
      });
      tab.setAttribute('aria-pressed', String(key === active));
      if (key === 'merged') tab.classList.add('dpr-primary');
      strip.append(tab);
    }
    name.append(strip);

    if (proposal.pending) this.content.append(el('p', 'dpr-muted', 'Checking whether this can be merged...'));
    else if (proposal.status !== 'clean') this.content.append(el('p', 'dpr-muted', proposal.reason));
    else this.content.append(this.applyRow(conflict, proposal));

    if (active === 'changes') {
      const both = el('div', 'dpr-conflict-sides');
      both.append(
        this.renderPanes(conflict, conflict.base, conflict.ours, 'ours'),
        this.renderPanes(conflict, conflict.base, conflict.theirs, 'theirs'));
      this.content.append(both);
      return;
    }
    const [, , left, right] = panes.find(pane => pane[0] === active);
    this.content.append(this.renderPanes(conflict, left, right, active));
  }

  async openInEditor(conflict) {
    try {
      await atom.workspace.open(require('path').join(this.root, conflict.path),
        {initialLine: Math.max(0, conflict.line - 1), initialColumn: 0, searchAllPanes: true});
    } catch (error) {
      this.showError(error.message);
    }
  }

  applyRow(conflict, proposal) {
    const row = el('div', 'dpr-conflict-apply');
    if (this.remote) {
      row.append(el('span', 'dpr-muted', 'Resolve this in your checkout — nothing is written to the server.'),
        button('Copy merged file', 'dpr-button', () => {
          atom.clipboard.write(proposal.text);
          this.showError('');
        }));
      return row;
    }
    const applied = this.applied.has(conflict.key);
    const apply = button(applied ? 'Applied' : 'Replace this conflict', 'dpr-button dpr-primary',
      () => this.apply(conflict, proposal));
    apply.disabled = applied;
    row.append(el('span', 'dpr-muted', 'Replaces just this conflict block, leaving the file unstaged.'), apply);
    return row;
  }

  // Only this conflict's markers are replaced; any other conflict in the file is left alone.
  async apply(conflict, proposal) {
    const file = require('path').join(this.root, conflict.path);
    try {
      const lines = (await fs.readFile(file, 'utf8')).split('\n');
      const start = lines.findIndex((line, index) => index >= conflict.line - 1 && line.startsWith('<<<<<<<'));
      const end = lines.findIndex((line, index) => index > start && line.startsWith('>>>>>>>'));
      if (start < 0 || end < 0) throw new Error('Its conflict markers are no longer in the file.');
      lines.splice(start, end - start + 1, ...proposal.text.split('\n'));
      await fs.writeFile(file, lines.join('\n'));
      this.applied.add(conflict.key);
      this.showError('');
      await this.load();
    } catch (error) {
      this.showError(`Could not update ${conflict.path}. ${error.message}`);
    }
  }

  renderPanes(conflict, left, right, key) {
    const wrapper = el('div', 'dpr-conflict-side');
    const titles = {
      compare: [this.labels.ours, this.labels.theirs],
      ours: ['Base', this.labels.ours],
      theirs: ['Base', this.labels.theirs],
      merged: [this.labels.ours, 'Proposed']
    }[key];
    if (key === 'ours' || key === 'theirs') {
      wrapper.append(el('h4', 'dpr-conflict-side-title', `${titles[1]} changed`));
    }
    const diff = el('div', 'dpr-diff is-soft-wrap');
    const heading = el('div', 'dpr-column-labels');
    heading.append(el('span', null, titles[0]), el('span', null, titles[1]));
    diff.append(heading);
    wrapper.append(diff);

    const difft = atom.config.get('difftastic.difftPath');
    const request = this.request;
    const placeholder = el('p', 'dpr-muted', 'Comparing...');
    diff.append(placeholder);
    diffTexts({filename: conflict.path, status: 'modified'},
      {text: left, bytes: Buffer.from(left, 'utf8')},
      {text: right, bytes: Buffer.from(right, 'utf8')}, difft, request?.signal)
      .then(result => {
        if (request && request.signal.aborted) return;
        placeholder.remove();
        if (!result.groups.length) {
          diff.append(el('p', 'dpr-muted', result.note || 'These two versions are identical.'));
          return;
        }
        diff.append(this.buildGrid(result.groups));
      })
      .catch(error => {
        if (request && request.signal.aborted) return;
        placeholder.textContent = error.message;
      });
    return wrapper;
  }

  buildGrid(groups) {
    const grid = el('div', 'dpr-grid');
    let gridRow = 0;
    let blocks = [null, null];
    for (const group of groups) {
      const [firstLeft, firstRight] = group.rows[0];
      const label = group.label || `Line ${firstLeft?.number ?? '—'}  /  Line ${firstRight?.number ?? '—'}`;
      const hunk = el('div', 'dpr-hunk', label);
      hunk.style.gridRow = ++gridRow;
      grid.append(hunk);
      blocks = [null, null];
      for (const row of group.rows) {
        gridRow++;
        const wholeLine = !row[0] || !row[1];
        for (const [index, cell] of row.entries()) {
          if (!cell) {
            const block = blocks[index];
            if (block) {
              block.span++;
              block.element.style.gridRow = `${block.start} / span ${block.span}`;
            } else {
              const element = el('div',
                `dpr-line ${sides[index]} ${index === 1 ? 'is-fully-removed' : 'is-fully-added'}`);
              element.style.gridRow = gridRow;
              element.style.gridColumn = index + 1;
              grid.append(element);
              blocks[index] = {element, start: gridRow, span: 1};
            }
            continue;
          }
          blocks[index] = null;
          const node = this.lineCell(cell, index);
          if (wholeLine) node.classList.add('is-whole-line');
          node.style.gridRow = gridRow;
          node.style.gridColumn = index + 1;
          grid.append(node);
        }
      }
    }
    return grid;
  }

  lineCell(cell, index) {
    const column = el('div', `dpr-line ${sides[index]}`);
    if (cell.changed) column.classList.add(index === 0 ? 'is-removed' : 'is-added');
    const gutter = el('div', 'dpr-gutter');
    gutter.append(el('span', 'dpr-line-number', cell.number));
    const code = el('code', 'dpr-code');
    const text = el('span', 'dpr-code-text');
    for (const piece of segments(cell.text, cell.spans)) {
      text.append(piece.changed ? el('mark', null, piece.text) : document.createTextNode(piece.text));
    }
    code.append(text);
    column.append(gutter, code);
    return column;
  }
}

module.exports = ConflictView;
