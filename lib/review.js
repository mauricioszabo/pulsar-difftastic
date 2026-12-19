'use strict';

const fs = require('fs').promises;
const path = require('path');
const {shell} = require('electron');
const {Emitter} = require('atom');
const {createHash, randomUUID} = require('crypto');
const {pullRequestTexts, diffTexts, patchRows, windowSpan, hunkRange} = require('./diff');
const {decodeText, localFilesForReview} = require('./git');
const {diffUiFor, diffElementFor, gridElement, el, button} = require('./diff-view');
const {ConflictView, remoteConflicts} = require('./conflicts');

const providers = {github: require('./github'), gitlab: require('./gitlab')};

const idPattern = /^[0-9a-f-]{36}$/;

class Drafts {
  constructor(configDirectory, key) {
    const digest = createHash('sha256').update(key).digest('hex');
    this.directory = path.join(configDirectory, 'difftastic', 'drafts', digest);
  }

  async list() {
    let names;
    try {
      names = await fs.readdir(this.directory);
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
    const drafts = await Promise.all(names.map(async name => {
      if (!name.endsWith('.json') || !idPattern.test(name.slice(0, -5))) return null;
      try {
        const draft = JSON.parse(await fs.readFile(path.join(this.directory, name), 'utf8'));
        if (draft.id + '.json' !== name || typeof draft.body !== 'string') return null;
        return draft;
      } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error;
      }
    }));
    return drafts.filter(Boolean).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async save(anchor, body, existing) {
    const now = new Date().toISOString();
    const draft = {
      ...anchor, id: existing ? existing.id : randomUUID(), body,
      createdAt: existing ? existing.createdAt : now, updatedAt: now
    };
    await fs.mkdir(this.directory, {recursive: true, mode: 0o700});
    const destination = path.join(this.directory, draft.id + '.json');
    const temp = path.join(this.directory, randomUUID() + '.tmp');
    try {
      await fs.writeFile(temp, JSON.stringify(draft) + '\n', {flag: 'wx', mode: 0o600});
      await fs.rename(temp, destination);
    } finally {
      await fs.rm(temp, {force: true});
    }
    return draft;
  }

  async remove(draft) {
    if (!idPattern.test(draft.id)) throw new Error('Invalid draft ID.');
    await fs.rm(path.join(this.directory, draft.id + '.json'), {force: true});
  }
}

function markdownBody(className, body) {
  const node = el('div', className);
  const text = body || '';
  if (!atom.ui?.markdown) {
    node.textContent = text;
    return node;
  }
  const html = atom.ui.markdown.render(text, {
    renderMode: 'fragment',
    breaks: true,
    useDefaultEmoji: true,
    useGitHubHeadings: false,
    sanitizeAllowUnknownProtocols: false,
    transformImageLinks: false,
    transformNonFqdnLinks: false,
    handleFrontMatter: false
  });
  node.append(atom.ui.markdown.convertToDOM(html));
  return node;
}

function sameAnchor(left, right) {
  return left.path === right.path && left.side === right.side && left.line === right.line &&
    (left.startLine || left.line) === (right.startLine || right.line) &&
    left.baseline === right.baseline && left.head === right.head;
}

function suggestionBlocks(body = '') {
  const suggestions = [];
  const pattern = /^```suggestion[^\r\n]*\r?\n([\s\S]*?)(?:\r?\n)?^```[ \t]*$/gm;
  const prose = body.replace(pattern, (_, text) => {
    suggestions.push(text);
    return '';
  }).trim();
  return {prose, suggestions};
}

function plainText(value) {
  if (typeof value === 'string') return value;
  if (Buffer.isBuffer(value)) return value.toString('utf8');
  if (typeof value?.text === 'string') return value.text;
  if (typeof value?.content === 'string') return value.content;
  return '';
}

function suggestionSource(comment, file, replacement) {
  const line = comment.originalLine || comment.line;
  const start = comment.originalStartLine || comment.startLine || line;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(line) || start < 1 || line < start) return null;
  const side = comment.side === 'LEFT' ? 0 : 1;
  const sourcePatch = comment.hunk || (!comment.outdated ? file?.patch : null);
  if (!sourcePatch) return null;
  const groups = patchRows(sourcePatch);
  const rows = groups.flatMap(group => group.rows);
  const selected = rows.map(row => row[side]).filter(cell => cell && cell.number >= start && cell.number <= line);
  if (selected.length !== line - start + 1 || selected.some((cell, index) => cell.number !== start + index)) return null;
  const oldLines = selected.map(cell => plainText(cell.text));
  const newLines = plainText(replacement) ? plainText(replacement).split(/\r?\n/) : [];
  if (newLines.at(-1) === '') newLines.pop();
  return {before: oldLines.join('\n'), after: newLines.join('\n'), start};
}

class ReviewView {
  static uri = 'atom://difftastic/review';

  static newURI(provider) { return `${ReviewView.uri}/${provider}/${randomUUID()}`; }

  constructor(state = {}) {
    this.providerName = state.provider || 'github';
    this.provider = providers[this.providerName];
    this.uri = state.uri || ReviewView.newURI(this.providerName);
    this.emitter = new Emitter();
    this.patches = new WeakMap();
    this.drafts = [];
    this.comments = [];
    this.deletingComments = new Set();
    this.postedDrafts = new Set();
    this.issuePages = new Map();
    this.element = el('section', 'difftastic dpr-review');
    this.element.setAttribute('aria-label', 'Difftastic');

    const header = el('header', 'dpr-header');
    const form = el('form', 'dpr-address-form');
    this.address = el('input', 'dpr-input native-key-bindings');
    this.address.placeholder = `${this.provider.service} ${this.provider.short} URL or ${this.provider.example}`;
    this.address.setAttribute('aria-label', `${this.provider.service} ${this.provider.item}`);
    this.address.spellcheck = false;
    this.address.autocomplete = 'off';
    this.address.value = state.url || '';
    const open = el('button', 'dpr-button dpr-primary', `Load ${this.provider.short}`);
    open.type = 'submit';
    form.append(this.address, open);
    form.addEventListener('submit', event => {
      event.preventDefault();
      this.open(this.address.value);
    });
    header.append(form);
    this.band = el('div', 'dpr-summary');
    this.band.hidden = true;
    this.error = el('div', 'dpr-error');
    this.error.setAttribute('role', 'alert');
    this.error.hidden = true;
    this.draftsPage = el('div', 'dpr-drafts');
    this.diff = diffUiFor({title: 'Difftastic'});
    this.diff.show(this.prompt());
    this.element.append(header, this.band, this.error, this.diff);
    if (state.url) this.open(state.url, state.file);
  }

  getElement() { return this.element; }
  getTitle() { return this.ref ? `Difftastic: ${this.ref.key}` : 'Difftastic'; }
  onDidChangeTitle(callback) { return this.emitter.on('did-change-title', callback); }
  getURI() { return this.uri; }
  getDefaultLocation() { return 'center'; }
  getAllowedLocations() { return ['center']; }
  serialize() {
    return {
      deserializer: 'Difftastic', provider: this.providerName, uri: this.uri, url: this.ref?.url,
      file: this.selectedFile()
    };
  }

  selectedFile() {
    const key = this.diff.ui.selected;
    return this.filesByPath?.has(key) ? key : undefined;
  }

  focusAddress() {
    this.address.focus();
    this.address.select();
  }

  destroy() {
    this.request?.abort();
    this.diff.destroy();
    this.emitter.dispose();
    this.element.remove();
  }

  showError(message = '') {
    this.error.textContent = message;
    this.error.hidden = !message;
  }

  prompt() {
    const {service, item, short, example} = this.provider;
    const empty = el('div', 'dpr-empty');
    empty.append(el('h3', null, `Open a ${item}`), el('p', null, `Paste a ${service} ${short} URL or ${example} above.`));
    return empty;
  }

  open(input, selected) {
    let ref;
    try {
      ref = this.provider.parse(input);
    } catch (error) {
      this.showError(error.message);
      return Promise.resolve();
    }
    this.request?.abort();
    const request = new AbortController();
    this.request = request;
    this.ref = ref;
    this.emitter.emit('did-change-title');
    this.address.value = ref.url;
    this.analysis = null;
    this.drafts = [];
    this.comments = [];
    this.deletingComments.clear();
    this.postedDrafts.clear();
    this.draftStore = new Drafts(atom.getConfigDirPath(), ref.key);
    this.composer = null;
    this.blocks = new Map();
    this.toggles = new Map();
    this.issuePages = new Map();
    this.remoteConflicts = null;
    this.showError();
    this.renderBand();
    const loading = this.load(ref, request);
    this.diff.select(null);
    this.diff.update({title: ref.key, actions: [], sections: loading});
    return loading.then(() => {
      this.refresh();
      if (this.filesByPath.has(selected)) this.diff.select(selected);
      this.findRemoteConflicts(request);
    }, () => request.abort());
  }

  async load(ref, request) {
    const binary = atom.config.get(this.provider.setting);
    const [analysis, drafts] = await Promise.all([
      this.provider.load(ref, binary, request.signal),
      this.draftStore.list().catch(error => {
        if (!request.signal.aborted) this.showError(`Could not read local drafts. ${error.message}`);
        return [];
      })
    ]);
    let comments = [];
    try {
      comments = await this.provider.loadComments(ref, analysis, binary, request.signal);
    } catch (error) {
      if (!request.signal.aborted) this.showError(`Could not load ${this.provider.service} comments. ${error.message}`);
    }
    const localFiles = await localFilesForReview(analysis, atom.project.getPaths());
    if (request.signal.aborted) return new Promise(() => {});
    this.localFiles = localFiles;
    this.comments = comments;
    this.analysis = analysis;
    this.filesByPath = new Map(analysis.files.map(file => [file.filename, file]));
    this.sides = new Map(analysis.files.map(file => [file.filename, this.sidesFor(file)]));
    this.drafts = drafts;
    this.renderBand();
    return this.sections();
  }

  async findRemoteConflicts(request) {
    try {
      const found = await remoteConflicts(this.analysis, this.provider, this.ref,
        atom.config.get(this.provider.setting), request.signal);
      if (request.signal.aborted || !found.conflicts.length) return;
      this.remoteConflicts = found;
      this.diff.update({actions: this.headerActions()});
    } catch {
      // A conflict scan is a convenience; a failure must not disturb the review.
    }
  }

  async openConflicts() {
    const view = await atom.workspace.open(ConflictView.newURI());
    view.adopt({...this.remoteConflicts, title: `${this.ref.key} vs ${this.analysis.metadata.base.ref}`});
  }

  refresh() {
    if (!this.analysis) return;
    this.fillDrafts();
    this.diff.update({actions: this.headerActions(), sections: this.sections()});
  }

  headerActions() {
    const conflicts = this.remoteConflicts?.conflicts.length;
    return [
      {label: 'Reload', run: () => this.open(this.ref.url, this.selectedFile())},
      {label: `Local drafts · ${this.drafts.length}`, run: () => this.diff.show(this.draftsPage)},
      ...(conflicts ? [{label: `Conflicts · ${conflicts}`, run: () => this.openConflicts()}] : []),
      {label: `${this.provider.service} ↗`, run: () => shell.openExternal(this.ref.url)}
    ];
  }

  renderBand() {
    this.band.replaceChildren();
    this.band.hidden = !this.analysis;
    if (!this.analysis) return;
    const {metadata, files, head} = this.analysis;
    const state = metadata.merged ? 'Merged' : metadata.draft ? 'Draft' : metadata.state === 'closed' ? 'Closed' : 'Open';
    const titleRow = el('div', 'dpr-summary-title');
    titleRow.append(el('span', `dpr-state dpr-state-${state.toLowerCase()}`, state),
      el('h2', null, metadata.title), el('span', 'dpr-muted', `${this.provider.symbol}${this.ref.number}`));
    const meta = el('div', 'dpr-meta');
    const by = metadata.user?.login ? `By ${metadata.user.login}` : `${this.provider.service} ${this.provider.item}`;
    meta.append(el('span', null, by), el('span', 'dpr-branches', `${metadata.base.ref} ← ${metadata.head.ref}`),
      el('code', 'dpr-sha', head.slice(0, 8)));
    if (metadata.changed_files > files.length) meta.append(el('span', null, `Showing the first ${files.length} files`));
    this.band.append(titleRow, meta);
  }

  sections() {
    const files = this.analysis.files;
    return [
      {label: 'Changed files', files: files.map(file => this.entry(file))},
      {label: 'Resolved issues', files: files.filter(file => this.resolvedThreads(file).length).map(file => ({
        key: `resolved:${file.filename}`, path: file.filename, element: this.issuePage(file)
      }))}
    ];
  }

  sidesFor(file) {
    const texts = pullRequestTexts(this.analysis, file);
    return {
      ...(file.status === 'added' ? {} : {old: {path: file.previous_filename || file.filename, text: texts.old}}),
      ...(file.status === 'removed' ? {} : {new: {path: file.filename, text: texts.new}})
    };
  }

  entry(file) {
    const local = this.localFiles.get(file.filename);
    return {
      key: file.filename,
      ...this.sides.get(file.filename),
      patch: file.patch || undefined,
      ...(local ? {open: () => atom.workspace.open(local, {searchAllPanes: true})} : {}),
      lines: {marker: '+', onPick: picked => this.pick(file, picked)},
      blocks: this.blocksFor(file)
    };
  }

  blocksFor(file) {
    const side = gitSide => (gitSide === 'LEFT' ? 'old' : 'new');
    const drafts = this.drafts.filter(draft => draft.path === file.filename && this.isCurrent(draft))
      .map(draft => ({side: side(draft.side), line: draft.line, element: this.draftCard(draft, false)}));
    const comments = this.comments.filter(comment => comment.path === file.filename && !comment.outdated)
      .map(comment => ({side: side(comment.side), line: comment.line, element: this.commentCard(comment)}));
    const anchor = this.composer?.context === 'file' ? this.composer.anchor : null;
    const composer = anchor?.path === file.filename
      ? [{side: side(anchor.side), line: anchor.line, element: this.editor()}] : [];
    return [...drafts, ...comments, ...composer];
  }

  // GitHub and GitLab only take comments on lines that are in their own patch.
  pick(file, {side, lines, rows}) {
    if (!lines.length) return;
    const index = side === 'old' ? 0 : 1;
    const {patch} = this.fileAnchors(file);
    const inPatch = rows.map(row => row[index]).filter(Boolean).every(cell => patch.some(group =>
      group.rows.some(row => row[index]?.number === cell.number && row[index].text === cell.text)));
    if (!inPatch) {
      this.showError('Only matching lines in the Git patch can be commented on.');
      return;
    }
    const [first, last] = [lines[0], lines.at(-1)];
    this.edit({...this.anchor(file, index === 0 ? 'LEFT' : 'RIGHT', last), ...(first === last ? {} : {startLine: first})}, 'file');
  }

  anchor(file, side, line) {
    return {
      path: file.filename, oldPath: file.previous_filename || file.filename,
      side, line, baseline: this.fileAnchors(file).baseline, head: this.analysis.head
    };
  }

  fileAnchors(file) {
    if (!this.patches.has(file)) {
      const patch = patchRows(file.patch);
      const baseline = patch.length
        ? createHash('sha256').update(file.previous_filename || file.filename).update('\0').update(file.patch).digest('hex')
        : this.analysis.mergeBase || this.analysis.metadata.base.sha;
      this.patches.set(file, {patch, baseline});
    }
    return this.patches.get(file);
  }

  isCurrent(draft) {
    if (draft.head !== this.analysis.head) return false;
    const file = this.filesByPath.get(draft.path);
    return Boolean(file && draft.baseline === this.fileAnchors(file).baseline);
  }

  fillDrafts() {
    const list = this.draftsPage;
    list.replaceChildren(el('h3', null, 'Local drafts'));
    if (!this.drafts.length) list.append(el('p', 'dpr-muted', `No saved local drafts. Click a diff line to post a comment to ${this.provider.service}.`));
    for (const draft of this.drafts) {
      list.append(this.draftCard(draft, true));
      if (this.composer?.context === 'drafts' && this.composer.existing?.id === draft.id) {
        list.append(this.editor());
      }
    }
  }

  resolvedThreads(file) {
    const threads = new Map();
    for (const comment of this.comments) {
      if (comment.path !== file.filename || !(comment.outdated || comment.resolved)) continue;
      if (!threads.has(comment.thread)) threads.set(comment.thread, []);
      threads.get(comment.thread).push(comment);
    }
    return [...threads.values()]
      .map(list => list.slice().sort((left, right) => left.id - right.id))
      .sort((left, right) => (left[0].originalLine || 0) - (right[0].originalLine || 0));
  }

  issuePage(file) {
    if (!this.issuePages.has(file.filename)) this.issuePages.set(file.filename, el('div', 'dpr-issues'));
    const page = this.issuePages.get(file.filename);
    this.renderIssues(page, file);
    return page;
  }

  fillIssues() {
    for (const [filename, page] of this.issuePages) this.renderIssues(page, this.filesByPath.get(filename));
  }

  renderIssues(page, file) {
    const threads = this.resolvedThreads(file);
    const heading = el('div', 'dpr-current-file');
    heading.append(el('code', null, file.filename),
      el('span', 'dpr-muted', `${threads.length} resolved ${threads.length === 1 ? 'issue' : 'issues'}`));
    page.replaceChildren(heading);
    if (!threads.length) page.append(el('p', 'dpr-muted', 'This file has no resolved or outdated comments.'));
    for (const thread of threads) page.append(this.issueCard(thread));
  }

  issueCard(thread) {
    const [first] = thread;
    const card = el('article', 'dpr-issue');
    const head = el('div', 'dpr-issue-head');
    head.append(el('code', null, first.path),
      el('span', 'dpr-muted', `${first.side === 'LEFT' ? 'before' : 'after'} line ${first.originalLine}`));
    if (first.resolved) head.append(el('span', 'dpr-badge dpr-badge-resolved', 'Resolved'));
    if (first.outdated) head.append(el('span', 'dpr-badge dpr-badge-outdated', 'Outdated'));
    card.append(head);

    const original = this.block(`original:${first.id}`, () => this.originalBlock(first));
    card.append(this.blockNode(original, 'Loading the original diff...'));
    for (const comment of thread) card.append(this.commentCard(comment));

    const toggles = el('div', 'dpr-issue-toggles');
    const slots = el('div', 'dpr-issue-slots');
    for (const [kind, label] of [['current', 'Current code'], ['changed', 'What changed since']]) {
      const key = `${kind}:${first.id}`;
      const box = el('label', 'dpr-toggle');
      const input = el('input');
      input.type = 'checkbox';
      input.checked = Boolean(this.toggles.get(key));
      input.addEventListener('change', () => {
        this.toggles.set(key, input.checked);
        this.fillIssues();
      });
      box.append(input, el('span', null, label));
      toggles.append(box);
      if (!input.checked) continue;
      const result = kind === 'current'
        ? this.currentBlock(first, original)
        : original.pending ? original : this.block(key, () => this.changedBlock(first, original));
      slots.append(el('h4', 'dpr-issue-slot-title', label),
        this.blockNode(result, 'Comparing the comment’s revision with the head...'));
    }
    card.append(toggles, slots);
    return card;
  }

  block(key, load) {
    const cached = this.blocks.get(key);
    if (cached) return cached;
    const request = this.request;
    const entry = {pending: true};
    this.blocks.set(key, entry);
    const settle = result => {
      if (request.signal.aborted || this.blocks.get(key) !== entry) return;
      this.blocks.set(key, result);
      this.fillIssues();
    };
    load().then(settle, error => settle({note: error.message}));
    return entry;
  }

  blockNode(result, loadingText) {
    if (result.pending) return el('p', 'dpr-muted', loadingText);
    if (!result.groups?.length) return el('p', 'dpr-muted', result.note || 'No lines to display');
    const wrapper = gridElement(result.groups);
    if (result.warning) wrapper.prepend(el('p', 'dpr-muted', result.warning));
    return wrapper;
  }

  currentBlock(comment, original) {
    if (original.pending) return original;
    const ranges = original.range || [original.anchor, null];
    if (!ranges.some(Boolean)) return {note: 'The original diff has no lines to anchor on.'};
    const file = this.filesByPath.get(comment.path);
    const structural = this.block(`structural:${file.filename}`, () => this.structural(file));
    if (structural.pending) return structural;
    const groups = structural.groups?.length ? structural.groups : this.fileAnchors(file).patch;
    const side = comment.side === 'LEFT' ? 0 : 1;
    const covering = windowSpan(groups, ranges,
      {side, range: [comment.originalLine, comment.originalLine]});
    if (!covering.length) return {note: 'This region is no longer part of the diff.'};
    const base = new Map();
    for (const group of original.groups) {
      for (const row of group.rows) if (row[0]) base.set(row[0].number, row[0].text);
    }
    const aligned = !base.size || groups.some(group => group.rows.some(row =>
      row[0] && base.get(row[0].number) === row[0].text));
    return {groups: covering, warning: aligned ? '' : 'The base of this file moved, so these lines may not line up.'};
  }

  async structural(file) {
    const {old, new: fresh} = this.sides.get(file.filename);
    const read = async side => (side ? decodeText(await side.text()) : {text: '', bytes: Buffer.alloc(0)});
    const [left, right] = await Promise.all([read(old), read(fresh)]);
    if (left.reason || right.reason) return {groups: []};
    return diffTexts({filename: file.filename, status: 'modified'}, left, right,
      atom.config.get('difftastic.difftPath'), this.request.signal);
  }

  // The provider only has the Git patch of the comment's revision. Rebuilding that revision's
  // structural diff gives the same lines back, with Difftastic's intra-line detail.
  async originalBlock(comment) {
    const patch = await this.provider.commentBlock(this.ref, this.analysis, comment,
      atom.config.get(this.provider.setting), this.request.signal);
    if (!patch.groups || !patch.base || !comment.originalCommit) return patch;
    const file = this.filesByPath.get(comment.path);
    try {
      const [before, after] = await Promise.all([
        this.analysis.readAt(patch.base, file.previous_filename || comment.path),
        this.analysis.readAt(comment.originalCommit, comment.path)
      ]);
      if (before.reason || after.reason) return patch;
      const result = await diffTexts({filename: comment.path, status: 'modified'}, before, after,
        atom.config.get('difftastic.difftPath'), this.request.signal);
      const side = comment.side === 'LEFT' ? 0 : 1;
      const groups = windowSpan(result.groups, patch.range,
        {side, range: [comment.originalLine, comment.originalLine]});
      return groups.length ? {...patch, groups} : patch;
    } catch {
      return patch;
    }
  }

  async changedBlock(comment, original) {
    const commit = comment.originalCommit;
    if (!commit || commit === this.analysis.head) {
      return {note: 'This comment was written on the current revision, so nothing changed after it.'};
    }
    const span = hunkRange(original.groups || [], 1) ||
      (comment.side === 'RIGHT' ? [comment.originalLine, comment.originalLine] : null);
    if (!span) return {note: 'The commented lines were already removed in that revision.'};
    const [before, after] = await Promise.all([
      this.analysis.readAt(commit, comment.path),
      this.analysis.readAt(this.analysis.head, comment.path)
    ]);
    if (before.reason || after.reason) return {note: before.reason || after.reason};
    const result = await diffTexts({filename: comment.path, status: 'modified'}, before, after,
      atom.config.get('difftastic.difftPath'), this.request.signal, span);
    if (!result.groups.length) {
      return {note: result.note || 'This file did not change between that revision and the head.'};
    }
    const inSpan = row => row[0] && row[0].number >= span[0] && row[0].number <= span[1];
    const group = result.groups.find(group => group.rows.some(inSpan));
    if (!group) return {note: 'This region did not change after the comment.'};
    const changed = row => !row[0] || !row[1] || row[0].text !== row[1].text;
    const first = group.rows.findIndex(inSpan);
    let last = group.rows.findLastIndex(inSpan);
    while (last < group.rows.length - 1 && changed(group.rows[last + 1])) last++;
    const rows = group.rows.slice(first, last + 1);
    if (!rows.some(changed)) return {note: 'This region did not change after the comment.'};
    return {groups: [{...group, label: null, rows}]};
  }

  draftCard(draft, detailed) {
    const card = el('article', 'dpr-draft');
    const header = el('div', 'dpr-draft-head');
    const heading = detailed
      ? `${draft.side === 'LEFT' ? draft.oldPath : draft.path} · ${draft.side === 'LEFT' ? 'before' : 'after'} ${draft.line}`
      : 'Local draft';
    header.append(el('strong', null, heading));
    if (detailed && !this.isCurrent(draft)) {
      header.append(el('span', 'dpr-muted', `Earlier revision · ${draft.head.slice(0, 8)}`));
    }
    const actions = el('div', 'dpr-draft-actions');
    const send = button(`Post to ${this.provider.service}`, 'dpr-button', () => this.edit(draft, detailed ? 'drafts' : 'file', draft));
    send.disabled = !this.isCurrent(draft) || this.postedDrafts.has(draft.id);
    if (send.disabled) send.title = `Reload the ${this.provider.short} to review this draft against the latest patch`;
    actions.append(send, button('Delete', 'dpr-button', () => this.deleteDraft(draft)));
    header.append(actions);
    card.append(header, markdownBody('dpr-draft-body', draft.body));
    return card;
  }

  commentCard(comment) {
    const card = el('article', 'dpr-draft');
    const link = el('a', null, `${comment.user?.login || this.provider.service} ↗`);
    const url = typeof comment.html_url === 'string' && comment.html_url.startsWith(`${this.ref.url}#`)
      ? comment.html_url : this.ref.url;
    link.href = url;
    link.addEventListener('click', event => {
      event.preventDefault();
      shell.openExternal(url).catch(error => this.showError(error.message));
    });
    const actions = el('div', 'dpr-draft-actions');
    const remove = button('Delete', 'dpr-button', () => this.deleteComment(comment, remove));
    remove.disabled = this.deletingComments.has(comment.id);
    actions.append(remove);
    const header = el('div', 'dpr-draft-head');
    header.append(link, actions);
    card.append(header);
    const start = comment.startLine || comment.originalStartLine;
    if (start && start !== comment.line) {
      card.append(el('div', 'dpr-editor-range',
        `${comment.side === 'LEFT' ? 'Before' : 'After'} lines ${start}–${comment.line}`));
    }
    const {prose, suggestions} = suggestionBlocks(comment.body);
    if (prose) card.append(markdownBody('dpr-draft-body', prose));
    for (const [index, replacement] of suggestions.entries()) {
      card.append(this.suggestionDiff(comment, replacement, index));
    }
    return card;
  }

  suggestionDiff(comment, replacement, index) {
    const section = el('section', 'dpr-suggestion-diff');
    section.append(el('h4', null, `GitHub suggestion ${index + 1}`));
    const source = suggestionSource(comment, this.filesByPath?.get(comment.path), replacement);
    if (!source) {
      section.append(el('p', 'dpr-muted', 'Could not match this suggestion to its original diff lines.'),
        el('pre', 'dpr-suggestion-text', replacement));
      return section;
    }
    if (source.before === source.after) {
      section.append(el('p', 'dpr-muted', 'The suggestion makes no changes to these lines.'));
      return section;
    }
    section.append(diffElementFor({
      old: {path: comment.path, text: source.before, firstLine: source.start},
      new: {path: comment.path, text: source.after, firstLine: source.start, label: 'Suggestion'}
    }));
    return section;
  }

  async deleteComment(comment, button) {
    if (this.deletingComments.has(comment.id)) return;
    const response = atom.confirm({
      message: `Delete this ${this.provider.service} review comment?`,
      buttons: ['Cancel', 'Delete']
    });
    if (response !== 1) return;
    const request = this.request;
    const ref = this.ref;
    this.deletingComments.add(comment.id);
    button.disabled = true;
    try {
      await this.provider.deleteComment(ref, comment.id, atom.config.get(this.provider.setting), request.signal);
      if (request.signal.aborted || ref !== this.ref) return;
      this.comments = this.comments.filter(item => item.id !== comment.id);
      this.showError();
      this.refresh();
    } catch (error) {
      if (!request.signal.aborted && ref === this.ref) {
        this.showError(`Could not delete ${this.provider.service} comment. ${error.message}`);
        button.disabled = false;
        this.deletingComments.delete(comment.id);
        this.refresh();
      }
    } finally {
      this.deletingComments.delete(comment.id);
    }
  }

  async deleteDraft(draft) {
    const response = atom.confirm({
      message: 'Delete this local draft?',
      buttons: ['Cancel', 'Delete']
    });
    if (response !== 1) return;
    const store = this.draftStore;
    try {
      await store.remove(draft);
      if (store !== this.draftStore) return;
      this.drafts = this.drafts.filter(item => item.id !== draft.id);
      if (this.composer?.existing?.id === draft.id) this.composer = null;
      this.refresh();
    } catch (error) {
      if (store === this.draftStore) this.showError(`Could not delete draft. ${error.message}`);
    }
  }

  edit(anchor, context, existing = null) {
    if (this.composer?.saving) return;
    const composing = this.composer;
    if (!composing || composing.body === (composing.existing?.body || '')) {
      this.composer = {anchor, context, existing, body: existing?.body || ''};
    } else if (!sameAnchor(composing.anchor, anchor) || composing.existing?.id !== existing?.id) {
      this.showError('Post or cancel the open comment first.');
      return;
    } else {
      composing.context = context;
    }
    this.showError();
    this.refresh();
    this.element.querySelector('textarea')?.focus();
  }

  editor() {
    const composer = this.composer;
    const form = el('form', 'dpr-editor');
    const {anchor} = composer;
    if (anchor.startLine && anchor.startLine !== anchor.line) {
      const where = anchor.side === 'LEFT' ? 'before' : 'after';
      form.append(el('div', 'dpr-editor-range',
        `Commenting on ${where} lines ${anchor.startLine}–${anchor.line}`));
    }
    const box = el('textarea', 'dpr-input native-key-bindings');
    box.required = true;
    box.maxLength = 65536;
    box.value = composer.body;
    box.placeholder = `Write a ${this.provider.service} review comment...`;
    box.setAttribute('aria-label', `${this.provider.service} review comment`);
    box.addEventListener('input', () => { composer.body = box.value; });
    const actions = el('div', 'dpr-draft-actions');
    const save = el('button', 'dpr-button dpr-primary', `Post to ${this.provider.service}`);
    save.type = 'submit';
    const cancel = button('Cancel', 'dpr-button', () => {
      this.composer = null;
      this.showError();
      this.refresh();
    });
    cancel.disabled = save.disabled = box.disabled = Boolean(composer.saving);
    actions.append(cancel, save);
    form.append(box, actions);
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (composer.saving || !box.value.trim()) return;
      composer.saving = true;
      cancel.disabled = save.disabled = box.disabled = true;
      const request = this.request;
      const store = this.draftStore;
      try {
        const comment = await this.provider.postComment(this.ref, this.analysis, composer.anchor, box.value.trim(),
          atom.config.get(this.provider.setting), request.signal);
        if (request.signal.aborted || store !== this.draftStore) return;
        this.comments.push(comment);
        let cleanupError;
        if (composer.existing) {
          this.postedDrafts.add(composer.existing.id);
          this.drafts = this.drafts.filter(item => item.id !== composer.existing.id);
          try { await store.remove(composer.existing); }
          catch (error) { cleanupError = error; }
        }
        if (request.signal.aborted || store !== this.draftStore) return;
        this.composer = null;
        this.showError(cleanupError ? `Comment posted, but could not remove local draft: ${cleanupError.message}` : '');
        this.refresh();
      } catch (error) {
        if (request.signal.aborted || store !== this.draftStore) return;
        composer.saving = false;
        this.showError(`Could not post comment. ${error.message}`);
        this.refresh();
        this.element.querySelector('textarea')?.focus();
      }
    });
    return form;
  }
}

module.exports = ReviewView;
module.exports.providers = providers;
module.exports.suggestionBlocks = suggestionBlocks;
module.exports.suggestionSource = suggestionSource;
module.exports.plainText = plainText;
