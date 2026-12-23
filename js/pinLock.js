/**
 * Session-only unlock state for locked notes. Kept in memory on purpose:
 * restarting the app locks every note again.
 */

export const LOCKED_LABEL = '🔒 잠긴 메모';

export const unlockedNoteIds = new Set();

/** True when the note's body must not be rendered, searched, copied or exported. */
export function isNoteHidden(note) {
  return Boolean(note?.locked) && !unlockedNoteIds.has(note.id);
}

export function canEditNote(note) {
  return Boolean(note) && !note.trashed && !isNoteHidden(note);
}
