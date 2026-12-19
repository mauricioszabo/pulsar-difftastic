'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const {setup} = require('./fake-dom');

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

test('suggestions are read from GitHub comment bodies and matched to the lines of their hunk', () => {
  const {suggestionBlocks, suggestionSource, plainText} = setup('../lib/review').loaded[0];
  assert.equal(plainText({text: 'rendered suggestion'}), 'rendered suggestion');
  assert.equal(plainText({unexpected: true}), '');
  const parsed = suggestionBlocks('Please change this.\n\n```suggestion:-0+0\nnew line\n```\n');
  assert.deepEqual(parsed, {prose: 'Please change this.', suggestions: ['new line']});
  const emptySuggestion = suggestionBlocks('This line could be removed:\n\n```suggestion\n```');
  assert.deepEqual(emptySuggestion, {prose: 'This line could be removed:', suggestions: ['']},
    'an empty GitHub suggestion is a deletion, not a leftover markdown code fence');
  assert.deepEqual(suggestionBlocks('I think this branch could be removed:').suggestions, [],
    'plain prose must not be mistaken for a GitHub suggestion');
  const source = suggestionSource({side: 'RIGHT', line: 2, originalLine: 2,
    hunk: '@@ -1,2 +1,2 @@\n context\n-old\n+new\n'}, {patch: ''}, 'replacement');
  assert.deepEqual(source, {before: 'new', after: 'replacement', start: 2});
  const range = suggestionSource({side: 'RIGHT', line: 3, startLine: 2,
    hunk: '@@ -1 +1,3 @@\n context\n+first\n+second\n'}, {}, 'combined');
  assert.deepEqual(range, {before: 'first\nsecond', after: 'combined', start: 2});
  const deletion = suggestionSource({side: 'RIGHT', line: 45, originalLine: 45,
    hunk: '@@ -44,1 +44,2 @@\n context\n+when Symbol then null_byte?(value.to_s)\n'}, {}, '');
  assert.deepEqual(deletion, {before: 'when Symbol then null_byte?(value.to_s)', after: '', start: 45});
});
