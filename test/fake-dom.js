'use strict';

const Module = require('node:module');

class FakeElement {
  constructor(tag) {
    this.tagName = tag;
    this.children = [];
    this.listeners = {};
    this.attributes = {};
    this.dataset = {};
    this.parentNode = null;
    this.text = '';
    this.scrollTop = 0;
    this.scrollLeft = 0;
    this.classes = new Set();
    this.classList = {
      add: (...names) => names.forEach(name => this.classes.add(name)),
      remove: name => this.classes.delete(name),
      contains: name => this.classes.has(name),
      toggle: (name, force) => (force ? this.classes.add(name) : this.classes.delete(name))
    };
    this.style = {setProperty() {}};
  }
  set textContent(value) { this.text = String(value); }
  get textContent() { return this.text; }
  set className(value) { for (const name of value.split(/\s+/).filter(Boolean)) this.classes.add(name); }
  get className() { return [...this.classes].join(' '); }
  append(...children) {
    for (const child of children) {
      child.parentNode?.children && child.parentNode !== this && child.remove();
      child.parentNode = this;
      this.children.push(child);
    }
  }
  prepend(...children) { for (const child of children.reverse()) { child.parentNode = this; this.children.unshift(child); } }
  replaceChildren(...children) { this.children = []; this.append(...children); }
  remove() {
    if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(child => child !== this);
    this.parentNode = null;
  }
  addEventListener(type, callback) { (this.listeners[type] ||= []).push(callback); }
  setAttribute(name, value) { this.attributes[name] = value; }
  closest(selector) {
    const name = selector.slice(1);
    for (let node = this; node; node = node.parentNode) if (node.classList?.contains(name)) return node;
    return null;
  }
  querySelector(selector) {
    const name = selector.slice(1);
    const visit = node => (node.classList?.contains(name) ? node : (node.children || []).map(visit).find(Boolean));
    return (this.children || []).map(visit).find(Boolean) || null;
  }
  getBoundingClientRect() { return {top: 0, bottom: 0}; }
  fire(type, event = {}) { for (const callback of this.listeners[type] || []) callback({target: this, ...event}); }
}

function setup(...modules) {
  const registry = new Map();
  const listeners = {};
  global.HTMLElement = FakeElement;
  global.customElements = {get: name => registry.get(name), define: (name, kind) => registry.set(name, kind)};
  global.document = {
    createElement: name => {
      const Kind = registry.get(name);
      const node = Kind ? new Kind() : new FakeElement(name);
      node.tagName = name;
      return node;
    },
    createTextNode: text => ({textContent: text}),
    addEventListener: (type, callback) => (listeners[type] ||= new Set()).add(callback),
    removeEventListener: (type, callback) => listeners[type]?.delete(callback),
    fire: (type, event = {}) => [...(listeners[type] || [])].forEach(callback => callback(event))
  };
  global.atom = {config: {
    get: key => (key === 'difftastic.scrollBehavior' ? 'soft-wrap' : 'difft'),
    set() {},
    onDidChange: () => ({dispose() {}})
  }};
  const compared = [];
  const watched = [];
  const watchPath = (folder, options, callback) => {
    const watch = {folder, callback, disposed: false};
    watched.push(watch);
    return Promise.resolve({dispose: () => { watch.disposed = true; }});
  };
  const realDiff = require('../lib/diff');
  const original = Module._load;
  Module._load = function(request, parent, isMain) {
    if (request === './diff' && parent?.filename.endsWith('diff-view.js')) {
      return {...realDiff, diffTexts: async (file, left, right) => {
        compared.push(file);
        const split = text => (text ? text.replace(/\n$/, '').split('\n') : []);
        const [before, after] = [split(left.text), split(right.text)];
        const rows = Array.from({length: Math.max(before.length, after.length)}, (_, index) => {
          const changed = before[index] !== after[index];
          return [
            before[index] === undefined ? null : {number: index + 1, text: before[index], changed},
            after[index] === undefined ? null : {number: index + 1, text: after[index], changed}
          ];
        });
        return {language: 'Text', groups: rows.length ? [{rows}] : [], note: ''};
      }};
    }
    if (request === 'atom') return {Emitter: class { on() { return {dispose() {}}; } emit() {} dispose() {} }, watchPath};
    if (request === 'electron') return {shell: {openExternal: async () => {}}};
    return original.call(this, request, parent, isMain);
  };
  for (const name of ['../lib/diff-view', ...modules]) delete require.cache[require.resolve(name)];
  const loaded = ['../lib/diff-view', ...modules].map(name => require(name));
  Module._load = original;
  return {service: loaded[0], loaded: loaded.slice(1), compared, watched, document: global.document};
}

const settle = async () => {
  for (let round = 0; round < 5; round++) await new Promise(resolve => setImmediate(resolve));
};

function all(node, predicate, found = []) {
  if (predicate(node)) found.push(node);
  for (const child of node.children || []) all(child, predicate, found);
  return found;
}

const withClass = (node, name) => all(node, child => child.classList?.contains(name));
const text = node => (node.children?.length ? node.children.map(text).join('') : node.textContent || '');
const lineOf = (root, side, number) => withClass(root, side === 'old' ? 'dpr-left' : 'dpr-right')
  .find(line => line.classList.contains('dpr-line') && withClass(line, 'dpr-line-number').some(cell => cell.textContent === String(number)));

const numbered = (count, change = () => false) =>
  Array.from({length: count}, (_, index) => (change(index + 1) ? `changed ${index + 1}` : `line ${index + 1}`)).join('\n') + '\n';

async function until(check, label) {
  for (let round = 0; round < 300; round++) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

module.exports = {FakeElement, setup, settle, all, withClass, text, lineOf, numbered, until};
