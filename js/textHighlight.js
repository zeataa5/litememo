/**
 * XSS-safe text matching / highlighting helpers.
 * Nothing here parses HTML: output is built from text nodes and <mark> elements only.
 */

/** Case-insensitive [start, end) ranges of `query` inside `text` (original offsets). */
export function findMatchRanges(text, query) {
  const source = String(text ?? '');
  const needle = String(query ?? '');
  if (!source || !needle) return [];
  const re = new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu');
  return Array.from(source.matchAll(re), (m) => [m.index, m.index + m[0].length]);
}

/** Splits `text` into ordered `{ text, match }` segments. */
export function splitHighlightSegments(text, query) {
  const source = String(text ?? '');
  const segments = [];
  let last = 0;
  for (const [start, end] of findMatchRanges(source, query)) {
    if (start > last) segments.push({ text: source.slice(last, start), match: false });
    segments.push({ text: source.slice(start, end), match: true });
    last = end;
  }
  if (last < source.length) segments.push({ text: source.slice(last), match: false });
  return segments;
}

/** Replaces the element's content with `text`, wrapping matches in <mark class="search-highlight">. */
export function setHighlightedText(el, text, query) {
  const nodes = splitHighlightSegments(text, query).map((seg) => {
    if (!seg.match) return document.createTextNode(seg.text);
    const mark = document.createElement('mark');
    mark.className = 'search-highlight';
    mark.textContent = seg.text;
    return mark;
  });
  el.replaceChildren(...nodes);
}

/**
 * The search terms to highlight for a list query. `#태그` also matches the tag name itself
 * (tags are stored without '#').
 */
export function tagQueryOf(query) {
  const q = String(query ?? '').trim();
  return q.startsWith('#') ? q.replace(/^#+/, '') : q;
}

/** Preview snippet around the first block match, or null when no block matches. */
export function buildSearchSnippet(note, query, lead = 18, max = 120) {
  const q = String(query ?? '').trim();
  if (!q) return null;
  for (const block of note?.blocks || []) {
    for (const value of [block.text, block.detail, block.caption]) {
      if (typeof value !== 'string') continue;
      const flat = value.replace(/\s+/g, ' ').trim();
      const [range] = findMatchRanges(flat, q);
      if (!range) continue;
      const start = Math.max(0, range[0] - lead);
      return `${start > 0 ? '…' : ''}${flat.slice(start, start + max)}`;
    }
  }
  return null;
}
