'use strict';

const path = require('path');
const {Emitter} = require('atom');
const {randomUUID} = require('crypto');
const ReviewView = require('./review-view');
const {diffTexts} = require('./diff');
const {uncommittedChanges, changeSides, diffStatus, stageFile, unstageFile, applySelectedLines, rowKey,
  descriptions, sections} = require('./worktree');
const {repositoryForRoot, watchRepository} = require('./workspace-repo');

const key = change => `${change.section}:${change.path}`;

const {el, button} = ReviewView;

class WorktreeView {
  static uri = 'atom://difftastic/uncommitted';

  static newURI() { return `${WorktreeView.uri}/${randomUUID()}`; }

  constructor(state = {}) {
    this.uri = state.uri || WorktreeView.newURI();
    this.root = state.root || null;
    this.emitter = new Emitter();
    this.element = el('section', 'difftastic');
    this.element.setAttribute('aria-label', 'Difftastic uncommitted changes');
    this.changes = [];
    this.selected = null;
    this.diffs = new Map();
    this.busy = new Set();
    this.horizontal = [0, 0];
    this.resizeObservers = [];
    this.renderedRows = [];
    this.selectedRows = new Set();
    this.drag = null;

    const header = el('header', 'dpr-header');
    const brand = el('div', 'dpr-brand');
    const mark = el('span', 'dpr-mark', '±');
    mark.setAttribute('aria-hidden', 'true');
    brand.append(mark, el('span', null, 'Difftastic uncommitted'));
    this.actions = el('div', 'dpr-actions');
    header.append(brand, el('div', 'dpr-address-form'), this.actions);

    this.summary = el('div', 'dpr-summary');
    this.error = el('div', 'dpr-error');
    this.error.setAttribute('role', 'alert');
    this.error.hidden = true;
    const layout = el('div', 'dpr-layout');
    this.sidebar = el('nav', 'dpr-sidebar');
    this.sidebar.setAttribute('aria-label', 'Changed files');
    this.content = el('main', 'dpr-content');
    layout.append(this.sidebar, this.content);
    this.element.append(header, this.summary, this.error, layout);
    this.render();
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
    this.request?.abort();
    this.disconnectObservers();
    this.unwatch();
    this.emitter.dispose();
    this.element.remove();
  }

  // Staging from anywhere else — the terminal, another package — should show up here without
  // the user reaching for Reload.
  watch() {
    const repository = this.root && repositoryForRoot(this.root);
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

  // Pulsar reports each changed path separately and sweeps every path on window focus, so the
  // reload waits for the burst to finish. A reload mid-gesture would pull the rows away.
  reloadSoon() {
    clearTimeout(this.reloadTimer);
    this.reloadTimer = setTimeout(() => {
      this.reloadTimer = null;
      // A gesture in progress owns the rows until it finishes.
      if (this.drag || this.busy.size) return this.reloadSoon();
      this.load({quiet: true});
    }, 250);
  }

  showError(message = '') {
    this.error.textContent = message;
    this.error.hidden = !message;
  }

  // A reload the user did not ask for keeps the current rows on screen instead of flashing the
  // loading message, so a save elsewhere does not make the view jump.
  async load({quiet = false} = {}) {
    this.request?.abort();
    const request = new AbortController();
    this.request = request;
    this.loading = !quiet;
    this.showError();
    if (!quiet) this.render();
    try {
      const changes = await uncommittedChanges(this.root);
      if (request.signal.aborted) return;
      this.loading = false;
      this.watch();
      this.changes = changes;
      this.diffs.clear();
      const previous = this.selected && key(this.selected);
      // A staged file keeps its place when its unstaged half is staged away, and the other way round.
      this.selected = changes.find(change => key(change) === previous) ||
        changes.find(change => change.path === this.selected?.path) || changes[0] || null;
      this.render();
    } catch (error) {
      if (request.signal.aborted) return;
      this.loading = false;
      this.showError(error.message);
      this.render();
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
    this.summary.hidden = this.loading || !this.changes.length;
    if (this.summary.hidden) return;
    const titleRow = el('div', 'dpr-summary-title');
    titleRow.append(el('span', 'dpr-state dpr-state-open', 'Uncommitted'),
      el('h2', null, this.root || 'Working tree'));
    const meta = el('div', 'dpr-meta');
    // A file edited both ways is counted in each section, so the totals are per section.
    for (const [name, heading] of Object.entries(sections)) {
      const count = this.changes.filter(change => change.section === name).length;
      const noun = count === 1 ? heading.toLowerCase().replace(/s$/, '') : heading.toLowerCase();
      if (count) meta.append(el('span', null, `${count} ${noun}`));
    }
    this.summary.append(titleRow, meta);
  }

  renderFiles() {
    const scrollTop = this.sidebar.scrollTop;
    this.sidebar.replaceChildren();
    this.sidebar.hidden = !this.changes.length;
    if (this.sidebar.hidden) return;
    for (const [name, heading] of Object.entries(sections)) {
      const group = this.changes.filter(change => change.section === name);
      if (group.length) this.sidebar.append(...this.fileSection(heading, group));
    }
    this.sidebar.scrollTop = scrollTop;
  }

  fileSection(heading, changes) {
    const title = el('div', 'dpr-sidebar-title');
    title.append(el('span', null, heading), el('span', 'dpr-count', changes.length));
    const list = el('ul', 'dpr-file-list');
    for (const change of changes) {
      const row = el('li');
      const item = button('', 'dpr-file', () => {
        this.select(change);
      });
      item.title = change.original ? `${change.original} → ${change.path}` : change.path;
      if (this.selected && key(change) === key(this.selected)) item.setAttribute('aria-current', 'true');
      const directory = path.posix.dirname(change.path);
      const label = el('span', 'dpr-file-label');
      label.append(el('span', 'dpr-file-name', path.posix.basename(change.path)));
      if (directory && directory !== '.') label.append(el('span', 'dpr-dir', directory));
      const badge = el('span', `dpr-file-badge dpr-file-${change.status}`, change.status);
      badge.title = change.section === 'untracked' ? 'Untracked' : descriptions[change.status] || 'Changed';
      badge.setAttribute('aria-label', badge.title);
      item.append(badge, label);
      row.append(item);
      list.append(row);
    }
    return [title, list];
  }

  renderContent() {
    this.disconnectObservers();
    this.content.replaceChildren();
    if (this.loading) return this.message('Reading the working tree...');
    if (!this.changes.length) {
      return this.message('Nothing uncommitted',
        this.root ? 'This repository has no changes to stage or commit.' : '');
    }
    if (!this.selected) return this.message('Select a changed file');
    this.renderChange(this.selected);
  }

  message(title, description = '') {
    const empty = el('div', 'dpr-empty');
    empty.append(el('h3', null, title));
    if (description) empty.append(el('p', null, description));
    this.content.append(empty);
  }

  renderChange(change) {
    const toolbar = el('div', 'dpr-file-toolbar');
    const name = el('div', 'dpr-current-file');
    const link = button(change.path, 'dpr-conflict-link', () => this.openInEditor(change));
    link.title = 'Open this file in the editor';
    name.append(link);
    if (change.original) name.append(el('span', 'dpr-muted', `renamed from ${change.original}`));
    const counterpart = this.changes.find(other =>
      other.path === change.path && other.section !== change.section);
    if (counterpart) {
      const note = counterpart.section === 'staged' ? 'also has staged changes' : 'also has unstaged changes';
      name.append(button(note, 'dpr-conflict-link', () => {
        this.select(counterpart);
      }));
    }
    toolbar.append(name);

    const staged = change.section === 'staged';
    const busy = this.busy.has(key(change));
    const label = staged ? 'Unstage this file' : 'Stage this file';
    const action = button(busy ? `${staged ? 'Unstaging' : 'Staging'}...` : label, 'dpr-button dpr-primary',
      () => this.apply(change));
    action.disabled = busy;
    action.title = staged ? 'git restore --staged this file' : 'git add this file';
    if (change.section !== 'untracked' && this.selectedRows.size) {
      const count = this.selectedRows.size;
      const lines = count === 1 ? 'line' : 'lines';
      const verb = staged ? 'Unstage' : 'Stage';
      const partial = button(busy ? `${staged ? 'Unstaging' : 'Staging'}...` : `${verb} ${count} ${lines}`,
        'dpr-button dpr-primary', () => this.applyLines(change));
      partial.disabled = busy;
      partial.title = `${verb} only the selected lines`;
      toolbar.append(partial);
      const clear = button('Clear selection', 'dpr-button', () => {
        this.selectedRows = new Set();
        this.render();
      });
      toolbar.append(clear);
    }
    toolbar.append(action);
    this.content.append(toolbar);

    if (change.status === 'D') {
      this.content.append(el('p', 'dpr-muted', staged
        ? 'This file is staged for deletion.'
        : 'This file was deleted in the working tree.'));
    }
    this.content.append(this.diffNode(change));
  }

  diffNode(change) {
    const wrapper = el('div', 'dpr-diff');
    const labels = {
      unstaged: ['Staged', 'Working tree'],
      staged: ['HEAD', 'Staged'],
      untracked: ['Nothing', 'Working tree']
    }[change.section];
    const heading = el('div', 'dpr-column-labels');
    heading.append(el('span', null, labels[0]), el('span', null, labels[1]));
    wrapper.append(heading);
    const placeholder = el('p', 'dpr-muted', 'Comparing...');
    wrapper.append(placeholder);

    const request = this.request;
    const cached = this.diffs.get(key(change));
    const load = cached || changeSides(this.root, change).then(({left, right}) => {
      const blocked = [left, right].find(side => side.reason);
      if (blocked) return {groups: [], note: blocked.reason};
      return diffTexts({filename: change.path, status: diffStatus(change, left)}, left, right,
        atom.config.get('difftastic.difftPath'), request?.signal);
    });
    this.diffs.set(key(change), load);

    load.then(result => {
      if (request && request.signal.aborted) return;
      if (!result.groups.length) {
        placeholder.remove();
        wrapper.append(el('p', 'dpr-muted', result.note || 'This file has no textual changes.'));
        return;
      }
      this.renderedRows = [];
      const marker = {unstaged: '+', staged: '−'}[change.section] || null;
      const {grid} = this.buildGrid(result.groups, {rows: true, marker});
      placeholder.remove();
      wrapper.append(grid);
      this.addHorizontalScroll(wrapper, grid);
      if (change.section !== 'untracked') this.trackSelection(change);
    }).catch(error => {
      if (request && request.signal.aborted) return;
      placeholder.textContent = error.message;
    });
    return wrapper;
  }

  // Only rows where the two sides differ can be moved; a context line is the same on both sides.
  // Dragging over several marks them all, the way dragging a gutter selects comment lines.
  trackSelection(change) {
    const stageable = this.renderedRows.filter(({row}) =>
      !row[0] || !row[1] || row[0].text !== row[1].text);
    for (const [position, {row, elements}] of stageable.entries()) {
      const selected = this.selectedRows.has(rowKey(row));
      for (const element of elements) {
        element.classList.add('dpr-stageable');
        if (selected) element.classList.add('dpr-row-selected');
        element.addEventListener('mousedown', event => this.startDrag(event, position, stageable));
      }
    }
  }

  startDrag(event, position, stageable) {
    if (event.button !== 0) return;
    event.preventDefault();
    const additive = event.metaKey || event.ctrlKey;
    this.drag = {from: position, to: position, additive, base: new Set(this.selectedRows)};
    this.applyDrag(stageable);
    const over = moved => {
      const line = moved.target.closest?.('.dpr-line');
      const index = stageable.findIndex(({elements}) => elements.includes(line));
      if (index < 0 || index === this.drag.to) return;
      this.drag.to = index;
      this.applyDrag(stageable);
    };
    const done = () => {
      document.removeEventListener('mousemove', over);
      document.removeEventListener('mouseup', done);
      this.drag = null;
      this.render();
    };
    document.addEventListener('mousemove', over);
    document.addEventListener('mouseup', done);
  }

  applyDrag(stageable) {
    const {from, to, additive, base} = this.drag;
    const [low, high] = [from, to].sort((a, b) => a - b);
    const covered = stageable.slice(low, high + 1).map(({row}) => rowKey(row));
    const single = low === high && base.has(covered[0]);
    this.selectedRows = new Set(additive || single ? base : []);
    for (const key of covered) {
      if (single) this.selectedRows.delete(key);
      else this.selectedRows.add(key);
    }
    for (const {row, elements} of stageable) {
      const on = this.selectedRows.has(rowKey(row));
      for (const element of elements) {
        if (on) element.classList.add('dpr-row-selected');
        else element.classList.remove('dpr-row-selected');
      }
    }
    this.renderHeader();
  }

  select(change) {
    this.selected = change;
    this.selectedRows = new Set();
    this.content.scrollTop = 0;
    this.render();
  }

  async openInEditor(change) {
    try {
      await atom.workspace.open(path.join(this.root, change.path), {searchAllPanes: true});
    } catch (error) {
      this.showError(error.message);
    }
  }

  async applyLines(change) {
    const rows = this.renderedRows.map(({row}) => row);
    const selection = this.selectedRows;
    this.busy.add(key(change));
    this.render();
    try {
      await applySelectedLines(this.root, change, rows, selection);
      this.selectedRows = new Set();
      this.showError('');
    } catch (error) {
      const verb = change.section === 'staged' ? 'unstage' : 'stage';
      this.showError(`Could not ${verb} those lines in ${change.path}. ${error.message}`);
    } finally {
      this.busy.delete(key(change));
    }
    await this.load();
  }

  async apply(change) {
    const staged = change.section === 'staged';
    this.busy.add(key(change));
    this.render();
    try {
      await (staged ? unstageFile : stageFile)(this.root, change);
      this.showError('');
    } catch (error) {
      this.showError(`Could not ${staged ? 'unstage' : 'stage'} ${change.path}. ${error.message}`);
    } finally {
      this.busy.delete(key(change));
    }
    await this.load();
  }
}

for (const name of ['buildGrid', 'lineCell', 'addHorizontalScroll', 'disconnectObservers']) {
  WorktreeView.prototype[name] = ReviewView.prototype[name];
}

module.exports = WorktreeView;
