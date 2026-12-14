/**
 * Local File Auto-Mirroring Backup via the File System Access API (`showSaveFilePicker`).
 *
 * Allows desktop/supported web browsers to link a real `.json` file on disk
 * (including OneDrive / iCloud Drive / Google Drive synced folders) and
 * stream-mirror every saved state automatically, protecting against browser
 * IndexedDB eviction.
 *
 * Persists the `FileSystemFileHandle` in a dedicated `LiteMemoHandlesDB`
 * database so `LiteMemoDB` schema stays untouched.
 */

import { exportBackupStream } from './db.js';
import { isCapacitorNative } from './storage/index.js';
import { recordBackup } from './persistence.js';

const HANDLE_DB_NAME = 'LiteMemoHandlesDB';
const HANDLE_DB_VERSION = 1;
const STORE_HANDLES = 'handles';
const AUTO_BACKUP_HANDLE_KEY = 'autoBackupFile';
const LAST_MIRROR_TS_KEY = 'litememo_last_file_mirror_at';

let handleDbPromise = null;
let mirrorTimer = null;
let activeMirrorPromise = null;
let drainWaiter = false;
let unlinkGeneration = 0;
let queuedCallback = null;

export function supportsLocalFileBackup() {
  return (
    typeof window !== 'undefined' &&
    typeof window.showSaveFilePicker === 'function' &&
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
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_HANDLES, 'readonly');
      const req = tx.objectStore(STORE_HANDLES).get(AUTO_BACKUP_HANDLE_KEY);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
  } catch {
    return null;
  }
}

async function saveHandle(handle) {
  const db = await openHandleDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_HANDLES, 'readwrite');
    tx.objectStore(STORE_HANDLES).put(handle, AUTO_BACKUP_HANDLE_KEY);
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
      tx.objectStore(STORE_HANDLES).delete(AUTO_BACKUP_HANDLE_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error('Transaction aborted'));
    });
  } catch {
    /* ignore */
  }
}

async function queryReadWritePermission(handle) {
  if (!handle || typeof handle.queryPermission !== 'function') return 'prompt';
  try {
    return await handle.queryPermission({ mode: 'readwrite' });
  } catch {
    return 'prompt';
  }
}

async function writeBackupToHandle(handle) {
  const writable = await handle.createWritable();
  try {
    const meta = await exportBackupStream(async (chunk) => {
      await writable.write(chunk);
    });
    await writable.close();
    const now = Date.now();
    writeMirrorTs(now);
    recordBackup();
    return meta;
  } catch (err) {
    await writable.abort().catch(() => {});
    throw err;
  }
}

function runSerializedMirror(task) {
  const run = (activeMirrorPromise || Promise.resolve()).then(task);
  activeMirrorPromise = run.finally(() => {
    if (activeMirrorPromise === run) {
      activeMirrorPromise = null;
    }
  });
  return run;
}

/**
 * Returns current local-file auto-backup status without requesting permission.
 * @returns {Promise<{supported: boolean, linked: boolean, name: string, permission: string, lastMirroredAt: number}>}
 */
export async function getLinkedFileStatus() {
  const supported = supportsLocalFileBackup();
  if (!supported) {
    return { supported: false, linked: false, name: '', permission: 'denied', lastMirroredAt: 0 };
  }
  const handle = await readSavedHandle();
  if (!handle) {
    return { supported: true, linked: false, name: '', permission: 'prompt', lastMirroredAt: 0 };
  }
  const permission = await queryReadWritePermission(handle);
  return {
    supported: true,
    linked: true,
    name: handle.name || 'memo-lite-auto-backup.json',
    permission,
    lastMirroredAt: readMirrorTs(),
  };
}

/**
 * Prompts the user to pick or create a local JSON file and immediately mirrors current data.
 */
export async function linkLocalBackupFile() {
  if (!supportsLocalFileBackup()) {
    throw new Error('이 브라우저는 로컬 파일 자동 백업을 지원하지 않습니다.');
  }
  let handle;
  try {
    handle = await window.showSaveFilePicker({
      suggestedName: 'memo-lite-auto-backup.json',
      types: [
        {
          description: '메모 라이트 JSON 백업 파일',
          accept: { 'application/json': ['.json'] },
        },
      ],
    });
  } catch (err) {
    if (err?.name === 'AbortError') {
      return { cancelled: true };
    }
    throw err;
  }

  await saveHandle(handle);
  const meta = await runSerializedMirror(() => writeBackupToHandle(handle));
  return {
    cancelled: false,
    name: handle.name || 'memo-lite-auto-backup.json',
    ...meta,
  };
}

/**
 * Re-requests write permission on a previously linked handle (must be called on user gesture).
 */
export async function reconnectLinkedFile() {
  if (!supportsLocalFileBackup()) {
    return { granted: false, linked: false };
  }
  const handle = await readSavedHandle();
  if (!handle) {
    return { granted: false, linked: false };
  }

  let permission = await queryReadWritePermission(handle);
  if (permission !== 'granted' && typeof handle.requestPermission === 'function') {
    permission = await handle.requestPermission({ mode: 'readwrite' });
  }
  if (permission !== 'granted') {
    return { granted: false, linked: true, name: handle.name || '' };
  }

  const meta = await runSerializedMirror(() => writeBackupToHandle(handle));
  return {
    granted: true,
    linked: true,
    name: handle.name || 'memo-lite-auto-backup.json',
    ...meta,
  };
}

/**
 * Immediately mirrors data if a linked file already has granted write permission.
 */
export async function mirrorLinkedFileNow() {
  if (!supportsLocalFileBackup()) return null;
  const handle = await readSavedHandle();
  if (!handle) return null;
  const permission = await queryReadWritePermission(handle);
  if (permission !== 'granted') return null;
  return runSerializedMirror(() => writeBackupToHandle(handle));
}

/**
 * Unlinks the stored backup file handle without deleting the file on disk.
 */
export async function unlinkLocalBackupFile() {
  unlinkGeneration += 1;
  if (mirrorTimer) {
    clearTimeout(mirrorTimer);
    mirrorTimer = null;
  }
  queuedCallback = null;
  await deleteSavedHandle();
  try {
    localStorage.removeItem(LAST_MIRROR_TS_KEY);
  } catch {
    /* ignore */
  }
}

/**
 * Schedules a passive debounced mirror to the linked file (never prompts the user).
 */
export function scheduleLocalFileMirror({ delayMs = 4000, onMirrored } = {}) {
  if (!supportsLocalFileBackup()) return;
  if (onMirrored) queuedCallback = onMirrored;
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
    const meta = await mirrorLinkedFileNow();
    if (scheduledGen === unlinkGeneration && meta && typeof queuedCallback === 'function') {
      queuedCallback(meta);
    }
  } catch (err) {
    console.warn('Local file auto-mirror skipped:', err);
  }
}
