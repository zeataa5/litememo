/**
 * Security utilities for LiteMemo (메모 라이트).
 * Pure ES module with zero external dependencies.
 *
 * Provides:
 * - Size & image dimension limits
 * - Deterministic safe ID & CSS attribute selector escaping
 * - Safe cross-platform filename sanitization
 * - Magic-byte image sniffing & SVG/markup blocking
 * - Safe URL extraction (http/https only, no embedded credentials)
 * - Web Crypto PBKDF2-SHA256 + AES-256-GCM encrypted JSON backup/restore
 */

export const MAX_BACKUP_PLAINTEXT_BYTES = 512 * 1024 * 1024; // 512 MB plaintext backup cap
export const MAX_ENCRYPTED_BACKUP_PLAINTEXT_BYTES = 128 * 1024 * 1024; // 128 MB plaintext cap for encrypted JSON backup
export const MAX_ENCRYPTED_BACKUP_CIPHERTEXT_BYTES = MAX_ENCRYPTED_BACKUP_PLAINTEXT_BYTES + 16; // includes 16-byte GCM auth tag
export const MAX_ENCRYPTED_BACKUP_FILE_BYTES =
  Math.ceil((MAX_ENCRYPTED_BACKUP_CIPHERTEXT_BYTES * 4) / 3) + 64 * 1024; // ~171 MB envelope cap
export const MAX_BACKUP_JSON_BYTES = Math.max(
  MAX_BACKUP_PLAINTEXT_BYTES,
  MAX_ENCRYPTED_BACKUP_FILE_BYTES
); // 512 MB import file-size limit
export const MAX_FOLDER_MANIFEST_BYTES = 64 * 1024 * 1024; // 64 MB text-only notes.json cap
export const MAX_INPUT_IMAGE_BYTES = 50 * 1024 * 1024; // 50 MB
export const MAX_IMAGE_PIXELS = 50000000; // 50M pixels
export const ENCRYPTED_BACKUP_FORMAT = 'litememo-encrypted-v1';
export const PBKDF2_ITERATIONS = 210000;
export const BACKUP_PASSWORD_MIN_LENGTH = 4; // hard minimum (no maximum)
export const BACKUP_PASSWORD_RECOMMENDED_LENGTH = 8; // shorter passwords trigger a confirm warning
export const NATIVE_SHARE_CACHE_CLEANUP_MS = 10 * 60 * 1000; // 10 min: share temp file delete timer & startup cleanup min age

/**
 * Classifies a backup password: 'too-short' (< min), 'weak' (min..recommended-1, needs confirm), 'ok'.
 */
export function getBackupPasswordStatus(password) {
  const len = typeof password === 'string' ? password.length : 0;
  if (len < BACKUP_PASSWORD_MIN_LENGTH) return 'too-short';
  if (len < BACKUP_PASSWORD_RECOMMENDED_LENGTH) return 'weak';
  return 'ok';
}

const MIN_PBKDF2_ITERATIONS = 100000;
const MAX_PBKDF2_ITERATIONS = 1000000;
const MAX_IMAGE_DIMENSION = 20000;
const ENCRYPTED_BACKUP_AAD = 'LiteMemo:litememo-encrypted-v1:1';
const WINDOWS_RESERVED_BASENAME_RE = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;
const URL_EXTRACT_RE = /https?:\/\/[^\s<>"'`]+/gi;
const BASE64_CHUNK_SIZE = 0x8000;

function isPlainObject(val) {
  return val !== null && typeof val === 'object' && !Array.isArray(val);
}

/**
 * Deterministically sanitizes an ID to `^[a-zA-Z0-9_-]{1,128}$`.
 * Identical dirty IDs (e.g. across `block.imageId` and `images[].id`) always map
 * to the exact same clean ID. Only generates a timestamp fallback when empty.
 */
export function sanitizeSafeId(raw, fallbackPrefix = 'id', index = 0) {
  if (typeof raw === 'string') {
    const cleaned = raw
      .trim()
      .replace(/[^a-zA-Z0-9_-]/g, '_')
      .slice(0, 128);
    if (cleaned) return cleaned;
  }
  const safePrefix =
    String(fallbackPrefix || 'id')
      .replace(/[^a-zA-Z0-9_-]/g, '_')
      .slice(0, 32) || 'id';
  const safeIndex = Number.isFinite(Number(index)) ? Math.max(0, Math.floor(Number(index))) : 0;
  return `${safePrefix}_${Date.now().toString(36)}_${safeIndex}`.slice(0, 128);
}

/**
 * On-disk file name segment for an image id (native Capacitor storage). Single source of truth
 * for the rule: non [A-Za-z0-9_-] chars become '_', truncated to 96 chars.
 */
export function imageFileSegment(id) {
  return String(id || 'img').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 96);
}

/**
 * Case-insensitive collision key for an image's on-disk file (iOS file systems are case-insensitive).
 * Two image ids with the same key may map to the same file.
 */
export function imagePathKey(id) {
  return imageFileSegment(id).toLowerCase();
}

/**
 * Safely escapes a value for use inside a CSS attribute selector (`[attr="..."]`).
 */
export function escapeCssAttrValue(value) {
  const str = String(value ?? '');
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(str);
  }
  return str.replace(/[^a-zA-Z0-9_-]/g, '\\$&');
}

/**
 * Sanitizes a user-supplied filename for safe cross-platform download and native cache storage.
 * Strips control chars, path separators, traversal sequences, reserved characters,
 * and guards Windows reserved device names (CON, PRN, AUX, NUL, COM1-9, LPT1-9).
 */
export function sanitizeFileName(
  rawName,
  { fallback = 'memo-lite', ext = '', maxLength = 80 } = {}
) {
  const cleanFallback =
    String(fallback || 'memo-lite')
      .replace(/[\x00-\x1f\x7f\\/:*?"<>|]/g, '')
      .replace(/\.{2,}/g, '')
      .replace(/^[.\s]+|[.\s]+$/g, '') || 'memo-lite';

  const cleanExt = String(ext || '')
    .replace(/^\.+/, '')
    .replace(/[^a-zA-Z0-9]/g, '')
    .toLowerCase();
  const extSuffix = cleanExt ? `.${cleanExt}` : '';
  const safeMaxLen = Math.max(
    extSuffix.length + 1,
    Number.isFinite(Number(maxLength)) ? Math.floor(Number(maxLength)) : 80
  );

  let name = String(rawName ?? '')
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/\.{2,}/g, '_')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s_]+|[.\s_]+$/g, '');

  if (cleanExt && name.toLowerCase().endsWith(extSuffix)) {
    name = name.slice(0, -extSuffix.length).replace(/[.\s_]+$/g, '');
  }

  if (!name) {
    name = cleanFallback;
  }

  // Guard Windows reserved device names (including with extensions like `nul.md` or `CON.txt`)
  const firstDot = name.indexOf('.');
  const basePart = firstDot === -1 ? name : name.slice(0, firstDot);
  if (WINDOWS_RESERVED_BASENAME_RE.test(basePart)) {
    name = `file_${name}`;
  }

  const maxBaseLen = safeMaxLen - extSuffix.length;
  if (name.length > maxBaseLen) {
    name = name.slice(0, maxBaseLen).replace(/[.\s_]+$/g, '') || cleanFallback.slice(0, maxBaseLen);
  }

  return `${name}${extSuffix}`;
}

/**
 * Strictly inspects magic bytes for PNG, JPEG, GIF, and WebP.
 * Returns the canonical MIME type or `null` for SVG, HTML, text, or unknown bytes.
 */
export function detectImageMimeFromBytes(bytes) {
  let u8;
  if (bytes instanceof Uint8Array) {
    u8 = bytes;
  } else if (bytes instanceof ArrayBuffer) {
    u8 = new Uint8Array(bytes);
  } else if (ArrayBuffer.isView(bytes)) {
    u8 = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  } else {
    return null;
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    u8.length >= 8 &&
    u8[0] === 0x89 &&
    u8[1] === 0x50 &&
    u8[2] === 0x4e &&
    u8[3] === 0x47 &&
    u8[4] === 0x0d &&
    u8[5] === 0x0a &&
    u8[6] === 0x1a &&
    u8[7] === 0x0a
  ) {
    return 'image/png';
  }

  // JPEG: FF D8 FF
  if (u8.length >= 3 && u8[0] === 0xff && u8[1] === 0xd8 && u8[2] === 0xff) {
    return 'image/jpeg';
  }

  // GIF: GIF87a or GIF89a
  if (
    u8.length >= 6 &&
    u8[0] === 0x47 &&
    u8[1] === 0x49 &&
    u8[2] === 0x46 &&
    u8[3] === 0x38 &&
    (u8[4] === 0x37 || u8[4] === 0x39) &&
    u8[5] === 0x61
  ) {
    return 'image/gif';
  }

  // WebP: RIFF....WEBP
  if (
    u8.length >= 12 &&
    u8[0] === 0x52 &&
    u8[1] === 0x49 &&
    u8[2] === 0x46 &&
    u8[3] === 0x46 &&
    u8[8] === 0x57 &&
    u8[9] === 0x45 &&
    u8[10] === 0x42 &&
    u8[11] === 0x50
  ) {
    return 'image/webp';
  }

  return null;
}

/**
 * Reads only the first 16 bytes of a Blob/File to detect its real image MIME type.
 */
export async function detectImageMimeFromBlob(blob) {
  if (!blob || typeof blob.slice !== 'function') return null;
  const buf = await blob.slice(0, 16).arrayBuffer();
  return detectImageMimeFromBytes(new Uint8Array(buf));
}

/**
 * Reads only the first 256 bytes of a Blob/File to detect SVG, XML, or HTML markup
 * (even when renamed to `.png` or `.jpg`), while allowing valid binary photos (e.g. HEIC/HEIF).
 */
export async function isSvgOrMarkupFile(blob) {
  if (!blob || typeof blob.slice !== 'function') return false;
  const buf = await blob.slice(0, 256).arrayBuffer();
  const u8 = new Uint8Array(buf);
  let head;
  if (typeof TextDecoder === 'function') {
    head = new TextDecoder('utf-8', { fatal: false }).decode(u8);
  } else {
    head = String.fromCharCode(...u8);
  }
  const normalized = head.replace(/^\uFEFF/, '').trim().toLowerCase();
  if (!normalized) return false;
  return (
    normalized.startsWith('<svg') ||
    normalized.startsWith('<?xml') ||
    normalized.startsWith('<!doctype') ||
    normalized.startsWith('<html') ||
    normalized.includes('<svg') ||
    normalized.includes('<?xml') ||
    normalized.includes('<!doctype') ||
    normalized.includes('<html')
  );
}

/**
 * Validates decoded image dimensions against pixel-flood / decompression bomb limits.
 */
export function validateImageDimensions(width, height) {
  if (
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    throw new Error('올바르지 않은 이미지 크기입니다.');
  }
  if (width > MAX_IMAGE_DIMENSION || height > MAX_IMAGE_DIMENSION) {
    throw new Error(
      `이미지 가로/세로 크기(${width}×${height})가 허용 한도(${MAX_IMAGE_DIMENSION}px)를 초과합니다.`
    );
  }
  if (width * height > MAX_IMAGE_PIXELS) {
    throw new Error('이미지 해상도가 너무 커서 처리할 수 없습니다. (최대 5,000만 화소)');
  }
}

/**
 * Estimates decoded bytes of a base64 string from its character length alone
 * (no decoding / no copy). Ignores whitespace-free assumption: callers that may
 * hold whitespace get a safe over-estimate.
 */
export function estimateBase64DecodedBytes(input) {
  // Accepts the base64 string itself (padding-aware) or just its length (upper bound).
  const isString = typeof input === 'string';
  const length = isString ? input.length : input;
  if (!Number.isFinite(length) || length <= 0) return 0;
  let padding = 0;
  if (isString) {
    if (input.endsWith('==')) padding = 2;
    else if (input.endsWith('=')) padding = 1;
  }
  return Math.max(0, Math.floor((length * 3) / 4) - padding);
}

/**
 * Pre-decode size guard for raw (camera/album/file picker) image input.
 * Uses MAX_INPUT_IMAGE_BYTES (50MB, generous for 6-12MB phone photos) —
 * distinct from the stored/backup per-image cap (MAX_IMAGE_BYTES, 15MB).
 * Must run BEFORE Image()/createImageBitmap()/canvas decoding.
 */
export function assertInputImageSize(sizeBytes) {
  if (!Number.isFinite(sizeBytes) || sizeBytes <= 0) {
    throw new Error('유효한 이미지 파일이 아닙니다.');
  }
  if (sizeBytes > MAX_INPUT_IMAGE_BYTES) {
    const mb = Math.round(MAX_INPUT_IMAGE_BYTES / (1024 * 1024));
    throw new Error(`이미지 파일 크기가 허용 한도(${mb}MB)를 초과합니다.`);
  }
}

/**
 * Validates that a File/Blob exists, is non-empty, and does not exceed `maxBytes`
 * before reading it into memory.
 */
export function assertBackupFileSize(file, maxBytes, label = '파일') {
  if (!file || typeof file.size !== 'number') {
    throw new Error(`${label}을(를) 찾을 수 없습니다.`);
  }
  if (file.size <= 0) {
    throw new Error(`${label}이(가) 비어 있습니다.`);
  }
  if (file.size > maxBytes) {
    const mb = Math.round((maxBytes / (1024 * 1024)) * 10) / 10;
    throw new Error(`${label} 크기가 허용 한도(${mb}MB)를 초과합니다.`);
  }
}

/**
 * Extracts up to 3 unique, safe HTTP/HTTPS URLs from text blocks.
 * Rejects non-HTTP(S) schemes and URLs containing embedded credentials (`user:pass@host`).
 */
export function extractSafeUrls(...texts) {
  const seen = new Set();
  const results = [];
  for (const text of texts) {
    if (typeof text !== 'string' || !text.includes('http')) continue;
    const matches = text.match(URL_EXTRACT_RE);
    if (!matches) continue;
    for (let raw of matches) {
      raw = raw.replace(/[),.;!?'"”’\]}]+$/g, '');
      try {
        const parsed = new URL(raw);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
        if (parsed.username || parsed.password) continue;
        const href = parsed.href;
        if (seen.has(href)) continue;
        seen.add(href);
        const host = parsed.hostname.replace(/^www\./, '');
        const path = parsed.pathname === '/' ? '' : parsed.pathname;
        const rawLabel = `${host}${path}`;
        const label = rawLabel.length > 36 ? `${rawLabel.slice(0, 35)}…` : rawLabel;
        results.push({ href, label });
        if (results.length >= 3) return results;
      } catch {
        /* ignore malformed URL */
      }
    }
  }
  return results;
}

/* ==================== ENCRYPTED JSON BACKUP (WEB CRYPTO) ==================== */

export function supportsBackupEncryption() {
  return (
    typeof crypto !== 'undefined' &&
    Boolean(crypto.subtle) &&
    typeof crypto.getRandomValues === 'function'
  );
}

export function isEncryptedBackupEnvelope(payload) {
  return (
    isPlainObject(payload) &&
    payload.app === 'LiteMemo' &&
    payload.format === ENCRYPTED_BACKUP_FORMAT &&
    payload.version === 1
  );
}

function bytesToBase64(bytes) {
  const chunks = [];
  for (let i = 0; i < bytes.length; i += BASE64_CHUNK_SIZE) {
    const slice = bytes.subarray(i, i + BASE64_CHUNK_SIZE);
    chunks.push(String.fromCharCode(...slice));
  }
  return btoa(chunks.join(''));
}

function base64ToBytes(b64) {
  if (typeof b64 !== 'string' || !b64.trim()) {
    throw new Error('암호화된 데이터 인코딩이 올바르지 않습니다.');
  }
  const binary = atob(b64.replace(/\s+/g, ''));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function deriveAesGcmKey(password, salt, iterations, usages) {
  const encoder = new TextEncoder();
  const baseKey = await crypto.subtle.importKey(
    'raw',
    encoder.encode(password),
    { name: 'PBKDF2' },
    false,
    ['deriveKey']
  );
  return crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      hash: 'SHA-256',
      salt,
      iterations,
    },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    usages
  );
}

/**
 * Encrypts a plaintext JSON backup string with PBKDF2-SHA256 (210,000 iterations)
 * and AES-256-GCM using authenticated AAD.
 */
export async function encryptBackupText(plainJsonString, password) {
  if (!supportsBackupEncryption()) {
    throw new Error('이 환경에서는 암호화 백업(Web Crypto API)을 지원하지 않습니다.');
  }
  if (typeof plainJsonString !== 'string' || !plainJsonString) {
    throw new Error('암호화할 백업 데이터가 비어 있습니다.');
  }
  if (typeof password !== 'string' || password.length < BACKUP_PASSWORD_MIN_LENGTH) {
    throw new Error(`암호화 비밀번호는 ${BACKUP_PASSWORD_MIN_LENGTH}자 이상 입력해 주세요.`);
  }

  const encoder = new TextEncoder();
  const plainBytes = encoder.encode(plainJsonString);
  if (plainBytes.length > MAX_ENCRYPTED_BACKUP_PLAINTEXT_BYTES) {
    const mb = Math.round(MAX_ENCRYPTED_BACKUP_PLAINTEXT_BYTES / (1024 * 1024));
    throw new Error(
      `암호화 JSON 백업은 최대 ${mb}MB까지만 지원합니다. 일반 평문 백업 또는 로컬 폴더 자동 백업을 이용해 주세요.`
    );
  }
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const aad = encoder.encode(ENCRYPTED_BACKUP_AAD);
  const key = await deriveAesGcmKey(password, salt, PBKDF2_ITERATIONS, ['encrypt']);

  const cipherBuf = await crypto.subtle.encrypt(
    {
      name: 'AES-GCM',
      iv,
      additionalData: aad,
    },
    key,
    plainBytes
  );

  return {
    app: 'LiteMemo',
    format: ENCRYPTED_BACKUP_FORMAT,
    version: 1,
    kdf: 'PBKDF2-SHA256',
    iterations: PBKDF2_ITERATIONS,
    cipher: 'AES-256-GCM',
    salt: bytesToBase64(salt),
    iv: bytesToBase64(iv),
    ciphertext: bytesToBase64(new Uint8Array(cipherBuf)),
  };
}

/**
 * Validates and decrypts an encrypted LiteMemo JSON backup envelope.
 * Returns the parsed plaintext backup JSON object.
 */
export async function decryptBackupEnvelope(envelope, password) {
  if (!supportsBackupEncryption()) {
    throw new Error('이 환경에서는 암호화 백업 복호화(Web Crypto API)를 지원하지 않습니다.');
  }
  if (!isEncryptedBackupEnvelope(envelope)) {
    throw new Error('올바른 암호화 백업 파일 형식이 아닙니다.');
  }
  if (typeof password !== 'string' || password.length === 0) {
    throw new Error('비밀번호를 입력해 주세요.');
  }
  if (envelope.kdf !== 'PBKDF2-SHA256' || envelope.cipher !== 'AES-256-GCM') {
    throw new Error('지원하지 않는 암호화 방식입니다.');
  }
  if (
    !Number.isInteger(envelope.iterations) ||
    envelope.iterations < MIN_PBKDF2_ITERATIONS ||
    envelope.iterations > MAX_PBKDF2_ITERATIONS
  ) {
    throw new Error('암호화 반복 횟수(iterations)가 허용 범위를 벗어났습니다.');
  }

  let salt;
  let iv;
  let ciphertext;
  try {
    salt = base64ToBytes(envelope.salt);
    iv = base64ToBytes(envelope.iv);
    ciphertext = base64ToBytes(envelope.ciphertext);
  } catch {
    throw new Error('비밀번호가 틀렸거나 암호화된 백업 파일이 손상되었습니다.');
  }

  if (
    salt.length !== 16 ||
    iv.length !== 12 ||
    ciphertext.length <= 16 ||
    ciphertext.length > MAX_ENCRYPTED_BACKUP_CIPHERTEXT_BYTES
  ) {
    throw new Error('비밀번호가 틀렸거나 암호화된 백업 파일이 손상되었습니다.');
  }

  try {
    const encoder = new TextEncoder();
    const aad = encoder.encode(ENCRYPTED_BACKUP_AAD);
    const key = await deriveAesGcmKey(password, salt, envelope.iterations, ['decrypt']);
    const plainBuf = await crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv,
        additionalData: aad,
      },
      key,
      ciphertext
    );
    const plainText = new TextDecoder('utf-8', { fatal: true }).decode(plainBuf);
    return JSON.parse(plainText);
  } catch {
    throw new Error('비밀번호가 틀렸거나 암호화된 백업 파일이 손상되었습니다.');
  }
}

/* ==================== NOTE LOCK PIN ==================== */

export const PIN_PATTERN = /^\d{4,8}$/;
export const PIN_MAX_FAILURES = 5;
export const PIN_LOCKOUT_MS = 30000;

const PIN_SALT_RE = /^[A-Za-z0-9+/]{22}==$/; // 16 bytes
const PIN_HASH_RE = /^[A-Za-z0-9+/]{43}=$/; // 32 bytes

/** `{ salt, hash, iterations }` when well-formed, else null. Extra keys are dropped. */
export function sanitizePinLock(raw) {
  if (!isPlainObject(raw)) return null;
  const { salt, hash, iterations } = raw;
  if (typeof salt !== 'string' || !PIN_SALT_RE.test(salt)) return null;
  if (typeof hash !== 'string' || !PIN_HASH_RE.test(hash)) return null;
  if (
    !Number.isInteger(iterations) ||
    iterations < MIN_PBKDF2_ITERATIONS ||
    iterations > MAX_PBKDF2_ITERATIONS
  ) {
    return null;
  }
  return { salt, hash, iterations };
}

async function derivePinHash(pin, salt, iterations) {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(pin),
    { name: 'PBKDF2' },
    false,
    ['deriveBits']
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
    key,
    256
  );
  return bytesToBase64(new Uint8Array(bits));
}

export async function createPinLock(pin) {
  if (!PIN_PATTERN.test(pin)) throw new Error('PIN은 4~8자리 숫자로 입력해 주세요.');
  const salt = crypto.getRandomValues(new Uint8Array(16));
  return {
    salt: bytesToBase64(salt),
    hash: await derivePinHash(pin, salt, PBKDF2_ITERATIONS),
    iterations: PBKDF2_ITERATIONS,
  };
}

export async function verifyPin(pin, pinLock) {
  const lock = sanitizePinLock(pinLock);
  if (!lock || typeof pin !== 'string' || !PIN_PATTERN.test(pin)) return false;
  const actual = await derivePinHash(pin, base64ToBytes(lock.salt), lock.iterations);
  let diff = 0;
  for (let i = 0; i < lock.hash.length; i++) diff |= lock.hash.charCodeAt(i) ^ actual.charCodeAt(i);
  return diff === 0;
}

/** Consecutive-failure backoff. `storage` (optional) keeps it across reloads. */
export class PinThrottle {
  constructor({ now = () => Date.now(), storage = null, key = 'litememo_pin_throttle' } = {}) {
    this.now = now;
    this.storage = storage;
    this.key = key;
    this.failures = 0;
    this.until = 0;
    try {
      const saved = JSON.parse(storage?.getItem(key) || 'null');
      this.failures = Number(saved?.failures) || 0;
      this.until = Number(saved?.until) || 0;
    } catch {
      /* ignore unreadable state */
    }
  }

  remainingMs() {
    return Math.max(0, Math.min(PIN_LOCKOUT_MS, this.until - this.now()));
  }

  fail() {
    this.failures += 1;
    if (this.failures >= PIN_MAX_FAILURES) {
      this.failures = 0;
      this.until = this.now() + PIN_LOCKOUT_MS;
    }
    this._persist();
  }

  succeed() {
    this.failures = 0;
    this.until = 0;
    this._persist();
  }

  _persist() {
    try {
      this.storage?.setItem(this.key, JSON.stringify({ failures: this.failures, until: this.until }));
    } catch {
      /* storage unavailable */
    }
  }
}

/** Code block language label: a short, markdown-fence-safe token. */
export function sanitizeCodeLang(raw) {
  return String(raw ?? '')
    .replace(/[^A-Za-z0-9+#._-]/g, '')
    .slice(0, 20);
}
