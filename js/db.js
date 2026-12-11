/**
 * Storage facade for LiteMemo (라이트메모).
 *
 * Delegates all persistence operations to the active StorageAdapter.
 * Defaults to IndexedDbStorageAdapter on the web; native Capacitor builds can
 * call `setStorageAdapter(capacitorAdapter)` before `store.init()`.
 */

import { assertStorageAdapter } from './storage/adapter.js';
import { createIndexedDbAdapter } from './storage/indexedDbAdapter.js';

let activeAdapter = createIndexedDbAdapter();

/**
 * Returns the currently active StorageAdapter.
 */
export function getStorageAdapter() {
  return activeAdapter;
}

/**
 * Replaces the active StorageAdapter (e.g. with a Capacitor SQLite + Filesystem adapter).
 */
export function setStorageAdapter(adapter) {
  activeAdapter = assertStorageAdapter(adapter);
  return activeAdapter;
}

/**
 * Initializes the active storage backend.
 */
export async function initStorage() {
  return activeAdapter.init();
}

/* ==================== NOTES ==================== */

export function getAllNotes() {
  return activeAdapter.getAllNotes();
}

export function getNote(id) {
  return activeAdapter.getNote(id);
}

export function saveNote(note) {
  return activeAdapter.saveNote(note);
}

export function deleteNotePermanent(noteId) {
  return activeAdapter.deleteNotePermanent(noteId);
}

/* ==================== IMAGES ==================== */

export function saveImageRecord(record) {
  return activeAdapter.saveImage(record);
}

export function getImageRecord(imageId) {
  return activeAdapter.getImage(imageId);
}

export function getImageUrl(imageId) {
  return activeAdapter.getImageUrl(imageId);
}

export function deleteImageRecord(imageId) {
  return activeAdapter.deleteImage(imageId);
}

export function listImageMeta() {
  return activeAdapter.listImageMeta();
}

export function getAllImages() {
  return activeAdapter.getAllImagesWithBlob();
}

/**
 * Removes image records that are no longer referenced by any existing note.
 */
export async function cleanupOrphanImages() {
  const [notes, imageMetas] = await Promise.all([
    activeAdapter.getAllNotes(),
    activeAdapter.listImageMeta(),
  ]);

  const referencedIds = new Set();
  for (const note of notes) {
    if (!Array.isArray(note.blocks)) continue;
    for (const block of note.blocks) {
      if (block.type === 'image' && block.imageId) {
        referencedIds.add(block.imageId);
      }
    }
  }

  const orphanIds = imageMetas
    .filter((img) => !referencedIds.has(img.id))
    .map((img) => img.id);

  if (orphanIds.length === 0) return 0;
  await activeAdapter.deleteImages(orphanIds);
  return orphanIds.length;
}

/* ==================== STORAGE STATS ==================== */

export async function getStorageStats(notesOverride = null) {
  const [notes, imageMetas] = await Promise.all([
    Array.isArray(notesOverride) ? Promise.resolve(notesOverride) : activeAdapter.getAllNotes(),
    activeAdapter.listImageMeta(),
  ]);

  const encoder = new TextEncoder();
  const notesBytes = encoder.encode(JSON.stringify(notes)).length;

  let imagesBytes = 0;
  let originalImagesBytes = 0;
  for (const img of imageMetas) {
    const comp = img.compressedSize || 0;
    const orig = img.originalSize ?? comp;
    imagesBytes += comp;
    originalImagesBytes += orig;
  }

  return {
    adapterLabel: activeAdapter.label || activeAdapter.name,
    noteCount: notes.filter((n) => !n.trashed).length,
    trashCount: notes.filter((n) => n.trashed).length,
    imageCount: imageMetas.length,
    notesBytes,
    imagesBytes,
    originalImagesBytes,
    savedBytes: Math.max(0, originalImagesBytes - imagesBytes),
  };
}

/* ==================== JSON BACKUP & RESTORE ==================== */

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

async function dataUrlToBlob(dataUrl, fallbackMime = 'image/webp') {
  const res = await fetch(dataUrl);
  const blob = await res.blob();
  if (!blob.type && fallbackMime) {
    return new Blob([blob], { type: fallbackMime });
  }
  return blob;
}

export async function exportBackupJSON() {
  const [notes, images] = await Promise.all([
    activeAdapter.getAllNotes(),
    activeAdapter.getAllImagesWithBlob(),
  ]);
  const serializedImages = [];

  for (const img of images) {
    if (!img.blob) continue;
    const dataUrl = await blobToDataUrl(img.blob);
    serializedImages.push({
      id: img.id,
      noteId: img.noteId,
      mimeType: img.mimeType || img.blob.type || 'image/webp',
      originalSize: img.originalSize || img.blob.size,
      compressedSize: img.compressedSize || img.blob.size,
      width: img.width || 0,
      height: img.height || 0,
      fileName: img.fileName || '',
      createdAt: img.createdAt || Date.now(),
      dataUrl,
    });
  }

  return {
    app: 'LiteMemo',
    version: 1,
    exportedAt: new Date().toISOString(),
    notes,
    images: serializedImages,
  };
}

/**
 * Restores notes and images from parsed JSON backup.
 * mode: 'merge' (default) keeps existing notes and overwrites matching IDs,
 *       'replace' clears existing data first.
 */
export async function importBackupJSON(payload, mode = 'merge') {
  if (!payload || !Array.isArray(payload.notes)) {
    throw new Error('올바른 라이트메모 백업 JSON 파일이 아닙니다.');
  }

  const imagesToStore = [];
  if (Array.isArray(payload.images)) {
    for (const img of payload.images) {
      if (!img.id || !img.dataUrl) continue;
      const blob = await dataUrlToBlob(img.dataUrl, img.mimeType || 'image/webp');
      imagesToStore.push({
        id: img.id,
        noteId: img.noteId || '',
        mimeType: img.mimeType || blob.type || 'image/webp',
        originalSize: img.originalSize || blob.size,
        compressedSize: img.compressedSize || blob.size,
        width: img.width || 0,
        height: img.height || 0,
        fileName: img.fileName || '',
        createdAt: img.createdAt || Date.now(),
        blob,
      });
    }
  }

  const notesToStore = [];
  for (const note of payload.notes) {
    if (!note || !note.id) continue;
    notesToStore.push({
      id: String(note.id),
      title: typeof note.title === 'string' ? note.title : '',
      icon: typeof note.icon === 'string' ? note.icon : '📝',
      cover: typeof note.cover === 'string' ? note.cover : '',
      tags: Array.isArray(note.tags) ? note.tags.map(String) : [],
      pinned: Boolean(note.pinned),
      trashed: Boolean(note.trashed),
      blocks: Array.isArray(note.blocks) ? note.blocks : [],
      createdAt: Number(note.createdAt) || Date.now(),
      updatedAt: Number(note.updatedAt) || Date.now(),
    });
  }

  await activeAdapter.importData(notesToStore, imagesToStore, mode);
  return {
    notesCount: notesToStore.length,
    imagesCount: imagesToStore.length,
  };
}
