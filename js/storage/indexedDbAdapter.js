/**
 * IndexedDB StorageAdapter implementation for web / PWA builds.
 * Separates structured note documents (`notes`) from binary WebP image blobs (`images`).
 */

import { sortNoteRecords, toImageMeta } from './adapter.js';

const DB_NAME = 'LiteMemoDB';
const DB_VERSION = 1;
const STORE_NOTES = 'notes';
const STORE_IMAGES = 'images';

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
  }

  openDB() {
    if (this._dbPromise) return this._dbPromise;

    this._dbPromise = new Promise((resolve, reject) => {
      const request = indexedDB.open(this.dbName, this.dbVersion);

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
        this._dbPromise = null;
        reject(request.error);
      };
    });

    return this._dbPromise;
  }

  async init() {
    await this.openDB();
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

  async deleteNotePermanent(noteId) {
    const db = await this.openDB();
    const tx = db.transaction([STORE_NOTES, STORE_IMAGES], 'readwrite');
    tx.objectStore(STORE_NOTES).delete(noteId);

    const imgStore = tx.objectStore(STORE_IMAGES);
    const idx = imgStore.index('noteId');
    const keys = await txRequest(idx.getAllKeys(noteId));
    for (const key of keys) {
      imgStore.delete(key);
    }
    await txComplete(tx);
    for (const key of keys) {
      this._revokeCachedUrl(key);
    }
  }

  /* ==================== IMAGES ==================== */

  async saveImage(record) {
    const db = await this.openDB();
    const tx = db.transaction(STORE_IMAGES, 'readwrite');
    tx.objectStore(STORE_IMAGES).put(record);
    await txComplete(tx);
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
    const tx = db.transaction(STORE_IMAGES, 'readwrite');
    tx.objectStore(STORE_IMAGES).delete(imageId);
    await txComplete(tx);
    this._revokeCachedUrl(imageId);
  }

  async deleteImages(imageIds) {
    if (!imageIds || imageIds.length === 0) return;
    const db = await this.openDB();
    const tx = db.transaction(STORE_IMAGES, 'readwrite');
    const store = tx.objectStore(STORE_IMAGES);
    for (const id of imageIds) {
      store.delete(id);
    }
    await txComplete(tx);
    for (const id of imageIds) {
      this._revokeCachedUrl(id);
    }
  }

  async listImageMeta() {
    const images = await this.getAllImagesWithBlob();
    return images.map(toImageMeta);
  }

  async getAllImagesWithBlob() {
    const db = await this.openDB();
    const tx = db.transaction(STORE_IMAGES, 'readonly');
    return txRequest(tx.objectStore(STORE_IMAGES).getAll());
  }

  async importData(notes, images, mode = 'merge') {
    const db = await this.openDB();
    const tx = db.transaction([STORE_NOTES, STORE_IMAGES], 'readwrite');
    const noteStore = tx.objectStore(STORE_NOTES);
    const imageStore = tx.objectStore(STORE_IMAGES);

    if (mode === 'replace') {
      noteStore.clear();
      imageStore.clear();
    }

    for (const note of notes) {
      noteStore.put(note);
    }
    for (const img of images) {
      imageStore.put(img);
    }

    await txComplete(tx);
    if (mode === 'replace') {
      this._clearCachedUrls();
    } else {
      for (const img of images) {
        this._revokeCachedUrl(img.id);
      }
    }
  }
}

export function createIndexedDbAdapter(options) {
  return new IndexedDbStorageAdapter(options);
}
