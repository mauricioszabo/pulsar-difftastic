'use strict';

const path = require('path');

// Pulsar keeps `getRepositories()` aligned with the project folders, with a null for any folder
// that is not a repository. A repository's working directory is what git calls the root, which
// is not always the project folder itself.
function repositories() {
  return (atom.project.getRepositories() || []).filter(Boolean);
}

// A repository's working directory may or may not carry a trailing separator, so every
// comparison goes through the same normal form.
const normalize = directory => path.resolve(directory);

function within(root, file) {
  const relative = path.relative(normalize(root), file);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

// The open file decides which repository the command acts on. With one project folder this is
// the same answer as before; with several it is the one the file belongs to, and the first
// repository when the file belongs to none.
function repositoryForFile(file) {
  const found = repositories();
  if (!found.length) return null;
  if (!file) return found[0];
  // The innermost match wins, so a file inside a submodule belongs to the submodule.
  const containing = found
    .filter(repository => within(repository.getWorkingDirectory(), file))
    .sort((left, right) =>
      normalize(right.getWorkingDirectory()).length - normalize(left.getWorkingDirectory()).length);
  return containing[0] || null;
}

// A view knows its root as a path, so it finds its repository by working directory.
function repositoryForRoot(root) {
  return repositories().find(repository =>
    normalize(repository.getWorkingDirectory()) === normalize(root)) || repositoryForFile(root);
}

// With no file to go on, or a file that belongs to none of them, the first project repository
// is the one the command acts on.
function currentRepository() {
  const file = atom.workspace.getActiveTextEditor()?.getPath();
  return repositoryForFile(file) || repositories()[0] || null;
}

// Both halves of a status change matter: one file saved, and the sweep Pulsar runs when the
// window regains focus.
function watchRepository(repository, callback) {
  const subscriptions = [
    repository.onDidChangeStatus(callback),
    repository.onDidChangeStatuses(callback)
  ];
  return {dispose() { for (const subscription of subscriptions) subscription.dispose(); }};
}

module.exports = {repositoryForFile, repositoryForRoot, currentRepository, watchRepository, within};
