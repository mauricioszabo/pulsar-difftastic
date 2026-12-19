'use strict';

const {CompositeDisposable} = require('atom');
const SelectListView = require('atom-select-list');
const ReviewView = require('./review');
const {ConflictView} = require('./conflicts');
const {WorktreeView} = require('./uncommitted');
const {gitRoot, pullRequestsForEditor, currentRepository, repositoryForFile} = require('./git');
const {diffUiFor, diffElementFor} = require('./diff-view');

const {providers} = ReviewView;

class PrPicker {
  constructor(prs, branch, provider, onSelect) {
    this.onClose = null;
    this.list = new SelectListView({
      items: prs,
      filterKeyForItem: pr => `${provider.symbol}${pr.number} ${pr.title} ${pr.url} ${pr.state}`,
      elementForItem: pr => {
        const item = document.createElement('li');
        item.className = 'two-lines';
        const title = document.createElement('div');
        title.className = 'primary-line';
        title.textContent = `${provider.symbol}${pr.number} ${pr.title}`;
        const detail = document.createElement('div');
        detail.className = 'secondary-line';
        detail.textContent = `${pr.state}${pr.isDraft ? ' · Draft' : ''} · ${pr.url}`;
        item.append(title, detail);
        return item;
      },
      didConfirmSelection: pr => {
        this.destroy();
        onSelect(pr);
      },
      didCancelSelection: () => this.destroy(),
      emptyMessage: `No matching ${provider.item}s on ${branch}`
    });
    this.panel = atom.workspace.addModalPanel({item: this.list.element});
    this.list.focus();
  }

  destroy() {
    if (!this.panel) return;
    const panel = this.panel;
    this.panel = null;
    panel.destroy();
    this.list.destroy();
    this.onClose?.();
  }
}

module.exports = {
  activate() {
    this.subscriptions = new CompositeDisposable(
      atom.workspace.addOpener(uri => {
        if (!uri.startsWith(`${ReviewView.uri}/`)) return;
        const provider = Object.keys(providers).find(name => uri.startsWith(`${ReviewView.uri}/${name}/`));
        return new ReviewView({uri, provider});
      }),
      atom.workspace.addOpener(uri => {
        if (uri.startsWith(`${ConflictView.uri}/`)) return new ConflictView({uri});
      }),
      atom.workspace.addOpener(uri => {
        if (uri.startsWith(`${WorktreeView.uri}/`)) return new WorktreeView({uri});
      }),
      atom.commands.add('atom-workspace', {
        'difftastic:open-pull-request': () => this.openReview('github'),
        'difftastic:open-current-branch-pull-request': () => this.openCurrentBranch('github'),
        'difftastic:open-merge-request': () => this.openReview('gitlab'),
        'difftastic:open-current-branch-merge-request': () => this.openCurrentBranch('gitlab'),
        'difftastic:resolve-conflicts': () => this.resolveConflicts(),
        'difftastic:show-uncommitted': () => this.showUncommitted()
      })
    );
  },

  async openReview(provider, url) {
    try {
      const review = await atom.workspace.open(ReviewView.newURI(provider));
      if (url) review.open(url);
      else review.focusAddress();
    } catch (error) {
      atom.notifications.addError(error.message);
    }
  },

  // The open file picks the repository when several project folders are open. Falling back to
  // gitRoot covers a file that Pulsar has no repository for, such as one opened on its own.
  async currentRoot() {
    const file = atom.workspace.getActiveTextEditor()?.getPath();
    const matched = file && repositoryForFile(file);
    if (matched) return matched.getWorkingDirectory();
    if (file) return gitRoot(file);
    const fallback = currentRepository();
    if (!fallback) throw new Error('Open a file in a Git repository first.');
    return fallback.getWorkingDirectory();
  },

  async openLocal(View) {
    try {
      const root = await this.currentRoot();
      const view = await atom.workspace.open(View.newURI());
      view.root = root;
      await view.load();
    } catch (error) {
      atom.notifications.addError(error.message);
    }
  },

  resolveConflicts() {
    return this.openLocal(ConflictView);
  },

  showUncommitted() {
    return this.openLocal(WorktreeView);
  },

  async openCurrentBranch(name) {
    try {
      this.picker?.destroy();
      this.picker = null;
      const provider = providers[name];
      const editor = atom.workspace.getActiveTextEditor();
      const binary = atom.config.get(provider.setting);
      const {branch, prs} = await pullRequestsForEditor(editor, (root, branch) => provider.listForBranch(root, branch, binary));
      if (!prs.length) {
        atom.notifications.addInfo(`No ${provider.item}s found for branch ${branch}.`);
      } else if (prs.length === 1) {
        await this.openReview(name, prs[0].url);
      } else {
        const picker = new PrPicker(prs, branch, provider, pr => this.openReview(name, pr.url));
        picker.onClose = () => { if (this.picker === picker) this.picker = null; };
        this.picker = picker;
      }
    } catch (error) {
      atom.notifications.addError(error.message);
    }
  },

  deactivate() {
    this.picker?.destroy();
    this.picker = null;
    this.subscriptions?.dispose();
    for (const item of atom.workspace.getPaneItems()) {
      if (item instanceof ReviewView || item instanceof ConflictView || item instanceof WorktreeView) {
        atom.workspace.paneForItem(item)?.destroyItem(item);
      }
    }
  },

  provideDifferenceInterface() {
    return {diffUiFor, diffElementFor};
  },

  deserializeReview(state) {
    return new ReviewView(state);
  },

  deserializeConflicts(state) {
    return new ConflictView(state);
  },

  deserializeUncommitted(state) {
    return new WorktreeView(state);
  }
};
