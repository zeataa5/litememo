/**
 * Pure note / folder / tag operations (no DOM, no storage) so they can be tested directly.
 */

export function cleanTagName(raw) {
  return String(raw ?? '')
    .trim()
    .replace(/^#+/, '')
    .trim()
    .slice(0, 24);
}

/** `[{ name, count }]` over every note passed in, most used first. */
export function countTags(notes) {
  const counts = new Map();
  for (const note of notes || []) {
    for (const tag of new Set(note.tags || [])) {
      counts.set(tag, (counts.get(tag) || 0) + 1);
    }
  }
  return Array.from(counts, ([name, count]) => ({ name, count })).sort(
    (a, b) => b.count - a.count || a.name.localeCompare(b.name, 'ko')
  );
}

/** New tag array with `from` renamed to `to` (merging duplicates), or null when unaffected. */
export function renameTagInList(tags, from, to) {
  if (!Array.isArray(tags) || !tags.includes(from) || !to || from === to) return null;
  return Array.from(new Set(tags.map((t) => (t === from ? to : t))));
}

/** New tag array without any of `removed`, or null when unaffected. */
export function removeTagsFromList(tags, removed) {
  if (!Array.isArray(tags)) return null;
  const drop = new Set(removed);
  const next = tags.filter((t) => !drop.has(t));
  return next.length === tags.length ? null : next;
}

/**
 * Moves a folder one step up (-1) or down (+1) in an already-sorted list and renumbers `order`.
 * Returns `{ folders, changed }` (inputs are not mutated), or null when the move is impossible.
 */
export function reorderFolders(sortedFolders, folderId, direction, now = Date.now()) {
  const from = (sortedFolders || []).findIndex((f) => f.id === folderId);
  const to = from + (direction < 0 ? -1 : 1);
  if (from < 0 || to < 0 || to >= sortedFolders.length) return null;
  const next = sortedFolders.slice();
  [next[from], next[to]] = [next[to], next[from]];
  const changed = [];
  const folders = next.map((folder, order) => {
    if (folder.order === order) return folder;
    const updated = { ...folder, order, updatedAt: now };
    changed.push(updated);
    return updated;
  });
  return { folders, changed };
}

/** Sidebar filtering rule for trash / archive visibility (folder, tag, query are applied later). */
export function isVisibleInView(note, filterTag) {
  if (filterTag === '__trash__') return Boolean(note.trashed);
  if (note.trashed) return false;
  if (filterTag === '__archive__') return Boolean(note.archived);
  return !note.archived;
}

export const TRASH_RETENTION_DAYS = 30;
const DAY_MS = 86400000;

/**
 * Gives a trashed note a `deletedAt` when it lacks one; true when the note changed.
 * Notes trashed before the field existed start their 30 days now, so an upgrade deletes nothing.
 */
export function ensureDeletedAt(note, now = Date.now()) {
  if (!note?.trashed || Number(note.deletedAt) > 0) return false;
  note.deletedAt = now;
  return true;
}

export function isTrashExpired(note, now = Date.now()) {
  return (
    Boolean(note?.trashed) &&
    Number(note.deletedAt) > 0 &&
    now - note.deletedAt >= TRASH_RETENTION_DAYS * DAY_MS
  );
}

export function trashDaysLeft(note, now = Date.now()) {
  const deletedAt = Number(note?.deletedAt) || now;
  return Math.max(0, Math.ceil((deletedAt + TRASH_RETENTION_DAYS * DAY_MS - now) / DAY_MS));
}
