'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');

const {setup, settle, all, withClass, text, lineOf, numbered, until} = require('./fake-dom');

test('the sidebar lists each section with letters, folders and block counts worked out from the files', async () => {
  const {service, compared} = setup();
  const element = service.diffUiFor({
    title: 'Difftastic uncommitted',
    sections: [
      {label: 'Unstaged files', files: [
        {old: {path: 'src/a.js', text: 'a\n'}, new: {path: 'src/a.js', text: 'b\n'},
          blocks: [{side: 'new', line: 1, element: document.createElement('article')}]},
        {new: {path: 'new.txt', text: 'n\n'}}
      ]},
      {label: 'Staged files', files: [
        {old: {path: 'gone.txt', text: 'g\n'}},
        {old: {path: 'lib/old.js', text: 'x\n'}, new: {path: 'lib/new.js', text: 'x\n'}, directory: 'elsewhere'}
      ]}
    ]
  });
  await settle();
  assert.equal(element.getTitle(), 'Difftastic uncommitted');
  assert.deepEqual(withClass(element.ui.sidebar, 'dpr-sidebar-title').map(text), ['Unstaged files2', 'Staged files2']);
  assert.deepEqual(withClass(element.ui.sidebar, 'dpr-file-badge').map(text), ['M', 'A', 'D', 'R']);
  assert.deepEqual(withClass(element.ui.sidebar, 'dpr-dir').map(text), ['src', 'elsewhere']);
  assert.deepEqual(withClass(element.ui.sidebar, 'dpr-file').map(item => withClass(item, 'dpr-count').map(text)),
    [['1'], [], [], []]);
  assert.equal(compared.length, 4);
  assert.deepEqual(compared.map(file => file.status), ['modified', 'added', 'removed', 'renamed']);
  assert.deepEqual(withClass(element.ui.summary, 'dpr-meta').map(meta => meta.children.map(text)),
    [['2 unstaged files', '2 staged files', '+2', '−2']]);
});

test('a text function is read once, and one that fails shows why the file is not compared', async () => {
  const {service, compared} = setup();
  let reads = 0;
  const old = {path: 'a.txt', text: async () => { reads++; return 'one\n'; }};
  const fresh = {path: 'a.txt', text: 'two\n'};
  const binary = {path: 'b.bin', text: () => { throw new Error('Binary file'); }};
  const element = service.diffUiFor({sections: [{label: 'Files', files: [
    {old, new: fresh}, {old: binary, new: {path: 'b.bin', text: 'c\n'}}
  ]}]});
  await settle();
  element.select('Files\0b.bin');
  await settle();
  assert.match(text(element.ui.content), /Binary file/);
  element.update({sections: [{label: 'Files', files: [{old, new: fresh}]}]});
  await settle();
  element.select('Files\0a.txt');
  await settle();
  assert.equal(reads, 1);
  assert.equal(compared.length, 1);
});

test('clicking and dragging lines picks lines of one side and keeps them highlighted', async () => {
  const {service, document} = setup();
  const picks = [];
  const entry = {
    old: {path: 'f.txt', text: numbered(100)},
    new: {path: 'f.txt', text: numbered(100, line => line >= 90)},
    lines: {marker: '+', onPick: pick => picks.push({side: pick.side, lines: pick.lines, rows: pick.rows.length, fileRows: pick.fileRows.length})}
  };
  const element = service.diffUiFor({sections: [{label: 'Files', files: [entry]}]});
  await settle();
  const grid = element.ui.content;

  lineOf(grid, 'old', 19).fire('mousedown', {button: 0});
  document.fire('mouseup');
  lineOf(grid, 'new', 90).fire('mousedown', {button: 0});
  document.fire('mousemove', {target: lineOf(grid, 'new', 95)});
  document.fire('mouseup');
  lineOf(grid, 'old', 60).fire('mousedown', {button: 0});
  document.fire('mousemove', {target: lineOf(grid, 'old', 61)});
  document.fire('mousemove', {target: lineOf(grid, 'new', 99)});
  document.fire('mouseup');
  lineOf(grid, 'new', 90).fire('mousedown', {button: 0});
  document.fire('mousemove', {target: lineOf(grid, 'new', 95)});
  document.fire('mouseup');
  await settle();
  assert.deepEqual(picks, [
    {side: 'old', lines: [19], rows: 1, fileRows: 100},
    {side: 'new', lines: [90, 91, 92, 93, 94, 95], rows: 6, fileRows: 100},
    {side: 'old', lines: [60, 61], rows: 2, fileRows: 100},
    {side: 'new', lines: [90, 91, 92, 93, 94, 95], rows: 6, fileRows: 100}
  ]);
  assert.ok(lineOf(grid, 'new', 92).classList.contains('dpr-row-selected'));
  assert.ok(!lineOf(grid, 'old', 19).classList.contains('dpr-row-selected'));

  lineOf(grid, 'new', 98).fire('mousedown', {button: 0, ctrlKey: true});
  document.fire('mouseup');
  lineOf(grid, 'new', 91).fire('mousedown', {button: 0});
  document.fire('mouseup');
  await settle();
  assert.deepEqual(picks.slice(4).map(pick => pick.lines), [[90, 91, 92, 93, 94, 95, 98], [90, 92, 93, 94, 95, 98]]);

  element.update({title: 'Same files'});
  assert.ok(lineOf(element.ui.content, 'new', 98).classList.contains('dpr-row-selected'));
  assert.ok(!lineOf(element.ui.content, 'new', 91).classList.contains('dpr-row-selected'));
});

test('blocks sit under or over the row that holds their line', async () => {
  const {service} = setup();
  const card = name => Object.assign(document.createElement('article'), {textContent: name});
  const element = service.diffUiFor({sections: [{label: 'Files', files: [{
    old: {path: 'f.txt', text: numbered(4), label: 'Staged'},
    new: {path: 'f.txt', text: numbered(4, line => line === 2), label: 'Working tree'},
    blocks: [
      {side: 'new', line: 2, element: card('after two')},
      {side: 'old', line: 2, element: card('before two')},
      {side: 'both', old: 3, new: 3, element: card('row three')},
      {side: 'new', line: 4, where: 'above', element: card('over four')}
    ]
  }]}]});
  await settle();
  const grid = withClass(element.ui.content, 'dpr-grid')[0];
  const order = grid.children.map(child => (child.classList.contains('dpr-comment-column')
    ? `[${text(child)}]` : child.classList.contains('dpr-line') ? text(withClass(child, 'dpr-line-number')[0]) : ''))
    .filter(Boolean);
  assert.deepEqual(order, ['1', '1', '2', '2', '[Stagedbefore two]', '[Working treeafter two]', '3', '3', '[row three]',
    '[over four]', '4', '4']);
  assert.ok(withClass(lineOf(grid, 'new', 2), 'dpr-gutter')[0].classList.contains('dpr-has-comment'));
  assert.ok(!withClass(lineOf(grid, 'new', 1), 'dpr-gutter')[0].classList.contains('dpr-has-comment'));
});

test('actions run with their chunk, and a failing one shows its message in the banner', async () => {
  const {service} = setup();
  const chunks = [];
  const element = service.diffUiFor({
    actions: [{label: 'Reload', run: () => { throw new Error('git is gone'); }}],
    sections: [{label: 'Files', files: [{
      old: {path: 'f.txt', text: numbered(3)}, new: {path: 'f.txt', text: numbered(3, line => line === 2)},
      chunkActions: [{label: 'Stage this chunk', run: chunk => chunks.push(chunk)}]
    }]}]
  });
  await settle();
  const pressed = label => all(element, node => node.tagName === 'button' && node.textContent === label)[0].fire('click');
  pressed('Stage this chunk');
  await settle();
  assert.deepEqual([chunks[0].old, chunks[0].new, chunks[0].rows.length, chunks[0].fileRows.length], [[1, 3], [1, 3], 3, 3]);
  pressed('Reload');
  await settle();
  assert.equal(element.ui.error.textContent, 'git is gone');
  assert.equal(element.ui.error.hidden, false);
});

test('a change signal reloads once after a burst, or marks the screen out of date when it cannot reload', async () => {
  const {service} = setup();
  let version = 1;
  let reloads = 0;
  const files = () => [{label: 'Files', files: [{old: {path: 'f.txt', text: 'a\n'}, new: {path: 'f.txt', text: `v${version}\n`}}]}];
  const reloading = service.diffUiFor({reload: () => { reloads++; return files(); }, sections: files()});
  await settle();
  version = 2;
  reloading.changed();
  reloading.changed();
  reloading.changed();
  await until(() => reloads === 1 && lineOf(reloading.ui.content, 'new', 1) && text(lineOf(reloading.ui.content, 'new', 1)).includes('v2'), 'the reload');
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(reloads, 1);
  const buttons = node => all(node.ui.actions, child => child.tagName === 'button').map(text);
  assert.deepEqual(buttons(reloading), ['Reload']);

  const fixed = service.diffUiFor({sections: files()});
  await settle();
  fixed.changed();
  assert.deepEqual(withClass(fixed.ui.actions, 'dpr-state').map(text), ['Out of date']);
  assert.deepEqual(buttons(fixed), []);
  fixed.update({sections: files()});
  assert.deepEqual(withClass(fixed.ui.actions, 'dpr-state'), []);
});

test('a small diff numbers its lines from the given line and keeps only the asked rows', async () => {
  const {service} = setup();
  const element = service.diffElementFor({
    old: {path: 'x.rb', text: 'a\nb\nc\n', firstLine: 45},
    new: {path: 'x.rb', text: 'a\nB\nc\n', firstLine: 45, label: 'Suggestion'},
    only: {old: [46, 46]}
  });
  await settle();
  assert.deepEqual(withClass(element, 'dpr-column-labels').map(heading => heading.children.map(text)), [['Before', 'Suggestion']]);
  assert.deepEqual(withClass(element, 'dpr-line-number').map(text), ['46', '46']);

  const patched = service.diffElementFor({patch: '@@ -1,2 +1,2 @@\n context\n-old\n+new\n'});
  await settle();
  assert.deepEqual(withClass(patched, 'dpr-line-number').map(text), ['1', '1', '2', '2']);
});

test('every file can switch to a Git patch made from its two texts, or to the patch it was given', async () => {
  const {service} = setup();
  const element = service.diffUiFor({sections: [{label: 'Files', files: [
    {old: {path: 'a.txt', text: numbered(12)}, new: {path: 'a.txt', text: numbered(13, line => line === 2 || line === 13)}},
    {old: {path: 'b.txt', text: 'x\n'}, new: {path: 'b.txt', text: 'y\n'}, patch: '@@ -7 +7 @@\n-x\n+y\n'}
  ]}]});
  await settle();
  const press = label => all(element.ui.content, node => node.tagName === 'button' && node.textContent === label)[0].fire('click');
  press('Git Patch');
  await until(() => withClass(element.ui.content, 'is-patch').length, 'the Git patch');
  const numbers = side => withClass(element.ui.content, side).filter(line => line.classList.contains('dpr-line'))
    .map(line => withClass(line, 'dpr-line-number').map(text).join('')).filter(Boolean);
  assert.deepEqual(numbers('dpr-left'), ['1', '2', '3', '4', '5', '10', '11', '12']);
  assert.deepEqual(numbers('dpr-right'), ['1', '2', '3', '4', '5', '10', '11', '12', '13']);
  assert.deepEqual(withClass(element.ui.content, 'dpr-hunk').map(text), ['@@ -1,5 +1,5 @@', '@@ -10,3 +10,4 @@ line 9']);
  assert.deepEqual(['dpr-added-text', 'dpr-removed-text'].map(name => text(withClass(element.ui.content, name)[0])), ['+2', '−1']);

  element.select('Files\0b.txt');
  await settle();
  assert.deepEqual(withClass(element.ui.content, 'dpr-hunk').map(text), ['@@ -7 +7 @@']);
});

test('the summary adds up the counts of the chosen tab over every file, opened or not', async () => {
  const {service} = setup();
  const element = service.diffUiFor({sections: [{label: 'Files', files: [
    {old: {path: 'b.txt', text: 'x\n'}, new: {path: 'b.txt', text: 'y\n'}, patch: '@@ -7 +7 @@\n-x\n+y\n'},
    {old: {path: 'c.txt', text: 'a\nb\nc\n'}, new: {path: 'c.txt', text: 'z\na\nb\nc\n'}}
  ]}]});
  const totals = () => ['dpr-added-text', 'dpr-removed-text'].flatMap(name => withClass(element.ui.summary, name).map(text));
  await until(() => totals()[0] === '+5', 'the Difftastic totals');
  assert.deepEqual(totals(), ['+5', '−4']);
  all(element.ui.content, node => node.tagName === 'button' && node.textContent === 'Git Patch')[0].fire('click');
  await until(() => totals()[0] === '+2', 'the Git patch totals');
  assert.deepEqual(totals(), ['+2', '−1']);
  all(element.ui.content, node => node.tagName === 'button' && node.textContent === 'Difftastic')[0].fire('click');
  assert.deepEqual(totals(), ['+5', '−4']);
});
