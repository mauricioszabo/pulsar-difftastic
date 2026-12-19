'use strict';

const path = require('path');
const {diffTexts, patchRows, segments, hunkRange} = require('./diff');
const {textPatch} = require('./git');

const tag = 'difftastic-diff';
const pageSize = 1500;
const sideNames = ['old', 'new'];
const columns = ['dpr-left', 'dpr-right'];
const parallel = 4;
const scrollBehaviors = [['soft-wrap', 'Soft wrap'], ['individual', 'Individual scroll'], ['sync', 'Sync scroll']];
const statuses = {
  A: ['added', 'Added'], D: ['removed', 'Deleted'], R: ['renamed', 'Renamed'], M: ['modified', 'Modified']
};

function el(tagName, className, text) {
  const node = document.createElement(tagName);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(label, className, action) {
  const node = el('button', className, label);
  node.type = 'button';
  node.addEventListener('click', action);
  return node;
}

function letter(file) {
  if (!file.old) return 'A';
  if (!file.new) return 'D';
  return file.old.path === file.new.path ? 'M' : 'R';
}

function entryPath(entry) {
  return entry.path || (entry.new || entry.old).path;
}

function statusBadge(file) {
  const symbol = letter(file);
  const badge = el('span', `dpr-file-badge dpr-file-${symbol}`, symbol);
  badge.title = statuses[symbol][1];
  badge.setAttribute('aria-label', badge.title);
  return badge;
}

async function readSide(side) {
  if (!side) return {text: ''};
  return {text: typeof side.text === 'function' ? await side.text() : side.text};
}

async function readSides(file) {
  try {
    return await Promise.all([readSide(file.old), readSide(file.new)]);
  } catch (error) {
    return [{reason: error.message}, {}];
  }
}

async function compare(file, signal) {
  const [left, right] = await readSides(file);
  const reason = left.reason || right.reason;
  if (reason) return {groups: [], note: reason};
  const result = await diffTexts({filename: entryPath(file), status: statuses[letter(file)][0]}, left, right,
    atom.config.get('difftastic.difftPath'), signal);
  return {...result, texts: [left.text, right.text]};
}

function limited(size) {
  let active = 0;
  const waiting = [];
  const next = () => {
    if (active >= size || !waiting.length) return;
    active++;
    const {task, resolve} = waiting.shift();
    task().then(resolve).finally(() => {
      active--;
      next();
    });
  };
  return task => new Promise(resolve => {
    waiting.push({task, resolve});
    next();
  });
}

const makePatch = limited(parallel);

const countChanged = (groups, index) =>
  groups.reduce((total, group) => total + group.rows.filter(row => row[index]?.changed).length, 0);

function holds(row, block) {
  if (block.side === 'both') return row[0]?.number === block.old || row[1]?.number === block.new;
  return row[sideNames.indexOf(block.side)]?.number === block.line;
}

function blockLines(blocks) {
  return new Set(blocks.flatMap(block => (block.side === 'both'
    ? [`old:${block.old}`, `new:${block.new}`]
    : [`${block.side}:${block.line}`])));
}

function codeNode(cell) {
  const code = el('code', 'dpr-code');
  const text = el('span', 'dpr-code-text');
  for (const piece of segments(cell.text, cell.spans)) {
    text.append(piece.changed ? el('mark', null, piece.text) : document.createTextNode(piece.text));
  }
  if (cell.noNewline) {
    const marker = el('span', 'dpr-eof', ' ↵');
    marker.title = 'No newline at end of file';
    marker.setAttribute('aria-label', marker.title);
    text.append(marker);
  }
  code.append(text);
  return code;
}

function lineNode(cell, index, row, {marker = '', interactive = false, dot = false}) {
  const line = el('div', `dpr-line ${columns[index]}`);
  if (cell.changed) line.classList.add(index === 0 ? 'is-removed' : 'is-added');
  if (!row[0] || !row[1]) line.classList.add('is-whole-line');
  if (interactive) line.classList.add('dpr-commentable');
  const gutter = el('button', 'dpr-gutter');
  gutter.type = 'button';
  gutter.dataset.line = cell.number;
  gutter.disabled = !interactive;
  gutter.setAttribute('aria-label', `Line ${cell.number}`);
  if (dot) gutter.classList.add('dpr-has-comment');
  const plus = el('span', 'dpr-line-plus', marker);
  plus.setAttribute('aria-hidden', 'true');
  gutter.append(plus, el('span', 'dpr-line-number', cell.number));
  line.append(gutter, codeNode(cell));
  return line;
}

function blockRows(grid, list, gridRow, labels) {
  const bySide = ['old', 'new', 'both'].map(side => [side, list.filter(block => block.side === side)]);
  const tagged = bySide[0][1].length && bySide[1][1].length;
  for (const [side, blocks] of bySide) {
    if (!blocks.length) continue;
    const column = el('div', 'dpr-comment-column dpr-comment-wide');
    if (tagged && side !== 'both') column.append(el('span', 'dpr-comment-side-label', labels[sideNames.indexOf(side)]));
    column.append(...blocks.map(block => block.element));
    column.style.gridColumn = '1 / -1';
    column.style.gridRow = ++gridRow;
    grid.append(column);
  }
  return gridRow;
}

function buildGrid(groups, {limit = Infinity, labels = ['Before', 'After'], blocks = [], marker = '',
  interactive = false, chunkButtons = () => []} = {}) {
  const grid = el('div', 'dpr-grid');
  const lines = [];
  const dots = blockLines(blocks);
  const placed = new Set();
  let gridRow = 0;
  let rendered = 0;
  for (const group of groups) {
    if (rendered >= limit) break;
    const [firstLeft, firstRight] = group.rows[0];
    const hunk = el('div', 'dpr-hunk');
    hunk.append(el('span', null, group.label || `Line ${firstLeft?.number ?? '—'}  /  Line ${firstRight?.number ?? '—'}`));
    const chunk = {old: hunkRange([group], 0), new: hunkRange([group], 1), rows: group.rows};
    const actions = chunkButtons(chunk);
    if (actions.length) {
      const holder = el('span', 'dpr-hunk-actions');
      holder.append(...actions);
      hunk.append(holder);
    }
    hunk.style.gridRow = ++gridRow;
    grid.append(hunk);
    let gaps = [null, null];
    for (const row of group.rows.slice(0, limit - rendered)) {
      const here = blocks.filter(block => !placed.has(block) && holds(row, block));
      here.forEach(block => placed.add(block));
      const above = here.filter(block => block.where === 'above');
      const below = here.filter(block => block.where !== 'above');
      if (above.length) {
        gridRow = blockRows(grid, above, gridRow, labels);
        gaps = [null, null];
      }
      gridRow++;
      for (const [index, cell] of row.entries()) {
        if (!cell) {
          const gap = gaps[index];
          if (gap) {
            gap.span++;
            gap.element.style.gridRow = `${gap.start} / span ${gap.span}`;
          } else {
            const element = el('div', `dpr-line ${columns[index]} ${index === 1 ? 'is-fully-removed' : 'is-fully-added'}`);
            element.style.gridRow = gridRow;
            element.style.gridColumn = index + 1;
            grid.append(element);
            gaps[index] = {element, start: gridRow, span: 1};
          }
          continue;
        }
        gaps[index] = null;
        const side = sideNames[index];
        const element = lineNode(cell, index, row, {marker, interactive, dot: dots.has(`${side}:${cell.number}`)});
        element.style.gridRow = gridRow;
        element.style.gridColumn = index + 1;
        grid.append(element);
        lines.push({side, line: cell.number, row, element});
      }
      if (below.length) {
        gridRow = blockRows(grid, below, gridRow, labels);
        gaps = [null, null];
      }
      rendered++;
    }
  }
  return {grid, rendered, lines};
}

function renumber(groups, spec) {
  return groups.map(group => ({...group, rows: group.rows.map(row => row.map((cell, index) => {
    const first = spec[sideNames[index]]?.firstLine;
    return cell && first ? {...cell, number: cell.number + first - 1} : cell;
  }))}));
}

function cut(groups, only) {
  const touches = row => sideNames.some((side, index) =>
    only[side] && row[index] && row[index].number >= only[side][0] && row[index].number <= only[side][1]);
  return groups.flatMap(group => {
    const first = group.rows.findIndex(touches);
    if (first < 0) return [];
    return [{...group, label: null, rows: group.rows.slice(first, group.rows.findLastIndex(touches) + 1)}];
  });
}

function diffShell(labels) {
  const wrapper = el('div', 'dpr-diff is-soft-wrap');
  if (labels.some(Boolean)) {
    const heading = el('div', 'dpr-column-labels');
    heading.append(el('span', null, labels[0] || 'Before'), el('span', null, labels[1] || 'After'));
    wrapper.append(heading);
  }
  return wrapper;
}

function gridElement(groups, labels = []) {
  const wrapper = diffShell(labels);
  wrapper.append(buildGrid(groups, {labels}).grid);
  return wrapper;
}

function diffElementFor(spec) {
  const labels = [spec.old?.label, spec.new?.label];
  const wrapper = diffShell(labels);
  const placeholder = el('p', 'dpr-muted', 'Comparing...');
  wrapper.append(placeholder);
  const source = spec.old || spec.new ? compare(spec) : Promise.resolve({groups: patchRows(spec.patch)});
  source.then(result => {
    const shifted = renumber(result.groups, spec);
    const groups = spec.only ? cut(shifted, spec.only) : shifted;
    placeholder.remove();
    if (groups.length) wrapper.append(buildGrid(groups, {labels}).grid);
    else wrapper.append(el('p', 'dpr-muted', result.note || 'No lines to display'));
  }, error => {
    placeholder.textContent = error.message;
  });
  return wrapper;
}

class DiffUi {
  constructor(element, spec) {
    this.element = element;
    this.spec = {};
    this.sections = null;
    this.files = [];
    this.selected = null;
    this.shown = null;
    this.comparisons = new Map();
    this.picks = new Map();
    this.pending = new Set();
    this.titleCallbacks = new Set();
    this.reloadAction = {label: 'Reload', run: () => this.reload()};
    this.stale = false;
    this.observers = [];
    this.lines = [];
    this.running = 0;
    this.generation = 0;
    this.mode = 'structural';
    this.limit = pageSize;
    this.horizontal = [0, 0];
    this.drawn = null;

    element.classList.add('difftastic');
    const header = el('header', 'dpr-header');
    const brand = el('div', 'dpr-brand');
    const mark = el('span', 'dpr-mark', '±');
    mark.setAttribute('aria-hidden', 'true');
    this.title = el('span');
    brand.append(mark, this.title);
    this.actions = el('div', 'dpr-actions');
    header.append(brand, el('div', 'dpr-address-form'), this.actions);
    this.summary = el('div', 'dpr-summary');
    this.error = el('div', 'dpr-error');
    this.error.setAttribute('role', 'alert');
    this.error.hidden = true;
    const layout = el('div', 'dpr-layout');
    this.sidebar = el('nav', 'dpr-sidebar');
    this.sidebar.setAttribute('aria-label', 'Files');
    this.content = el('main', 'dpr-content');
    layout.append(this.sidebar, this.content);
    element.append(header, this.summary, this.error, layout);
    this.configSubscription = atom.config.onDidChange('difftastic.scrollBehavior', () => {
      this.renderHeader();
      this.renderContent();
    });
    this.update(spec);
  }

  update(next) {
    if (this.drag) {
      this.queued = {...this.queued, ...next};
      return;
    }
    const retitled = 'title' in next && next.title !== this.spec.title;
    this.spec = {...this.spec, ...next};
    if (retitled) this.titleCallbacks.forEach(callback => callback(this.spec.title));
    if ('sections' in next) {
      this.stale = false;
      this.load(next.sections);
    } else {
      this.render();
    }
  }

  reload() {
    const sections = this.spec.reload();
    this.update({sections});
    return sections;
  }

  changed() {
    if (!this.spec.reload) {
      this.stale = true;
      this.renderHeader();
      return;
    }
    clearTimeout(this.changeTimer);
    this.changeTimer = setTimeout(() => this.reload(), 250);
  }

  onDidChangeTitle(callback) {
    this.titleCallbacks.add(callback);
    return {dispose: () => this.titleCallbacks.delete(callback)};
  }

  load(sections) {
    const generation = ++this.generation;
    if (typeof sections.then !== 'function') return this.adopt(sections);
    this.loading = !this.sections;
    this.render();
    sections.then(resolved => {
      if (generation === this.generation) this.adopt(resolved);
    }, error => {
      if (generation !== this.generation) return;
      this.loading = false;
      this.showError(error.message);
      this.render();
    });
  }

  adopt(sections) {
    this.loading = false;
    this.sections = sections;
    this.files = sections.flatMap(section => section.files.map(entry => ({
      entry, section, key: entry.key || `${section.label}\0${entryPath(entry)}`
    })));
    const keys = new Set(this.files.map(file => file.key));
    for (const file of this.files) {
      if (file.entry.element) continue;
      const known = this.comparisons.get(file.key);
      if (known && known.old === file.entry.old && known.new === file.entry.new) continue;
      known?.controller.abort();
      this.picks.delete(file.key);
      this.comparisons.set(file.key, {
        old: file.entry.old, new: file.entry.new, controller: new AbortController(), state: 'queued', result: null
      });
    }
    for (const [key, comparison] of this.comparisons) {
      if (keys.has(key)) continue;
      comparison.controller.abort();
      this.comparisons.delete(key);
    }
    for (const key of this.picks.keys()) if (!keys.has(key)) this.picks.delete(key);
    if (!keys.has(this.selected)) this.selected = this.files[0]?.key ?? null;
    this.render();
    this.pump();
  }

  current() {
    return this.files.find(file => file.key === this.selected) || null;
  }

  pump() {
    while (this.running < parallel) {
      const next = [this.current(), ...this.files].find(file =>
        file && this.comparisons.get(file.key)?.state === 'queued');
      if (!next) return;
      this.run(next);
    }
  }

  run(file) {
    const comparison = this.comparisons.get(file.key);
    comparison.state = 'pending';
    this.running++;
    compare(file.entry, comparison.controller.signal)
      .then(result => { comparison.result = result; }, error => { comparison.result = {groups: [], error: error.message}; })
      .finally(() => {
        this.running--;
        if (!comparison.controller.signal.aborted) {
          comparison.state = 'done';
          this.renderHeader();
          this.renderFiles();
          if (file.key === this.selected && !this.shown) this.renderContent();
        }
        this.pump();
      });
  }

  select(key) {
    this.selected = key;
    this.shown = null;
    this.limit = pageSize;
    this.horizontal = [0, 0];
    this.content.scrollTop = 0;
    this.render();
    this.pump();
  }

  show(element) {
    this.shown = element;
    this.content.scrollTop = 0;
    this.render();
  }

  destroy() {
    this.generation++;
    clearTimeout(this.changeTimer);
    this.dragCleanup?.();
    for (const comparison of this.comparisons.values()) comparison.controller.abort();
    this.disconnectObservers();
    this.configSubscription.dispose();
    this.titleCallbacks.clear();
    this.element.remove();
  }

  showError(message = '') {
    this.error.textContent = message;
    this.error.hidden = !message;
  }

  async attempt(work) {
    this.showError();
    try {
      await work();
    } catch (error) {
      this.showError(error.message);
    }
  }

  actionButton(action, ...args) {
    const className = action.link ? 'dpr-conflict-link' : `dpr-button${action.primary ? ' dpr-primary' : ''}`;
    const node = button(action.label, className, async () => {
      this.pending.add(action);
      node.disabled = true;
      await this.attempt(() => action.run(...args));
      this.pending.delete(action);
      this.render();
    });
    if (action.title) node.title = action.title;
    node.disabled = this.pending.has(action);
    return node;
  }

  render() {
    this.renderHeader();
    this.renderFiles();
    this.renderContent();
  }

  renderHeader() {
    this.title.textContent = this.spec.title || 'Difftastic';
    this.actions.replaceChildren();
    const behavior = el('select', 'dpr-select native-key-bindings');
    behavior.setAttribute('aria-label', 'Scroll behavior');
    for (const [value, label] of scrollBehaviors) {
      const option = el('option', null, label);
      option.value = value;
      behavior.append(option);
    }
    behavior.value = atom.config.get('difftastic.scrollBehavior');
    behavior.addEventListener('change', () => atom.config.set('difftastic.scrollBehavior', behavior.value));
    const actions = [...(this.spec.reload ? [this.reloadAction] : []), ...(this.spec.actions || [])];
    this.actions.append(
      ...(this.stale ? [el('span', 'dpr-state', 'Out of date')] : []),
      behavior,
      ...actions.map(action => this.actionButton(action)));

    this.summary.replaceChildren();
    this.summary.hidden = this.loading || !this.files.length;
    if (this.summary.hidden) return;
    const meta = el('div', 'dpr-meta');
    for (const section of this.sections) {
      const count = section.files.length;
      if (!count) continue;
      const noun = section.label.toLowerCase();
      meta.append(el('span', null, `${count} ${count === 1 ? noun.replace(/s$/, '') : noun}`));
    }
    const current = this.current();
    const results = [current, ...this.files.filter(file => file !== current)]
      .filter(file => this.comparisons.get(file?.key)?.state === 'done')
      .map(file => this.resultOf(file))
      .filter(result => result && !result.pending)
      .map(result => result.groups);
    if (results.length) {
      meta.append(el('span', 'dpr-added-text', `+${results.reduce((total, groups) => total + countChanged(groups, 1), 0)}`),
        el('span', 'dpr-removed-text', `−${results.reduce((total, groups) => total + countChanged(groups, 0), 0)}`));
    }
    this.summary.append(meta);
  }

  renderFiles() {
    const scrollTop = this.sidebar.scrollTop;
    this.sidebar.replaceChildren();
    this.sidebar.hidden = this.loading || !this.files.length;
    if (this.sidebar.hidden) return;
    for (const section of this.sections) {
      if (!section.files.length) continue;
      const title = el('div', 'dpr-sidebar-title');
      title.append(el('span', null, section.label), el('span', 'dpr-count', section.files.length));
      const list = el('ul', 'dpr-file-list');
      for (const file of this.files.filter(candidate => candidate.section === section)) {
        list.append(this.fileItem(file));
      }
      this.sidebar.append(title, list);
    }
    this.sidebar.scrollTop = scrollTop;
  }

  fileItem({entry, key}) {
    const row = el('li');
    const item = button('', 'dpr-file', () => this.select(key));
    const where = entryPath(entry);
    item.title = entry.old && entry.new && entry.old.path !== entry.new.path
      ? `${entry.old.path} → ${entry.new.path}` : where;
    if (key === this.selected && !this.shown) item.setAttribute('aria-current', 'true');
    const label = el('span', 'dpr-file-label');
    label.append(el('span', 'dpr-file-name', path.posix.basename(where)));
    const directory = entry.directory ?? path.posix.dirname(where);
    if (directory && directory !== '.') label.append(el('span', 'dpr-dir', directory));
    if (!entry.element) item.append(statusBadge(entry));
    item.append(label);
    if (entry.blocks?.length) item.append(el('span', 'dpr-count', entry.blocks.length));
    row.append(item);
    return row;
  }

  message(title, description = '') {
    const empty = el('div', 'dpr-empty');
    empty.append(el('h3', null, title));
    if (description) empty.append(el('p', null, description));
    this.content.append(empty);
  }

  renderContent() {
    const file = this.current();
    const drawing = this.shown || file?.key;
    const same = drawing !== undefined && drawing === this.drawn;
    const position = [this.content.scrollTop, this.content.scrollLeft];
    const target = this.scrollTarget;
    this.scrollTarget = null;
    this.disconnectObservers();
    this.lines = [];
    this.content.replaceChildren();
    this.drawn = drawing;
    if (this.shown) return this.restore(same, position, () => this.content.append(this.shown));
    if (this.loading) return this.message('Loading...');
    if (!file) return this.message('No changes');
    if (file.entry.element) return this.restore(same, position, () => this.content.append(file.entry.element));
    this.restore(same && !target, position, () => this.renderFile(file, target));
  }

  restore(same, position, draw) {
    draw();
    if (same) [this.content.scrollTop, this.content.scrollLeft] = position;
  }

  patchOf(file, comparison) {
    if (file.entry.patch !== undefined) return {groups: patchRows(file.entry.patch)};
    if (comparison.patch) return comparison.patch;
    if (comparison.state !== 'done') return null;
    const {texts, note, error} = comparison.result;
    if (!texts) return {groups: [], note, error};
    comparison.patch = {pending: true};
    makePatch(() => textPatch(...texts)
      .then(text => ({groups: patchRows(text), note: 'Git found no textual changes.'}),
        failure => ({groups: [], error: failure.message})))
      .then(patch => {
        comparison.patch = patch;
        if (this.mode !== 'patch') return;
        this.renderHeader();
        if (file.key === this.selected && !this.shown) this.renderContent();
      });
    return comparison.patch;
  }

  resultOf(file) {
    const comparison = this.comparisons.get(file.key);
    if (this.mode === 'patch') return this.patchOf(file, comparison);
    return comparison.state === 'done' ? comparison.result : null;
  }

  renderFile(file, target) {
    const {entry} = file;
    const comparison = this.comparisons.get(file.key);
    const patchMode = this.mode === 'patch';
    const result = this.resultOf(file);
    const groups = result?.pending ? [] : result?.groups || [];

    const toolbar = el('div', 'dpr-file-toolbar');
    const name = el('div', 'dpr-current-file');
    name.append(statusBadge(entry));
    const where = entryPath(entry);
    if (entry.open) {
      const link = button(where, 'dpr-conflict-link', () => this.attempt(() => entry.open()));
      link.title = 'Open this file in the editor';
      name.append(link);
    } else {
      name.append(el('code', null, where));
    }
    if (letter(entry) === 'R') name.append(el('small', 'dpr-muted', `from ${entry.old.path}`));
    if (groups.length) {
      name.append(el('span', 'dpr-added-text', `+${countChanged(groups, 1)}`),
        el('span', 'dpr-removed-text', `−${countChanged(groups, 0)}`));
    }
    const tools = el('div', 'dpr-file-actions');
    tools.append(...(entry.actions || []).map(action => this.actionButton(action)), this.modeTabs());
    toolbar.append(name, tools);
    this.content.append(toolbar);
    if (letter(entry) === 'D') this.content.append(el('p', 'dpr-muted', 'This file was deleted.'));

    if (!result) return this.message('Comparing...');
    if (result.pending) return this.message('Making the Git patch...');
    if (!groups.length) {
      this.message(result.error || result.note || 'No lines to display');
      if (result.error && !patchMode) {
        this.content.append(button('Retry Difftastic', 'dpr-button dpr-retry', () => {
          comparison.state = 'queued';
          comparison.result = null;
          this.renderContent();
          this.pump();
        }));
      }
      return;
    }

    const labels = [entry.old?.label || 'Before', entry.new?.label || 'After'];
    const diff = el('div', 'dpr-diff');
    if (patchMode) diff.classList.add('is-patch');
    const heading = el('div', 'dpr-column-labels');
    heading.append(el('span', null, labels[0]), el('span', null, labels[1]));
    if (!patchMode && result.language) heading.append(el('small', null, result.language));
    diff.append(heading);

    const rows = groups.flatMap(group => group.rows);
    const targetIndex = target ? rows.findLastIndex(row => row[target.index]?.number <= target.number) : -1;
    if (targetIndex >= 0) this.limit = Math.max(this.limit, (Math.floor(targetIndex / pageSize) + 1) * pageSize);
    const {grid, rendered, lines} = buildGrid(groups, {
      limit: this.limit, labels, blocks: entry.blocks || [], marker: entry.lines?.marker || '',
      interactive: Boolean(entry.lines?.onPick),
      chunkButtons: chunk => (entry.chunkActions || []).map(action => this.actionButton(action, {...chunk, fileRows: rows}))
    });
    this.lines = lines;
    this.fileRows = rows;
    if (entry.lines?.onPick) {
      for (const item of lines) {
        item.element.addEventListener('mousedown', event => this.startPick(event, file, item));
      }
      this.paintPicks(file);
    }
    diff.append(grid);
    if (rows.length > rendered) {
      diff.append(button('Show more lines', 'dpr-button dpr-more', () => {
        this.limit += pageSize;
        this.renderContent();
      }));
    }
    this.content.append(diff);
    this.addHorizontalScroll(diff, grid);
    const anchor = lines.find(item => item.row === rows[targetIndex]);
    if (anchor) {
      this.content.scrollTop += anchor.element.getBoundingClientRect().top -
        toolbar.getBoundingClientRect().bottom - target.offset;
    }
  }

  modeTabs() {
    const modes = el('div', 'dpr-modes');
    for (const [mode, label] of [['structural', 'Difftastic'], ['patch', 'Git Patch']]) {
      const tab = button(label, 'dpr-button', () => {
        this.scrollTarget = this.firstVisibleLine();
        this.mode = mode;
        this.limit = pageSize;
        this.content.scrollTop = 0;
        this.renderHeader();
        this.renderContent();
      });
      tab.setAttribute('aria-pressed', String(this.mode === mode));
      modes.append(tab);
    }
    return modes;
  }

  firstVisibleLine() {
    const toolbar = this.content.querySelector('.dpr-file-toolbar');
    if (!toolbar) return null;
    const top = toolbar.getBoundingClientRect().bottom;
    const visible = this.lines.find(({element}) => element.getBoundingClientRect().bottom > top);
    if (!visible) return null;
    const index = sideNames.indexOf(visible.side);
    return {index, number: visible.line, offset: visible.element.getBoundingClientRect().top - top};
  }

  startPick(event, file, start) {
    if (event.button !== 0) return;
    const drag = {file, side: start.side, from: start.line, to: start.line, additive: event.metaKey || event.ctrlKey};
    this.drag = drag;
    this.paintPicks(file);
    const over = moved => {
      const line = moved.target.closest?.('.dpr-line');
      const found = this.lines.find(item => item.element === line && item.side === start.side);
      if (!found || found.line === drag.to) return;
      drag.to = found.line;
      this.paintPicks(file);
    };
    const done = () => {
      this.dragCleanup();
      const queued = this.queued;
      this.queued = null;
      if (queued) this.update(queued);
      this.finishPick(drag);
    };
    document.addEventListener('mousemove', over);
    document.addEventListener('mouseup', done);
    this.dragCleanup = () => {
      document.removeEventListener('mousemove', over);
      document.removeEventListener('mouseup', done);
      this.dragCleanup = null;
      this.drag = null;
    };
  }

  dragged({side, from, to}) {
    const [low, high] = [from, to].sort((left, right) => left - right);
    return this.lines.filter(item => item.side === side && item.line >= low && item.line <= high)
      .map(item => item.line);
  }

  finishPick(drag) {
    const {file, side, from, to, additive} = drag;
    const previous = this.picks.get(file.key);
    const kept = previous?.side === side ? previous.lines : [];
    const range = this.dragged(drag);
    const lines = from === to && kept.includes(from)
      ? kept.filter(line => line !== from)
      : [...new Set([...(additive ? kept : []), ...range])].sort((left, right) => left - right);
    if (lines.length) this.picks.set(file.key, {side, lines});
    else this.picks.delete(file.key);
    this.paintPicks(file);
    const rows = [...new Set(this.lines.filter(item => item.side === side && lines.includes(item.line))
      .map(item => item.row))];
    this.attempt(() => file.entry.lines.onPick({side, lines, rows, fileRows: this.fileRows}));
  }

  paintPicks(file) {
    const pick = this.picks.get(file.key);
    const dragging = this.drag?.file === file ? this.drag : null;
    const range = dragging ? new Set(this.dragged(dragging)) : new Set();
    for (const item of this.lines) {
      const picked = pick?.side === item.side && pick.lines.includes(item.line) &&
        !(dragging && !dragging.additive && dragging.from !== dragging.to);
      const inDrag = dragging?.side === item.side && range.has(item.line);
      item.element.classList.toggle('dpr-row-selected', Boolean(picked || inDrag));
    }
  }

  addHorizontalScroll(diff, grid) {
    const behavior = atom.config.get('difftastic.scrollBehavior');
    diff.classList.add(`is-${behavior}`);
    if (behavior === 'soft-wrap') return;
    const bars = el('div', 'dpr-scrollbars');
    const scrollers = (behavior === 'sync' ? [[0, 1]] : [[0], [1]]).map(indexes => {
      const bar = el('div', 'dpr-scrollbar');
      const spacer = el('div', 'dpr-scrollbar-spacer');
      const update = () => {
        for (const index of indexes) {
          this.horizontal[index] = bar.scrollLeft;
          diff.style.setProperty(`--dpr-scroll-${index}`, `${bar.scrollLeft}px`);
        }
      };
      bar.append(spacer);
      bar.addEventListener('scroll', update);
      bars.append(bar);
      return {bar, spacer, indexes, update};
    });
    diff.append(bars);

    grid.addEventListener('wheel', event => {
      const line = event.target.closest('.dpr-line');
      const horizontal = event.shiftKey || Math.abs(event.deltaX) > Math.abs(event.deltaY);
      if (!line || !horizontal) return;
      const index = line.classList.contains('dpr-left') ? 0 : 1;
      const {bar} = scrollers.find(({indexes}) => indexes.includes(index));
      bar.scrollLeft += event.deltaX || event.deltaY;
      event.preventDefault();
    });

    const observer = new ResizeObserver(() => {
      const overflow = columns.map(column => Math.max(0, ...Array.from(grid.querySelectorAll(`.${column} .dpr-code`),
        code => code.firstChild.offsetWidth - code.clientWidth)));
      for (const {bar, spacer, indexes, update} of scrollers) {
        const extra = Math.max(...indexes.map(index => overflow[index]));
        spacer.style.width = `${bar.clientWidth + extra}px`;
        bar.classList.toggle('is-idle', extra === 0);
        bar.scrollLeft = this.horizontal[indexes[0]];
        update();
      }
    });
    observer.observe(grid);
    this.observers.push(observer);
  }

  disconnectObservers() {
    for (const observer of this.observers) observer.disconnect();
    this.observers = [];
  }
}

function diffUiFor(spec) {
  if (!customElements.get(tag)) {
    customElements.define(tag, class extends HTMLElement {
      update(next) { this.ui.update(next); }
      select(key) { this.ui.select(key); }
      show(element) { this.ui.show(element); }
      changed() { this.ui.changed(); }
      getTitle() { return this.ui.spec.title || 'Difftastic'; }
      onDidChangeTitle(callback) { return this.ui.onDidChangeTitle(callback); }
      destroy() { this.ui.destroy(); }
    });
  }
  const element = document.createElement(tag);
  element.ui = new DiffUi(element, spec);
  return element;
}

module.exports = {diffUiFor, diffElementFor, gridElement, el, button};
