'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {setup, settle, all, withClass, text, lineOf, until} = require('./fake-dom');

const ref = {key: 'a/b#1', url: 'https://github.com/a/b/pull/1', repository: 'repos/a/b', number: 1};

function pullRequest({head, patch, comments}) {
  return {
    head: 'a'.repeat(40),
    metadata: {title: 'Change things', state: 'open', base: {sha: 'b'.repeat(40), ref: 'main'}, head: {ref: 'feature'}},
    files: [{filename: 'file.js', status: 'modified', patch, additions: 1, deletions: 1}],
    readHead: async () => ({text: head}),
    readBase: async () => assert.fail('the base is rebuilt from the patch'),
    comments
  };
}

function reviewWith(t, analysis, overrides = {}) {
  const configDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'dpr-drafts-'));
  t.after(() => fs.rmSync(configDirectory, {recursive: true, force: true}));
  const githubPath = require.resolve('../lib/github');
  const previous = require.cache[githubPath];
  t.after(() => { require.cache[githubPath] = previous; });
  const calls = {loads: 0, deletes: 0};
  require.cache[githubPath] = {id: githubPath, filename: githubPath, loaded: true, exports: {
    ...require('../lib/github'),
    parse: () => ref,
    load: async () => analysis,
    loadComments: async () => { calls.loads++; return analysis.comments.slice(); },
    ...overrides
  }};
  const {loaded: [ReviewView], document} = setup('../lib/review');
  Object.assign(global.atom, {
    project: {getPaths: () => []}, getConfigDirPath: () => configDirectory, confirm: () => 1,
    notifications: {addSuccess: () => { calls.notices = (calls.notices || 0) + 1; }}
  });
  return {view: new ReviewView({provider: 'github'}), calls, document};
}

const buttonNamed = (root, label) => all(root, node => node.tagName === 'button' && node.textContent === label);

test('Reload fetches posted comments and deleting one removes it without a success notification', async t => {
  const analysis = pullRequest({head: 'new\n', patch: '@@ -1 +1 @@\n-old\n+new\n',
    comments: [{id: 33, path: 'file.js', side: 'RIGHT', line: 1, body: 'Hi'}]});
  let failDelete = false;
  const {view, calls} = reviewWith(t, analysis, {
    postComment: async (actualRef, actualAnalysis, anchor, body) => {
      const comment = {id: 34, path: anchor.path, side: anchor.side, line: anchor.line, body};
      analysis.comments.push(comment);
      return comment;
    },
    deleteComment: async (actualRef, id) => {
      assert.equal(actualRef, ref);
      assert.equal(id, 33);
      if (failDelete) throw new Error('Permission denied');
      calls.deletes++;
      analysis.comments.splice(analysis.comments.findIndex(comment => comment.id === id), 1);
    }
  });
  await view.open(ref.url);
  assert.deepEqual(view.comments.map(comment => comment.id), [33]);
  await view.open(ref.url, 'file.js');
  assert.deepEqual(view.comments.map(comment => comment.id), [33]);
  assert.equal(calls.loads, 2);
  await until(() => lineOf(view.element, 'new', 1), 'the diff of file.js');
  assert.equal(text(withClass(view.element, 'dpr-draft-body')[0]), 'Hi');

  failDelete = true;
  buttonNamed(view.element, 'Delete')[0].fire('click');
  await settle();
  assert.deepEqual(view.comments.map(comment => comment.id), [33]);
  assert.match(view.error.textContent, /Permission denied/);
  assert.equal(buttonNamed(view.element, 'Delete')[0].disabled, false);

  failDelete = false;
  buttonNamed(view.element, 'Delete')[0].fire('click');
  await settle();
  assert.equal(calls.deletes, 1);
  assert.deepEqual(view.comments, []);
  assert.equal(withClass(view.element, 'dpr-draft-body').length, 0);

  lineOf(view.element, 'new', 1).fire('mousedown', {button: 0});
  global.document.fire('mouseup');
  await settle();
  const [form] = withClass(view.element, 'dpr-editor');
  all(form, node => node.tagName === 'textarea')[0].value = 'New comment';
  form.fire('submit', {preventDefault() {}});
  await settle();
  assert.deepEqual(view.comments.map(comment => comment.id), [34]);
  assert.equal(text(withClass(view.element, 'dpr-draft-body')[0]), 'New comment');
  assert.equal(calls.notices, undefined);
  await view.open(ref.url);
  assert.deepEqual(view.comments.map(comment => comment.id), [34]);
  view.destroy();
});

test('a click or drag on review lines opens the composer under the last line, and lines outside the patch are refused', async t => {
  const analysis = pullRequest({
    head: 'line 1\nchanged 2\nline 3\nline 4\nline 5\n',
    patch: '@@ -1,3 +1,3 @@\n line 1\n-line 2\n+changed 2\n line 3\n',
    comments: [{id: 7, path: 'file.js', side: 'RIGHT', line: 3, originalLine: 3, user: {login: 'reviewer'},
      hunk: '@@ -1,3 +1,3 @@\n line 1\n-line 2\n+changed 2\n line 3\n',
      body: 'Better:\n\n```suggestion\nline three\n```'}]
  });
  const {view, document} = reviewWith(t, analysis);
  await view.open(ref.url);
  await until(() => lineOf(view.element, 'new', 5), 'the whole file');
  const place = node => withClass(view.element, 'dpr-grid')[0].children.indexOf(node.closest('.dpr-comment-column') || node);

  lineOf(view.element, 'new', 2).fire('mousedown', {button: 0});
  document.fire('mouseup');
  await settle();
  let [editor] = withClass(view.element, 'dpr-editor');
  assert.ok(place(lineOf(view.element, 'new', 2)) < place(editor) && place(editor) < place(lineOf(view.element, 'new', 3)));

  lineOf(view.element, 'new', 1).fire('mousedown', {button: 0});
  document.fire('mousemove', {target: lineOf(view.element, 'new', 3)});
  document.fire('mouseup');
  await settle();
  [editor] = withClass(view.element, 'dpr-editor');
  assert.equal(text(withClass(editor, 'dpr-editor-range')[0]), 'Commenting on after lines 1–3');
  assert.ok(place(lineOf(view.element, 'new', 3)) < place(editor) && place(editor) < place(lineOf(view.element, 'new', 4)));

  lineOf(view.element, 'new', 5).fire('mousedown', {button: 0});
  document.fire('mouseup');
  await settle();
  assert.equal(view.error.textContent, 'Only matching lines in the Git patch can be commented on.');
  assert.equal(text(withClass(withClass(view.element, 'dpr-editor')[0], 'dpr-editor-range')[0]), 'Commenting on after lines 1–3');

  const [suggestion] = withClass(view.element, 'dpr-suggestion-diff');
  assert.equal(text(suggestion.children[0]), 'GitHub suggestion 1');
  await until(() => lineOf(suggestion, 'new', 3), 'the suggestion preview');
  assert.equal(text(withClass(lineOf(suggestion, 'new', 3), 'dpr-code')[0]), 'line three');
  view.destroy();
});

test('resolved issues compare the pull request texts with Difftastic, not only the patch', async t => {
  const analysis = pullRequest({head: 'line 1\nchanged 2\nline 3\n',
    patch: '@@ -1,3 +1,3 @@\n line 1\n-line 2\n+changed 2\n line 3\n', comments: []});
  const {view} = reviewWith(t, analysis);
  await view.open(ref.url);
  const {groups} = await view.structural(view.filesByPath.get('file.js'));
  assert.deepEqual(groups.flatMap(group => group.rows).map(([left, right]) => [left?.text, right?.text]),
    [['line 1', 'line 1'], ['line 2', 'changed 2'], ['line 3', 'line 3']]);
  view.destroy();
});
