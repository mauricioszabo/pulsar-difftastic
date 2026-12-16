'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');

const repository = directory => ({
  getWorkingDirectory: () => directory,
  onDidChangeStatus(callback) { this.status = callback; return {dispose: () => { this.status = null; }}; },
  onDidChangeStatuses(callback) { this.statuses = callback; return {dispose: () => { this.statuses = null; }}; }
});

test('matches the open file to one of several project repositories', () => {
  const modulePath = require.resolve('../lib/workspace-repo');
  const previous = require.cache[modulePath];
  const original = global.atom;
  let repositories = [];
  let editor = null;
  global.atom = {
    project: {getRepositories: () => repositories},
    workspace: {getActiveTextEditor: () => editor}
  };
  try {
    delete require.cache[modulePath];
    const {repositoryForFile, repositoryForRoot, currentRepository, watchRepository} =
      require('../lib/workspace-repo');
    const where = found => found && found.getWorkingDirectory();

    const first = repository('/work/one');
    const second = repository('/work/two');
    repositories = [first, second];

    // The file decides, not the order the folders were opened in.
    assert.equal(where(repositoryForFile('/work/two/app/model.rb')), '/work/two');
    assert.equal(where(repositoryForFile('/work/one/lib/thing.rb')), '/work/one');

    // A file belonging to none of them matches nothing, so the caller can look it up itself.
    assert.equal(repositoryForFile('/elsewhere/file.rb'), null);

    // The innermost repository wins, so a submodule is not mistaken for its parent.
    const nested = repository('/work/one/vendor/plugin');
    repositories = [first, nested];
    assert.equal(where(repositoryForFile('/work/one/vendor/plugin/a.rb')), '/work/one/vendor/plugin');
    assert.equal(where(repositoryForFile('/work/one/lib/a.rb')), '/work/one');

    // Folders that are not repositories come through as nulls and are skipped.
    repositories = [null, second];
    assert.equal(where(repositoryForFile('/work/two/x.rb')), '/work/two');

    // With no editor, or a file outside every repository, the first one is used.
    repositories = [first, second];
    editor = null;
    assert.equal(where(currentRepository()), '/work/one');
    editor = {getPath: () => '/elsewhere/file.rb'};
    assert.equal(where(currentRepository()), '/work/one');
    editor = {getPath: () => '/work/two/app/model.rb'};
    assert.equal(where(currentRepository()), '/work/two');

    // A trailing separator must not stop a root from matching its repository.
    repositories = [repository('/work/one/')];
    assert.equal(where(repositoryForRoot('/work/one')), '/work/one/');

    // Watching covers both the single-path event and the sweep on window focus, and stops on dispose.
    const watched = repository('/work/one');
    let fired = 0;
    const subscription = watchRepository(watched, () => fired++);
    watched.status();
    watched.statuses();
    assert.equal(fired, 2);
    subscription.dispose();
    assert.equal(watched.status, null);
    assert.equal(watched.statuses, null);
  } finally {
    global.atom = original;
    if (previous) require.cache[modulePath] = previous;
    else delete require.cache[modulePath];
  }
});
