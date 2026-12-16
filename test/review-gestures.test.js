'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

class FakeElement {
  constructor(tag) {
    this.tagName = tag;
    this.children = [];
    this.listeners = {};
    this.attributes = {};
    this.dataset = {};
    this.parentNode = null;
    this.classes = new Set();
    this.classList = {
      add: name => this.classes.add(name),
      remove: name => this.classes.delete(name),
      contains: name => this.classes.has(name),
      toggle: (name, force) => force ? this.classes.add(name) : this.classes.delete(name)
    };
    this.style = {};
  }
  set className(value) { for (const name of value.split(/\s+/).filter(Boolean)) this.classes.add(name); }
  get className() { return [...this.classes].join(' '); }
  append(...children) { for (const child of children) { child.parentNode = this; this.children.push(child); } }
  prepend(...children) { for (const child of children.reverse()) { child.parentNode = this; this.children.unshift(child); } }
  get childElementCount() { return this.children.filter(child => child.tagName).length; }
  remove() {
    if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(child => child !== this);
  }
  addEventListener(type, callback) { (this.listeners[type] ||= []).push(callback); }
  setAttribute(name, value) { this.attributes[name] = value; }
  closest(selector) {
    for (let node = this; node; node = node.parentNode) {
      if (selector === '.dpr-line' && node.classList.contains('dpr-line')) return node;
      if (selector === '.dpr-gutter' && node.classList.contains('dpr-gutter')) return node;
      if (selector === '.dpr-comment-column' && node.classList.contains('dpr-comment-column')) return node;
    }
    return null;
  }
  querySelector(selector) {
    if (selector === '.dpr-gutter') return this.children.find(child => child.classList?.contains('dpr-gutter')) || null;
    return null;
  }
  querySelectorAll(selector) {
    if (selector !== '.dpr-gutter[data-line]') return [];
    const found = [];
    const visit = node => {
      if (node.classList?.contains('dpr-gutter') && node.dataset.line) found.push(node);
      for (const child of node.children || []) visit(child);
    };
    visit(this);
    return found;
  }
  fire(type, event = {}) { for (const callback of this.listeners[type] || []) callback({target: this, ...event}); }
}

function fakeDocument() {
  const listeners = new Map();
  return {
    listeners,
    createElement: tag => new FakeElement(tag),
    createTextNode: text => ({textContent: text, parentNode: null}),
    addEventListener(type, callback) { listeners.set(type, callback); },
    removeEventListener(type, callback) { if (listeners.get(type) === callback) listeners.delete(type); },
    fire(type, event = {}) { listeners.get(type)?.(event); }
  };
}

test('reconstructs the PR before snapshot when GitHub rewrites a Ruby null-byte escape in its patch', () => {
  const {patchRows, reversePatch} = require('../lib/diff');
  const patch = '@@ -1,2 +1,3 @@\n start\n+when String then value.include?("\\^@")\n end';
  const head = 'start\nwhen String then value.include?("\\u0000")\nend\n';
  assert.equal(reversePatch(patchRows(patch), {additions: 1, deletions: 0}, head), 'start\nend\n');
});

test('Difftastic created/deleted records render a modified file with an empty side', () => {
  const {structuralRows} = require('../lib/diff');
  const deleted = structuralRows({language: 'Ruby', status: 'deleted'}, {status: 'modified'},
    ['when Symbol then null_byte?(value.to_s)'], []);
  assert.deepEqual(deleted.groups[0].rows, [[
    {number: 1, text: 'when Symbol then null_byte?(value.to_s)', changed: true}, null
  ]]);
  const created = structuralRows({language: 'Ruby', status: 'created'}, {status: 'modified'},
    [], ['when Symbol then null_byte?(value.to_s)']);
  assert.deepEqual(created.groups[0].rows, [[null,
    {number: 1, text: 'when Symbol then null_byte?(value.to_s)', changed: true}
  ]]);
});

test('review diff lines open comments on click and on a dragged range', async () => {
  const viewPath = require.resolve('../lib/review-view');
  const previous = require.cache[viewPath];
  const originalLoad = Module._load;
  const realPatchRows = require('../lib/diff').patchRows;
  const originalDocument = global.document;
  const originalAtom = global.atom;
  const document = fakeDocument();
  global.document = document;
  global.atom = {config: {get: () => 'difft'}};
  try {
    Module._load = function(request, parent, isMain) {
      if (request === 'atom') return {Emitter: class {}};
      if (request === 'electron') return {shell: {}};
      if (request === './providers' || request === './drafts' || request === './local-files' || request === './conflicts') return {};
      if (request === './diff') return {diffFile() {}, diffTexts: async () => ({groups: [{rows: [[
        {number: 1, text: 'new', changed: true}, {number: 1, text: 'replacement', changed: true}
      ]]}]}), patchRows: realPatchRows, segments: text => [{text}], windowSpan() {}, hunkRange() {}};
      return originalLoad.call(this, request, parent, isMain);
    };
    delete require.cache[viewPath];
    const ReviewView = require('../lib/review-view');
    const {suggestionBlocks, suggestionSource, suggestionGroups, plainText} = ReviewView;
    assert.equal(plainText({text: 'rendered suggestion'}), 'rendered suggestion');
    assert.equal(plainText({unexpected: true}), '');
    const parsed = suggestionBlocks('Please change this.\n\n```suggestion:-0+0\nnew line\n```\n');
    assert.deepEqual(parsed, {prose: 'Please change this.', suggestions: ['new line']});
    const emptySuggestion = suggestionBlocks('This line could be removed:\n\n```suggestion\n```');
    assert.deepEqual(emptySuggestion, {prose: 'This line could be removed:', suggestions: ['']},
      'an empty GitHub suggestion is a deletion, not a leftover markdown code fence');
    const source = suggestionSource({side: 'RIGHT', line: 2, originalLine: 2,
      hunk: '@@ -1,2 +1,2 @@\n context\n-old\n+new\n'}, {patch: ''}, 'replacement');
    assert.equal(source.before, 'new');
    assert.equal(source.after, 'replacement');
    const normalized = suggestionGroups([{rows: [[
      {number: 1, text: {unexpected: true}}, {number: 1, text: {unexpected: true}}
    ]]}], source);
    assert.deepEqual(normalized[0].rows[0].map(cell => cell.text), ['new', 'replacement']);
    assert.deepEqual(normalized[0].rows[0].map(cell => cell.number), [2, 2]);
    const range = suggestionSource({side: 'RIGHT', line: 3, startLine: 2,
      hunk: '@@ -1 +1,3 @@\n context\n+first\n+second\n'}, {}, 'combined');
    assert.equal(range.before, 'first\nsecond');
    assert.equal(range.after, 'combined');
    const view = Object.create(ReviewView.prototype);
    view.fileAnchors = () => ({patch: []});
    view.canComment = () => true;
    view.content = new FakeElement('main');
    view.edits = [];
    view.anchor = (side, line) => ({side, line, path: 'source.clj'});
    view.edit = anchor => view.edits.push(anchor);

    const line = number => view.lineCell({number, text: `line ${number}`},
      {side: 'RIGHT', line: number}, 0, true);
    const first = line(1);
    const firstGutter = first.children[0];
    firstGutter.fire('mousedown', {button: 0});
    document.fire('mouseup');
    first.fire('click', {target: first.children[1]});
    assert.deepEqual(view.edits, [{side: 'RIGHT', line: 1}]);

    view.edits = [];
    const second = line(2);
    view.content.append(first, second);
    first.fire('mousedown', {button: 0});
    document.fire('mousemove', {target: second.children[1]});
    document.fire('mouseup');
    firstGutter.fire('click');
    assert.equal(view.edits.length, 1);
    assert.equal(view.edits[0].startLine, 1);
    assert.equal(view.edits[0].line, 2);

    view.composer = {context: 'file', anchor: {
      path: 'source.clj', side: 'RIGHT', line: 2, startLine: 1, baseline: 'base', head: 'head'
    }};
    view.file = {filename: 'source.clj'};
    view.renderedRows = [];
    view.analysis = {head: 'head'};
    view.fileAnchors = () => ({baseline: 'base'});
    view.anchor = (side, line) => ({path: 'source.clj', side, line, baseline: 'base', head: 'head'});
    view.trackDrag = () => {};
    view.editor = () => new FakeElement('form');
    const {grid} = view.buildGrid([{rows: [
      [null, {number: 1, text: 'one'}], [null, {number: 2, text: 'two'}]
    ]}], {track: true});
    const editors = [];
    const visit = node => {
      if (node.tagName === 'form') editors.push(node);
      for (const child of node.children || []) visit(child);
    };
    visit(grid);
    assert.equal(editors.length, 1, 'a multiline composer should render at the range endpoint');
    const commentRow = grid.children.find(child => child.classList.contains('dpr-comment-column'));
    assert.equal(commentRow.style.gridColumn, '1 / -1', 'review comments must span both diff columns');
    assert.equal(grid.children.filter(child => child.classList.contains('dpr-comment-column')).length, 1,
      'do not add an empty comment column opposite the editor');
    view.composer = null;
    view.commentCard = () => new FakeElement('article');
    const remoteGrid = view.buildGrid([{rows: [[{number: 1, text: 'old'}, {number: 1, text: 'new'}]]}], {
      posted: new Map([['LEFT:1', [{}]], ['RIGHT:1', [{}]]])
    }).grid;
    const remoteRows = remoteGrid.children.filter(child => child.classList.contains('dpr-comment-column'));
    assert.equal(remoteRows.length, 2);
    assert.ok(remoteRows.every(child => child.style.gridColumn === '1 / -1'),
      'comments from both sides should each use the full diff width');

    view.mode = 'patch';
    view.provider = {service: 'GitHub'};
    view.ref = {url: 'https://example.test/pull/1'};
    view.deletingComments = new Set();
    view.filesByPath = new Map([['source.clj', {patch: ''}]]);
    view.request = {signal: {aborted: false}};
    view.buildGrid = groups => { view.suggestionGroups = groups; return {grid: new FakeElement('div'), rendered: 1}; };
    const suggestion = view.suggestionDiff({path: 'source.clj', side: 'RIGHT', line: 2,
      originalLine: 2, hunk: '@@ -1,2 +1,2 @@\n context\n-old\n+new\n'}, 'replacement', 0);
    assert.match(view.suggestionGroups[0].label, /@@ -2,1 \+2,1 @@/);
    const patchDiff = suggestion.children.find(child => child.classList.contains('dpr-diff'));
    assert.ok(patchDiff?.classList.contains('is-patch'), 'Git Patch mode should use standard patch styling');
    assert.ok(patchDiff.children.some(child => child.tagName === 'div' && child !== patchDiff.children[0]),
      'Git Patch mode should append the grid element, not its result object');

    view.mode = 'structural';
    const structural = view.suggestionDiff({path: 'source.clj', side: 'RIGHT', line: 2,
      originalLine: 2, hunk: '@@ -1,2 +1,2 @@\n context\n-old\n+new\n'}, 'replacement', 0);
    await new Promise(resolve => setImmediate(resolve));
    const structuralDiff = structural.children.find(child => child.classList.contains('dpr-diff'));
    assert.ok(structuralDiff.children.some(child => child.tagName === 'div' && child !== structuralDiff.children[0]),
      'Difftastic mode should append the grid element, not its result object');

    view.mode = 'patch';
    const comment = ReviewView.prototype.commentCard.call(view, {path: 'source.clj', side: 'RIGHT', line: 45, originalLine: 45,
      hunk: '@@ -44,1 +44,2 @@\n context\n+when Symbol then null_byte?(value.to_s)\n',
      body: 'I think this branch could be removed:', user: {login: 'reviewer'}});
    assert.ok(!comment.children.some(child => child.classList?.contains('dpr-suggestion-diff')),
      'plain prose must not be mistaken for a GitHub suggestion');
    const deletionComment = ReviewView.prototype.commentCard.call(view, {path: 'source.clj',
      side: 'RIGHT', line: 45, originalLine: 45,
      hunk: '@@ -44,1 +44,2 @@\n context\n+when Symbol then null_byte?(value.to_s)\n',
      body: 'This line could be removed:\n\n```suggestion\n```', user: {login: 'reviewer'}});
    const deletionPreview = deletionComment.children.find(child => child.classList?.contains('dpr-suggestion-diff'));
    assert.match(deletionPreview.children[0].textContent, /GitHub suggestion 1/);
    assert.equal(view.suggestionGroups[0].rows[0][0].number, 45);
    assert.equal(deletionComment.children.find(child => child.classList?.contains('dpr-draft-body')).textContent,
      'This line could be removed:');
    assert.equal(view.suggestionGroups[0].rows[0][1], null);
  } finally {
    Module._load = originalLoad;
    global.document = originalDocument;
    global.atom = originalAtom;
    if (previous) require.cache[viewPath] = previous;
    else delete require.cache[viewPath];
  }
});
