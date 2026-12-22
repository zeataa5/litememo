/**
 * Capacitor Native Bridge helpers for LiteMemo.
 *
 * Keeps all native plugin interactions (Camera, App backButton, Keyboard,
 * Filesystem + Share) isolated in one place with graceful web fallbacks.
 */

import { isCapacitorNative } from './storage/index.js';
import {
  NATIVE_SHARE_CACHE_CLEANUP_MS,
  assertInputImageSize,
  estimateBase64DecodedBytes,
  sanitizeFileName,
} from './security.js';

const NATIVE_TEMP_FILE_RE = /^(?:memo-lite-backup-.*\.json|memo-lite-share-.*)$/i;

function getCap() {
  return typeof window !== 'undefined' ? window.Capacitor : null;
}

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const s = String(reader.result || '');
      const idx = s.indexOf(',');
      resolve(idx >= 0 ? s.slice(idx + 1) : s);
    };
    reader.onerror = () => reject(reader.error || new Error('인코딩 실패'));
    reader.readAsDataURL(blob);
  });
}

function base64ToBlob(rawBase64, mimeType = 'image/jpeg') {
  const s = String(rawBase64 || '');
  const idx = s.indexOf(',');
  const clean = (idx >= 0 ? s.slice(idx + 1) : s).replace(/\s+/g, '');
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: mimeType });
}

function isUserCancelledError(err) {
  const msg = String(err?.message || err || '').toLowerCase();
  return (
    msg.includes('cancel') ||
    msg.includes('dismiss') ||
    msg.includes('no image') ||
    msg.includes('user denied') === false && msg.includes('aborted')
  );
}

/**
 * Picks or captures photos using `@capacitor/camera` when running natively.
 * Returns:
 * - `null` when not running on Capacitor native (caller should fall back to `<input type="file">`)
 * - `[]` when the user cancelled the native picker
 * - `File[]` ready for `compressImageToWebP`
 *
 * @param {'camera' | 'album'} source
 * @returns {Promise<File[] | null>}
 */
export async function pickNativePhotos(source = 'album') {
  const cap = getCap();
  const Camera = cap?.Plugins?.Camera;
  if (!isCapacitorNative(cap) || !Camera) {
    return null;
  }

  try {
    // Multi-select album picker when available
    if (source === 'album' && typeof Camera.pickImages === 'function') {
      const res = await Camera.pickImages({
        quality: 90,
        limit: 10,
      });
      const photos = Array.isArray(res?.photos) ? res.photos : [];
      const files = [];
      for (let i = 0; i < photos.length; i++) {
        const photo = photos[i];
        const file = await photoResultToFile(photo, `album_${Date.now()}_${i}`);
        if (file) files.push(file);
      }
      return files;
    }

    if (typeof Camera.getPhoto !== 'function') return null;
    const photo = await Camera.getPhoto({
      source: source === 'camera' ? 'CAMERA' : 'PHOTOS',
      resultType: 'uri',
      quality: 90,
      correctOrientation: true,
      allowEditing: false,
    });
    const file = await photoResultToFile(photo, `${source}_${Date.now()}`);
    return file ? [file] : [];
  } catch (err) {
    if (isUserCancelledError(err)) {
      return [];
    }
    throw err;
  }
}

async function photoResultToFile(photo, baseName) {
  if (!photo) return null;
  const ext = (photo.format || 'jpeg').toLowerCase().replace('jpg', 'jpeg');
  const mime = `image/${ext === 'png' || ext === 'webp' || ext === 'gif' ? ext : 'jpeg'}`;

  if (photo.webPath) {
    const res = await fetch(photo.webPath);
    // Pre-read guard: reject oversized originals via Content-Length before buffering.
    const declaredLen = Number(res.headers?.get?.('content-length'));
    if (Number.isFinite(declaredLen) && declaredLen > 0) assertInputImageSize(declaredLen);
    const blob = await res.blob();
    assertInputImageSize(blob.size);
    const finalMime = blob.type && blob.type.startsWith('image/') ? blob.type : mime;
    return new File([blob], `${baseName}.${ext}`, { type: finalMime });
  }

  if (photo.base64String) {
    assertInputImageSize(estimateBase64DecodedBytes(String(photo.base64String).length));
    const blob = base64ToBlob(photo.base64String, mime);
    return new File([blob], `${baseName}.${ext}`, { type: mime });
  }

  return null;
}

/**
 * Shares or downloads a binary Blob (e.g. compressed WebP image) cleanly
 * on Capacitor native (Filesystem CACHE + Share) or web (download link / Web Share).
 */
export async function shareOrDownloadBlob({ blob, fileName, title = '메모 라이트 이미지' }) {
  if (!blob) throw new Error('저장할 데이터가 없습니다.');
  const safeFileName = sanitizeFileName(fileName, { fallback: 'memo-lite-image' });
  const cap = getCap();

  if (isCapacitorNative(cap) && cap?.Plugins?.Filesystem && cap?.Plugins?.Share) {
    const cacheFileName = safeFileName.toLowerCase().startsWith('memo-lite-share-')
      ? safeFileName
      : sanitizeFileName(`memo-lite-share-${safeFileName}`, { fallback: 'memo-lite-share-image' });
    const base64 = await blobToBase64(blob);
    let wroteFile = false;
    try {
      const written = await cap.Plugins.Filesystem.writeFile({
        path: cacheFileName,
        data: base64,
        directory: 'CACHE',
      });
      wroteFile = true;
      await cap.Plugins.Share.share({
        title,
        url: written.uri,
        dialogTitle: `${title} 저장 / 공유`,
      });
      setTimeout(() => {
        cap.Plugins.Filesystem.deleteFile({ path: cacheFileName, directory: 'CACHE' }).catch(() => {});
      }, NATIVE_SHARE_CACHE_CLEANUP_MS);
      return 'shared';
    } catch (err) {
      if (wroteFile) {
        cap.Plugins.Filesystem.deleteFile({ path: cacheFileName, directory: 'CACHE' }).catch(() => {});
      }
      throw err;
    }
  }

  // Standard browser download (most reliable across desktop & mobile web)
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = safeFileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return 'downloaded';
}

/**
 * Best-effort cleanup of leftover temporary backup/share files in Capacitor `CACHE`.
 * Safe to invoke on startup; ignores any platform/filesystem errors.
 */
export async function cleanupNativeShareCache() {
  const cap = getCap();
  const Filesystem = cap?.Plugins?.Filesystem;
  if (
    !isCapacitorNative(cap) ||
    typeof Filesystem?.readdir !== 'function' ||
    typeof Filesystem?.deleteFile !== 'function'
  ) {
    return 0;
  }

  let deleted = 0;
  try {
    const res = await Filesystem.readdir({ path: '', directory: 'CACHE' });
    const entries = Array.isArray(res?.files) ? res.files : [];
    for (const entry of entries) {
      const name = typeof entry === 'string' ? entry : entry?.name;
      if (typeof name !== 'string' || !NATIVE_TEMP_FILE_RE.test(name)) continue;
      // Skip files younger than the cleanup window (may still be in use by a share target).
      const mtime = typeof entry === 'object' ? Number(entry?.mtime) : NaN;
      if (Number.isFinite(mtime) && mtime > 0 && Date.now() - mtime < NATIVE_SHARE_CACHE_CLEANUP_MS) {
        continue;
      }
      try {
        await Filesystem.deleteFile({ path: name, directory: 'CACHE' });
        deleted += 1;
      } catch {
        /* ignore individual cleanup error */
      }
    }
  } catch {
    /* ignore readdir error */
  }
  return deleted;
}

/**
 * Shares plain text via native Capacitor Share, Web Share API, or clipboard fallback.
 * @returns {Promise<'shared' | 'copied'>}
 */
export async function shareOrCopyText({ title, text }) {
  const cap = getCap();

  if (isCapacitorNative(cap) && cap?.Plugins?.Share) {
    await cap.Plugins.Share.share({ title, text, dialogTitle: title });
    return 'shared';
  }

  if (typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
    try {
      await navigator.share({ title, text });
      return 'shared';
    } catch (err) {
      if (isUserCancelledError(err)) return 'shared';
    }
  }

  await copyTextToClipboard(text);
  return 'copied';
}

/**
 * Copies text to clipboard with a safe fallback for older WebViews.
 */
export async function copyTextToClipboard(text) {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
      /* fall back to execCommand below */
    }
  }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.top = '-9999px';
  document.body.appendChild(ta);
  ta.select();
  document.execCommand('copy');
  ta.remove();
}

/**
 * Binds Android hardware/gesture back button handling for Capacitor native apps.
 * Closes open overlays in priority order; double-tap awaits `onBeforeExit` before exiting.
 *
 * @param {() => boolean} tryCloseTopOverlay - Returns true if an overlay was closed
 * @param {(msg: string) => void} onToast
 * @param {() => Promise<void> | void} [onBeforeExit] - Optional flush hook before app exit
 */
export function bindNativeBackButton(tryCloseTopOverlay, onToast, onBeforeExit) {
  const cap = getCap();
  const App = cap?.Plugins?.App;
  if (!isCapacitorNative(cap) || typeof App?.addListener !== 'function') {
    return null;
  }

  let lastBackAt = 0;
  let exiting = false;
  return App.addListener('backButton', async () => {
    if (exiting) return;
    if (tryCloseTopOverlay()) {
      lastBackAt = 0;
      return;
    }
    const now = Date.now();
    if (now - lastBackAt < 2000) {
      exiting = true;
      try {
        if (typeof onBeforeExit === 'function') {
          let timerId = null;
          try {
            await Promise.race([
              Promise.resolve()
                .then(() => onBeforeExit())
                .catch((err) => {
                  console.error('Error during onBeforeExit:', err);
                }),
              new Promise((resolve) => {
                timerId = setTimeout(resolve, 2500);
              }),
            ]);
          } finally {
            if (timerId !== null) clearTimeout(timerId);
          }
        }
      } finally {
        try {
          if (typeof App.exitApp === 'function') {
            await App.exitApp();
          } else {
            exiting = false;
          }
        } catch (err) {
          console.error('Error during App.exitApp:', err);
          exiting = false;
        }
      }
      return;
    }
    lastBackAt = now;
    onToast?.('한 번 더 누르면 앱이 종료됩니다.');
  });
}

/**
 * Forwards native Capacitor Keyboard show/hide lifecycle events to a single
 * viewport coordinator instead of mutating CSS variables directly.
 *
 * @param {{ onShow?: (keyboardHeight: number) => void, onHide?: () => void }} [handlers]
 */
export function bindNativeKeyboardSync({ onShow, onHide } = {}) {
  const cap = getCap();
  const Keyboard = cap?.Plugins?.Keyboard;
  if (!isCapacitorNative(cap) || typeof Keyboard?.addListener !== 'function') {
    return null;
  }

  const handleShow = (info) => {
    const h = Number(info?.keyboardHeight) || 0;
    onShow?.(h);
  };
  const handleHide = () => {
    onHide?.();
  };

  const listeners = [
    Keyboard.addListener('keyboardWillShow', handleShow),
    Keyboard.addListener('keyboardDidShow', handleShow),
    Keyboard.addListener('keyboardWillHide', handleHide),
    Keyboard.addListener('keyboardDidHide', handleHide),
  ];

  return () => {
    for (const handlePromise of listeners) {
      Promise.resolve(handlePromise)
        .then((handle) => handle?.remove?.())
        .catch(() => {});
    }
  };
}

/**
 * Best-effort dismisses the native software keyboard on Capacitor devices.
 */
export async function hideNativeKeyboard() {
  const cap = getCap();
  const Keyboard = cap?.Plugins?.Keyboard;
  if (!isCapacitorNative(cap) || typeof Keyboard?.hide !== 'function') {
    return;
  }
  try {
    await Keyboard.hide();
  } catch {
    /* ignore hide errors */
  }
}
