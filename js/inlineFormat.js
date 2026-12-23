/**
 * XSS-safe inline formatting: `**굵게**`, `*기울임*`, `==형광펜==`, `` `코드` `` and `[[링크]]`.
 * Block text stays plain markdown; output is built from DOM nodes only (never innerHTML).
 */

import { WIKI_LINK_SOURCE } from './wikiLink.js';

const MAX_DEPTH = 4;
const WRAPPERS = [
  ['**', 'bold'],
  ['==', 'hl'],
  ['*', 'italic'],
];
const TAGS = { bold: ['strong'], hl: ['mark', 'inline-hl'], italic: ['em'] };

function findClose(line, marker, open, to) {
  const start = open + marker.length;
  if (start >= to || /\s/.test(line[start])) return -1;
  for (let j = line.indexOf(marker, start + 1); j >= 0; j = line.indexOf(marker, j + 1)) {
    if (j + marker.length > to) break;
    // A star that is half of a '**' pair (inside this range) cannot close italic.
    if (marker === '*' && ((j + 1 < to && line[j + 1] === '*') || line[j - 1] === '*')) continue;
    if (marker === '**') while (j + 2 < to && line[j + 2] === '*') j++;
    if (!/\s/.test(line[j - 1])) return j;
  }
  return -1;
}

function parseRange(line, base, from, to, depth) {
  const tokens = [];
  const dead = new Set(); // markers with no closer in the rest of this range
  const linkRe = new RegExp(WIKI_LINK_SOURCE, 'y');
  let textStart = from;
  let i = from;
  const flush = (end) => {
    if (end > textStart) {
      tokens.push({ type: 'text', value: line.slice(textStart, end), start: base + textStart });
    }
  };
  const push = (token, end) => {
    flush(i);
    tokens.push(token);
    i = textStart = end;
  };

  while (i < to) {
    const ch = line[i];
    if (ch === '`' && !dead.has('`')) {
      const j = line.indexOf('`', i + 1);
      if (j < 0 || j >= to) dead.add('`');
      else if (j > i + 1) {
        push({ type: 'code', value: line.slice(i + 1, j), start: base + i + 1 }, j + 1);
        continue;
      }
    } else if (ch === '[') {
      linkRe.lastIndex = i;
      const m = linkRe.exec(line);
      if (m && i + m[0].length <= to && m[1].trim()) {
        push({ type: 'link', title: m[1].trim(), value: m[1], start: base + i + 2 }, i + m[0].length);
        continue;
      }
    } else if ((ch === '*' || ch === '=') && depth < MAX_DEPTH) {
      const wrapper = WRAPPERS.find(([marker]) => line.startsWith(marker, i));
      if (wrapper && !dead.has(wrapper[0])) {
        const [marker, type] = wrapper;
        const j = findClose(line, marker, i, to);
        if (j >= 0) {
          const children = parseRange(line, base, i + marker.length, j, depth + 1);
          push({ type, children, start: base + i + marker.length }, j + marker.length);
          continue;
        }
        if (!/\s/.test(line[i + marker.length] ?? ' ')) dead.add(marker);
        i += marker.length;
        continue;
      }
    }
    i += 1;
  }
  flush(to);
  return tokens;
}

/** Token tree for `text`; formatting never spans lines. */
export function parseInline(text) {
  const tokens = [];
  let base = 0;
  String(text ?? '')
    .split('\n')
    .forEach((line, index) => {
      if (index > 0) tokens.push({ type: 'text', value: '\n', start: base - 1 });
      tokens.push(...parseRange(line, base, 0, line.length, 0));
      base += line.length + 1;
    });
  return tokens;
}

export function hasInlineFormat(text) {
  const source = String(text ?? '');
  if (!/[*`]|==|\[\[/.test(source)) return false;
  return parseInline(source).some((t) => t.type !== 'text');
}

/** Source offset of each rendered text node, for click-to-caret. */
const sourceOffsets = new WeakMap();

function buildNodes(tokens, onLink) {
  return tokens.map((token) => {
    const textNode = () => {
      const node = document.createTextNode(token.value);
      sourceOffsets.set(node, token.start);
      return node;
    };
    if (token.type === 'text') return textNode();
    if (token.type === 'code') {
      const el = document.createElement('code');
      el.className = 'inline-code';
      el.appendChild(textNode());
      return el;
    }
    if (token.type === 'link') {
      const el = document.createElement('button');
      el.type = 'button';
      el.className = 'wiki-link';
      el.appendChild(textNode());
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        onLink?.(token.title);
      });
      return el;
    }
    const [tag, className] = TAGS[token.type];
    const el = document.createElement(tag);
    if (className) el.className = className;
    el.append(...buildNodes(token.children, onLink));
    return el;
  });
}

export function renderInline(el, text, { onLink } = {}) {
  el.replaceChildren(...buildNodes(parseInline(text), onLink));
}

/** Source offset under a pointer event inside a rendered element, or null. */
export function sourceOffsetAtPoint(x, y) {
  const pos = document.caretPositionFromPoint?.(x, y);
  const range = pos ? null : document.caretRangeFromPoint?.(x, y);
  const node = pos?.offsetNode ?? range?.startContainer;
  if (!node || !sourceOffsets.has(node)) return null;
  return sourceOffsets.get(node) + (pos?.offset ?? range.startOffset);
}

/** Wraps (or unwraps) the selection in `marker`: `{ value, start, end }`. */
export function toggleWrap(value, start, end, marker) {
  while (start < end && /\s/.test(value[start])) start++;
  while (end > start && /\s/.test(value[end - 1])) end--;
  const len = marker.length;
  // A lone '*' next to '**' belongs to bold, so italic needs an odd run of stars.
  const run = (from, step) => {
    let n = 0;
    while (value[from + n * step] === '*') n++;
    return n;
  };
  const wrappedOutside =
    marker === '*'
      ? Math.min(run(start - 1, -1), run(end, 1)) % 2 === 1
      : value.slice(start - len, start) === marker && value.slice(end, end + len) === marker;
  if (wrappedOutside) {
    return {
      value: value.slice(0, start - len) + value.slice(start, end) + value.slice(end + len),
      start: start - len,
      end: end - len,
    };
  }
  const selected = value.slice(start, end);
  const stars = /^\**/.exec(selected)[0].length;
  const wrappedInside =
    selected.length >= len * 2 &&
    selected.startsWith(marker) &&
    selected.endsWith(marker) &&
    (marker !== '*' || stars % 2 === 1);
  if (wrappedInside) {
    return {
      value: value.slice(0, start) + selected.slice(len, -len) + value.slice(end),
      start,
      end: end - len * 2,
    };
  }
  return {
    value: value.slice(0, start) + marker + selected + marker + value.slice(end),
    start: start + len,
    end: end + len,
  };
}
