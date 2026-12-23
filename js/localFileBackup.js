/**
 * Incremental Folder Auto-Backup via the File System Access API (`showDirectoryPicker`).
 *
 * Stores notes in `<dir>/notes.json` (lightweight JSON, zero base64 blobs)
 * and compressed images individually in `<dir>/images/<id>.<ext>`.
 *
 * Subsequent saves only rewrite `notes.json` and any newly added or changed
 * images, while removing stale image files that are no longer referenced.
 */

import {
  getAllFolders,
  getAllTemplates,
  getAllNotes,
  getImageRecord,
  importFolderBackupData,
  listImageMeta,
  getBackupPinLock,
} from './db.js';
import {
  ALLOWED_IMAGE_MIMES,
  MAX_IMAGE_BYTES,
  validateFolderNotesManifest,
} from './backupValidator.js';
import {
  MAX_FOLDER_MANIFEST_BYTES,
  assertBackupFileSize,
  detectImageMimeFromBlob,
} from './security.js';
import { isCapacitorNative } from './storage/index.js';
import { recordBackup } from './persistence.js';

const HANDLE_DB_NAME = 'LiteMemoHandlesDB';
const HANDLE_DB_VERSION = 1;
const STORE_HANDLES = 'handles';
const AUTO_BACKUP_DIR_KEY = 'autoBackupDir';
const LAST_MIRROR_TS_KEY = 'litememo_last_file_mirror_at';
const IMAGES_SUBDIR = 'memo-lite-images';
const LEGACY_IMAGES_SUBDIR = 'images';
const MANIFEST_FILENAME = 'notes.json';

let handleDbPromise = null;
let mirrorTimer = null;
let activeMirrorPromise = null;
let drainWaiter = false;
let unlinkGeneration = 0;
let lastMirrorError = '';
let queuedOnMirrored = null;
let queuedOnError = null;

export function supportsLocalFileBackup() {
  return (
    typeof window !== 'undefined' &&
    typeof window.showDirectoryPicker === 'function' &&
    !isCapacitorNative()
  );
}

function readMirrorTs() {
  try {
    const n = Number(localStorage.getItem(LAST_MIRROR_TS_KEY));
    return Number.isFinite(n) && n > 0 ? n : 0;
  } catch {
    return 0;
  }
}

function writeMirrorTs(ts = Date.now()) {
  try {
    localStorage.setItem(LAST_MIRROR_TS_KEY, String(ts));
  } catch {
    /* ignore */
  }
}

function openHandleDB() {
  if (handleDbPromise) return handleDbPromise;

  const promise = new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB is unavailable'));
      return;
    }
    const req = indexedDB.open(HANDLE_DB_NAME, HANDLE_DB_VERSION);
    req.onupgradeneeded = (event) => {
      const db = event.target.result;
      if (!db.objectStoreNames.contains(STORE_HANDLES)) {
        db.createObjectStore(STORE_HANDLES);
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => {
        db.close();
        if (handleDbPromise === promise) handleDbPromise = null;
      };
      db.onclose = () => {
        if (handleDbPromise === promise) handleDbPromise = null;
      };
      resolve(db);
    };
    req.onerror = () => {
      if (handleDbPromise === promise) handleDbPromise = null;
      reject(req.error);
    };
  });

  handleDbPromise = promise;
  return promise;
}

async function readSavedHandle() {
  try {
    const db = await openHandleDB();
    const handle = await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_HANDLES, 'readonly');
      const req = tx.objectStore(STORE_HANDLES).get(AUTO_BACKUP_DIR_KEY);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
    if (!handle || handle.kind !== 'directory') return null;
    return handle;
  } catch {
    return null;
  }
}

async function saveHandle(handle) {
  const db = await openHandleDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_HANDLES, 'readwrite');
    tx.objectStore(STORE_HANDLES).put(handle, AUTO_BACKUP_DIR_KEY);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('Transaction aborted'));
  });
}

async function deleteSavedHandle() {
  try {
    const db = await openHandleDB();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_HANDLES, 'readwrite');
      tx.objectStore(STORE_HANDLES).delete(AUTO_BACKUP_DIR_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error('Transaction aborted'));
    });
  } catch {
    /* ignore */
  }
}

async function queryDirectoryPermission(handle, mode = 'readwrite') {
  if (!handle || typeof handle.queryPermission !== 'function') return 'prompt';
  try {
    return await handle.queryPermission({ mode });
  } catch {
    return 'prompt';
  }
}

function extFromMime(mimeType) {
  switch ((mimeType || '').toLowerCase()) {
    case 'image/jpeg':
    case 'image/jpg':
      return 'jpg';
    case 'image/png':
      return 'png';
    case 'image/gif':
      return 'gif';
    default:
      return 'webp';
  }
}

function safeDiskImageName(imageId, mimeType, usedNames) {
  const base = String(imageId || 'img').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 96) || 'img';
  const ext = extFromMime(mimeType);
  let candidate = `${base}.${ext}`;
  let suffix = 1;
  while (usedNames.has(candidate)) {
    candidate = `${base}_${suffix}.${ext}`;
    suffix += 1;
  }
  usedNames.add(candidate);
  return candidate;
}

async function writeFileAtomically(dirHandle, fileName, data) {
  const fileHandle = await dirHandle.getFileHandle(fileName, { create: true });
  const writable = await fileHandle.createWritable();
  try {
    await writable.write(data);
    await writable.close();
  } catch (err) {
    await writable.abort().catch(() => {});
    throw err;
  }
}

/**
 * Serializes mirror writes cleanly so a failed write NEVER poisons subsequent
 * mirror, link, or reconnect calls.
 */
function runSerializedMirror(task) {
  const run = (activeMirrorPromise || Promise.resolve()).catch(() => {}).then(task);
  const tracked = run.catch(() => {}).finally(() => {
    if (activeMirrorPromise === tracked) {
      activeMirrorPromise = null;
    }
  });
  activeMirrorPromise = tracked;
  return run;
}

async function readTrackedDiskFiles(dirHandle) {
  const tracked = new Set();
  try {
    const manifestHandle = await dirHandle.getFileHandle(MANIFEST_FILENAME);
    const file = await manifestHandle.getFile();
    const parsed = JSON.parse(await file.text());
    if (Array.isArray(parsed?.images)) {
      for (const img of parsed.images) {
        if (img && typeof img.diskFile === 'string' && img.diskFile.trim()) {
          tracked.add(img.diskFile.trim());
        }
      }
    }
  } catch {
    /* No previous notes.json or unreadable; nothing tracked to prune */
  }
  return tracked;
}

function collectReferencedImageIds(notes) {
  const ids = new Set();
  for (const note of notes) {
    if (!Array.isArray(note?.blocks)) continue;
    for (const block of note.blocks) {
      if (block?.type === 'image' && typeof block.imageId === 'string' && block.imageId) {
        ids.add(block.imageId);
      }
    }
  }
  return ids;
}

async function syncToDirectoryHandle(dirHandle, expectedGen) {
  if (expectedGen !== unlinkGeneration) return null;

  const [notes, folders, imageMetas, customTemplates] = await Promise.all([
    getAllNotes(),
    getAllFolders(),
    listImageMeta(),
    getAllTemplates(),
  ]);
  if (expectedGen !== unlinkGeneration) return null;

  const previouslyTracked = await readTrackedDiskFiles(dirHandle);
  if (expectedGen !== unlinkGeneration) return null;

  const imagesDir = await dirHandle.getDirectoryHandle(IMAGES_SUBDIR, { create: true });
  const usedNames = new Set();
  const plannedImages = imageMetas.map((meta) => ({
    meta,
    diskFile: safeDiskImageName(meta.id, meta.mimeType, usedNames),
  }));
  const expectedFiles = new Set(plannedImages.map((item) => item.diskFile));

  // Scan existing files once to skip unchanged images and prune only files
  // previously tracked in notes.json (never delete unrelated user files)
  const existingSizes = new Map();
  let removedImages = 0;
  if (typeof imagesDir.entries === 'function') {
    for await (const [entryName, entryHandle] of imagesDir.entries()) {
      if (entryHandle.kind !== 'file' || entryName.startsWith('.')) continue;
      if (previouslyTracked.has(entryName) && !expectedFiles.has(entryName)) {
        await imagesDir.removeEntry(entryName).catch(() => {});
        removedImages += 1;
        continue;
      }
      if (!expectedFiles.has(entryName)) continue;
      try {
        const file = await entryHandle.getFile();
        existingSizes.set(entryName, file.size);
      } catch {
        /* re-write if size cannot be read */
      }
    }
  }

  let writtenImages = 0;
  const manifestImages = [];

  for (const { meta, diskFile } of plannedImages) {
    if (expectedGen !== unlinkGeneration) return null;

    const existingSize = existingSizes.get(diskFile);
    const unchanged =
      meta.compressedSize > 0 && typeof existingSize === 'number' && existingSize === meta.compressedSize;

    if (!unchanged) {
      const rec = await getImageRecord(meta.id);
      if (!rec?.blob) continue;
      if (expectedGen !== unlinkGeneration) return null;
      await writeFileAtomically(imagesDir, diskFile, rec.blob);
      writtenImages += 1;
    }

    manifestImages.push({
      id: meta.id,
      noteId: meta.noteId || '',
      diskFile,
      mimeType: meta.mimeType || 'image/webp',
      originalSize: meta.originalSize || meta.compressedSize || 0,
      compressedSize: meta.compressedSize || 0,
      width: meta.width || 0,
      height: meta.height || 0,
      fileName: meta.fileName || '',
      createdAt: meta.createdAt || Date.now(),
    });
  }

  if (expectedGen !== unlinkGeneration) return null;

  const pinLock = await getBackupPinLock(notes);
  if (expectedGen !== unlinkGeneration) return null;

  const manifest = {
    ...(pinLock ? { pinLock } : {}),
    app: 'LiteMemo',
    format: 'folder-v1',
    version: 1,
    exportedAt: new Date().toISOString(),
    folders,
    notes,
    customTemplates,
    images: manifestImages,
  };
  const manifestJson = JSON.stringify(manifest, null, 2);
  const manifestBytes = new TextEncoder().encode(manifestJson).length;
  if (manifestBytes > MAX_FOLDER_MANIFEST_BYTES) {
    const mb = Math.round(MAX_FOLDER_MANIFEST_BYTES / (1024 * 1024));
    throw new Error(`폴더 백업 매니페스트(notes.json) 크기가 허용 한도(${mb}MB)를 초과합니다.`);
  }
  await writeFileAtomically(dirHandle, MANIFEST_FILENAME, manifestJson);

  if (expectedGen !== unlinkGeneration) return null;

  lastMirrorError = '';
  writeMirrorTs(Date.now());
  recordBackup();

  return {
    notesCount: notes.length,
    foldersCount: folders.length,
    imagesCount: manifestImages.length,
    writtenImages,
    removedImages,
  };
}

async function hasExistingFolderBackup(dirHandle) {
  try {
    await dirHandle.getFileHandle(MANIFEST_FILENAME);
    return true;
  } catch {
    return false;
  }
}

async function restoreFromDirectoryHandle(dirHandle, mode = 'merge') {
  const manifestHandle = await dirHandle.getFileHandle(MANIFEST_FILENAME);
  const manifestFile = await manifestHandle.getFile();
  assertBackupFileSize(manifestFile, MAX_FOLDER_MANIFEST_BYTES, '폴더 백업 매니페스트');
  const parsed = JSON.parse(await manifestFile.text());
  const validated = validateFolderNotesManifest(parsed);

  let notesToImport = validated.notes;
  let foldersToImport = validated.folders || [];
  let imagesToLoad = validated.images;
  let templatesToImport = validated.customTemplates;
  let keptLocalCount = 0;

  if (mode === 'merge') {
    const [localNotes, localFolders, localImageMetas] = await Promise.all([
      getAllNotes(),
      getAllFolders(),
      listImageMeta(),
    ]);
    const localNotesById = new Map(localNotes.map((n) => [n.id, n]));
    const localFoldersById = new Map(localFolders.map((f) => [f.id, f]));
    const localImageIds = new Set(localImageMetas.map((m) => m.id));

    if (templatesToImport) {
      const localTemplateTs = new Map(
        (await getAllTemplates()).map((t) => [t.id, Number(t.updatedAt) || 0])
      );
      templatesToImport = templatesToImport.filter(
        (t) => !localTemplateTs.has(t.id) || t.updatedAt > localTemplateTs.get(t.id)
      );
    }

    foldersToImport = [];
    for (const folder of validated.folders || []) {
      const localFolder = localFoldersById.get(folder.id);
      if (!localFolder) {
        foldersToImport.push(folder);
        continue;
      }
      const backupTs = Number(folder.updatedAt) || 0;
      const localTs = Number(localFolder.updatedAt) || 0;
      if (backupTs > localTs) {
        foldersToImport.push(folder);
      }
    }

    notesToImport = [];
    for (const note of validated.notes) {
      const local = localNotesById.get(note.id);
      if (!local) {
        notesToImport.push(note);
        continue;
      }
      const backupTs = Number(note.updatedAt) || 0;
      const localTs = Number(local.updatedAt) || 0;
      if (backupTs > localTs) {
        notesToImport.push(note);
      } else {
        keptLocalCount += 1;
      }
    }

    const importNoteIds = new Set(notesToImport.map((n) => n.id));
    const importImageIds = collectReferencedImageIds(notesToImport);
    const keptLocalImageIds = collectReferencedImageIds(
      localNotes.filter((n) => !importNoteIds.has(n.id))
    );

    imagesToLoad = validated.images.filter(
      (imgMeta) =>
        importImageIds.has(imgMeta.id) ||
        (imgMeta.noteId && importNoteIds.has(imgMeta.noteId)) ||
        (keptLocalImageIds.has(imgMeta.id) && !localImageIds.has(imgMeta.id))
    );
  }

  let imagesDir = null;
  if (imagesToLoad.length > 0) {
    try {
      imagesDir = await dirHandle.getDirectoryHandle(IMAGES_SUBDIR);
    } catch {
      try {
        imagesDir = await dirHandle.getDirectoryHandle(LEGACY_IMAGES_SUBDIR);
      } catch {
        imagesDir = null;
      }
    }
  }

  const imageRecords = [];
  let skippedImages = validated.skippedImages;

  for (const imgMeta of imagesToLoad) {
    if (!imagesDir) {
      skippedImages += 1;
      continue;
    }
    try {
      const fileHandle = await imagesDir.getFileHandle(imgMeta.diskFile);
      const file = await fileHandle.getFile();
      if (!file || file.size <= 0 || file.size > MAX_IMAGE_BYTES) {
        skippedImages += 1;
        continue;
      }
      const realMime = await detectImageMimeFromBlob(file);
      if (!realMime || !ALLOWED_IMAGE_MIMES.has(realMime)) {
        skippedImages += 1;
        continue;
      }
      const blob = file.type === realMime ? file : file.slice(0, file.size, realMime);
      imageRecords.push({
        id: imgMeta.id,
        noteId: imgMeta.noteId,
        mimeType: realMime,
        originalSize: Math.max(file.size, imgMeta.originalSize),
        compressedSize: file.size,
        width: imgMeta.width,
        height: imgMeta.height,
        fileName: imgMeta.fileName,
        createdAt: imgMeta.createdAt,
        blob,
      });
    } catch {
      skippedImages += 1;
    }
  }

  if (
    mode === 'merge' &&
    notesToImport.length === 0 &&
    foldersToImport.length === 0 &&
    imageRecords.length === 0 &&
    !templatesToImport?.length
  ) {
    return {
      notesCount: 0,
      foldersCount: 0,
      keptLocalCount,
      imagesCount: 0,
      skippedNotes: validated.skippedNotes,
      skippedFolders: validated.skippedFolders,
      skippedImages,
    };
  }

  const res = await importFolderBackupData(
    notesToImport,
    imageRecords,
    mode,
    foldersToImport,
    templatesToImport,
    validated.pinLock
  );
  return {
    notesCount: res.notesCount,
    foldersCount: res.foldersCount,
    keptLocalCount,
    imagesCount: res.imagesCount,
    skippedNotes: validated.skippedNotes,
    skippedFolders: validated.skippedFolders,
    skippedImages,
  };
}

/**
 * Returns current local-folder auto-backup status without requesting permission.
 */
export async function getLinkedFolderStatus() {
  const supported = supportsLocalFileBackup();
  if (!supported) {
    return {
      supported: false,
      linked: false,
      name: '',
      permission: 'denied',
      lastMirroredAt: 0,
      lastError: '',
    };
  }
  const handle = await readSavedHandle();
  if (!handle) {
    return {
      supported: true,
      linked: false,
      name: '',
      permission: 'prompt',
      lastMirroredAt: 0,
      lastError: '',
    };
  }
  const permission = await queryDirectoryPermission(handle, 'readwrite');
  return {
    supported: true,
    linked: true,
    name: handle.name || '메모 라이트 백업',
    permission,
    lastMirroredAt: readMirrorTs(),
    lastError: lastMirrorError,
  };
}

/**
 * Prompts the user to select a folder via `showDirectoryPicker`.
 * If `notes.json` already exists in that folder, calls `onExistingBackup({ name })`
 * expecting `'restore-merge' | 'overwrite' | 'cancel'` so existing backups are never
 * silently overwritten.
 */
export async function linkLocalBackupFolder({ onExistingBackup } = {}) {
  if (!supportsLocalFileBackup()) {
    throw new Error('이 브라우저는 로컬 폴더 자동 백업을 지원하지 않습니다.');
  }

  let dirHandle;
  try {
    dirHandle = await window.showDirectoryPicker({ mode: 'readwrite' });
  } catch (err) {
    if (err?.name === 'AbortError') {
      return { cancelled: true };
    }
    throw err;
  }

  const hasExisting = await hasExistingFolderBackup(dirHandle);
  let restoredResult = null;
  if (hasExisting && typeof onExistingBackup === 'function') {
    const decision = await onExistingBackup({
      name: dirHandle.name || '선택한 폴더',
    });
    if (decision === 'cancel') {
      return { cancelled: true };
    }
    if (decision === 'restore-merge') {
      restoredResult = await restoreFromDirectoryHandle(dirHandle, 'merge');
    }
  }

  const gen = unlinkGeneration;
  await saveHandle(dirHandle);
  try {
    const syncMeta = await runSerializedMirror(() => syncToDirectoryHandle(dirHandle, gen));
    return {
      cancelled: false,
      name: dirHandle.name || '백업 폴더',
      restoredResult,
      ...(syncMeta || {}),
    };
  } catch (err) {
    lastMirrorError = err?.message || '폴더 쓰기 오류';
    throw err;
  }
}

/**
 * Re-requests write permission on a previously linked folder (must be called on user gesture).
 */
export async function reconnectLinkedFolder() {
  if (!supportsLocalFileBackup()) {
    return { granted: false, linked: false };
  }
  const dirHandle = await readSavedHandle();
  if (!dirHandle) {
    return { granted: false, linked: false };
  }

  let permission = await queryDirectoryPermission(dirHandle, 'readwrite');
  if (permission !== 'granted' && typeof dirHandle.requestPermission === 'function') {
    permission = await dirHandle.requestPermission({ mode: 'readwrite' });
  }
  if (permission !== 'granted') {
    return { granted: false, linked: true, name: dirHandle.name || '' };
  }

  const gen = unlinkGeneration;
  try {
    const meta = await runSerializedMirror(() => syncToDirectoryHandle(dirHandle, gen));
    return {
      granted: true,
      linked: true,
      name: dirHandle.name || '백업 폴더',
      ...(meta || {}),
    };
  } catch (err) {
    lastMirrorError = err?.message || '폴더 동기화 오류';
    throw err;
  }
}

/**
 * Immediately syncs to the linked folder if write permission is already granted.
 */
export async function mirrorLinkedFolderNow() {
  if (!supportsLocalFileBackup()) return null;
  const dirHandle = await readSavedHandle();
  if (!dirHandle) return null;
  const permission = await queryDirectoryPermission(dirHandle, 'readwrite');
  if (permission !== 'granted') return null;

  const gen = unlinkGeneration;
  try {
    return await runSerializedMirror(() => syncToDirectoryHandle(dirHandle, gen));
  } catch (err) {
    lastMirrorError = err?.message || '폴더 동기화 오류';
    throw err;
  }
}

/**
 * Restores notes and image files from the currently linked backup folder.
 */
export async function restoreFromLinkedFolder(mode = 'merge') {
  if (!supportsLocalFileBackup()) {
    throw new Error('이 브라우저는 로컬 폴더 복원을 지원하지 않습니다.');
  }
  const dirHandle = await readSavedHandle();
  if (!dirHandle) {
    throw new Error('연결된 백업 폴더가 없습니다.');
  }
  let permission = await queryDirectoryPermission(dirHandle, 'readwrite');
  if (permission !== 'granted' && typeof dirHandle.requestPermission === 'function') {
    permission = await dirHandle.requestPermission({ mode: 'readwrite' });
  }
  if (permission !== 'granted') {
    throw new Error('폴더 읽기 권한이 허용되지 않았습니다.');
  }
  return runSerializedMirror(() => restoreFromDirectoryHandle(dirHandle, mode));
}

/**
 * Unlinks the stored backup folder handle cleanly without deleting files on disk.
 */
export async function unlinkLocalBackupFolder() {
  unlinkGeneration += 1;
  if (mirrorTimer) {
    clearTimeout(mirrorTimer);
    mirrorTimer = null;
  }
  queuedOnMirrored = null;
  queuedOnError = null;
  await (activeMirrorPromise || Promise.resolve()).catch(() => {});
  await deleteSavedHandle();
  lastMirrorError = '';
  try {
    localStorage.removeItem(LAST_MIRROR_TS_KEY);
  } catch {
    /* ignore */
  }
}

/**
 * Schedules a passive debounced incremental mirror to the linked folder.
 */
export function scheduleLocalFileMirror({ delayMs = 4000, onMirrored, onError } = {}) {
  if (!supportsLocalFileBackup()) return;
  if (onMirrored) queuedOnMirrored = onMirrored;
  if (onError) queuedOnError = onError;
  if (mirrorTimer) clearTimeout(mirrorTimer);

  const scheduledGen = unlinkGeneration;
  mirrorTimer = setTimeout(() => {
    mirrorTimer = null;
    triggerScheduledMirror(scheduledGen);
  }, delayMs);
}

async function triggerScheduledMirror(scheduledGen) {
  if (scheduledGen !== unlinkGeneration) return;
  if (activeMirrorPromise) {
    if (drainWaiter) return;
    drainWaiter = true;
    try {
      await activeMirrorPromise.catch(() => {});
    } finally {
      drainWaiter = false;
    }
    if (scheduledGen !== unlinkGeneration || mirrorTimer) return;
  }

  try {
    const meta = await mirrorLinkedFolderNow();
    if (scheduledGen === unlinkGeneration && meta && typeof queuedOnMirrored === 'function') {
      queuedOnMirrored(meta);
    }
  } catch (err) {
    console.warn('Local folder auto-mirror failed:', err);
    if (scheduledGen === unlinkGeneration && typeof queuedOnError === 'function') {
      queuedOnError(err);
    }
  }
}
