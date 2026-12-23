/**
 * Capacitor Native StorageAdapter for LiteMemo (라이트메모).
 *
 * Uses:
 * - `@capacitor-community/sqlite` (`Capacitor.Plugins.CapacitorSQLite`) for
 *   structured `notes` and lightweight `image_meta` tables
 * - `@capacitor/filesystem` (`Capacitor.Plugins.Filesystem`) for binary WebP
 *   image files stored in:
 *   - iOS: `LIBRARY_NO_CLOUD` (`Library/NoCloud/litememo_images/`), matching
 *     `@capacitor-community/sqlite` 6.0.2 (`Library/CapacitorDatabase`, which
 *     sets `isExcludedFromBackup = true`) so iCloud restore never restores
 *     orphaned photos without notes
 *   - Android: `DATA` (`litememo_images/`), excluded alongside SQLite via
 *     `android:allowBackup="false"` and `data_extraction_rules.xml`
 *
 * Because binary images live as files on disk and render through
 * `Capacitor.convertFileSrc(uri)`, rendering and stats queries never load
 * image bytes into JS memory.
 */

import { imageFileSegment } from '../security.js';
import { sortFolderRecords, sortNoteRecords, toImageMeta } from './adapter.js';

const DEFAULT_DB_NAME = 'litememo';
const IMAGE_DIR = 'litememo_images';
const DIRECTORY_DATA = 'DATA';
const DIRECTORY_LIBRARY_NO_CLOUD = 'LIBRARY_NO_CLOUD';

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS notes (
  id TEXT PRIMARY KEY NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  icon TEXT NOT NULL DEFAULT '📝',
  cover TEXT NOT NULL DEFAULT '',
  folder_id TEXT DEFAULT NULL,
  tags_json TEXT NOT NULL DEFAULT '[]',
  pinned INTEGER NOT NULL DEFAULT 0,
  trashed INTEGER NOT NULL DEFAULT 0,
  blocks_json TEXT NOT NULL DEFAULT '[]',
  archived INTEGER NOT NULL DEFAULT 0,
  locked INTEGER NOT NULL DEFAULT 0,
  deleted_at INTEGER DEFAULT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_notes_updated ON notes(updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_notes_trashed ON notes(trashed);

CREATE TABLE IF NOT EXISTS folders (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  icon TEXT NOT NULL DEFAULT '📁',
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_folders_order ON folders(sort_order ASC, created_at ASC);

CREATE TABLE IF NOT EXISTS app_meta (
  key TEXT PRIMARY KEY NOT NULL,
  value_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS templates (
  id TEXT PRIMARY KEY NOT NULL,
  data_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS image_meta (
  id TEXT PRIMARY KEY NOT NULL,
  note_id TEXT NOT NULL DEFAULT '',
  file_path TEXT NOT NULL,
  mime_type TEXT NOT NULL DEFAULT 'image/webp',
  original_size INTEGER NOT NULL DEFAULT 0,
  compressed_size INTEGER NOT NULL DEFAULT 0,
  width INTEGER NOT NULL DEFAULT 0,
  height INTEGER NOT NULL DEFAULT 0,
  file_name TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_image_meta_note ON image_meta(note_id);
`;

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

function safeFileSegment(id) {
  return imageFileSegment(id);
}

function buildImageFilePath(imageId, mimeType) {
  return `${IMAGE_DIR}/${safeFileSegment(imageId)}.${extFromMime(mimeType)}`;
}

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || '');
      const commaIdx = result.indexOf(',');
      resolve(commaIdx >= 0 ? result.slice(commaIdx + 1) : result);
    };
    reader.onerror = () => reject(reader.error || new Error('Blob 인코딩 실패'));
    reader.readAsDataURL(blob);
  });
}

function base64ToBlob(rawBase64, mimeType = 'image/webp') {
  const str = String(rawBase64 || '');
  const commaIdx = str.indexOf(',');
  const clean = (commaIdx >= 0 ? str.slice(commaIdx + 1) : str).replace(/\s+/g, '');
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: mimeType });
}

function safeParseJsonArray(raw) {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function rowToNote(row) {
  return {
    id: row.id,
    title: row.title || '',
    icon: row.icon || '📝',
    cover: row.cover || '',
    folderId: typeof row.folder_id === 'string' && row.folder_id.trim() ? row.folder_id : null,
    tags: safeParseJsonArray(row.tags_json),
    pinned: Boolean(row.pinned),
    trashed: Boolean(row.trashed),
    archived: Boolean(row.archived),
    locked: Boolean(row.locked),
    ...(Number(row.deleted_at) > 0 ? { deletedAt: Number(row.deleted_at) } : {}),
    blocks: safeParseJsonArray(row.blocks_json),
    createdAt: Number(row.created_at) || 0,
    updatedAt: Number(row.updated_at) || 0,
  };
}

function noteToParams(note) {
  const folderId =
    typeof note.folderId === 'string' && note.folderId.trim() ? note.folderId.trim() : null;
  return [
    String(note.id),
    typeof note.title === 'string' ? note.title : '',
    typeof note.icon === 'string' ? note.icon : '📝',
    typeof note.cover === 'string' ? note.cover : '',
    folderId,
    JSON.stringify(Array.isArray(note.tags) ? note.tags : []),
    note.pinned ? 1 : 0,
    note.trashed ? 1 : 0,
    JSON.stringify(Array.isArray(note.blocks) ? note.blocks : []),
    Number(note.createdAt) || Date.now(),
    Number(note.updatedAt) || Date.now(),
    note.archived ? 1 : 0,
    note.locked ? 1 : 0,
    Number(note.deletedAt) || null,
  ];
}

function templateToParams(template) {
  return [String(template.id), JSON.stringify(template), Number(template.createdAt) || Date.now()];
}

function rowToFolder(row) {
  return {
    id: row.id,
    name: row.name || '',
    icon: row.icon || '📁',
    order: Number(row.sort_order) || 0,
    createdAt: Number(row.created_at) || 0,
    updatedAt: Number(row.updated_at) || 0,
  };
}

function folderToParams(folder) {
  const now = Date.now();
  return [
    String(folder.id),
    typeof folder.name === 'string' ? folder.name : '',
    typeof folder.icon === 'string' && folder.icon.trim() ? folder.icon.trim() : '📁',
    Number.isFinite(Number(folder.order)) ? Math.max(0, Math.floor(Number(folder.order))) : 0,
    Number(folder.createdAt) || now,
    Number(folder.updatedAt) || now,
  ];
}

function rowToImageEntry(row) {
  return {
    meta: {
      id: row.id,
      noteId: row.note_id || '',
      mimeType: row.mime_type || 'image/webp',
      originalSize: Number(row.original_size) || 0,
      compressedSize: Number(row.compressed_size) || 0,
      width: Number(row.width) || 0,
      height: Number(row.height) || 0,
      fileName: row.file_name || '',
      createdAt: Number(row.created_at) || 0,
    },
    filePath: row.file_path,
  };
}

const UPSERT_NOTE_SQL = `
INSERT OR REPLACE INTO notes
  (id, title, icon, cover, folder_id, tags_json, pinned, trashed, blocks_json, created_at, updated_at, archived, locked, deleted_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`;

const UPSERT_TEMPLATE_SQL = `
INSERT OR REPLACE INTO templates (id, data_json, created_at) VALUES (?, ?, ?)
`;

const UPSERT_FOLDER_SQL = `
INSERT OR REPLACE INTO folders
  (id, name, icon, sort_order, created_at, updated_at)
VALUES (?, ?, ?, ?, ?, ?)
`;

const UPSERT_IMAGE_META_SQL = `
INSERT OR REPLACE INTO image_meta
  (id, note_id, file_path, mime_type, original_size, compressed_size, width, height, file_name, created_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`;

export class CapacitorStorageAdapter {
  /**
   * @param {Object} [options]
   * @param {string} [options.dbName]
   * @param {Object} [options.capacitor] - Override `window.Capacitor` (for testing)
   * @param {Object} [options.sqlite] - Override `CapacitorSQLite` plugin
   * @param {Object} [options.filesystem] - Override `Filesystem` plugin
   */
  constructor(options = {}) {
    this.name = 'capacitor-sqlite-fs';
    this.label = '기기 영구 저장 (SQLite·파일)';
    this.dbName = options.dbName || DEFAULT_DB_NAME;
    this._cap = options.capacitor || (typeof window !== 'undefined' ? window.Capacitor : null);
    this._sqlite = options.sqlite || this._cap?.Plugins?.CapacitorSQLite || null;
    this._fs = options.filesystem || this._cap?.Plugins?.Filesystem || null;
    const platform =
      typeof this._cap?.getPlatform === 'function' ? this._cap.getPlatform() : '';
    this.imageDirectory =
      options.imageDirectory ||
      (platform === 'ios' ? DIRECTORY_LIBRARY_NO_CLOUD : DIRECTORY_DATA);
    this._initPromise = null;
    /** @type {Map<string, { meta: import('./adapter.js').ImageMeta, filePath: string }> | null} */
    this._imageEntryCache = null;
    /** @type {Map<string, string>} */
    this._urlCache = new Map();
  }

  _requirePlugins() {
    if (!this._sqlite || !this._fs) {
      throw new Error(
        'Capacitor SQLite 또는 Filesystem 플러그인을 찾을 수 없습니다. `npm run cap:sync` 후 네이티브 앱에서 실행해 주세요.'
      );
    }
  }

  async init() {
    if (this._initPromise) return this._initPromise;
    this._initPromise = this._initInternal().catch((err) => {
      this._initPromise = null;
      throw err;
    });
    return this._initPromise;
  }

  async _initInternal() {
    this._requirePlugins();

    // Ensure private image folder exists
    try {
      await this._fs.mkdir({
        path: IMAGE_DIR,
        directory: this.imageDirectory,
        recursive: true,
      });
    } catch {
      /* directory may already exist */
    }

    const connCheck =
      typeof this._sqlite.isConnection === 'function'
        ? await this._sqlite.isConnection({ database: this.dbName, readonly: false })
        : { result: false };

    if (!connCheck?.result) {
      await this._sqlite.createConnection({
        database: this.dbName,
        version: 1,
        encrypted: false,
        mode: 'no-encryption',
        readonly: false,
      });
    }

    const openCheck =
      typeof this._sqlite.isDBOpen === 'function'
        ? await this._sqlite.isDBOpen({ database: this.dbName })
        : { result: false };

    if (!openCheck?.result) {
      await this._sqlite.open({ database: this.dbName, readonly: false });
    }

    await this._sqlite.execute({
      database: this.dbName,
      statements: SCHEMA_SQL,
    });

    // Idempotent upgrade migration for existing native SQLite databases lacking `folder_id`
    const tableInfo = await this._sqlite.query({
      database: this.dbName,
      statement: 'PRAGMA table_info(notes)',
      values: [],
    });
    const hasFolderId = (tableInfo?.values || []).some((col) => col?.name === 'folder_id');
    if (!hasFolderId) {
      await this._sqlite.execute({
        database: this.dbName,
        statements: 'ALTER TABLE notes ADD COLUMN folder_id TEXT DEFAULT NULL;',
      });
    }
    const hasArchived = (tableInfo?.values || []).some((col) => col?.name === 'archived');
    if (!hasArchived) {
      await this._sqlite.execute({
        database: this.dbName,
        statements: 'ALTER TABLE notes ADD COLUMN archived INTEGER NOT NULL DEFAULT 0;',
      });
    }
    for (const [name, definition] of [
      ['locked', 'INTEGER NOT NULL DEFAULT 0'],
      ['deleted_at', 'INTEGER DEFAULT NULL'],
    ]) {
      if ((tableInfo?.values || []).some((col) => col?.name === name)) continue;
      await this._sqlite.execute({
        database: this.dbName,
        statements: `ALTER TABLE notes ADD COLUMN ${name} ${definition};`,
      });
    }
    await this._sqlite.execute({
      database: this.dbName,
      statements: 'CREATE INDEX IF NOT EXISTS idx_notes_folder ON notes(folder_id);',
    });
  }

  async _ensureImageCache() {
    await this.init();
    if (this._imageEntryCache) return this._imageEntryCache;
    const res = await this._sqlite.query({
      database: this.dbName,
      statement: 'SELECT * FROM image_meta',
      values: [],
    });
    const map = new Map();
    for (const row of res?.values || []) {
      const entry = rowToImageEntry(row);
      map.set(entry.meta.id, entry);
    }
    this._imageEntryCache = map;
    return map;
  }

  async _deleteFileQuiet(filePath) {
    if (!filePath) return;
    try {
      await this._fs.deleteFile({
        path: filePath,
        directory: this.imageDirectory,
      });
    } catch {
      /* ignore missing file */
    }
  }

  _convertUriToSrc(uri) {
    if (!uri) return null;
    if (typeof this._cap?.convertFileSrc === 'function') {
      return this._cap.convertFileSrc(uri);
    }
    return uri;
  }

  /* ==================== NOTES ==================== */

  async getAllNotes() {
    await this.init();
    const res = await this._sqlite.query({
      database: this.dbName,
      statement: 'SELECT * FROM notes ORDER BY pinned DESC, updated_at DESC',
      values: [],
    });
    return sortNoteRecords((res?.values || []).map(rowToNote));
  }

  async getNote(id) {
    await this.init();
    const res = await this._sqlite.query({
      database: this.dbName,
      statement: 'SELECT * FROM notes WHERE id = ? LIMIT 1',
      values: [String(id)],
    });
    const row = res?.values?.[0];
    return row ? rowToNote(row) : undefined;
  }

  async saveNote(note) {
    await this.init();
    await this._sqlite.run({
      database: this.dbName,
      statement: UPSERT_NOTE_SQL,
      values: noteToParams(note),
      transaction: true,
    });
    return note;
  }

  /* ==================== SETTINGS ==================== */

  async getSetting(key) {
    await this.init();
    const res = await this._sqlite.query({
      database: this.dbName,
      statement: 'SELECT value_json FROM app_meta WHERE key = ? LIMIT 1',
      values: [String(key)],
    });
    try {
      return JSON.parse(res?.values?.[0]?.value_json ?? 'null');
    } catch {
      return null;
    }
  }

  async setSetting(key, value) {
    await this.init();
    await this._sqlite.run({
      database: this.dbName,
      statement: 'INSERT OR REPLACE INTO app_meta (key, value_json) VALUES (?, ?)',
      values: [String(key), JSON.stringify(value)],
      transaction: true,
    });
  }

  async deleteNotePermanent(noteId, { keepImageIds = null } = {}) {
    await this.init();
    const id = String(noteId);

    const imgRes = await this._sqlite.query({
      database: this.dbName,
      statement: 'SELECT id, file_path FROM image_meta WHERE note_id = ?',
      values: [id],
    });
    const rows = (imgRes?.values || []).filter((row) => !keepImageIds?.has(row.id));

    await this._sqlite.executeSet({
      database: this.dbName,
      set: [
        { statement: 'DELETE FROM notes WHERE id = ?', values: [id] },
        ...rows.map((row) => ({
          statement: 'DELETE FROM image_meta WHERE id = ?',
          values: [row.id],
        })),
      ],
      transaction: true,
    });

    for (const row of rows) {
      await this._deleteFileQuiet(row.file_path);
      this._imageEntryCache?.delete(row.id);
      this._urlCache.delete(row.id);
    }
  }

  /* ==================== FOLDERS ==================== */

  async getAllFolders() {
    await this.init();
    const res = await this._sqlite.query({
      database: this.dbName,
      statement: 'SELECT * FROM folders ORDER BY sort_order ASC, created_at ASC',
      values: [],
    });
    return sortFolderRecords((res?.values || []).map(rowToFolder));
  }

  async saveFolder(folder) {
    await this.init();
    await this._sqlite.run({
      database: this.dbName,
      statement: UPSERT_FOLDER_SQL,
      values: folderToParams(folder),
      transaction: true,
    });
    return folder;
  }

  async deleteFolder(folderId) {
    await this.init();
    const id = String(folderId);
    await this._sqlite.executeSet({
      database: this.dbName,
      set: [
        { statement: 'DELETE FROM folders WHERE id = ?', values: [id] },
        { statement: 'UPDATE notes SET folder_id = NULL WHERE folder_id = ?', values: [id] },
      ],
      transaction: true,
    });
  }

  /* ==================== TEMPLATES ==================== */

  async getAllTemplates() {
    await this.init();
    const res = await this._sqlite.query({
      database: this.dbName,
      statement: 'SELECT data_json FROM templates ORDER BY created_at ASC',
      values: [],
    });
    const templates = [];
    for (const row of res?.values || []) {
      try {
        templates.push(JSON.parse(row.data_json));
      } catch {
        /* skip corrupted row */
      }
    }
    return templates;
  }

  async saveTemplate(template) {
    await this.init();
    await this._sqlite.run({
      database: this.dbName,
      statement: UPSERT_TEMPLATE_SQL,
      values: templateToParams(template),
      transaction: true,
    });
    return template;
  }

  async deleteTemplate(templateId) {
    await this.init();
    await this._sqlite.run({
      database: this.dbName,
      statement: 'DELETE FROM templates WHERE id = ?',
      values: [String(templateId)],
      transaction: true,
    });
  }

  /* ==================== IMAGES ==================== */

  async saveImage(record) {
    await this.init();
    if (!record || !record.id || !record.blob) {
      throw new Error('저장할 이미지 데이터가 올바르지 않습니다.');
    }

    const meta = toImageMeta(record);
    const filePath = buildImageFilePath(meta.id, meta.mimeType);
    const base64 = await blobToBase64(record.blob);

    const writeRes = await this._fs.writeFile({
      path: filePath,
      data: base64,
      directory: this.imageDirectory,
      recursive: true,
    });

    await this._sqlite.run({
      database: this.dbName,
      statement: UPSERT_IMAGE_META_SQL,
      values: [
        meta.id,
        meta.noteId,
        filePath,
        meta.mimeType,
        meta.originalSize,
        meta.compressedSize,
        meta.width,
        meta.height,
        meta.fileName,
        meta.createdAt,
      ],
      transaction: true,
    });

    if (this._imageEntryCache) {
      this._imageEntryCache.set(meta.id, { meta, filePath });
    }
    if (writeRes?.uri) {
      this._urlCache.set(meta.id, this._convertUriToSrc(writeRes.uri));
    } else {
      this._urlCache.delete(meta.id);
    }

    return { ...record, uri: writeRes?.uri || '' };
  }

  async getImage(imageId) {
    const cache = await this._ensureImageCache();
    const entry = cache.get(String(imageId));
    if (!entry) return undefined;

    try {
      const readRes = await this._fs.readFile({
        path: entry.filePath,
        directory: this.imageDirectory,
      });
      const blob = base64ToBlob(readRes?.data || '', entry.meta.mimeType);
      return { ...entry.meta, blob };
    } catch {
      return undefined;
    }
  }

  async getImageUrl(imageId) {
    if (!imageId) return null;
    const id = String(imageId);
    if (this._urlCache.has(id)) {
      return this._urlCache.get(id);
    }
    const cache = await this._ensureImageCache();
    const entry = cache.get(id);
    if (!entry) return null;

    try {
      const uriRes = await this._fs.getUri({
        path: entry.filePath,
        directory: this.imageDirectory,
      });
      const src = this._convertUriToSrc(uriRes?.uri);
      if (src) this._urlCache.set(id, src);
      return src;
    } catch {
      return null;
    }
  }

  async deleteImage(imageId) {
    await this.deleteImages([imageId]);
  }

  async deleteImages(imageIds) {
    if (!imageIds || imageIds.length === 0) return;
    const cache = await this._ensureImageCache();
    const statements = [];
    const pathsToDelete = [];

    for (const rawId of imageIds) {
      const id = String(rawId);
      const entry = cache.get(id);
      if (entry?.filePath) pathsToDelete.push(entry.filePath);
      statements.push({ statement: 'DELETE FROM image_meta WHERE id = ?', values: [id] });
    }

    await this._sqlite.executeSet({
      database: this.dbName,
      set: statements,
      transaction: true,
    });

    for (const filePath of pathsToDelete) {
      await this._deleteFileQuiet(filePath);
    }
    for (const rawId of imageIds) {
      const id = String(rawId);
      this._imageEntryCache?.delete(id);
      this._urlCache.delete(id);
    }
  }

  async listImageMeta() {
    const cache = await this._ensureImageCache();
    return Array.from(cache.values(), (entry) => entry.meta);
  }

  async getAllImagesWithBlob() {
    const cache = await this._ensureImageCache();
    const results = [];
    for (const entry of cache.values()) {
      try {
        const readRes = await this._fs.readFile({
          path: entry.filePath,
          directory: this.imageDirectory,
        });
        const blob = base64ToBlob(readRes?.data || '', entry.meta.mimeType);
        results.push({ ...entry.meta, blob });
      } catch {
        /* skip unreadable file */
      }
    }
    return results;
  }

  async importData(notes, images, mode = 'merge', folders = [], templates = null) {
    await this.init();
    const oldCache = await this._ensureImageCache();
    const oldPaths =
      mode === 'replace' ? Array.from(oldCache.values(), (e) => e.filePath) : [];

    // Prepare image files on disk first so SQLite never points to missing files
    const writtenEntries = [];
    for (const img of images) {
      if (!img.blob) continue;
      const meta = toImageMeta(img);
      const filePath = buildImageFilePath(meta.id, meta.mimeType);
      const base64 = await blobToBase64(img.blob);
      const writeRes = await this._fs.writeFile({
        path: filePath,
        data: base64,
        directory: this.imageDirectory,
        recursive: true,
      });
      writtenEntries.push({ meta, filePath, uri: writeRes?.uri || '' });
    }

    const set = [];
    if (mode === 'replace') {
      set.push({ statement: 'DELETE FROM notes', values: [] });
      set.push({ statement: 'DELETE FROM image_meta', values: [] });
      set.push({ statement: 'DELETE FROM folders', values: [] });
    }

    for (const folder of folders || []) {
      set.push({ statement: UPSERT_FOLDER_SQL, values: folderToParams(folder) });
    }

    if (Array.isArray(templates)) {
      if (mode === 'replace') set.push({ statement: 'DELETE FROM templates', values: [] });
      for (const template of templates) {
        set.push({ statement: UPSERT_TEMPLATE_SQL, values: templateToParams(template) });
      }
    }

    for (const note of notes) {
      set.push({ statement: UPSERT_NOTE_SQL, values: noteToParams(note) });
    }

    for (const { meta, filePath } of writtenEntries) {
      set.push({
        statement: UPSERT_IMAGE_META_SQL,
        values: [
          meta.id,
          meta.noteId,
          filePath,
          meta.mimeType,
          meta.originalSize,
          meta.compressedSize,
          meta.width,
          meta.height,
          meta.fileName,
          meta.createdAt,
        ],
      });
    }

    if (set.length > 0) {
      await this._sqlite.executeSet({
        database: this.dbName,
        set,
        transaction: true,
      });
    }

    // Clean up replaced files that were not overwritten by new image paths
    if (mode === 'replace') {
      const keptPaths = new Set(writtenEntries.map((e) => e.filePath));
      for (const oldPath of oldPaths) {
        if (!keptPaths.has(oldPath)) {
          await this._deleteFileQuiet(oldPath);
        }
      }
      this._imageEntryCache = new Map();
      this._urlCache.clear();
    }

    for (const { meta, filePath, uri } of writtenEntries) {
      this._imageEntryCache?.set(meta.id, { meta, filePath });
      if (uri) {
        this._urlCache.set(meta.id, this._convertUriToSrc(uri));
      } else {
        this._urlCache.delete(meta.id);
      }
    }
  }
}

export function createCapacitorStorageAdapter(options) {
  return new CapacitorStorageAdapter(options);
}
