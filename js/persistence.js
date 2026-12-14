/**
 * Storage persistence helpers for LiteMemo.
 *
 * Memos live only in IndexedDB. Without `navigator.storage.persist()` a mobile
 * browser (iOS Safari in particular, when not installed to the home screen)
 * may evict the data under storage pressure or after long inactivity.
 * This module requests persistent storage, reports its status, and nudges
 * the user toward a JSON backup at most once a day.
 */

import { isCapacitorNative } from './storage/index.js';

const LAST_BACKUP_KEY = 'litememo_last_backup_at';
const FIRST_SEEN_KEY = 'litememo_first_seen_at';
const LAST_REMINDER_KEY = 'litememo_last_backup_reminder_at';

const DAY_MS = 24 * 60 * 60 * 1000;
export const BACKUP_STALE_DAYS = 7;

let lastKnownPersisted = null;
let retriedAfterInteraction = false;

export function isStandalonePwa() {
  if (typeof window === 'undefined') return false;
  try {
    if (typeof window.matchMedia === 'function') {
      if (
        window.matchMedia('(display-mode: standalone)').matches ||
        window.matchMedia('(display-mode: fullscreen)').matches
      ) {
        return true;
      }
    }
  } catch {
    /* ignore */
  }
  return Boolean(typeof navigator !== 'undefined' && navigator.standalone === true);
}

export function isQuotaExceededError(err) {
  if (!err) return false;
  return (
    err.name === 'QuotaExceededError' ||
    err.name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
    err.code === 22 ||
    err.code === 1014
  );
}

function hasStorageManager() {
  return typeof navigator !== 'undefined' && Boolean(navigator.storage);
}

function readTs(key) {
  try {
    const n = Number(localStorage.getItem(key));
    return Number.isFinite(n) && n > 0 ? n : 0;
  } catch {
    return 0;
  }
}

function writeTs(key, value = Date.now()) {
  try {
    localStorage.setItem(key, String(value));
  } catch {
    /* localStorage unavailable (private mode etc.) — ignore */
  }
}

/**
 * Check persistence and request it if not yet granted.
 * @returns {Promise<boolean|null>} true = persisted, false = not persisted
 *   (denied / not granted), null = API unsupported.
 */
export async function ensurePersistentStorage() {
  if (!readTs(FIRST_SEEN_KEY)) writeTs(FIRST_SEEN_KEY);
  if (isCapacitorNative()) {
    lastKnownPersisted = true;
    return true;
  }
  if (!hasStorageManager() || typeof navigator.storage.persisted !== 'function') {
    lastKnownPersisted = null;
    return null;
  }
  try {
    if (await navigator.storage.persisted()) {
      lastKnownPersisted = true;
      return true;
    }
    if (typeof navigator.storage.persist !== 'function') {
      lastKnownPersisted = false;
      return false;
    }
    const granted = Boolean(await navigator.storage.persist());
    lastKnownPersisted = granted;
    return granted;
  } catch {
    lastKnownPersisted = null;
    return null;
  }
}

/**
 * Retries `navigator.storage.persist()` at most once per session after real user
 * activity (saving a note or attaching an image), because browsers often deny
 * `persist()` on initial cold load but grant it once engagement is detected.
 * @returns {Promise<boolean>} true if persistence newly transitioned to granted.
 */
export async function retryPersistentStorageOnInteraction() {
  if (isCapacitorNative() || lastKnownPersisted === true || retriedAfterInteraction) {
    return false;
  }
  retriedAfterInteraction = true;
  const result = await ensurePersistentStorage();
  return result === true;
}

/**
 * Current persistence status plus browser-wide usage / quota (if available).
 * @returns {Promise<{persisted: boolean|null, native: boolean, standalone: boolean, nearQuota: boolean, usage: number|null, quota: number|null}>}
 */
export async function getPersistenceInfo() {
  if (isCapacitorNative()) {
    lastKnownPersisted = true;
    return {
      persisted: true,
      native: true,
      standalone: true,
      nearQuota: false,
      usage: null,
      quota: null,
    };
  }
  const info = {
    persisted: null,
    native: false,
    standalone: isStandalonePwa(),
    nearQuota: false,
    usage: null,
    quota: null,
  };
  if (!hasStorageManager()) return info;
  try {
    if (typeof navigator.storage.persisted === 'function') {
      info.persisted = Boolean(await navigator.storage.persisted());
      lastKnownPersisted = info.persisted;
    }
  } catch {
    /* ignore */
  }
  try {
    if (typeof navigator.storage.estimate === 'function') {
      const est = await navigator.storage.estimate();
      if (typeof est.usage === 'number') info.usage = est.usage;
      if (typeof est.quota === 'number') info.quota = est.quota;
      if (info.usage != null && info.quota && info.quota > 0) {
        info.nearQuota = info.usage / info.quota >= 0.8;
      }
    }
  } catch {
    /* ignore */
  }
  return info;
}

/** Record a successful JSON backup. */
export function recordBackup() {
  writeTs(LAST_BACKUP_KEY);
}

export function getLastBackupAt() {
  return readTs(LAST_BACKUP_KEY);
}

/**
 * Decide whether a gentle backup reminder should be shown now.
 * Shown at most once per day, only when there is something to lose, and when
 * either persistence is not granted or the last backup is older than
 * BACKUP_STALE_DAYS (first launch counts as the starting point, so new users
 * are not nagged on day one).
 * @param {{persisted: boolean|null, hasContent: boolean}} opts
 * @returns {string|null} reminder message, or null if none should be shown.
 */
export function getBackupReminder({ persisted, hasContent }) {
  if (!hasContent) return null;
  const now = Date.now();
  if (now - readTs(LAST_REMINDER_KEY) < DAY_MS) return null;

  const lastBackup = getLastBackupAt();
  const reference = lastBackup || readTs(FIRST_SEEN_KEY) || now;
  const stale = now - reference >= BACKUP_STALE_DAYS * DAY_MS;

  let message = null;
  const native = isCapacitorNative();
  if (persisted === false) {
    message = '이 브라우저는 저장 공간이 부족하면 메모를 지울 수 있어요. 사이드바에서 JSON 백업을 해 두세요.';
  } else if (stale) {
    if (native) {
      message = lastBackup
        ? `마지막 백업 후 ${Math.floor((now - lastBackup) / DAY_MS)}일이 지났어요. OS 클라우드 자동 백업이 꺼져 있으므로 JSON 백업을 권장합니다.`
        : '기기에 영구 저장되지만 클라우드 자동 백업은 꺼져 있어요. 기기 변경·분실에 대비해 JSON 백업을 해 두세요.';
    } else {
      message = lastBackup
        ? `마지막 백업 후 ${Math.floor((now - lastBackup) / DAY_MS)}일이 지났어요. JSON 백업을 권장합니다.`
        : '아직 백업한 적이 없어요. 사이드바에서 JSON 백업을 해 두면 안전합니다.';
    }
  }
  if (message) writeTs(LAST_REMINDER_KEY, now);
  return message;
}
