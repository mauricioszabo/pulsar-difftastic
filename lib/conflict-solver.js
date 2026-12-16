'use strict';

const {segments} = require('./diff');

const partPattern = /\s+|[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]/gu;
const wordPattern = /[\p{L}\p{N}_]/u;
const matchLimit = 4 * 1024 * 1024;
const defaults = {added: 'ours', removed: 'theirs', clash: null};
const keeps = {added: ['ours', 'both'], removed: ['theirs', 'both']};

const kindOf = piece => Object.keys(piece)[0];
const textOf = piece => Object.values(piece)[0];
const isProse = piece => piece.changed && ['comment', 'string', 'text'].includes(piece.highlight);
const isMarker = token => token.prose === 'comment' && !wordPattern.test(token.text);
const isStable = token => !token.changed;
const isGuessable = token => Boolean(token.blank || token.prose);
const guessKey = token => `${token.prose}:${token.text}`;

function foldCommentMarker(tokens) {
  let count = 0;
  while (count < tokens.length - 1 && isMarker(tokens[count]) && (count === 0 || !tokens[count].lead)) count++;
  const marker = tokens.slice(0, count).map(token => token.lead + token.text).join('');
  const [first, ...rest] = tokens.slice(count);
  return [{...first, lead: marker + first.lead}, ...rest];
}

function joinProse(pieces) {
  const joined = [];
  for (const piece of pieces) {
    const last = joined.at(-1);
    if (last && isProse(last) && last.highlight === piece.highlight) joined.splice(-1, 1, {...last, text: last.text + piece.text});
    else joined.push(piece);
  }
  return joined;
}

function lineTokens(cell, line) {
  const tokens = [];
  let lead = '';
  let offset = 0;
  const take = (text, changed, prose) => {
    const end = offset + Buffer.byteLength(text);
    if (text.trim()) {
      tokens.push({text, changed, prose, line, number: cell.number, start: offset, end, lead, tail: '', first: false});
      lead = '';
    } else {
      lead += text;
    }
    offset = end;
  };
  for (const piece of joinProse(segments(cell.text, cell.spans))) {
    const parts = piece.changed && !isProse(piece) ? [piece.text] : piece.text.match(partPattern) || [];
    parts.forEach(part => take(part, Boolean(piece.changed), isProse(piece) ? piece.highlight : ''));
  }
  if (!tokens.length) {
    return [{text: '', blank: true, changed: true, prose: '', line, number: cell.number, lead, tail: '', first: true}];
  }
  const folded = foldCommentMarker(tokens);
  folded[0].first = true;
  folded.at(-1).tail = lead;
  return folded;
}

function matches(left, right) {
  let head = 0;
  while (head < left.length && head < right.length && left[head] === right[head]) head++;
  let tail = 0;
  while (tail < left.length - head && tail < right.length - head && left.at(-1 - tail) === right.at(-1 - tail)) tail++;
  const rows = left.length - head - tail;
  const columns = right.length - head - tail;
  const pairs = Array.from({length: head}, (_, index) => [index, index]);
  if (rows * columns <= matchLimit) {
    const lengths = Array.from({length: rows + 1}, () => new Uint32Array(columns + 1));
    for (let row = rows - 1; row >= 0; row--) {
      for (let column = columns - 1; column >= 0; column--) {
        lengths[row][column] = left[head + row] === right[head + column]
          ? lengths[row + 1][column + 1] + 1
          : Math.max(lengths[row + 1][column], lengths[row][column + 1]);
      }
    }
    let row = 0;
    let column = 0;
    while (row < rows && column < columns) {
      if (left[head + row] === right[head + column]) pairs.push([head + row++, head + column++]);
      else if (lengths[row + 1][column] >= lengths[row][column + 1]) row++;
      else column++;
    }
  }
  for (let index = tail; index > 0; index--) pairs.push([left.length - index, right.length - index]);
  return pairs;
}

function pairTokens(ours, theirs) {
  const between = (tokens, from, to, wanted) => tokens.map((_, index) => index)
    .filter(index => index >= from && index < to && wanted(tokens[index]));
  const pairUp = (mine, other, name) => matches(mine.map(index => name(ours[index])), other.map(index => name(theirs[index])))
    .map(([left, right]) => [mine[left], other[right]]);
  const trusted = pairUp(
    between(ours, 0, ours.length, isStable), between(theirs, 0, theirs.length, isStable), token => token.text);
  const pairs = [];
  let mine = 0;
  let other = 0;
  for (const [left, right] of [...trusted, [ours.length, theirs.length]]) {
    pairs.push(...pairUp(between(ours, mine, left, isGuessable), between(theirs, other, right, isGuessable), guessKey));
    if (left < ours.length) pairs.push([left, right]);
    mine = left + 1;
    other = right + 1;
  }
  return pairs;
}

function runsOf(pairs) {
  const runs = [];
  for (const [left, right] of pairs) {
    const last = runs.at(-1);
    if (last && last.left + last.length === left && last.right + last.length === right) last.length++;
    else runs.push({left, right, length: 1});
  }
  return runs;
}

function runningWeight(tokens) {
  const totals = [0];
  for (const token of tokens) totals.push(totals.at(-1) + token.text.length);
  return totals;
}

function dropWeakMatches(ours, theirs, pairs) {
  const totals = [runningWeight(ours), runningWeight(theirs)];
  const guessed = run => ours.slice(run.left, run.left + run.length).every(token => token.changed);
  const weight = run => totals[0][run.left + run.length] - totals[0][run.left];
  let runs = runsOf(pairs);
  for (;;) {
    const gap = index => {
      const before = runs[index - 1];
      const after = runs[index];
      return Math.max(
        totals[0][after ? after.left : ours.length] - totals[0][before ? before.left + before.length : 0],
        totals[1][after ? after.right : theirs.length] - totals[1][before ? before.right + before.length : 0]);
    };
    const [weak] = runs
      .filter((run, index) => guessed(run) && 2 * weight(run) < Math.min(gap(index), gap(index + 1)))
      .sort((run, other) => weight(run) - weight(other));
    if (!weak) break;
    runs = runs.filter(run => run !== weak);
  }
  return runs.flatMap(run => Array.from({length: run.length}, (_, index) => [run.left + index, run.right + index]));
}

const alike = (left, right) => (isStable(left) && isStable(right)
  ? left.text === right.text
  : isGuessable(left) && isGuessable(right) && guessKey(left) === guessKey(right));

function slideOntoOneLine(torn, other, pairs, at, squeezesLines) {
  const [before, after] = [pairs[at - 1], pairs[at]];
  const sameLine = torn[before[0]].line === torn[after[0]].line;
  const [fromLine, toLine] = [other[before[1]].line, other[after[1]].line];
  if (!sameLine || fromLine === toLine || after[1] - before[1] < 2) return null;

  let end = at;
  while (end < pairs.length && torn[pairs[end][0]].line === torn[after[0]].line && other[pairs[end][1]].line === toLine) end++;
  let start = at;
  while (start > 0 && torn[pairs[start - 1][0]].line === torn[before[0]].line && other[pairs[start - 1][1]].line === fromLine) start--;
  const [earlier, later] = [pairs.slice(start, at), pairs.slice(at, end)];

  const back = [];
  let spot = before[1] + 1;
  for (const [mine] of later) {
    let found = spot;
    while (found < after[1] && other[found].line === fromLine && !alike(torn[mine], other[found])) found++;
    if (found >= after[1] || other[found].line !== fromLine) continue;
    back.push([mine, found]);
    spot = found + 1;
  }
  const forward = [];
  spot = after[1] - 1;
  for (const [mine] of [...earlier].reverse()) {
    let found = spot;
    while (found > before[1] && other[found].line === toLine && !alike(torn[mine], other[found])) found--;
    if (found <= before[1] || other[found].line !== toLine) continue;
    forward.unshift([mine, found]);
    spot = found - 1;
  }
  const withLater = moved => [...pairs.slice(0, at), ...moved, ...pairs.slice(end)];
  const withEarlier = moved => [...pairs.slice(0, start), ...moved, ...pairs.slice(at)];
  if (back.length === later.length) return withLater(back);
  if (forward.length === earlier.length) return withEarlier(forward);

  const weight = list => list.reduce((total, [mine]) => total + torn[mine].text.length, 0);
  const lighter = weight(earlier) < weight(later) ? earlier : later;
  const guessed = lighter.every(([mine]) => torn[mine].changed);
  const bothChanged = after[0] - before[0] > 1;
  const words = lighter.filter(([mine]) => wordPattern.test(torn[mine].text)).length;
  if (words > 1 || !(guessed || (squeezesLines && bothChanged))) return null;
  return lighter === later ? withLater(back) : withEarlier(forward);
}

function mendTornLines(ours, theirs, pairs) {
  const flip = list => list.map(([left, right]) => [right, left]);
  let mended = pairs;
  for (let round = 0; round < pairs.length; round++) {
    let next = null;
    for (let at = 1; at < mended.length && !next; at++) {
      next = slideOntoOneLine(ours, theirs, mended, at, true);
      if (!next) {
        const flipped = slideOntoOneLine(theirs, ours, flip(mended), at, false);
        next = flipped && flip(flipped);
      }
    }
    if (!next) break;
    mended = next;
  }
  return mended;
}

function lineKey(token) {
  if (isStable(token)) return `stable:${token.text}`;
  return isGuessable(token) ? `guess:${guessKey(token)}` : Symbol('unmatched');
}

function closerLine(near, far, pairs, start) {
  const line = near[pairs[start][0]].line;
  let end = start;
  while (end < pairs.length && near[pairs[end][0]].line === line) end++;
  const group = pairs.slice(start, end);
  if (group.some(([, other]) => far[other].line !== far[group[0][1]].line)) return null;

  const weight = list => list.reduce((total, [mine]) => total + near[mine].text.length, 0);
  const from = start ? pairs[start - 1][1] + 1 : 0;
  const to = end < pairs.length ? pairs[end][1] : far.length;
  const mine = near.map((_, index) => index).filter(index => near[index].line === line);
  const whole = part => part[0].first && (part.at(-1).index + 1 === far.length || far[part.at(-1).index + 1].first);
  const candidates = byLine(far.slice(from, to))
    .filter(part => whole(part) && part[0].line !== far[group[0][1]].line)
    .map(part => matches(mine.map(index => lineKey(near[index])), part.map(lineKey))
      .map(([left, right]) => [mine[left], part[right].index]));
  const best = candidates.reduce((chosen, candidate) => (weight(candidate) > weight(chosen) ? candidate : chosen), group);
  return best === group ? null : [...pairs.slice(0, start), ...best, ...pairs.slice(end)];
}

function preferCloserLines(ours, theirs, pairs) {
  const flip = list => list.map(([left, right]) => [right, left]);
  const lineStarts = (tokens, list) => list.map((_, index) => index)
    .filter(index => index === 0 || tokens[list[index - 1][0]].line !== tokens[list[index][0]].line);
  let chosen = pairs;
  for (let round = 0; round < pairs.length; round++) {
    let next = null;
    for (const start of lineStarts(ours, chosen)) next ||= closerLine(ours, theirs, chosen, start);
    if (!next) {
      const flipped = flip(chosen).sort((left, right) => left[0] - right[0]);
      for (const start of lineStarts(theirs, flipped)) next ||= closerLine(theirs, ours, flipped, start);
      next &&= flip(next);
    }
    if (!next) break;
    chosen = next;
  }
  return chosen;
}

function byLine(tokens) {
  const parts = [];
  for (const token of tokens) {
    if (parts.length && parts.at(-1)[0].line === token.line) parts.at(-1).push(token);
    else parts.push([token]);
  }
  return parts;
}

function build(rows) {
  const tokensOf = side => rows.map(row => row[side]).filter(Boolean)
    .flatMap((cell, line) => lineTokens(cell, line))
    .map((token, index) => ({...token, index}));
  const theirs = tokensOf(0);
  const ours = tokensOf(1);
  const pairs = preferCloserLines(ours, theirs,
    mendTornLines(ours, theirs, dropWeakMatches(ours, theirs, pairTokens(ours, theirs))));

  const home = new Map();
  for (const [mine, other] of pairs) {
    if (!home.has(theirs[other].line)) home.set(theirs[other].line, ours[mine].line);
  }
  const kinds = ours.map(() => 'added');
  for (const [mine, other] of pairs) {
    kinds[mine] = home.get(theirs[other].line) === ours[mine].line ? 'same' : 'moved';
  }
  const sharedLines = new Set(pairs.map(([mine]) => ours[mine].line));
  const lineSizes = new Map();
  for (const token of theirs) lineSizes.set(token.line, (lineSizes.get(token.line) || 0) + 1);

  const lines = [];
  let opened = false;
  const put = (kind, text, tokens) => {
    const last = lines.at(-1).at(-1);
    if (last && last.kind === kind) {
      last.text += text;
      last.tokens.push(...tokens);
    } else {
      lines.at(-1).push({kind, text, tokens: [...tokens]});
    }
  };
  const putOurs = index => {
    const token = ours[index];
    if (token.first && !opened) {
      lines.push([]);
      if (kinds[index] === 'added' && token.lead && sharedLines.has(token.line)) {
        put('layout', token.lead, []);
        opened = true;
      }
    }
    put(kinds[index], (opened ? '' : token.lead) + token.text + token.tail, [token]);
    opened = false;
  };
  const putInline = (part, lead) => part.forEach((token, position) =>
    put('removed', (position ? token.lead : lead) + token.text, [token]));
  const spaceBeforePartner = run => {
    const last = lines.at(-1).at(-1);
    const partner = theirs[run.at(-1).index + 1];
    if (last.kind === 'removed') last.text += partner.first ? ' ' : partner.lead;
  };
  const putGap = (run, from, to) => {
    const parts = byLine(run);
    const partner = ours[to];
    let mine = from;
    const startsInside = parts.length > 0 && !parts[0][0].first;
    if (startsInside) putInline(parts[0], parts.shift()[0].lead);
    while (mine < to && !ours[mine].first) putOurs(mine++);
    if (mine === to && partner && !partner.first) {
      const endsInside = parts.length > 0 && parts.at(-1).length < lineSizes.get(parts.at(-1)[0].line);
      if (startsInside || endsInside) parts.forEach(part => putInline(part, `\n${part[0].lead}`));
      else parts.filter(part => !part[0].blank).forEach(part => putInline(part, ' '));
      if (run.length && !partner.lead) spaceBeforePartner(run);
      return;
    }
    const head = parts.length && parts.at(-1).length < lineSizes.get(parts.at(-1)[0].line) ? parts.pop() : null;
    for (const part of parts) {
      lines.push([{kind: 'removed', text: part.map(token => token.lead + token.text + token.tail).join(''), tokens: part}]);
    }
    const partnerLine = partner && !partner.first
      ? ours.findLastIndex((token, index) => index < to && token.first)
      : to;
    while (mine < partnerLine) putOurs(mine++);
    if (head) {
      lines.push([]);
      if (ours[mine].lead) put('layout', ours[mine].lead, []);
      opened = true;
      putInline(head, '');
      if (mine === to) spaceBeforePartner(run);
    }
    while (mine < to) putOurs(mine++);
  };

  let mine = 0;
  let other = 0;
  for (const [left, right] of [...pairs, [ours.length, theirs.length]]) {
    putGap(theirs.slice(other, right), mine, left);
    if (left < ours.length) putOurs(left);
    mine = left + 1;
    other = right + 1;
  }
  return {lines, ours, theirs};
}

const shape = lines => lines.map(line => line.map(piece => ({[piece.kind]: piece.text})));

function difference(rows) {
  return shape(build(rows).lines);
}

function sides(rows) {
  const {lines, ours, theirs} = build(rows);
  const owners = new Map();
  lines.forEach((line, row) => line.forEach((piece, column) => {
    if (piece.kind === 'added' || piece.kind === 'removed') piece.tokens.forEach(token => owners.set(token, [row, column]));
  }));
  const sameOwner = (left, right) => (left && right ? left[0] === right[0] && left[1] === right[1] : left === right);
  const side = tokens => byLine(tokens).map(part => {
    const pieces = [];
    const put = (text, piece) => {
      const last = pieces.at(-1);
      if (last && sameOwner(last.piece, piece)) last.text += text;
      else pieces.push(piece ? {text, piece} : {text});
    };
    for (const token of part) {
      const piece = owners.get(token);
      if (token.first && token.lead) put(token.lead, undefined);
      put((token.first ? '' : token.lead) + token.text + token.tail, piece);
    }
    return pieces;
  });
  return {theirs: side(theirs), ours: side(ours)};
}

function origins(missingInTheirs, missingInOurs) {
  const marks = parts => {
    let at = 0;
    return parts.map(part => ({from: at, to: at += part.text.length, missing: Boolean(part.piece)}));
  };
  const [theirs, ours] = [marks(missingInTheirs), marks(missingInOurs)];
  const text = missingInTheirs.map(part => part.text).join('');
  const cuts = [...new Set([...theirs, ...ours].flatMap(mark => [mark.from, mark.to]))].sort((left, right) => left - right);
  const missing = (list, from, to) => list.some(mark =>
    mark.missing && (from === to ? mark.from === from && mark.to === to : mark.from < to && mark.to > from));
  const name = (from, to) => {
    const [noTheirs, noOurs] = [missing(theirs, from, to), missing(ours, from, to)];
    if (noTheirs && noOurs) return 'new';
    if (noTheirs) return 'ours';
    return noOurs ? 'theirs' : 'both';
  };
  const spans = cuts.length > 1 ? cuts.slice(1).map((to, index) => [cuts[index], to]) : [[0, 0]];
  const pieces = [];
  for (const [from, to] of spans) {
    const last = pieces.at(-1);
    const origin = name(from, to);
    if (last && kindOf(last) === origin) last[origin] += text.slice(from, to);
    else pieces.push({[origin]: text.slice(from, to)});
  }
  return pieces;
}

function resolution(fromTheirs, fromOurs) {
  const [theirs, ours] = [sides(fromTheirs), sides(fromOurs)];
  const left = lines => lines.map(line => line.map(part => ({[part.piece ? 'dropped' : 'kept']: part.text})));
  return {
    lines: theirs.ours.map((line, index) => origins(line, ours.ours[index])),
    theirs: left(theirs.theirs),
    ours: left(ours.theirs)
  };
}

function changes(lines, picks = {}) {
  const list = [];
  let current = null;
  lines.forEach((line, row) => {
    const settledHere = current && ['added', 'removed'].every(kind =>
      current.pieces.some(([at, column]) => at === row - 1 && kindOf(lines[at][column]) === kind));
    if (settledHere) current = null;
    line.forEach((piece, column) => {
      const kind = kindOf(piece);
      if (kind === 'layout') return;
      if (kind !== 'added' && kind !== 'removed') {
        current = null;
        return;
      }
      if (!current) {
        current = {kind, pieces: []};
        list.push(current);
      }
      if (current.kind !== kind) current.kind = 'clash';
      current.pieces.push([row, column]);
    });
  });
  return list.map((change, index) => ({...change, pick: picks[index] ?? defaults[change.kind]}));
}

function glue(left, right) {
  const acrossSides = (kindOf(left) === 'removed') !== (kindOf(right) === 'removed');
  const [before, after] = [textOf(left), kindOf(left) === 'layout' ? textOf(right).trimStart() : textOf(right)];
  const words = wordPattern.test(before.at(-1) || '') && wordPattern.test(after[0] || '');
  return {[kindOf(right)]: acrossSides && words ? `${before} ${after}` : before + after};
}

function suggestion(lines, picks = {}) {
  const list = changes(lines, picks);
  const dropped = new Set();
  for (const change of list) {
    for (const [row, column] of change.pieces) {
      const piece = lines[row][column];
      if (!keeps[kindOf(piece)].includes(change.pick ?? 'ours')) dropped.add(piece);
    }
  }
  const text = lines
    .map(line => line.filter(piece => !dropped.has(piece)))
    .filter(line => line.some(piece => kindOf(piece) !== 'layout'))
    .map(line => textOf(line.reduce(glue)))
    .join('\n');
  return {text, open: list.filter(change => change.pick === null).length};
}

function toggle(pick, side) {
  if (!pick) return side;
  const kept = {ours: keeps.added.includes(pick), theirs: keeps.removed.includes(pick)};
  kept[side] = !kept[side];
  if (kept.ours && kept.theirs) return 'both';
  if (kept.ours) return 'ours';
  return kept.theirs ? 'theirs' : 'neither';
}

function novelty(rows) {
  const lines = new Map();
  for (const [base, cell] of rows) {
    if (cell) lines.set(cell.number, {spans: cell.spans, unpaired: !base});
  }
  return token => {
    const line = lines.get(token.number);
    return token.blank ? line.unpaired : line.spans.some(span => span.start < token.end && span.end > token.start);
  };
}

function basePicks(rows, oursFromBase, theirsFromBase) {
  const {lines} = build(rows);
  const fresh = {added: novelty(oursFromBase), removed: novelty(theirsFromBase)};
  const picks = {};
  changes(shape(lines)).forEach((change, index) => {
    const tokens = kind => change.pieces
      .map(([row, column]) => lines[row][column])
      .filter(piece => piece.kind === kind)
      .flatMap(piece => piece.tokens);
    const [ours, theirs] = [tokens('added'), tokens('removed')];
    const [oursNew, theirsNew] = [ours.filter(fresh.added).length, theirs.filter(fresh.removed).length];
    if (!oursNew && !theirsNew) picks[index] = 'neither';
    else if (!theirsNew && oursNew === ours.length) picks[index] = 'ours';
    else if (!oursNew && theirsNew === theirs.length) picks[index] = 'theirs';
  });
  return picks;
}

function blockRows(rows, theirs, ours) {
  const within = (cell, [from, to]) => (cell && cell.number >= from && cell.number <= to ? cell : null);
  return rows
    .map(([left, right]) => [within(left, theirs), within(right, ours)])
    .filter(row => row[0] || row[1]);
}

module.exports = {difference, sides, resolution, changes, suggestion, toggle, basePicks, blockRows};
