/**
 * Strict schema validation, sanitization, and safe base64 image decoding
 * for LiteMemo JSON backups.
 *
 * Prevents untrusted/corrupted backup files from injecting arbitrary block
 * types, oversized fields, external fetch URLs, or non-image MIME payloads.
 */

import {
  detectImageMimeFromBytes,
  estimateBase64DecodedBytes,
  imagePathKey,
  sanitizeCodeLang,
  sanitizePinLock,
  sanitizeSafeId,
} from './security.js';

const SUPPORTED_BACKUP_VERSION = 1;
const MAX_NOTES = 10000;
const MAX_FOLDERS = 500;
const MAX_BLOCKS_PER_NOTE = 5000;
const MAX_IMAGES = 5000;
export const MAX_TEMPLATES = 200;
export const MAX_IMAGE_BYTES = 15 * 1024 * 1024; // 15 MB decoded limit per image
const MAX_IMAGE_BASE64_CHARS = Math.ceil(MAX_IMAGE_BYTES / 3) * 4;
const MAX_IMAGE_DATA_URL_CHARS =
  MAX_IMAGE_BASE64_CHARS + Math.ceil(MAX_IMAGE_BASE64_CHARS / 76) * 2 + 1024;

export const ALLOWED_BLOCK_TYPES = new Set([
  'paragraph',
  'h1',
  'h2',
  'h3',
  'todo',
  'bullet',
  'numbered',
  'toggle',
  'quote',
  'callout',
  'divider',
  'image',
  'code',
]);

export const ALLOWED_COVERS = new Set([
  '',
  'warm-paper',
  'sage-mist',
  'sky-fog',
  'rose-clay',
  'slate-ink',
]);

export const ALLOWED_IMAGE_MIMES = new Set([
  'image/webp',
  'image/jpeg',
  'image/png',
  'image/gif',
]);

const ALLOWED_FORMAT_LABELS = new Set(['WebP', 'JPEG', 'PNG', 'GIF']);

const DATA_URL_RE = /^data:(image\/(?:webp|jpeg|jpg|png|gif));base64,([A-Za-z0-9+/=\s]+)$/i;

function isPlainObject(val) {
  return val !== null && typeof val === 'object' && !Array.isArray(val);
}

function clampNonNegInt(val, max = Number.MAX_SAFE_INTEGER) {
  const n = Number(val);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.min(Math.floor(n), max);
}

function sanitizeId(raw, fallbackPrefix = 'id', index = 0) {
  return sanitizeSafeId(raw, fallbackPrefix, index);
}

function sanitizeImageBlockMeta(rawMeta) {
  if (!isPlainObject(rawMeta)) return null;
  const formatLabel =
    typeof rawMeta.formatLabel === 'string' && ALLOWED_FORMAT_LABELS.has(rawMeta.formatLabel)
      ? rawMeta.formatLabel
      : 'WebP';
  const originalSize = clampNonNegInt(rawMeta.originalSize);
  const compressedSize = clampNonNegInt(rawMeta.compressedSize);
  const savingsPercent = clampNonNegInt(rawMeta.savingsPercent, 99);
  const width = clampNonNegInt(rawMeta.width, 20000);
  const height = clampNonNegInt(rawMeta.height, 20000);
  return {
    formatLabel,
    originalSize,
    compressedSize,
    savingsPercent,
    width,
    height,
  };
}

export function sanitizeBlock(raw, index = 0) {
  if (!isPlainObject(raw)) return null;
  const id = sanitizeId(raw.id, 'blk', index);
  const rawType = typeof raw.type === 'string' ? raw.type : 'paragraph';
  const type = ALLOWED_BLOCK_TYPES.has(rawType) ? rawType : 'paragraph';

  if (type === 'divider') {
    return { id, type: 'divider', text: '' };
  }

  if (type === 'image') {
    if (typeof raw.imageId !== 'string' || !raw.imageId.trim()) return null;
    const imageId = sanitizeSafeId(raw.imageId, 'img', index);
    return {
      id,
      type: 'image',
      text: '',
      imageId,
      caption: typeof raw.caption === 'string' ? raw.caption.slice(0, 500) : '',
      meta: sanitizeImageBlockMeta(raw.meta),
    };
  }

  const block = {
    id,
    type,
    text: typeof raw.text === 'string' ? raw.text.slice(0, 100000) : '',
  };
  if (type === 'code') {
    block.lang = sanitizeCodeLang(raw.lang);
  } else if (type === 'todo') {
    block.checked = Boolean(raw.checked);
  } else if (type === 'callout') {
    const emoji = typeof raw.emoji === 'string' ? raw.emoji.trim().slice(0, 16) : '';
    block.emoji = emoji || '💡';
  } else if (type === 'toggle') {
    block.detail = typeof raw.detail === 'string' ? raw.detail.slice(0, 100000) : '';
    block.open = Boolean(raw.open);
  }
  return block;
}

export function sanitizeFolder(raw, index = 0) {
  if (!isPlainObject(raw)) return null;
  if (typeof raw.id !== 'string' || !raw.id.trim()) return null;
  if (typeof raw.name !== 'string') return null;
  const name = raw.name.trim().slice(0, 40);
  if (!name) return null;

  const id = sanitizeSafeId(raw.id, 'fld', index);
  const icon =
    typeof raw.icon === 'string' && raw.icon.trim()
      ? raw.icon.trim().slice(0, 16)
      : '📁';
  const order = clampNonNegInt(raw.order, 100000);
  const now = Date.now();
  const createdAt =
    typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt) && raw.createdAt > 0
      ? raw.createdAt
      : now;
  const updatedAt =
    typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) && raw.updatedAt > 0
      ? raw.updatedAt
      : createdAt;

  return {
    id,
    name,
    icon,
    order,
    createdAt,
    updatedAt,
  };
}

/**
 * Custom note template: title, icon, cover, tags and non-image blocks only.
 * Returns null when the record has no usable id or name.
 */
export function sanitizeTemplate(raw) {
  if (!isPlainObject(raw)) return null;
  if (typeof raw.id !== 'string' || !raw.id.trim()) return null;
  const name = typeof raw.name === 'string' ? raw.name.trim().slice(0, 40) : '';
  if (!name) return null;
  const note = sanitizeNote({
    ...raw,
    blocks: Array.isArray(raw.blocks) ? raw.blocks.filter((b) => b?.type !== 'image') : [],
  });
  return {
    id: sanitizeSafeId(raw.id, 'tpl', 0),
    name,
    title: note.title,
    icon: note.icon,
    cover: note.cover,
    tags: note.tags,
    blocks: note.blocks,
    createdAt: note.createdAt,
    updatedAt: note.updatedAt,
  };
}

export function sanitizeNote(raw) {
  if (!isPlainObject(raw)) return null;
  if (typeof raw.id !== 'string' || !raw.id.trim()) return null;

  const id = sanitizeSafeId(raw.id, 'note', 0);
  const title = typeof raw.title === 'string' ? raw.title.slice(0, 500) : '';
  const icon =
    typeof raw.icon === 'string' && raw.icon.trim()
      ? raw.icon.trim().slice(0, 16)
      : '📝';
  const cover =
    typeof raw.cover === 'string' && ALLOWED_COVERS.has(raw.cover) ? raw.cover : '';
  const folderId =
    typeof raw.folderId === 'string' && raw.folderId.trim()
      ? sanitizeSafeId(raw.folderId, 'fld', 0)
      : null;

  const tagsSet = new Set();
  if (Array.isArray(raw.tags)) {
    for (const t of raw.tags) {
      if (typeof t !== 'string') continue;
      const cleaned = t.replace(/^#+/, '').trim().slice(0, 24);
      if (cleaned) tagsSet.add(cleaned);
      if (tagsSet.size >= 50) break;
    }
  }

  const blocks = [];
  if (Array.isArray(raw.blocks)) {
    const limit = Math.min(raw.blocks.length, MAX_BLOCKS_PER_NOTE);
    for (let i = 0; i < limit; i++) {
      const sanitized = sanitizeBlock(raw.blocks[i], i);
      if (sanitized) blocks.push(sanitized);
    }
  }
  if (blocks.length === 0) {
    blocks.push({ id: sanitizeId('', 'blk', 0), type: 'paragraph', text: '' });
  }

  const now = Date.now();
  const createdAt =
    typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt) && raw.createdAt > 0
      ? raw.createdAt
      : now;
  const updatedAt =
    typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) && raw.updatedAt > 0
      ? raw.updatedAt
      : createdAt;

  const note = {
    id,
    title,
    icon,
    cover,
    folderId,
    tags: Array.from(tagsSet),
    pinned: Boolean(raw.pinned),
    trashed: Boolean(raw.trashed),
    archived: raw.archived === true,
    locked: raw.locked === true,
    blocks,
    createdAt,
    updatedAt,
  };
  if (note.trashed && Number.isFinite(raw.deletedAt) && raw.deletedAt > 0) {
    note.deletedAt = raw.deletedAt;
  }
  return note;
}

/**
 * Decodes a strict `data:image/(webp|jpeg|png|gif);base64,...` string directly
 * into a Blob without invoking `fetch()`.
 */
export function decodeSafeImageDataUrl(dataUrl) {
  if (typeof dataUrl !== 'string') {
    throw new Error('이미지 데이터가 문자열이 아닙니다.');
  }
  // Pre-parse guard: reject oversized strings before trim()/regex/whitespace-strip copies.
  // (Stored/backup per-image cap is MAX_IMAGE_BYTES; allow base64 + 76-column CRLF wrapping + header slack.)
  if (dataUrl.length > MAX_IMAGE_DATA_URL_CHARS) {
    throw new Error('이미지 크기가 허용 한도(15MB)를 초과합니다.');
  }
  const match = DATA_URL_RE.exec(dataUrl.trim());
  if (!match) {
    throw new Error('허용되지 않은 이미지 데이터 형식입니다.');
  }

  let mimeType = match[1].toLowerCase();
  if (mimeType === 'image/jpg') mimeType = 'image/jpeg';
  if (!ALLOWED_IMAGE_MIMES.has(mimeType)) {
    throw new Error('지원하지 않는 이미지 MIME 형식입니다.');
  }

  const base64 = match[2].replace(/\s+/g, '');
  const estimatedBytes = estimateBase64DecodedBytes(base64);
  if (estimatedBytes > MAX_IMAGE_BYTES) {
    throw new Error('이미지 크기가 허용 한도(15MB)를 초과합니다.');
  }

  const binary = atob(base64);
  if (binary.length > MAX_IMAGE_BYTES) {
    throw new Error('이미지 크기가 허용 한도(15MB)를 초과합니다.');
  }

  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }

  const detectedMime = detectImageMimeFromBytes(bytes);
  if (!detectedMime || !ALLOWED_IMAGE_MIMES.has(detectedMime)) {
    throw new Error('이미지 파일 시그니처가 유효하지 않습니다.');
  }

  return {
    blob: new Blob([bytes], { type: detectedMime }),
    mimeType: detectedMime,
  };
}

function sanitizeBackupImage(raw) {
  if (!isPlainObject(raw)) return null;
  if (typeof raw.id !== 'string' || !raw.id.trim()) return null;
  if (typeof raw.dataUrl !== 'string') return null;

  const decoded = decodeSafeImageDataUrl(raw.dataUrl);
  const compressedSize = decoded.blob.size;
  const originalSize = Math.max(compressedSize, clampNonNegInt(raw.originalSize));
  const now = Date.now();
  const createdAt =
    typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt) && raw.createdAt > 0
      ? raw.createdAt
      : now;

  return {
    id: sanitizeSafeId(raw.id, 'img', 0),
    noteId:
      typeof raw.noteId === 'string' && raw.noteId.trim()
        ? sanitizeSafeId(raw.noteId, 'note', 0)
        : '',
    mimeType: decoded.mimeType,
    originalSize,
    compressedSize,
    width: clampNonNegInt(raw.width, 20000),
    height: clampNonNegInt(raw.height, 20000),
    fileName: typeof raw.fileName === 'string' ? raw.fileName.slice(0, 255) : '',
    createdAt,
    blob: decoded.blob,
  };
}

function validateNotesEnvelope(payload) {
  if (!isPlainObject(payload)) {
    throw new Error('올바른 메모 라이트 백업 JSON 파일이 아닙니다.');
  }
  if (payload.app !== undefined && payload.app !== 'LiteMemo' && payload.app !== 'MemoLite') {
    throw new Error('메모 라이트 백업 파일 형식이 아닙니다.');
  }
  if (payload.version !== undefined && payload.version !== SUPPORTED_BACKUP_VERSION) {
    throw new Error(`지원하지 않는 백업 파일 버전(${payload.version})입니다.`);
  }
  if (!Array.isArray(payload.notes)) {
    throw new Error('백업 파일에 메모 목록(notes)이 없습니다.');
  }
  if (payload.notes.length > MAX_NOTES) {
    throw new Error(`메모 개수가 허용 한도(${MAX_NOTES}개)를 초과합니다.`);
  }
  if (payload.images !== undefined && !Array.isArray(payload.images)) {
    throw new Error('백업 파일의 이미지 목록(images) 형식이 올바르지 않습니다.');
  }
  if (Array.isArray(payload.images) && payload.images.length > MAX_IMAGES) {
    throw new Error(`이미지 개수가 허용 한도(${MAX_IMAGES}장)를 초과합니다.`);
  }
  if (payload.folders !== undefined && !Array.isArray(payload.folders)) {
    throw new Error('백업 파일의 폴더 목록(folders) 형식이 올바르지 않습니다.');
  }
  if (Array.isArray(payload.folders) && payload.folders.length > MAX_FOLDERS) {
    throw new Error(`폴더 개수가 허용 한도(${MAX_FOLDERS}개)를 초과합니다.`);
  }

  if (payload.customTemplates !== undefined && !Array.isArray(payload.customTemplates)) {
    throw new Error('백업 파일의 템플릿 목록(customTemplates) 형식이 올바르지 않습니다.');
  }
  if (Array.isArray(payload.customTemplates) && payload.customTemplates.length > MAX_TEMPLATES) {
    throw new Error(`템플릿 개수가 허용 한도(${MAX_TEMPLATES}개)를 초과합니다.`);
  }

  // `null` = backup predates templates, so a replace-restore must keep the local ones.
  let customTemplates = null;
  let skippedTemplates = 0;
  if (Array.isArray(payload.customTemplates)) {
    const byId = new Map();
    for (const raw of payload.customTemplates) {
      const clean = sanitizeTemplate(raw);
      if (clean && !byId.has(clean.id)) byId.set(clean.id, clean);
      else skippedTemplates++;
    }
    customTemplates = Array.from(byId.values());
  }

  const folders = [];
  let skippedFolders = 0;
  const seenFolderIds = new Set();
  if (Array.isArray(payload.folders)) {
    for (let i = 0; i < payload.folders.length; i++) {
      const cleanFolder = sanitizeFolder(payload.folders[i], i);
      if (!cleanFolder || seenFolderIds.has(cleanFolder.id)) {
        skippedFolders++;
      } else {
        seenFolderIds.add(cleanFolder.id);
        folders.push(cleanFolder);
      }
    }
  }

  const notes = [];
  let skippedNotes = 0;
  for (const rawNote of payload.notes) {
    const clean = sanitizeNote(rawNote);
    if (clean) notes.push(clean);
    else skippedNotes++;
  }

  if (payload.notes.length > 0 && notes.length === 0) {
    throw new Error('복원할 수 있는 유효한 메모가 없습니다.');
  }

  return {
    notes,
    folders,
    skippedNotes,
    skippedFolders,
    customTemplates,
    skippedTemplates,
    pinLock: sanitizePinLock(payload.pinLock),
  };
}

/**
 * Validates and sanitizes an entire parsed JSON backup payload.
 * Throws a descriptive Korean error if the top-level structure is invalid.
 */
export function validateBackupPayload(payload) {
  const envelope = validateNotesEnvelope(payload);
  const { notes, folders, skippedNotes, skippedFolders } = envelope;

  const images = [];
  let skippedImages = 0;
  if (Array.isArray(payload.images)) {
    for (const rawImg of payload.images) {
      try {
        const clean = sanitizeBackupImage(rawImg);
        if (clean) images.push(clean);
        else skippedImages++;
      } catch {
        skippedImages++;
      }
    }
  }

  return {
    notes,
    folders,
    images,
    skippedNotes,
    skippedFolders,
    skippedImages,
    customTemplates: envelope.customTemplates,
    skippedTemplates: envelope.skippedTemplates,
    pinLock: envelope.pinLock,
  };
}

/**
 * Validates a folder backup `notes.json` manifest (notes + image file descriptors).
 */
export function validateFolderNotesManifest(payload) {
  const envelope = validateNotesEnvelope(payload);
  const { notes, folders, skippedNotes, skippedFolders } = envelope;

  const images = [];
  let skippedImages = 0;
  if (Array.isArray(payload.images)) {
    for (const rawImg of payload.images) {
      if (!isPlainObject(rawImg) || typeof rawImg.id !== 'string' || !rawImg.id.trim()) {
        skippedImages++;
        continue;
      }
      const diskFile = typeof rawImg.diskFile === 'string' ? rawImg.diskFile.trim() : '';
      if (!diskFile || !/^[a-zA-Z0-9._-]{1,140}$/.test(diskFile) || diskFile.includes('..')) {
        skippedImages++;
        continue;
      }
      const rawMime = typeof rawImg.mimeType === 'string' ? rawImg.mimeType.toLowerCase() : 'image/webp';
      const mimeType = ALLOWED_IMAGE_MIMES.has(rawMime) ? rawMime : 'image/webp';
      const now = Date.now();
      const createdAt =
        typeof rawImg.createdAt === 'number' && Number.isFinite(rawImg.createdAt) && rawImg.createdAt > 0
          ? rawImg.createdAt
          : now;
      images.push({
        id: sanitizeSafeId(rawImg.id, 'img', 0),
        noteId:
          typeof rawImg.noteId === 'string' && rawImg.noteId.trim()
            ? sanitizeSafeId(rawImg.noteId, 'note', 0)
            : '',
        diskFile,
        mimeType,
        originalSize: clampNonNegInt(rawImg.originalSize),
        compressedSize: clampNonNegInt(rawImg.compressedSize),
        width: clampNonNegInt(rawImg.width, 20000),
        height: clampNonNegInt(rawImg.height, 20000),
        fileName: typeof rawImg.fileName === 'string' ? rawImg.fileName.slice(0, 255) : '',
        createdAt,
      });
    }
  }

  return {
    notes,
    folders,
    images,
    skippedNotes,
    skippedFolders,
    skippedImages,
    customTemplates: envelope.customTemplates,
    skippedTemplates: envelope.skippedTemplates,
    pinLock: envelope.pinLock,
  };
}

function collectImageBlockIds(notes) {
  const ids = new Set();
  for (const note of notes || []) {
    if (!Array.isArray(note?.blocks)) continue;
    for (const block of note.blocks) {
      if (block?.type === 'image' && typeof block.imageId === 'string' && block.imageId) {
        ids.add(block.imageId);
      }
    }
  }
  return ids;
}

function newRemappedImageId(takenKeys) {
  for (let i = 0; i < 20; i++) {
    const rand =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID().slice(0, 8)
        : Math.random().toString(36).slice(2, 10);
    const id = `img_${rand}`.toLowerCase();
    if (!takenKeys.has(imagePathKey(id))) return id;
  }
  return `img_${Date.now().toString(36)}_${takenKeys.size}`;
}

/**
 * Merge-restore protection: a backup image whose id collides with a local image that a
 * kept (non-imported) local note references must never overwrite that local image.
 * Colliding backup images get a fresh id and the imported notes' image blocks are
 * rewritten to it, so imported notes keep their own picture. Pure; inputs are not mutated.
 *
 * @param {Array} notesToImport notes that will be written (replace same-id local notes)
 * @param {Array} images backup image records about to be written
 * @param {Array} localNotes all notes currently stored locally
 * @param {Iterable<string>} localImageIds ids of images currently stored locally
 * @returns {{ notes: Array, images: Array, remapped: Map<string, string> }}
 */
export function remapCollidingImagesForMerge(notesToImport, images, localNotes, localImageIds) {
  const importNoteIds = new Set((notesToImport || []).map((n) => n.id));
  const protectedIds = collectImageBlockIds(
    (localNotes || []).filter((n) => !importNoteIds.has(n.id))
  );
  // Compare by on-disk path key (case-insensitive, 96-char truncated), not just exact id.
  const protectedKeys = new Set([...protectedIds].map(imagePathKey));
  const localKeys = new Set([...(localImageIds || [])].map(imagePathKey));
  const takenKeys = new Set([
    ...localKeys,
    ...[...protectedKeys],
    ...(images || []).map((img) => imagePathKey(img.id)),
  ]);
  const remapped = new Map();
  for (const img of images || []) {
    const key = imagePathKey(img.id);
    // Exact id of a kept note's image that is missing locally: restoring it overwrites nothing.
    const restoresMissing = protectedIds.has(img.id) && !localKeys.has(key);
    if (protectedKeys.has(key) && !restoresMissing && !remapped.has(img.id)) {
      const newId = newRemappedImageId(takenKeys);
      takenKeys.add(imagePathKey(newId));
      remapped.set(img.id, newId);
    }
  }
  if (remapped.size === 0) {
    return { notes: notesToImport, images, remapped };
  }
  const outNotes = (notesToImport || []).map((note) => {
    if (!Array.isArray(note?.blocks)) return note;
    let changed = false;
    const blocks = note.blocks.map((block) => {
      if (block?.type === 'image' && remapped.has(block.imageId)) {
        changed = true;
        return { ...block, imageId: remapped.get(block.imageId) };
      }
      return block;
    });
    return changed ? { ...note, blocks } : note;
  });
  const outImages = images.map((img) =>
    remapped.has(img.id) ? { ...img, id: remapped.get(img.id) } : img
  );
  return { notes: outNotes, images: outImages, remapped };
}
