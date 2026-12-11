/**
 * IndexedDB storage layer for LiteMemo (라이트메모)
 * Separates structured note documents (`notes`) from binary WebP image blobs (`images`).
 */

const DB_NAME = 'LiteMemoDB';
const DB_VERSION = 1;
const STORE_NOTES = 'notes';
const STORE_IMAGES = 'images';

let dbPromise = null;

export function openDB() {
  if (dbPromise) return dbPromise;

  dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = (event) => {
      const db = event.target.result;

      if (!db.objectStoreNames.contains(STORE_NOTES)) {
        const noteStore = db.createObjectStore(STORE_NOTES, { keyPath: 'id' });
        noteStore.createIndex('updatedAt', 'updatedAt', { unique: false });
        noteStore.createIndex('trashed', 'trashed', { unique: false });
      }

      if (!db.objectStoreNames.contains(STORE_IMAGES)) {
        const imageStore = db.createObjectStore(STORE_IMAGES, { keyPath: 'id' });
        imageStore.createIndex('noteId', 'noteId', { unique: false });
        imageStore.createIndex('createdAt', 'createdAt', { unique: false });
      }
    };

    request.onsuccess = () => resolve(request.result);
    request.onerror = () => {
      dbPromise = null;
      reject(request.error);
    };
  });

  return dbPromise;
}

function txRequest(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function txComplete(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('Transaction aborted'));
  });
}

/* ==================== NOTES ==================== */

export async function getAllNotes() {
  const db = await openDB();
  const tx = db.transaction(STORE_NOTES, 'readonly');
  const notes = await txRequest(tx.objectStore(STORE_NOTES).getAll());
  return notes.sort((a, b) => {
    if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
    return (b.updatedAt || 0) - (a.updatedAt || 0);
  });
}

export async function getNote(id) {
  const db = await openDB();
  const tx = db.transaction(STORE_NOTES, 'readonly');
  return txRequest(tx.objectStore(STORE_NOTES).get(id));
}

export async function saveNote(note) {
  const db = await openDB();
  const tx = db.transaction(STORE_NOTES, 'readwrite');
  tx.objectStore(STORE_NOTES).put(note);
  await txComplete(tx);
  return note;
}

export async function deleteNotePermanent(noteId) {
  const db = await openDB();
  const tx = db.transaction([STORE_NOTES, STORE_IMAGES], 'readwrite');
  tx.objectStore(STORE_NOTES).delete(noteId);

  const imgStore = tx.objectStore(STORE_IMAGES);
  const idx = imgStore.index('noteId');
  const keys = await txRequest(idx.getAllKeys(noteId));
  for (const key of keys) {
    imgStore.delete(key);
  }
  await txComplete(tx);
}

/* ==================== IMAGES ==================== */

export async function saveImageRecord(record) {
  const db = await openDB();
  const tx = db.transaction(STORE_IMAGES, 'readwrite');
  tx.objectStore(STORE_IMAGES).put(record);
  await txComplete(tx);
  return record;
}

export async function getImageRecord(imageId) {
  const db = await openDB();
  const tx = db.transaction(STORE_IMAGES, 'readonly');
  return txRequest(tx.objectStore(STORE_IMAGES).get(imageId));
}

export async function deleteImageRecord(imageId) {
  const db = await openDB();
  const tx = db.transaction(STORE_IMAGES, 'readwrite');
  tx.objectStore(STORE_IMAGES).delete(imageId);
  await txComplete(tx);
}

export async function getAllImages() {
  const db = await openDB();
  const tx = db.transaction(STORE_IMAGES, 'readonly');
  return txRequest(tx.objectStore(STORE_IMAGES).getAll());
}

/**
 * Removes image records that are no longer referenced by any existing note.
 */
export async function cleanupOrphanImages() {
  const [notes, images] = await Promise.all([getAllNotes(), getAllImages()]);
  const referencedIds = new Set();
  for (const note of notes) {
    if (!Array.isArray(note.blocks)) continue;
    for (const block of note.blocks) {
      if (block.type === 'image' && block.imageId) {
        referencedIds.add(block.imageId);
      }
    }
  }

  const orphans = images.filter((img) => !referencedIds.has(img.id));
  if (orphans.length === 0) return 0;

  const db = await openDB();
  const tx = db.transaction(STORE_IMAGES, 'readwrite');
  const store = tx.objectStore(STORE_IMAGES);
  for (const img of orphans) {
    store.delete(img.id);
  }
  await txComplete(tx);
  return orphans.length;
}

/* ==================== STORAGE STATS ==================== */

export async function getStorageStats() {
  const [notes, images] = await Promise.all([getAllNotes(), getAllImages()]);
  const encoder = new TextEncoder();
  const notesBytes = encoder.encode(JSON.stringify(notes)).length;

  let imagesBytes = 0;
  let originalImagesBytes = 0;
  for (const img of images) {
    const comp = img.compressedSize ?? (img.blob ? img.blob.size : 0);
    const orig = img.originalSize ?? comp;
    imagesBytes += comp;
    originalImagesBytes += orig;
  }

  return {
    noteCount: notes.filter((n) => !n.trashed).length,
    trashCount: notes.filter((n) => n.trashed).length,
    imageCount: images.length,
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
  const [notes, images] = await Promise.all([getAllNotes(), getAllImages()]);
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

  const db = await openDB();
  const tx = db.transaction([STORE_NOTES, STORE_IMAGES], 'readwrite');
  const noteStore = tx.objectStore(STORE_NOTES);
  const imageStore = tx.objectStore(STORE_IMAGES);

  if (mode === 'replace') {
    noteStore.clear();
    imageStore.clear();
  }

  let restoredNotes = 0;
  for (const note of payload.notes) {
    if (!note || !note.id) continue;
    noteStore.put({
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
    restoredNotes++;
  }

  for (const img of imagesToStore) {
    imageStore.put(img);
  }

  await txComplete(tx);
  return {
    notesCount: restoredNotes,
    imagesCount: imagesToStore.length,
  };
}
