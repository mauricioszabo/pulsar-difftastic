'use strict';

const fs = require('fs').promises;
const os = require('os');
const path = require('path');
const {run} = require('./command');

const reasons = {
  overlap: 'Both sides changed the same code, so the merge is yours to make.',
  unsnapped: 'An edit cuts through the middle of an expression, so merging it is not safe.',
  unparsed: 'Difftastic cannot parse this file, so there is no syntax tree to check a merge against.',
  unverified: 'The merged result did not come back containing both sides, so it is not offered.',
  identical: 'Both sides made the same change.'
};

function tokenize(text) {
  return text.match(/\s+|[()[\]{}]|[^\s()[\]{}]+/g) || [];
}

function tokenStarts(tokens) {
  const starts = [];
  let offset = 0;
  for (const token of tokens) {
    starts.push(offset);
    offset += token.length;
  }
  starts.push(offset);
  return starts;
}

// Longest common subsequence over tokens, then the gaps between matches are the edits.
function matches(left, right) {
  const lengths = Array.from({length: left.length + 1}, () => new Uint32Array(right.length + 1));
  for (let index = left.length - 1; index >= 0; index--) {
    for (let other = right.length - 1; other >= 0; other--) {
      lengths[index][other] = left[index] === right[other]
        ? lengths[index + 1][other + 1] + 1
        : Math.max(lengths[index + 1][other], lengths[index][other + 1]);
    }
  }
  const pairs = [];
  let index = 0;
  let other = 0;
  while (index < left.length && other < right.length) {
    if (left[index] === right[other]) pairs.push([index++, other++]);
    else if (lengths[index + 1][other] >= lengths[index][other + 1]) index++;
    else other++;
  }
  return pairs;
}

function editSets(base, side) {
  const pairs = matches(base, side);
  const edits = [];
  let from = 0;
  let mine = 0;
  const push = (to, until) => {
    if (to > from || until > mine) edits.push({from, to, text: side.slice(mine, until).join('')});
  };
  for (const [index, other] of pairs) {
    push(index, other);
    from = index + 1;
    mine = other + 1;
  }
  push(base.length, side.length);
  return edits;
}

function overlapping(ours, theirs) {
  return ours.some(edit => theirs.some(other =>
    Math.max(edit.from, other.from) < Math.min(edit.to, other.to) ||
    (edit.from === other.from && edit.to === other.to)));
}

const leafPattern = /^\s*\S+ \((\d+), (\d+)\) - \((\d+), (\d+)\) "/;

// --dump-ts only reads a file, and the extension is how Difftastic picks a grammar, so each
// side is written out under the conflicted path's own basename.
async function nodeBounds(text, pathname, difft, signal) {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'difftastic-merge-'));
  const name = path.posix.basename(pathname).replace(/[^.\w-]/g, '_');
  let dump;
  try {
    const file = path.join(temp, name || 'source');
    await fs.writeFile(file, text);
    dump = await run(difft, ['--dump-ts', file], {signal, env: {...process.env, DFT_UNSTABLE: 'yes'}});
  } finally {
    await fs.rm(temp, {recursive: true, force: true});
  }
  const starts = [0];
  for (const line of text.split('\n')) starts.push(starts.at(-1) + line.length + 1);
  const bounds = new Set();
  for (const line of dump.split('\n')) {
    const leaf = leafPattern.exec(line);
    if (!leaf) continue;
    bounds.add(starts[Number(leaf[1])] + Number(leaf[2]));
    bounds.add(starts[Number(leaf[3])] + Number(leaf[4]));
  }
  return bounds;
}

function snapped(edits, starts, bounds) {
  return edits.every(edit => bounds.has(starts[edit.from]) && bounds.has(starts[edit.to]));
}

function applyEdits(base, starts, edits) {
  const ordered = [...edits].sort((edit, other) => edit.from - other.from || edit.to - other.to);
  const text = base.join('');
  let merged = '';
  let cursor = 0;
  for (const edit of ordered) {
    merged += text.slice(cursor, starts[edit.from]) + edit.text;
    cursor = Math.max(cursor, starts[edit.to]);
  }
  return merged + text.slice(cursor);
}

function contains(candidate, edits) {
  return edits.every(edit => !edit.text.trim() || candidate.includes(edit.text.trim()));
}

async function proposeMerge({base, ours, theirs}, pathname, difft, signal) {
  if (ours === theirs) return {status: 'clean', text: ours, reason: reasons.identical, edits: []};
  const tokens = [tokenize(base), tokenize(ours), tokenize(theirs)];
  const starts = tokenStarts(tokens[0]);
  const edits = [editSets(tokens[0], tokens[1]), editSets(tokens[0], tokens[2])];
  if (!edits[0].length) return {status: 'clean', text: theirs, reason: '', edits: edits[1]};
  if (!edits[1].length) return {status: 'clean', text: ours, reason: '', edits: edits[0]};
  if (overlapping(edits[0], edits[1])) return {status: 'overlap', reason: reasons.overlap};

  let bounds;
  try {
    bounds = await Promise.all([
      nodeBounds(base, pathname, difft, signal),
      nodeBounds(ours, pathname, difft, signal),
      nodeBounds(theirs, pathname, difft, signal)
    ]);
  } catch {
    return {status: 'unparsed', reason: reasons.unparsed};
  }
  if (!bounds[0].size) return {status: 'unparsed', reason: reasons.unparsed};
  if (!snapped(edits[0], starts, bounds[0]) || !snapped(edits[1], starts, bounds[0])) {
    return {status: 'unsnapped', reason: reasons.unsnapped};
  }

  const text = applyEdits(tokens[0], starts, [...edits[0], ...edits[1]]);
  if (!contains(text, edits[0]) || !contains(text, edits[1])) {
    return {status: 'unverified', reason: reasons.unverified};
  }
  return {status: 'clean', text, reason: '', edits: [...edits[0], ...edits[1]]};
}

module.exports = {tokenize, editSets, nodeBounds, proposeMerge, reasons};
