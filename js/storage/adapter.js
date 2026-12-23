/**
 * Storage Adapter Interface for LiteMemo (라이트메모).
 *
 * Isolates persistence behind a minimal async contract so the web build
 * (IndexedDB) can be swapped for a Capacitor native build
 * (@capacitor-community/sqlite + @capacitor/filesystem) without changing
 * store, editor, or sidebar logic.
 *
 * @typedef {Object} NoteBlock
 * @property {string} id
 * @property {string} type
 * @property {string} [text]
 * @property {boolean} [checked]
 * @property {string} [emoji]
 * @property {string} [imageId]
 * @property {string} [caption]
 * @property {Object|null} [meta]
 *
 * @typedef {Object} FolderRecord
 * @property {string} id
 * @property {string} name
 * @property {string} icon
 * @property {number} order
 * @property {number} createdAt
 * @property {number} updatedAt
 *
 * @typedef {Object} NoteRecord
 * @property {string} id
 * @property {string} title
 * @property {string} icon
 * @property {string} cover
 * @property {string|null} [folderId]
 * @property {string[]} tags
 * @property {boolean} pinned
 * @property {boolean} trashed
 * @property {boolean} [archived]
 * @property {NoteBlock[]} blocks
 * @property {number} createdAt
 * @property {number} updatedAt
 *
 * @typedef {Object} ImageMeta
 * @property {string} id
 * @property {string} noteId
 * @property {string} mimeType
 * @property {number} originalSize
 * @property {number} compressedSize
 * @property {number} width
 * @property {number} height
 * @property {string} fileName
 * @property {number} createdAt
 *
 * @typedef {ImageMeta & { blob?: Blob, uri?: string }} ImageRecord
 *
 * @typedef {Object} StorageAdapter
 * @property {string} name - Short identifier (e.g. 'indexeddb', 'capacitor-sqlite-fs')
 * @property {string} label - User-facing storage description
 * @property {() => Promise<void>} init
 * @property {() => Promise<NoteRecord[]>} getAllNotes
 * @property {(id: string) => Promise<NoteRecord | undefined>} getNote
 * @property {(note: NoteRecord) => Promise<NoteRecord>} saveNote
 * @property {(noteId: string) => Promise<void>} deleteNotePermanent
 * @property {(record: ImageRecord) => Promise<ImageRecord>} saveImage
 * @property {(imageId: string) => Promise<ImageRecord | undefined>} getImage
 * @property {(imageId: string) => Promise<string | null>} getImageUrl
 * @property {(imageId: string) => Promise<void>} deleteImage
 * @property {(imageIds: string[]) => Promise<void>} deleteImages
 * @property {() => Promise<ImageMeta[]>} listImageMeta
 * @property {() => Promise<ImageRecord[]>} getAllImagesWithBlob
 * @property {() => Promise<FolderRecord[]>} getAllFolders
 * @property {(folder: FolderRecord) => Promise<FolderRecord>} saveFolder
 * @property {(folderId: string) => Promise<void>} deleteFolder
 * @property {() => Promise<Object[]>} getAllTemplates
 * @property {(template: Object) => Promise<Object>} saveTemplate
 * @property {(templateId: string) => Promise<void>} deleteTemplate
 * @property {(notes: NoteRecord[], images: ImageRecord[], mode: 'merge' | 'replace', folders?: FolderRecord[], templates?: Object[]|null) => Promise<void>} importData
 */

export const REQUIRED_ADAPTER_METHODS = [
  'init',
  'getAllNotes',
  'getNote',
  'saveNote',
  'deleteNotePermanent',
  'getAllFolders',
  'saveFolder',
  'deleteFolder',
  'getAllTemplates',
  'saveTemplate',
  'deleteTemplate',
  'saveImage',
  'getImage',
  'getImageUrl',
  'deleteImage',
  'deleteImages',
  'listImageMeta',
  'getAllImagesWithBlob',
  'importData',
];

/**
 * Validates that an object satisfies the StorageAdapter contract.
 * Useful when registering a native Capacitor adapter at startup.
 * @param {StorageAdapter} adapter
 * @returns {StorageAdapter}
 */
export function assertStorageAdapter(adapter) {
  if (!adapter || typeof adapter !== 'object') {
    throw new TypeError('Storage adapter must be an object.');
  }
  if (typeof adapter.name !== 'string' || !adapter.name) {
    throw new TypeError('Storage adapter must define a non-empty `name`.');
  }
  for (const method of REQUIRED_ADAPTER_METHODS) {
    if (typeof adapter[method] !== 'function') {
      throw new TypeError(`Storage adapter "${adapter.name}" is missing method "${method}()".`);
    }
  }
  return adapter;
}

/**
 * Shared note ordering rule (pinned first, then newest updatedAt).
 * @param {NoteRecord[]} notes
 * @returns {NoteRecord[]}
 */
export function sortNoteRecords(notes) {
  return notes.sort((a, b) => {
    if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
    return (b.updatedAt || 0) - (a.updatedAt || 0);
  });
}

/**
 * Shared folder ordering rule (order asc, then createdAt asc, then Korean name).
 * @param {FolderRecord[]} folders
 * @returns {FolderRecord[]}
 */
export function sortFolderRecords(folders) {
  return folders.sort((a, b) => {
    const orderDiff = (Number(a.order) || 0) - (Number(b.order) || 0);
    if (orderDiff !== 0) return orderDiff;
    const createdDiff = (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0);
    if (createdDiff !== 0) return createdDiff;
    return (a.name || '').localeCompare(b.name || '', 'ko');
  });
}

/**
 * Extracts lightweight metadata from an ImageRecord, omitting binary Blob data.
 * @param {ImageRecord} record
 * @returns {ImageMeta}
 */
export function toImageMeta(record) {
  const compressedSize = record.compressedSize ?? (record.blob ? record.blob.size : 0);
  return {
    id: record.id,
    noteId: record.noteId || '',
    mimeType: record.mimeType || record.blob?.type || 'image/webp',
    originalSize: record.originalSize ?? compressedSize,
    compressedSize,
    width: record.width || 0,
    height: record.height || 0,
    fileName: record.fileName || '',
    createdAt: record.createdAt || 0,
  };
}
