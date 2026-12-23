/**
 * `[[메모 제목]]` parsing, title resolution and backlinks. Pure (no DOM, no storage).
 * The title class excludes brackets/newlines and is length-capped, so matching stays linear.
 */

export const WIKI_LINK_SOURCE = '\\[\\[([^\\[\\]\\n]{1,500})\\]\\]';

/** Trimmed link titles in `text`, ignoring those inside `inline code`. */
export function extractWikiLinks(text) {
  const source = String(text ?? '');
  if (!source.includes('[[')) return [];
  const re = new RegExp(WIKI_LINK_SOURCE, 'g');
  return Array.from(source.replace(/`[^`\n]+`/g, ' ').matchAll(re), (m) => m[1].trim()).filter(
    Boolean
  );
}

const fold = (s) => String(s ?? '').trim().normalize('NFC').toLowerCase();

/** Lookup over non-trashed notes: exact title first, then case-insensitive. */
export function createTitleResolver(notes) {
  const exact = new Map();
  const loose = new Map();
  for (const note of notes || []) {
    const title = (note.title || '').trim();
    if (!title || note.trashed) continue;
    if (!exact.has(title)) exact.set(title, note);
    if (!loose.has(fold(title))) loose.set(fold(title), note);
  }
  return (title) => exact.get(String(title ?? '').trim()) || loose.get(fold(title)) || null;
}

/** The lines of `note` that may hold links: [text, ...] of every non-code block. */
function linkableTexts(note) {
  const out = [];
  for (const block of note?.blocks || []) {
    if (block.type === 'code' || block.type === 'image') continue;
    if (block.text) out.push(block.text);
    if (block.type === 'toggle' && block.detail) out.push(block.detail);
  }
  return out;
}

/**
 * Notes linking to `target`: `[{ note, snippet }]`. Bodies of `isHidden` notes are never read,
 * so creating a title cannot reveal what a locked note refers to.
 */
export function findBacklinks(notes, target, isHidden = () => false) {
  if (!target || !(target.title || '').trim()) return [];
  const resolve = createTitleResolver(notes);
  const result = [];
  for (const note of notes || []) {
    if (note.id === target.id || note.trashed || isHidden(note)) continue;
    for (const text of linkableTexts(note)) {
      if (!extractWikiLinks(text).some((t) => resolve(t)?.id === target.id)) continue;
      const line = text.split('\n').find((l) => extractWikiLinks(l).length) || text;
      result.push({ note, snippet: line.trim().slice(0, 80) });
      break;
    }
  }
  return result;
}
