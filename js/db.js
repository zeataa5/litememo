/**
 * Storage facade for LiteMemo (라이트메모).
 *
 * Delegates all persistence operations to the active StorageAdapter.
 * Defaults to IndexedDbStorageAdapter on the web; native Capacitor builds can
 * call `setStorageAdapter(capacitorAdapter)` before `store.init()`.
 */

import { assertStorageAdapter } from './storage/adapter.js';
import { createDefaultStorageAdapter } from './storage/index.js';
import { validateBackupPayload, remapCollidingImagesForMerge } from './backupValidator.js';

let activeAdapter = createDefaultStorageAdapter();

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

/* ==================== FOLDERS ==================== */

export function getAllFolders() {
  return activeAdapter.getAllFolders();
}

export function saveFolder(folder) {
  return activeAdapter.saveFolder(folder);
}

export function deleteFolder(folderId) {
  return activeAdapter.deleteFolder(folderId);
}

/* ==================== TEMPLATES ==================== */

export function getAllTemplates() {
  return activeAdapter.getAllTemplates();
}

export function saveTemplate(template) {
  return activeAdapter.saveTemplate(template);
}

export function deleteTemplate(templateId) {
  return activeAdapter.deleteTemplate(templateId);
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
 * @param {{ extraReferencedIds?: Iterable<string> }} [options]
 */
export async function cleanupOrphanImages({ extraReferencedIds = [] } = {}) {
  const [notes, imageMetas] = await Promise.all([
    activeAdapter.getAllNotes(),
    activeAdapter.listImageMeta(),
  ]);

  const referencedIds = new Set();
  for (const id of extraReferencedIds) {
    if (id) referencedIds.add(id);
  }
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

function serializeImageRecord(img, dataUrl) {
  return {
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
  };
}

/**
 * Streams a full JSON backup one image at a time through `writeChunk(chunk)`
 * so large photo libraries never hold all binary blobs + Base64 strings in RAM at once.
 */
export async function exportBackupStream(writeChunk) {
  const [notes, folders, imageMetas, customTemplates] = await Promise.all([
    activeAdapter.getAllNotes(),
    activeAdapter.getAllFolders(),
    activeAdapter.listImageMeta(),
    activeAdapter.getAllTemplates(),
  ]);

  const header =
    '{"app":"LiteMemo","version":1,"exportedAt":' +
    JSON.stringify(new Date().toISOString()) +
    ',"folders":' +
    JSON.stringify(folders) +
    ',"notes":' +
    JSON.stringify(notes) +
    ',"customTemplates":' +
    JSON.stringify(customTemplates) +
    ',"images":[';
  await writeChunk(header);

  let emittedImages = 0;
  for (const meta of imageMetas) {
    if (!meta?.id) continue;
    const img = await activeAdapter.getImage(meta.id);
    if (!img || !img.blob) continue;
    const dataUrl = await blobToDataUrl(img.blob);
    const serializedImg = serializeImageRecord(img, dataUrl);
    await writeChunk((emittedImages > 0 ? ',' : '') + JSON.stringify(serializedImg));
    emittedImages += 1;
  }

  await writeChunk(']}');
  return { notesCount: notes.length, foldersCount: folders.length, imagesCount: emittedImages };
}

export async function exportBackupJSON() {
  const [notes, folders, imageMetas, customTemplates] = await Promise.all([
    activeAdapter.getAllNotes(),
    activeAdapter.getAllFolders(),
    activeAdapter.listImageMeta(),
    activeAdapter.getAllTemplates(),
  ]);
  const serializedImages = [];

  for (const meta of imageMetas) {
    if (!meta?.id) continue;
    const img = await activeAdapter.getImage(meta.id);
    if (!img || !img.blob) continue;
    const dataUrl = await blobToDataUrl(img.blob);
    serializedImages.push(serializeImageRecord(img, dataUrl));
  }

  return {
    app: 'LiteMemo',
    version: 1,
    exportedAt: new Date().toISOString(),
    folders,
    notes,
    customTemplates,
    images: serializedImages,
  };
}

/**
 * Merge mode only: keeps backup images from overwriting local images used by kept local notes
 * (colliding backup images are imported under a new id). Replace mode is untouched.
 */
async function protectLocalImagesOnMerge(notes, images, mode) {
  if (mode !== 'merge' || !images.length) return { notes, images };
  const [localNotes, localMetas] = await Promise.all([
    activeAdapter.getAllNotes(),
    activeAdapter.listImageMeta(),
  ]);
  return remapCollidingImagesForMerge(
    notes,
    images,
    localNotes,
    localMetas.map((m) => m.id)
  );
}

/**
 * Validates, sanitizes, and restores notes, folders, and images from a parsed JSON backup.
 * mode: 'merge' (default) keeps existing notes and overwrites matching IDs,
 *       'replace' clears existing data first.
 */
export async function importBackupJSON(payload, mode = 'merge') {
  if (mode !== 'merge' && mode !== 'replace') {
    throw new Error('지원하지 않는 복원 모드입니다.');
  }

  const { notes, folders, images, customTemplates, skippedNotes, skippedFolders, skippedImages } =
    validateBackupPayload(payload);
  const safe = await protectLocalImagesOnMerge(notes, images, mode);
  await activeAdapter.importData(safe.notes, safe.images, mode, folders, customTemplates);

  return {
    notesCount: notes.length,
    foldersCount: folders.length,
    imagesCount: images.length,
    skippedNotes,
    skippedFolders,
    skippedImages,
  };
}

/**
 * Persists pre-validated notes, folders, and image blobs restored from a local folder backup.
 */
export async function importFolderBackupData(
  notes,
  images,
  mode = 'merge',
  folders = [],
  templates = null
) {
  if (mode !== 'merge' && mode !== 'replace') {
    throw new Error('지원하지 않는 복원 모드입니다.');
  }
  const safe = await protectLocalImagesOnMerge(notes, images, mode);
  await activeAdapter.importData(safe.notes, safe.images, mode, folders, templates);
  return {
    notesCount: notes.length,
    foldersCount: folders.length,
    imagesCount: images.length,
  };
}
