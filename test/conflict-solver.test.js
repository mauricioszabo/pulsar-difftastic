'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const {difference, sides, resolution, changes, suggestion, toggle, basePicks, blockRows} = require('../lib/conflict-solver');

const fixture = name => require(`./fixtures/conflict-solver/${name}.json`);

function cell(number, text, ...changed) {
  let from = 0;
  const spans = changed.map(content => {
    const start = text.indexOf(content, from);
    from = start + content.length;
    return {start, end: from, content, highlight: 'normal'};
  });
  return {number, text, spans};
}

test('a re-wrapped comment and a re-indented array', () => {
  assert.deepEqual(difference(fixture('model').rows), [
    [
      {same: '# One'}, {removed: ' Lease Library access'}, {added: " read of a customer's data"},
      {same: ': who looked at what, in which account, and whether they were let in.'}, {added: ' The Lease'}
    ],
    [
      {layout: '# '},
      {added: 'Library records every access; the admin area records the files a support admin exports out of it.'},
      {moved: ' Written only by'}
    ],
    [
      {layout: '# '}, {removed: 'LeaseLibrary::'},
      {same: 'AccessLog and never changed or removed afterwards: the model is read-only once created and a database trigger'}
    ],
    [
      {moved: '# rejects UPDATE and DELETE'},
      {added: ', so nobody, including the reader named in the row, can erase their own access'},
      {moved: '. Holds'}
    ],
    [
      {moved: '# ids, enums and keyed digests, never'}, {removed: ' document'}, {added: ' the'},
      {moved: ' content'}, {added: ' that was read'}, {moved: '.'}
    ],
    [{same: 'class DocumentAccessEvent < ApplicationRecord'}],
    [{same: '  ACTIONS = %w['}],
    [{moved: '    search list_accounts view_metadata list_clauses view download copy_clauses'}],
    [{added: '    export_journal_entries export_lease_schedules'}],
    [{moved: '  ].freeze'}]
  ]);
});

test('an array split over lines only shows its new elements as added', () => {
  assert.deepEqual(difference(fixture('array').rows), [
    [{same: '  COLORS = %w['}],
    [{moved: '    red green blue'}],
    [{added: '    cyan magenta'}],
    [{moved: '  ].freeze'}]
  ]);
});

test('equal lines stay put and a line only one side has stands alone', () => {
  assert.deepEqual(difference(fixture('indexes').rows), [
    [{removed: '    # Only the lookups we know about.'}],
    [{same: '    add_index :events, :created_at'}],
    [{same: '    add_index :events,'}, {removed: ' :account_id'}, {added: ' %i[account_id created_at]'}],
    [{same: '    add_index :events,'}, {removed: ' :user_id'}, {added: ' %i[user_id created_at]'}],
    [{same: '    add_index :events, :document_id'}],
    [{added: '    add_index :events, :tags, using: :gin'}],
    [{added: '    add_index :events, :labels, using: :gin'}]
  ]);
});

test('two unrelated comments are one clash, not scattered common words', () => {
  assert.deepEqual(difference(fixture('prose').rows), [[
    {layout: '  # '},
    {removed: 'Removes stale sessions and the tokens of signed-out users'},
    {added: 'Sends the weekly report to every admin of the account'},
    {same: '.'}
  ]]);
});

test('a rewritten block keeps the lines only one side has whole', () => {
  assert.deepEqual(difference(fixture('rewrite').rows), [
    [
      {same: '  it "needs'}, {removed: ' a'}, {added: ' one of the'}, {same: ' known'},
      {removed: ' name and size and the owner", :aggregate_failures'}, {added: ' names" do'}
    ],
    [{added: '    widget.name = "x"'}],
    [{added: '    expect(widget).to be_invalid'}],
    [{added: '  end'}],
    [{added: ''}],
    [{layout: '  '}, {added: 'it "needs the owner"'}, {moved: ' do'}],
    [{same: '    widget.assign_attributes('}, {removed: 'name: "x", size: "y", '}, {same: 'owner_id: nil)'}],
    [{removed: ''}],
    [{same: '    expect(widget).to be_invalid'}],
    [{removed: '    expect(widget.errors.attribute_names).to contain_exactly(:name, :size, :owner_id)'}],
    [{added: '  end'}],
    [{added: 'end'}],
    [{added: ''}],
    [{added: 'describe Gadget do'}],
    [{added: '  it "stores its tags", :aggregate_failures do'}],
    [{added: '    tagged = create(:gadget, tags: %w[a b])'}],
    [{added: '    expect(tagged.reload.tags).to eq(%w[a b])'}]
  ]);
});

test('same, moved and added pieces rebuild our side exactly', () => {
  for (const name of ['model', 'array', 'indexes', 'prose', 'rewrite', 'settle']) {
    const {rows} = fixture(name);
    const ours = rows.map(row => row[1]).filter(Boolean).map(side => side.text).join('\n');
    const rebuilt = difference(rows)
      .map(line => line.filter(piece => !('removed' in piece)))
      .filter(line => line.length)
      .map(line => line.map(piece => Object.values(piece)[0]).join(''))
      .join('\n');
    assert.equal(rebuilt, ours, name);
  }
});

test('changes number each run of one-sided text and say what starts kept', () => {
  assert.deepEqual(changes(difference(fixture('indexes').rows)), [
    {kind: 'removed', pieces: [[0, 0]], pick: 'theirs'},
    {kind: 'clash', pieces: [[2, 1], [2, 2]], pick: null},
    {kind: 'clash', pieces: [[3, 1], [3, 2]], pick: null},
    {kind: 'added', pieces: [[5, 0], [6, 0]], pick: 'ours'}
  ]);
  const model = changes(difference(fixture('model').rows));
  assert.deepEqual(model.map(change => change.kind),
    ['clash', 'added', 'removed', 'added', 'clash', 'added', 'added']);
  assert.deepEqual(model[1].pieces, [[0, 4], [1, 1]]);
});

test('a line keeps its indentation and comment marker when its first words are left out', () => {
  const lines = difference(fixture('model').rows);
  const text = picks => suggestion(lines, picks).text.split('\n');
  assert.deepEqual(text({1: 'neither'}).slice(0, 2), [
    "# One read of a customer's data: who looked at what, in which account, and whether they were let in.",
    '# Written only by'
  ]);
  assert.equal(text({2: 'neither'})[2],
    '# AccessLog and never changed or removed afterwards: the model is read-only once created and a database trigger');
  assert.equal(text({})[2],
    '# LeaseLibrary::AccessLog and never changed or removed afterwards: the model is read-only once created and a database trigger');
});

test('the suggestion keeps one-sided text, leaves clashes open and follows the picks', () => {
  const lines = difference(fixture('indexes').rows);
  assert.deepEqual(suggestion(lines), {
    open: 2,
    text: [
      '    # Only the lookups we know about.',
      '    add_index :events, :created_at',
      '    add_index :events, %i[account_id created_at]',
      '    add_index :events, %i[user_id created_at]',
      '    add_index :events, :document_id',
      '    add_index :events, :tags, using: :gin',
      '    add_index :events, :labels, using: :gin'
    ].join('\n')
  });
  assert.deepEqual(suggestion(lines, {1: 'theirs', 2: 'both'}), {
    open: 0,
    text: [
      '    # Only the lookups we know about.',
      '    add_index :events, :created_at',
      '    add_index :events, :account_id',
      '    add_index :events, :user_id %i[user_id created_at]',
      '    add_index :events, :document_id',
      '    add_index :events, :tags, using: :gin',
      '    add_index :events, :labels, using: :gin'
    ].join('\n')
  });
  assert.deepEqual(suggestion(lines, {0: 'neither', 1: 'ours', 2: 'ours', 3: 'neither'}), {
    open: 0,
    text: [
      '    add_index :events, :created_at',
      '    add_index :events, %i[account_id created_at]',
      '    add_index :events, %i[user_id created_at]',
      '    add_index :events, :document_id'
    ].join('\n')
  });
});

test('text only the other side has brings its own spacing', () => {
  const inserted = difference([[cell(1, 'list(alpha beta)', 'alpha'), cell(1, 'list(beta)')]]);
  assert.deepEqual(inserted, [[{same: 'list('}, {removed: 'alpha '}, {same: 'beta)'}]]);
  assert.equal(suggestion(inserted).text, 'list(alpha beta)');
  assert.equal(suggestion(inserted, {0: 'neither'}).text, 'list(beta)');

  const clash = difference([[cell(1, 'call(alpha)', 'alpha'), cell(1, 'call(omega)', 'omega')]]);
  assert.deepEqual(clash, [[{same: 'call('}, {removed: 'alpha'}, {added: 'omega'}, {same: ')'}]]);
  assert.deepEqual(suggestion(clash), {text: 'call(omega)', open: 1});
  assert.equal(suggestion(clash, {0: 'theirs'}).text, 'call(alpha)');
  assert.equal(suggestion(clash, {0: 'both'}).text, 'call(alpha omega)');
});

test('blank lines only the other side has are kept or dropped with their change', () => {
  const lines = difference([
    [cell(1, 'one'), cell(1, 'one')],
    [cell(2, ''), null],
    [cell(3, 'two', 'two'), null],
    [cell(4, 'three'), cell(2, 'three')]
  ]);
  assert.deepEqual(lines, [[{same: 'one'}], [{removed: ''}], [{removed: 'two'}], [{same: 'three'}]]);
  assert.equal(suggestion(lines).text, 'one\n\ntwo\nthree');
  assert.equal(suggestion(lines, {0: 'neither'}).text, 'one\nthree');
});

test('a click picks a side of an open clash, then keeps or drops each side', () => {
  assert.equal(toggle(null, 'theirs'), 'theirs');
  assert.equal(toggle('theirs', 'ours'), 'both');
  assert.equal(toggle('both', 'theirs'), 'ours');
  assert.equal(toggle('ours', 'ours'), 'neither');
  assert.equal(toggle('neither', 'theirs'), 'theirs');
});

test('with a common version, a piece only one side changed is suggested from that side', () => {
  const {rows, oursFromBase, theirsFromBase} = fixture('settle');
  const lines = difference(rows);
  assert.deepEqual(lines, [
    [{same: '  retries ='}, {removed: ' 4'}, {added: ' 5'}],
    [{removed: '  audit(account)'}],
    [
      {same: '  charge('}, {removed: 'account'}, {added: 'customer'}, {same: ', amount,'},
      {removed: ' memo'}, {added: ' note'}, {same: ')'}
    ]
  ]);
  const picks = basePicks(rows, oursFromBase, theirsFromBase);
  assert.deepEqual(picks, {1: 'neither', 2: 'ours', 3: 'theirs'});
  assert.deepEqual(suggestion(lines, picks), {text: '  retries = 5\n  charge(customer, amount, memo)', open: 1});
});

test('each side keeps its own text and points at the pieces only it has', () => {
  for (const name of ['model', 'array', 'indexes', 'rewrite', 'prose', 'settle']) {
    const {rows} = fixture(name);
    const marked = sides(rows);
    const text = side => marked[side].map(line => line.map(piece => piece.text).join(''));
    assert.deepEqual(text('theirs'), rows.map(row => row[0]).filter(Boolean).map(cell => cell.text), name);
    assert.deepEqual(text('ours'), rows.map(row => row[1]).filter(Boolean).map(cell => cell.text), name);
  }

  const {rows} = fixture('model');
  const lines = difference(rows);
  const marked = sides(rows);
  assert.deepEqual(marked.theirs[1], [
    {text: '# '},
    {text: 'LeaseLibrary::', piece: [2, 1]},
    {text: 'AccessLog and never changed or removed afterwards: the model is read-only once created and a database'}
  ]);
  assert.deepEqual(marked.theirs[2].at(-2), {text: ' document', piece: [4, 1]});
  assert.deepEqual(marked.ours[4].slice(1, 4), [
    {text: ' the', piece: [4, 2]}, {text: ' content'}, {text: ' that was read', piece: [4, 4]}
  ]);
  for (const [side, kind] of [['theirs', 'removed'], ['ours', 'added']]) {
    for (const {piece} of marked[side].flat().filter(part => part.piece)) {
      assert.equal(Object.keys(lines[piece[0]][piece[1]])[0], kind);
    }
  }
});

test('rows that look alike keep one small choice and whole lines, never one joined line', () => {
  const {rows, theirs, ours} = fixture('rows');
  const lines = difference(rows);
  assert.deepEqual(lines.slice(1, 5), [
    [{same: "('"}, {removed: '30000000000900'}, {added: '30000000000500'}, {same: "'),"}],
    [{removed: "('30000000000800'),"}],
    [{removed: "('30000000000700'),"}],
    [{removed: "('30000000000600'),"}]
  ]);
  assert.deepEqual(changes(lines).map(change => [change.kind, change.pieces.length]),
    [['clash', 2], ['removed', 3], ['removed', 1]]);
  assert.equal(suggestion(lines, {0: 'theirs'}).text, theirs.trimEnd());
  assert.equal(suggestion(lines, {0: 'ours', 1: 'neither', 2: 'neither'}).text, ours.trimEnd());
});

test('a call wrapped by one side keeps the other side\'s next statement as its own line', () => {
  const {rows, theirs, ours} = fixture('breaks');
  const lines = difference(rows);
  assert.deepEqual(lines, [
    [{same: 'it "refuses a visitor" do'}],
    [{layout: '  '}, {added: 'expect {'}, {same: ' get reports_path'}, {added: ' }.to raise_error(NotAllowed)'}],
    [{removed: ''}],
    [{removed: '  expect(response).to have_http_status(:forbidden)'}],
    [{same: 'end'}]
  ]);
  assert.deepEqual(changes(lines).map(change => [change.kind, change.pick]), [['added', 'ours'], ['clash', null]]);
  assert.equal(suggestion(lines, {1: 'ours'}).text, ours.trimEnd());
  assert.equal(suggestion(lines, {0: 'neither', 1: 'theirs'}).text, theirs.trimEnd());
  assert.equal(suggestion(lines, {1: 'both'}).text, [
    'it "refuses a visitor" do',
    '  expect { get reports_path }.to raise_error(NotAllowed)',
    '',
    '  expect(response).to have_http_status(:forbidden)',
    'end'
  ].join('\n'));
});

test('text only the other side has keeps its own line breaks inside one of our lines', () => {
  const lines = difference([
    [cell(1, 'alpha beta one', 'one'), cell(1, 'alpha beta fresh gamma delta', 'fresh')],
    [cell(2, 'two gamma delta', 'two'), null]
  ]);
  assert.deepEqual(lines, [
    [{same: 'alpha beta'}, {removed: ' one'}, {added: ' fresh'}, {removed: '\ntwo'}, {same: ' gamma delta'}]
  ]);
  assert.equal(suggestion(lines, {0: 'theirs'}).text, 'alpha beta one\ntwo gamma delta');
  assert.equal(suggestion(lines, {0: 'ours'}).text, 'alpha beta fresh gamma delta');
});

test('a line pairs with the whole line that shares more of its text', () => {
  const {rows, theirs, ours} = fixture('closer');
  const lines = difference(rows);
  assert.deepEqual(lines.slice(3, 5), [
    [{same: 'APP_FLAG_REPORTS='}, {removed: 'false'}, {added: 'true'}],
    [{removed: 'APP_FLAG_USER_EXPORT_SCHEDULES=true'}]
  ]);
  assert.deepEqual(changes(lines).map(change => change.kind), ['removed', 'clash', 'removed']);
  assert.equal(suggestion(lines, {1: 'theirs'}).text, theirs.trimEnd());
  assert.equal(suggestion(lines, {0: 'neither', 1: 'ours', 2: 'neither'}).text, ours.trimEnd());
});

test('one stray word does not tie a line to a second line', () => {
  const {rows, theirs, ours} = fixture('stray');
  const lines = difference(rows);
  assert.deepEqual(lines.slice(3, 5), [
    [{same: 'APP_FLAG_REPORTS='}, {removed: 'false'}, {added: 'true'}],
    [{removed: 'APP_FLAG_USER_EXPORT=true'}]
  ]);
  assert.deepEqual(changes(lines).map(change => change.kind), ['removed', 'clash', 'removed']);
  assert.equal(suggestion(lines, {1: 'theirs'}).text, theirs.trimEnd());
  assert.equal(suggestion(lines, {0: 'neither', 1: 'ours', 2: 'neither'}).text, ours.trimEnd());
});

test('a resolved text says which side each part came from and what each side lost', () => {
  const {fromTheirs, fromOurs, resolved} = fixture('resolved');
  const result = resolution(fromTheirs, fromOurs);
  assert.deepEqual(result.lines.map(line => line.map(piece => Object.values(piece)[0]).join('')),
    resolved.trimEnd().split('\n'));
  assert.deepEqual(result.lines.slice(0, 6), [
    [{both: '# Counts the visits of one'}, {theirs: ' account'}, {both: '. Written by the importer only, never by hand.'}],
    [{both: 'class Visit'}],
    [{both: '  LIMIT ='}, {new: ' 30'}],
    [{both: '  KINDS = %w[page file'}, {ours: ' export'}, {both: '].freeze'}],
    [{theirs: ''}],
    [{both: '  '}, {theirs: 'def stale?'}]
  ]);
  assert.deepEqual(result.theirs[3], [{kept: '  LIMIT ='}, {dropped: ' 10'}]);
  assert.deepEqual(result.theirs.flat().filter(piece => 'dropped' in piece), [{dropped: ' 10'}]);
  assert.deepEqual(result.ours.flat().filter(piece => 'dropped' in piece), [{dropped: ' customer'}, {dropped: ' 20'}]);
});

test('cuts one conflict block out of the rows of the whole file', () => {
  const rows = [
    [cell(1, 'a'), cell(1, 'a')],
    [cell(2, 'b'), null],
    [cell(3, 'c'), cell(2, 'c')],
    [null, cell(3, 'd')],
    [cell(4, 'e'), cell(4, 'e')]
  ];
  assert.deepEqual(blockRows(rows, [2, 3], [2, 2]).map(row => row.map(side => side && side.text)),
    [['b', null], ['c', 'c']]);
  assert.deepEqual(blockRows(rows, [4, 3], [3, 3]).map(row => row.map(side => side && side.text)),
    [[null, 'd']]);
});
