/**
 * IndexedDB StorageAdapter implementation for web / PWA builds.
 *
 * Stores:
 * - `notes`: structured note documents
 * - `folders` (v3): 1-level folder definitions
 * - `images`: binary WebP image blobs + metadata
 * - `image_meta` (v2): lightweight image metadata without blobs, enabling
 *   zero-blob stats calculation and orphan cleanup
 */

import { sortFolderRecords, sortNoteRecords, toImageMeta } from './adapter.js';

const DB_NAME = 'LiteMemoDB';
const DB_VERSION = 4;
const STORE_NOTES = 'notes';
const STORE_FOLDERS = 'folders';
const STORE_IMAGES = 'images';
const STORE_IMAGE_META = 'image_meta';
const STORE_TEMPLATES = 'templates';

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

export class IndexedDbStorageAdapter {
  constructor(options = {}) {
    this.name = 'indexeddb';
    this.label = 'IndexedDB 분리 저장';
    this.dbName = options.dbName || DB_NAME;
    this.dbVersion = options.dbVersion || DB_VERSION;
    this._dbPromise = null;
    this._urlCache = new Map();
    /** @type {Map<string, import('./adapter.js').ImageMeta> | null} */
    this._imageMetaCache = null;
  }

  openDB() {
    if (this._dbPromise) return this._dbPromise;

    const promise = new Promise((resolve, reject) => {
      const request = indexedDB.open(this.dbName, this.dbVersion);

      request.onupgradeneeded = (event) => {
        const db = event.target.result;
        const tx = event.target.transaction;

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

        if (!db.objectStoreNames.contains(STORE_IMAGE_META)) {
          const metaStore = db.createObjectStore(STORE_IMAGE_META, { keyPath: 'id' });
          metaStore.createIndex('noteId', 'noteId', { unique: false });

          // Backfill metadata from existing v1 `images` store without altering blobs
          if (tx && db.objectStoreNames.contains(STORE_IMAGES)) {
            const imgStore = tx.objectStore(STORE_IMAGES);
            const cursorReq = imgStore.openCursor();
            cursorReq.onsuccess = (e) => {
              const cursor = e.target.result;
              if (!cursor) return;
              metaStore.put(toImageMeta(cursor.value));
              cursor.continue();
            };
          }
        }

        if (!db.objectStoreNames.contains(STORE_FOLDERS)) {
          const folderStore = db.createObjectStore(STORE_FOLDERS, { keyPath: 'id' });
          folderStore.createIndex('order', 'order', { unique: false });
        }

        if (!db.objectStoreNames.contains(STORE_TEMPLATES)) {
          db.createObjectStore(STORE_TEMPLATES, { keyPath: 'id' });
        }
      };

      request.onblocked = () => {
        console.warn('IndexedDB upgrade blocked by another open tab.');
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('litememo:db-blocked'));
        }
      };

      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => {
          db.close();
          if (this._dbPromise === promise) {
            this._dbPromise = null;
            this._imageMetaCache = null;
          }
          if (typeof window !== 'undefined') {
            window.dispatchEvent(new CustomEvent('litememo:db-versionchange'));
          }
        };
        db.onclose = () => {
          if (this._dbPromise === promise) {
            this._dbPromise = null;
          }
        };
        resolve(db);
      };
      request.onerror = () => {
        if (this._dbPromise === promise) {
          this._dbPromise = null;
        }
        reject(request.error);
      };
    });

    this._dbPromise = promise;
    return promise;
  }

  async init() {
    await this.openDB();
  }

  _revokeCachedUrl(imageId) {
    const existing = this._urlCache.get(imageId);
    if (existing) {
      URL.revokeObjectURL(existing);
      this._urlCache.delete(imageId);
    }
  }

  _clearCachedUrls() {
    for (const url of this._urlCache.values()) {
      URL.revokeObjectURL(url);
    }
    this._urlCache.clear();
  }

  /* ==================== NOTES ==================== */

  async getAllNotes() {
    const db = await this.openDB();
    const tx = db.transaction(STORE_NOTES, 'readonly');
    const notes = await txRequest(tx.objectStore(STORE_NOTES).getAll());
    return sortNoteRecords(notes);
  }

  async getNote(id) {
    const db = await this.openDB();
    const tx = db.transaction(STORE_NOTES, 'readonly');
    return txRequest(tx.objectStore(STORE_NOTES).get(id));
  }

  async saveNote(note) {
    const db = await this.openDB();
    const tx = db.transaction(STORE_NOTES, 'readwrite');
    tx.objectStore(STORE_NOTES).put(note);
    await txComplete(tx);
    return note;
  }

  /* ==================== SETTINGS ==================== */

  // localStorage rather than a new object store, so the IndexedDB schema stays at v4.
  _settingKey(key) {
    return `litememo_setting_${this.dbName}_${key}`;
  }

  async getSetting(key) {
    try {
      return JSON.parse(localStorage.getItem(this._settingKey(key)) || 'null');
    } catch {
      return null;
    }
  }

  async setSetting(key, value) {
    localStorage.setItem(this._settingKey(key), JSON.stringify(value));
  }

  async deleteNotePermanent(noteId, { keepImageIds = null } = {}) {
    const db = await this.openDB();
    const tx = db.transaction([STORE_NOTES, STORE_IMAGES, STORE_IMAGE_META], 'readwrite');
    tx.objectStore(STORE_NOTES).delete(noteId);

    const imgStore = tx.objectStore(STORE_IMAGES);
    const metaStore = tx.objectStore(STORE_IMAGE_META);
    const keys = (await txRequest(imgStore.index('noteId').getAllKeys(noteId))).filter(
      (key) => !keepImageIds?.has(key)
    );
    for (const key of keys) {
      imgStore.delete(key);
      metaStore.delete(key);
    }
    await txComplete(tx);

    for (const key of keys) {
      this._revokeCachedUrl(key);
      this._imageMetaCache?.delete(key);
    }
  }

  /* ==================== FOLDERS ==================== */

  async getAllFolders() {
    const db = await this.openDB();
    const tx = db.transaction(STORE_FOLDERS, 'readonly');
    const folders = await txRequest(tx.objectStore(STORE_FOLDERS).getAll());
    return sortFolderRecords(folders);
  }

  async saveFolder(folder) {
    const db = await this.openDB();
    const tx = db.transaction(STORE_FOLDERS, 'readwrite');
    tx.objectStore(STORE_FOLDERS).put(folder);
    await txComplete(tx);
    return folder;
  }

  async deleteFolder(folderId) {
    const id = String(folderId);
    const db = await this.openDB();
    const tx = db.transaction([STORE_FOLDERS, STORE_NOTES], 'readwrite');
    tx.objectStore(STORE_FOLDERS).delete(id);
    const noteStore = tx.objectStore(STORE_NOTES);
    const cursorReq = noteStore.openCursor();
    cursorReq.onsuccess = (event) => {
      const cursor = event.target.result;
      if (!cursor) return;
      const note = cursor.value;
      if (note && note.folderId === id) {
        note.folderId = null;
        cursor.update(note);
      }
      cursor.continue();
    };
    await txComplete(tx);
  }

  /* ==================== TEMPLATES ==================== */

  async getAllTemplates() {
    const db = await this.openDB();
    const tx = db.transaction(STORE_TEMPLATES, 'readonly');
    const templates = await txRequest(tx.objectStore(STORE_TEMPLATES).getAll());
    return templates.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  }

  async saveTemplate(template) {
    const db = await this.openDB();
    const tx = db.transaction(STORE_TEMPLATES, 'readwrite');
    tx.objectStore(STORE_TEMPLATES).put(template);
    await txComplete(tx);
    return template;
  }

  async deleteTemplate(templateId) {
    const db = await this.openDB();
    const tx = db.transaction(STORE_TEMPLATES, 'readwrite');
    tx.objectStore(STORE_TEMPLATES).delete(String(templateId));
    await txComplete(tx);
  }

  /* ==================== IMAGES ==================== */

  async saveImage(record) {
    const meta = toImageMeta(record);
    const db = await this.openDB();
    const tx = db.transaction([STORE_IMAGES, STORE_IMAGE_META], 'readwrite');
    tx.objectStore(STORE_IMAGES).put(record);
    tx.objectStore(STORE_IMAGE_META).put(meta);
    await txComplete(tx);

    if (this._imageMetaCache) {
      this._imageMetaCache.set(meta.id, meta);
    }
    if (record.blob) {
      this._revokeCachedUrl(record.id);
      this._urlCache.set(record.id, URL.createObjectURL(record.blob));
    }
    return record;
  }

  async getImage(imageId) {
    const db = await this.openDB();
    const tx = db.transaction(STORE_IMAGES, 'readonly');
    return txRequest(tx.objectStore(STORE_IMAGES).get(imageId));
  }

  async getImageUrl(imageId) {
    if (!imageId) return null;
    if (this._urlCache.has(imageId)) {
      return this._urlCache.get(imageId);
    }
    const record = await this.getImage(imageId);
    if (!record || !record.blob) return null;
    const url = URL.createObjectURL(record.blob);
    this._urlCache.set(imageId, url);
    return url;
  }

  async deleteImage(imageId) {
    const db = await this.openDB();
    const tx = db.transaction([STORE_IMAGES, STORE_IMAGE_META], 'readwrite');
    tx.objectStore(STORE_IMAGES).delete(imageId);
    tx.objectStore(STORE_IMAGE_META).delete(imageId);
    await txComplete(tx);

    this._revokeCachedUrl(imageId);
    this._imageMetaCache?.delete(imageId);
  }

  async deleteImages(imageIds) {
    if (!imageIds || imageIds.length === 0) return;
    const db = await this.openDB();
    const tx = db.transaction([STORE_IMAGES, STORE_IMAGE_META], 'readwrite');
    const imgStore = tx.objectStore(STORE_IMAGES);
    const metaStore = tx.objectStore(STORE_IMAGE_META);
    for (const id of imageIds) {
      imgStore.delete(id);
      metaStore.delete(id);
    }
    await txComplete(tx);

    for (const id of imageIds) {
      this._revokeCachedUrl(id);
      this._imageMetaCache?.delete(id);
    }
  }

  /**
   * Returns lightweight metadata for all stored images without reading binary Blobs.
   */
  async listImageMeta() {
    if (this._imageMetaCache) {
      return Array.from(this._imageMetaCache.values());
    }
    const db = await this.openDB();
    const tx = db.transaction(STORE_IMAGE_META, 'readonly');
    const metas = await txRequest(tx.objectStore(STORE_IMAGE_META).getAll());
    this._imageMetaCache = new Map(metas.map((m) => [m.id, m]));
    return metas;
  }

  /**
   * Loads full image records including binary Blobs (used only for full backup export).
   */
  async getAllImagesWithBlob() {
    const db = await this.openDB();
    const tx = db.transaction(STORE_IMAGES, 'readonly');
    return txRequest(tx.objectStore(STORE_IMAGES).getAll());
  }

  async importData(notes, images, mode = 'merge', folders = [], templates = null) {
    const db = await this.openDB();
    const tx = db.transaction(
      [STORE_NOTES, STORE_IMAGES, STORE_IMAGE_META, STORE_FOLDERS, STORE_TEMPLATES],
      'readwrite'
    );
    const noteStore = tx.objectStore(STORE_NOTES);
    const imageStore = tx.objectStore(STORE_IMAGES);
    const metaStore = tx.objectStore(STORE_IMAGE_META);
    const folderStore = tx.objectStore(STORE_FOLDERS);

    if (mode === 'replace') {
      noteStore.clear();
      imageStore.clear();
      metaStore.clear();
      folderStore.clear();
    }

    if (Array.isArray(templates)) {
      const templateStore = tx.objectStore(STORE_TEMPLATES);
      if (mode === 'replace') templateStore.clear();
      for (const template of templates) templateStore.put(template);
    }

    for (const folder of folders || []) {
      folderStore.put(folder);
    }
    for (const note of notes) {
      noteStore.put(note);
    }
    for (const img of images) {
      imageStore.put(img);
      metaStore.put(toImageMeta(img));
    }

    await txComplete(tx);

    if (mode === 'replace') {
      this._clearCachedUrls();
      this._imageMetaCache = new Map(images.map((img) => [img.id, toImageMeta(img)]));
    } else {
      for (const img of images) {
        this._revokeCachedUrl(img.id);
        this._imageMetaCache?.set(img.id, toImageMeta(img));
      }
    }
  }
}

export function createIndexedDbAdapter(options) {
  return new IndexedDbStorageAdapter(options);
}
