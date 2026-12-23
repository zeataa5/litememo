/**
 * State management, 3-layer auto-save, Undo/Redo, and sample notes for LiteMemo.
 *
 * Auto-save layers:
 * 1) 0.7s (700ms) debounce after typing/editing stops
 * 2) 30s periodic safety save while dirty
 * 3) Instant flush on visibilitychange (hidden), pagehide, beforeunload, or note switch
 */

import {
  initStorage,
  getAllNotes,
  saveNote,
  deleteNotePermanent,
  getAllFolders,
  saveFolder,
  deleteFolder as deleteFolderRecord,
  cleanupOrphanImages,
  getStorageStats,
  getAllTemplates,
  saveTemplate,
  deleteTemplate as deleteTemplateRecord,
} from './db.js';
import { isQuotaExceededError } from './persistence.js';
import { MAX_TEMPLATES, sanitizeTemplate } from './backupValidator.js';
import {
  cleanTagName,
  countTags,
  ensureDeletedAt,
  isTrashExpired,
  isVisibleInView,
  removeTagsFromList,
  renameTagInList,
  reorderFolders,
} from './noteOps.js';
import { findMatchRanges, tagQueryOf } from './textHighlight.js';
import { isNoteHidden, unlockedNoteIds } from './pinLock.js';
import { sanitizeCodeLang } from './security.js';

export const AUTOSAVE_DEBOUNCE_MS = 700;
export const SAFETY_INTERVAL_MS = 30000;
const MAX_HISTORY = 40;
const SORT_KEY = 'litememo_sort_by';

export function uid(prefix = 'id') {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}_${crypto.randomUUID().slice(0, 8)}`;
  }
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

export function createBlock(type = 'paragraph', extra = {}) {
  const base = {
    id: uid('blk'),
    type,
    text: '',
  };
  if (type === 'todo') {
    base.checked = false;
  } else if (type === 'callout') {
    base.emoji = extra.emoji || '💡';
  } else if (type === 'toggle') {
    base.detail = '';
    base.open = true;
  } else if (type === 'image') {
    base.imageId = '';
    base.caption = '';
    base.meta = null;
  }
  return { ...base, ...extra, id: extra.id || base.id };
}

export function createEmptyNote(overrides = {}) {
  const now = Date.now();
  return {
    id: uid('note'),
    title: '',
    icon: '📝',
    cover: '',
    folderId: null,
    tags: [],
    pinned: false,
    trashed: false,
    archived: false,
    locked: false,
    blocks: [createBlock('paragraph')],
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function formatKoreanShortDate(date = new Date()) {
  const days = ['일', '월', '화', '수', '목', '금', '토'];
  return `${date.getMonth() + 1}월 ${date.getDate()}일 (${days[date.getDay()]})`;
}

export const NOTE_TEMPLATES = [
  {
    id: 'blank',
    icon: '📝',
    name: '빈 메모',
    desc: '깨끗한 빈 페이지로 바로 시작',
    build: () => ({}),
  },
  {
    id: 'daily-todo',
    icon: '☑️',
    name: '오늘 할일',
    desc: '우선순위·루틴 체크리스트',
    build: () => ({
      title: `${formatKoreanShortDate()} 할일`,
      icon: '☑️',
      cover: 'sage-mist',
      tags: ['할일'],
      blocks: [
        createBlock('h2', { text: '오늘 꼭 끝낼 일' }),
        createBlock('todo', { checked: false, text: '' }),
        createBlock('todo', { checked: false, text: '' }),
        createBlock('h3', { text: '여유 있을 때' }),
        createBlock('todo', { checked: false, text: '' }),
        createBlock('h3', { text: '짧은 회고' }),
        createBlock('paragraph', { text: '' }),
      ],
    }),
  },
  {
    id: 'meeting',
    icon: '📋',
    name: '회의록',
    desc: '안건·논의 내용·액션 아이템',
    build: () => ({
      title: `${formatKoreanShortDate()} 회의록`,
      icon: '📋',
      cover: 'sky-fog',
      tags: ['업무'],
      blocks: [
        createBlock('callout', { emoji: '📌', text: '참석자:  / 핵심 안건: ' }),
        createBlock('h2', { text: '주요 논의 내용' }),
        createBlock('numbered', { text: '' }),
        createBlock('numbered', { text: '' }),
        createBlock('h2', { text: '액션 아이템' }),
        createBlock('todo', { checked: false, text: '' }),
        createBlock('todo', { checked: false, text: '' }),
      ],
    }),
  },
  {
    id: 'idea',
    icon: '💡',
    name: '아이디어 노트',
    desc: '핵심 요약·생각 정리·참고 토글',
    build: () => ({
      title: '',
      icon: '💡',
      cover: 'warm-paper',
      tags: ['아이디어'],
      blocks: [
        createBlock('callout', { emoji: '💡', text: '핵심 한 줄 요약: ' }),
        createBlock('h2', { text: '생각 정리' }),
        createBlock('bullet', { text: '' }),
        createBlock('bullet', { text: '' }),
        createBlock('toggle', { text: '참고 링크 · 추가 메모', detail: '', open: true }),
      ],
    }),
  },
];

function createSampleNotes() {
  const now = Date.now();
  const sample1 = {
    id: 'note_welcome_sample',
    title: '메모 라이트 시작하기',
    icon: '✦',
    cover: 'warm-paper',
    folderId: null,
    tags: ['가이드', '아이디어'],
    pinned: true,
    trashed: false,
    createdAt: now - 1000 * 60 * 12,
    updatedAt: now - 1000 * 60 * 2,
    blocks: [
      createBlock('callout', {
        emoji: '📸',
        text: '하단 툴바의 [사진] 또는 [카메라] 버튼으로 이미지를 넣어 보세요. 가로 1080px WebP로 자동 압축되어 IndexedDB에 본문과 분리 저장되고, 용량 절감 배지가 바로 표시됩니다.',
      }),
      createBlock('h2', { text: '한 번의 탭으로 쓰는 가벼운 노션 블록' }),
      createBlock('paragraph', {
        text: '타이핑을 멈추면 0.7초 뒤 자동 저장되며, 30초 주기 안전 저장과 화면 전환 시 즉시 저장이 함께 작동합니다. 줄 맨 앞에서 / 를 입력하면 블록 메뉴도 바로 열립니다.',
      }),
      createBlock('h3', { text: '오늘 해볼 체크리스트' }),
      createBlock('todo', {
        checked: true,
        text: '모바일 키보드 상단 툴바에서 체크박스·소제목·인용 추가하기',
      }),
      createBlock('todo', {
        checked: false,
        text: '하단 [사진] 버튼으로 이미지 첨부하고 WebP 절감 배지 확인하기',
      }),
      createBlock('todo', {
        checked: false,
        text: '좌측 상단 목록을 열어 태그 필터와 JSON 백업·복원 살펴보기',
      }),
      createBlock('divider'),
      createBlock('h3', { text: '빠른 마크다운 단축 입력' }),
      createBlock('bullet', { text: '## + 스페이스 → 소제목 / ### + 스페이스 → 작은 제목' }),
      createBlock('bullet', { text: '[] + 스페이스 → 할일 체크박스 / - + 스페이스 → 목록' }),
      createBlock('bullet', { text: '> + 스페이스 → 인용문 / ! + 스페이스 → 콜아웃 / --- → 구분선' }),
      createBlock('quote', {
        text: '가볍게 열고, 빠르게 적고, 안전하게 보관하는 나만의 모바일 워크스페이스.',
      }),
    ],
  };

  const sample2 = {
    id: 'note_daily_ideas',
    title: '주간 아이디어 & 장보기 메모',
    icon: '🌿',
    cover: 'sage-mist',
    folderId: null,
    tags: ['일상', '업무'],
    pinned: false,
    trashed: false,
    createdAt: now - 1000 * 60 * 60 * 5,
    updatedAt: now - 1000 * 60 * 40,
    blocks: [
      createBlock('h2', { text: '이번 주 정리할 것' }),
      createBlock('todo', { checked: false, text: '회의 화이트보드 사진 찍어 바로 압축 기록하기' }),
      createBlock('todo', { checked: true, text: '핵심 태그(#업무, #일상)로 메모 분류해 두기' }),
      createBlock('todo', { checked: false, text: '주말 전 JSON 전체 백업 파일 내려받기' }),
      createBlock('h3', { text: '짧은 메모' }),
      createBlock('paragraph', {
        text: '이미지는 본문 JSON과 분리된 IndexedDB 이미지 저장소에 들어가기 때문에 메모가 쌓여도 목록 전환과 검색이 빠르게 유지됩니다.',
      }),
    ],
  };

  return [sample1, sample2];
}

export function noteToMarkdown(note) {
  const lines = [];
  const title = (note.title || '제목 없음').trim();
  lines.push(`# ${note.icon ? `${note.icon} ` : ''}${title}`);
  if (note.tags && note.tags.length > 0) {
    lines.push('');
    lines.push(note.tags.map((t) => `#${t}`).join(' '));
  }
  lines.push('');

  let numCounter = 0;
  for (const block of note.blocks || []) {
    if (block.type === 'numbered') {
      numCounter += 1;
    } else {
      numCounter = 0;
    }
    switch (block.type) {
      case 'h1':
        lines.push(`# ${block.text}`);
        break;
      case 'h2':
        lines.push(`## ${block.text}`);
        break;
      case 'h3':
        lines.push(`### ${block.text}`);
        break;
      case 'todo':
        lines.push(`- [${block.checked ? 'x' : ' '}] ${block.text}`);
        break;
      case 'bullet':
        lines.push(`- ${block.text}`);
        break;
      case 'numbered':
        lines.push(`${numCounter}. ${block.text}`);
        break;
      case 'toggle':
        lines.push(`<details>\n<summary>${block.text || '토글'}</summary>\n\n${block.detail || ''}\n</details>`);
        break;
      case 'quote':
        lines.push(`> ${block.text}`);
        break;
      case 'callout':
        lines.push(`> ${block.emoji || '💡'} ${block.text}`);
        break;
      case 'code': {
        // The fence must be longer than any backtick run inside the block.
        const runs = String(block.text || '').match(/`{3,}/g) || [];
        const fence = '`'.repeat(Math.max(3, ...runs.map((r) => r.length + 1)));
        lines.push(`${fence}${sanitizeCodeLang(block.lang)}\n${block.text || ''}\n${fence}`);
        break;
      }
      case 'divider':
        lines.push('---');
        break;
      case 'image': {
        const cap = block.caption ? block.caption.trim() : '첨부 이미지';
        lines.push(`![${cap}](litememo-image://${block.imageId || 'local'})`);
        break;
      }
      default:
        lines.push(block.text || '');
        break;
    }
  }

  return lines.join('\n').trim() + '\n';
}

export function noteToPlainText(note) {
  const lines = [];
  const title = (note.title || '').trim();
  if (title) {
    lines.push(title);
  }
  if (note.tags && note.tags.length > 0) {
    lines.push(note.tags.map((t) => `#${t}`).join(' '));
  }
  if (lines.length > 0) lines.push('');

  let numCounter = 0;
  for (const block of note.blocks || []) {
    if (block.type === 'numbered') {
      numCounter += 1;
    } else {
      numCounter = 0;
    }
    switch (block.type) {
      case 'h1':
      case 'h2':
      case 'h3':
        if (block.text) lines.push(`[${block.text}]`);
        break;
      case 'todo':
        lines.push(`${block.checked ? '☑' : '☐'} ${block.text || ''}`);
        break;
      case 'bullet':
        lines.push(`• ${block.text || ''}`);
        break;
      case 'numbered':
        lines.push(`${numCounter}. ${block.text || ''}`);
        break;
      case 'quote':
        lines.push(`"${block.text || ''}"`);
        break;
      case 'callout':
        lines.push(`${block.emoji || '💡'} ${block.text || ''}`);
        break;
      case 'toggle':
        lines.push(`▸ ${block.text || ''}`);
        if (block.detail && block.detail.trim()) {
          for (const sub of block.detail.split('\n')) {
            lines.push(`  ${sub}`);
          }
        }
        break;
      case 'divider':
        lines.push('──────────');
        break;
      case 'image':
        lines.push(`[사진${block.caption ? `: ${block.caption.trim()}` : ''}]`);
        break;
      default:
        lines.push(block.text || '');
        break;
    }
  }

  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

export function extractNotePreview(note) {
  if (!note || !Array.isArray(note.blocks)) return '내용 없음';
  for (const b of note.blocks) {
    if (b.type === 'image') continue;
    const text = (b.text || '').trim();
    if (text) return text;
  }
  const hasImg = note.blocks.some((b) => b.type === 'image');
  return hasImg ? '📷 이미지 메모' : '빈 메모';
}

export function countChecklistStats(note) {
  let total = 0;
  let done = 0;
  let chars = (note?.title || '').length;
  let images = 0;
  for (const b of note?.blocks || []) {
    if (b.type === 'todo') {
      total++;
      if (b.checked) done++;
    }
    if (b.type === 'image') {
      images++;
      chars += (b.caption || '').length;
    } else if (typeof b.text === 'string') {
      chars += b.text.length;
      if (b.type === 'toggle' && typeof b.detail === 'string') {
        chars += b.detail.length;
      }
    }
  }
  return { total, done, chars, images };
}

class LiteMemoStore {
  constructor() {
    this.notes = [];
    this.folders = [];
    this.templates = [];
    this.activeNoteId = null;
    this.filterFolderId = null; // null | '__unfiled__' | folderId
    this.filterTag = null; // null | '__pinned__' | '__trash__' | '__archive__' | tagName
    this.searchQuery = '';
    this.sortBy = this._readSortPref(); // 'updated' | 'created' | 'title'
    this.saveStatus = 'saved'; // 'saved' | 'pending' | 'saving' | 'error'
    this.lastSavedAt = Date.now();
    this.lastSaveReason = '';
    this.dirty = false;
    this.debounceTimer = null;
    this.safetyTimer = null;
    this.listeners = new Set();

    // Undo / Redo per active note
    this.undoStack = [];
    this.redoStack = [];
    this.lastHistoryPushAt = 0;
  }

  subscribe(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit(event = 'change') {
    for (const fn of this.listeners) {
      try {
        fn(event, this);
      } catch (err) {
        console.error('Store listener error:', err);
      }
    }
  }

  async init() {
    await initStorage();
    let [notes, folders] = await Promise.all([getAllNotes(), getAllFolders()]);
    if (notes.length === 0) {
      const samples = createSampleNotes();
      for (const s of samples) {
        await saveNote(s);
      }
      notes = await getAllNotes();
    }

    this.notes = notes;
    this.folders = folders || [];
    this.templates = await getAllTemplates();
    await this._backfillDeletedAt();
    const purged = await this.purgeExpiredTrash();
    this.sortNotes();
    this.sortFolders();
    const firstActive =
      this._firstOpenNote() || this.notes.find((n) => !n.trashed) || this.notes[0];
    this.activeNoteId = firstActive ? firstActive.id : null;
    this.resetHistory();
    this.startSafetyTimer();
    this.bindLifecycleFlush();
    this.emit('init');
    if (purged) this.emit('data-persisted', '휴지통 자동 비우기');
  }

  async _backfillDeletedAt() {
    for (const note of this.notes) {
      if (ensureDeletedAt(note)) await saveNote(note);
    }
  }

  /** Permanently removes notes that have been in the trash for 30 days; returns the count. */
  async purgeExpiredTrash(now = Date.now()) {
    const expired = this.notes.filter((n) => isTrashExpired(n, now));
    if (!expired.length) return 0;
    try {
      await this._destroyNotes(expired);
    } catch (err) {
      console.error('Trash auto-purge failed:', err);
      return 0;
    }
    return expired.length;
  }

  async _destroyNotes(targets) {
    const ids = new Set(targets.map((n) => n.id));
    const survivors = this.notes.filter((n) => !ids.has(n.id));
    // Duplicated notes share image ids, so images a surviving note shows are kept.
    const keepImageIds = new Set(
      survivors.flatMap((n) => (n.blocks || []).map((b) => b.imageId).filter(Boolean))
    );
    for (const note of targets) {
      await deleteNotePermanent(note.id, { keepImageIds });
      unlockedNoteIds.delete(note.id);
    }
    this.notes = survivors;
    await cleanupOrphanImages({ extraReferencedIds: this.getAllInMemoryImageIds() });
  }

  async setLocked(noteId, locked) {
    const note = this.notes.find((n) => n.id === noteId);
    if (!note) return;
    if (this.dirty) await this.flushSave('잠금 변경 전 저장');
    note.locked = Boolean(locked);
    note.updatedAt = Date.now();
    unlockedNoteIds.delete(note.id);
    // Older snapshots carry the previous lock state.
    this.resetHistory();
    this.sortNotes();
    await saveNote(note);
    this.emit('active-note-changed');
    this.emit('list-update');
    this.emit('data-persisted', '메모 잠금 변경');
  }

  startSafetyTimer() {
    if (this.safetyTimer) clearInterval(this.safetyTimer);
    this.safetyTimer = setInterval(() => {
      if (this.dirty) {
        this.flushSave('30초 안전 저장');
      }
    }, SAFETY_INTERVAL_MS);
  }

  bindLifecycleFlush() {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden' && this.dirty) {
        this.flushSave('화면 전환 즉시 저장');
      }
    });

    window.addEventListener('pagehide', () => {
      if (this.dirty) {
        this.flushSave('페이지 종료 저장');
      }
    });

    window.addEventListener('beforeunload', () => {
      if (this.dirty) {
        this.flushSave('종료 전 저장');
      }
    });
  }

  getActiveNote() {
    return this.notes.find((n) => n.id === this.activeNoteId) || null;
  }

  getAllInMemoryImageIds() {
    const ids = [];
    for (const note of this.notes) {
      if (!Array.isArray(note.blocks)) continue;
      for (const block of note.blocks) {
        if (block.type === 'image' && block.imageId) {
          ids.push(block.imageId);
        }
      }
    }
    return ids;
  }

  _readSortPref() {
    try {
      const v = localStorage.getItem(SORT_KEY);
      return v === 'created' || v === 'title' ? v : 'updated';
    } catch {
      return 'updated';
    }
  }

  setSortBy(mode) {
    const next = mode === 'created' || mode === 'title' ? mode : 'updated';
    if (this.sortBy === next) return;
    this.sortBy = next;
    try {
      localStorage.setItem(SORT_KEY, next);
    } catch {
      /* ignore */
    }
    this.sortNotes();
    this.emit('list-update');
  }

  sortNotes() {
    this.notes.sort((a, b) => {
      if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
      if (this.sortBy === 'created') {
        return (b.createdAt || 0) - (a.createdAt || 0);
      }
      if (this.sortBy === 'title') {
        const ta = (a.title || '제목 없음').trim();
        const tb = (b.title || '제목 없음').trim();
        const cmp = ta.localeCompare(tb, 'ko');
        if (cmp !== 0) return cmp;
      }
      return (b.updatedAt || 0) - (a.updatedAt || 0);
    });
  }

  sortFolders() {
    this.folders.sort((a, b) => {
      const orderDiff = (Number(a.order) || 0) - (Number(b.order) || 0);
      if (orderDiff !== 0) return orderDiff;
      const createdDiff = (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0);
      if (createdDiff !== 0) return createdDiff;
      return (a.name || '').localeCompare(b.name || '', 'ko');
    });
  }

  getFolderById(folderId) {
    if (!folderId) return null;
    return this.folders.find((f) => f.id === folderId) || null;
  }

  getValidFolderId(folderId) {
    if (!folderId || typeof folderId !== 'string') return null;
    return this.folders.some((f) => f.id === folderId) ? folderId : null;
  }

  _noteMatchesFolderFilter(note, folderFilter = this.filterFolderId) {
    if (!folderFilter) return true;
    const validId = this.getValidFolderId(note?.folderId);
    if (folderFilter === '__unfiled__') return validId === null;
    return validId === folderFilter;
  }

  getFolderCounts() {
    let totalActive = 0;
    let unfiledCount = 0;
    const byFolderId = new Map();
    for (const f of this.folders) {
      byFolderId.set(f.id, 0);
    }
    for (const n of this.notes) {
      if (n.trashed || n.archived) continue;
      totalActive += 1;
      const validId = this.getValidFolderId(n.folderId);
      if (validId) {
        byFolderId.set(validId, (byFolderId.get(validId) || 0) + 1);
      } else {
        unfiledCount += 1;
      }
    }
    return { totalActive, unfiledCount, byFolderId };
  }

  getAllTagsWithCounts() {
    const scopeFolder = this.getScopeFolderId();
    return countTags(
      this.notes.filter(
        (n) =>
          !n.trashed &&
          !n.archived &&
          (!scopeFolder || this._noteMatchesFolderFilter(n, scopeFolder))
      )
    );
  }

  /** Folder filter in effect; trash and archive views span every folder. */
  getScopeFolderId() {
    return this.filterTag === '__trash__' || this.filterTag === '__archive__'
      ? null
      : this.filterFolderId;
  }

  getFilteredNotes() {
    const q = this.searchQuery.trim().toLowerCase();
    const tagQ = tagQueryOf(q);
    const scopeFolder = this.getScopeFolderId();
    return this.notes.filter((note) => {
      if (!isVisibleInView(note, this.filterTag)) return false;
      if (scopeFolder && !this._noteMatchesFolderFilter(note, scopeFolder)) return false;
      if (this.filterTag === '__pinned__' && !note.pinned) return false;
      if (
        this.filterTag &&
        !this.filterTag.startsWith('__') &&
        !(note.tags || []).includes(this.filterTag)
      ) {
        return false;
      }

      if (!q) return true;
      const inTitle = (note.title || '').toLowerCase().includes(q);
      const inTags = (note.tags || []).some((t) => t.toLowerCase().includes(q));
      const folderName = (this.getFolderById(note.folderId)?.name || '').toLowerCase();
      const inFolder = folderName.includes(q);
      const inBlocks = !isNoteHidden(note) && (note.blocks || []).some(
        (b) =>
          (b.text && b.text.toLowerCase().includes(q)) ||
          (b.detail && b.detail.toLowerCase().includes(q)) ||
          (b.caption && b.caption.toLowerCase().includes(q))
      );
      const inHashTag =
        q.startsWith('#') &&
        Boolean(tagQ) &&
        (note.tags || []).some((t) => findMatchRanges(t, tagQ).length > 0);
      return inTitle || inTags || inHashTag || inFolder || inBlocks;
    });
  }

  /* ==================== HISTORY (UNDO / REDO) ==================== */

  cloneNoteSnapshot(note) {
    return JSON.parse(JSON.stringify(note));
  }

  resetHistory() {
    this.undoStack = [];
    this.redoStack = [];
    this.lastHistoryPushAt = 0;
  }

  pushHistory(force = false) {
    const note = this.getActiveNote();
    if (!note) return;
    const now = Date.now();
    if (!force && now - this.lastHistoryPushAt < 1100 && this.undoStack.length > 0) {
      return;
    }
    this.undoStack.push(this.cloneNoteSnapshot(note));
    if (this.undoStack.length > MAX_HISTORY) {
      this.undoStack.shift();
    }
    this.redoStack = [];
    this.lastHistoryPushAt = now;
  }

  canUndo() {
    return this.undoStack.length > 0;
  }

  canRedo() {
    return this.redoStack.length > 0;
  }

  undo() {
    if (!this.canUndo()) return false;
    const current = this.getActiveNote();
    if (!current || isNoteHidden(current)) return false;

    this.redoStack.push(this.cloneNoteSnapshot(current));
    const previous = this.undoStack.pop();
    const idx = this.notes.findIndex((n) => n.id === current.id);
    if (idx !== -1) {
      this.notes[idx] = {
        ...previous,
        folderId: this.getValidFolderId(previous.folderId),
        locked: Boolean(current.locked),
        updatedAt: Date.now(),
      };
      this.scheduleAutoSave('실행 취소');
      this.emit('note-replaced');
      return true;
    }
    return false;
  }

  redo() {
    if (!this.canRedo()) return false;
    const current = this.getActiveNote();
    if (!current || isNoteHidden(current)) return false;

    this.undoStack.push(this.cloneNoteSnapshot(current));
    const next = this.redoStack.pop();
    const idx = this.notes.findIndex((n) => n.id === current.id);
    if (idx !== -1) {
      this.notes[idx] = {
        ...next,
        folderId: this.getValidFolderId(next.folderId),
        locked: Boolean(current.locked),
        updatedAt: Date.now(),
      };
      this.scheduleAutoSave('다시 실행');
      this.emit('note-replaced');
      return true;
    }
    return false;
  }

  /* ==================== AUTO-SAVE PIPELINE ==================== */

  scheduleAutoSave(reason = '자동 저장') {
    const note = this.getActiveNote();
    if (!note) return;

    note.updatedAt = Date.now();
    this.dirty = true;
    this.saveStatus = 'pending';
    this.lastSaveReason = reason;
    this.sortNotes();
    this.emit('save-status');
    this.emit('list-update');

    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.flushSave(reason);
    }, AUTOSAVE_DEBOUNCE_MS);
  }

  async flushSave(reason = '즉시 저장') {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    const note = this.getActiveNote();
    if (!note) return;

    this.saveStatus = 'saving';
    this.emit('save-status');

    try {
      await saveNote(note);
      this.dirty = false;
      this.saveStatus = 'saved';
      this.lastSavedAt = Date.now();
      this.lastSaveReason = reason;
      this.emit('save-status');
      this.emit('data-persisted', reason);
    } catch (err) {
      if (isQuotaExceededError(err)) {
        try {
          await cleanupOrphanImages({ extraReferencedIds: this.getAllInMemoryImageIds() });
          await saveNote(note);
          this.dirty = false;
          this.saveStatus = 'saved';
          this.lastSavedAt = Date.now();
          this.lastSaveReason = reason;
          this.emit('save-status');
          this.emit('data-persisted', reason);
          return;
        } catch (retryErr) {
          console.error('Failed to save note after quota cleanup:', retryErr);
          this.saveStatus = 'error';
          this.emit('save-status');
          if (isQuotaExceededError(retryErr)) {
            this.emit('quota-exceeded');
          }
          return;
        }
      }
      console.error('Failed to save note:', err);
      this.saveStatus = 'error';
      this.emit('save-status');
    }
  }

  /* ==================== NOTE CRUD ==================== */

  async selectNote(noteId) {
    if (noteId === this.activeNoteId) return;
    if (this.dirty) {
      await this.flushSave('메모 전환 즉시 저장');
    }
    this.activeNoteId = noteId;
    this.resetHistory();
    this.emit('active-note-changed');
  }

  async createNote(overrides = {}) {
    if (this.dirty) {
      await this.flushSave('새 메모 작성 전 저장');
    }
    if (this.filterTag === '__trash__' || this.filterTag === '__archive__') {
      this.filterTag = null;
    }
    const initialTags =
      this.filterTag && !this.filterTag.startsWith('__') ? [this.filterTag] : [];
    const defaultFolderId =
      this.filterFolderId && !this.filterFolderId.startsWith('__')
        ? this.getValidFolderId(this.filterFolderId)
        : null;
    const folderId =
      overrides.folderId !== undefined
        ? overrides.folderId
          ? this.getValidFolderId(overrides.folderId)
          : null
        : defaultFolderId;
    const note = createEmptyNote({
      tags: initialTags,
      ...overrides,
      folderId,
    });
    this.notes.unshift(note);
    this.sortNotes();
    this.activeNoteId = note.id;
    this.resetHistory();
    await saveNote(note);
    this.dirty = false;
    this.saveStatus = 'saved';
    this.lastSavedAt = Date.now();
    this.lastSaveReason = '새 메모 생성';
    this.emit('active-note-changed');
    this.emit('list-update');
    this.emit('save-status');
    this.emit('data-persisted', '새 메모 생성');
    return note;
  }

  async createNoteFromTemplate(templateId) {
    const custom = this.templates.find((t) => t.id === templateId);
    const preset = custom
      ? {
          title: custom.title,
          icon: custom.icon,
          cover: custom.cover,
          tags: [...custom.tags],
          blocks: custom.blocks.map((b) => ({ ...b, id: uid('blk') })),
        }
      : (NOTE_TEMPLATES.find((t) => t.id === templateId) || NOTE_TEMPLATES[0]).build();
    const filterTag =
      this.filterTag && !this.filterTag.startsWith('__') ? this.filterTag : null;
    const mergedTags = Array.from(
      new Set([...(preset.tags || []), ...(filterTag ? [filterTag] : [])])
    );
    return this.createNote({ ...preset, tags: mergedTags });
  }

  async duplicateActiveNote() {
    const src = this.getActiveNote();
    if (!src) return null;
    if (this.dirty) await this.flushSave('복제 전 저장');
    const copy = this.cloneNoteSnapshot(src);
    const now = Date.now();
    copy.id = uid('note');
    copy.title = src.title ? `${src.title} (사본)` : '사본 메모';
    copy.folderId = this.getValidFolderId(src.folderId);
    copy.pinned = false;
    copy.trashed = false;
    copy.archived = false;
    delete copy.deletedAt;
    if (copy.locked) unlockedNoteIds.add(copy.id);
    copy.createdAt = now;
    copy.updatedAt = now;
    copy.blocks = copy.blocks.map((b) => ({ ...b, id: uid('blk') }));
    this.notes.unshift(copy);
    this.sortNotes();
    this.activeNoteId = copy.id;
    this.resetHistory();
    await saveNote(copy);
    this.emit('active-note-changed');
    this.emit('list-update');
    this.emit('data-persisted', '메모 복제');
    return copy;
  }

  async togglePin(noteId = this.activeNoteId) {
    const note = this.notes.find((n) => n.id === noteId);
    if (!note) return;
    note.pinned = !note.pinned;
    note.updatedAt = Date.now();
    this.sortNotes();
    await saveNote(note);
    this.emit('list-update');
    this.emit('meta-update');
    this.emit('data-persisted', '메모 고정 변경');
  }

  async moveToTrash(noteId = this.activeNoteId) {
    const note = this.notes.find((n) => n.id === noteId);
    if (!note) return;
    note.trashed = true;
    note.deletedAt = Date.now();
    note.pinned = false;
    note.updatedAt = Date.now();
    await saveNote(note);

    if (this.activeNoteId === noteId) await this._openAnotherNote();
    this.emit('active-note-changed');
    this.emit('list-update');
    this.emit('data-persisted', '휴지통 이동');
  }

  _firstOpenNote() {
    return this.notes.find((n) => !n.trashed && !n.archived) || null;
  }

  /** Makes another visible note active (creating an empty one when none is left). */
  async _openAnotherNote() {
    let next = this._firstOpenNote();
    if (!next) {
      next = createEmptyNote();
      this.notes.unshift(next);
      await saveNote(next);
    }
    this.activeNoteId = next.id;
    this.resetHistory();
  }

  /* ==================== BULK / ARCHIVE / TAGS ==================== */

  /** Applies `mutate(note)` to each note; a `false` return means "unchanged". */
  async _updateNotes(noteIds, mutate, reason) {
    const ids = new Set(noteIds);
    if (this.dirty) await this.flushSave(`${reason} 전 저장`);
    const now = Date.now();
    const changed = [];
    for (const note of this.notes) {
      if (!ids.has(note.id) || mutate(note) === false) continue;
      note.updatedAt = now;
      await saveNote(note);
      changed.push(note);
    }
    if (changed.length === 0) return 0;

    const active = changed.find((n) => n.id === this.activeNoteId);
    if (active) {
      // Older undo snapshots would silently revert the bulk change.
      this.resetHistory();
    }
    this.sortNotes();
    if (active?.trashed && this.filterTag !== '__trash__') await this._openAnotherNote();
    if (active) this.emit('active-note-changed');
    this.emit('list-update');
    this.emit('data-persisted', reason);
    return changed.length;
  }

  setArchived(noteIds, archived) {
    const next = Boolean(archived);
    return this._updateNotes(
      noteIds,
      (note) => {
        if (note.trashed || Boolean(note.archived) === next) return false;
        note.archived = next;
        return true;
      },
      next ? '보관' : '보관 해제'
    );
  }

  bulkMoveToFolder(noteIds, folderId) {
    const validId = folderId ? this.getValidFolderId(folderId) : null;
    return this._updateNotes(
      noteIds,
      (note) => {
        if (note.trashed || (note.folderId || null) === validId) return false;
        note.folderId = validId;
        return true;
      },
      '폴더 이동'
    );
  }

  bulkAddTag(noteIds, rawTag) {
    const tag = cleanTagName(rawTag);
    if (!tag) return Promise.resolve(0);
    return this._updateNotes(
      noteIds,
      (note) => {
        if (note.trashed || (note.tags || []).includes(tag)) return false;
        note.tags = [...(note.tags || []), tag];
        return true;
      },
      '태그 추가'
    );
  }

  bulkMoveToTrash(noteIds) {
    return this._updateNotes(
      noteIds,
      (note) => {
        if (note.trashed) return false;
        note.trashed = true;
        note.deletedAt = Date.now();
        note.pinned = false;
        return true;
      },
      '휴지통 이동'
    );
  }

  bulkRestore(noteIds) {
    return this._updateNotes(
      noteIds,
      (note) => {
        if (!note.trashed) return false;
        note.trashed = false;
        delete note.deletedAt;
        return true;
      },
      '휴지통 복구'
    );
  }

  /** Renames a tag on every note (archived and trashed included), merging duplicates. */
  async renameTag(from, rawTo) {
    const to = cleanTagName(rawTo);
    if (!to || to === from) return 0;
    if (this.filterTag === from) this.filterTag = to;
    return this._updateNotes(
      this.notes.map((n) => n.id),
      (note) => {
        const tags = renameTagInList(note.tags, from, to);
        if (!tags) return false;
        note.tags = tags;
        return true;
      },
      '태그 이름 변경'
    );
  }

  async deleteTags(tagNames) {
    if (tagNames.includes(this.filterTag)) this.filterTag = null;
    return this._updateNotes(
      this.notes.map((n) => n.id),
      (note) => {
        const tags = removeTagsFromList(note.tags, tagNames);
        if (!tags) return false;
        note.tags = tags;
        return true;
      },
      '태그 삭제'
    );
  }

  /* ==================== CUSTOM TEMPLATES ==================== */

  async saveActiveAsTemplate(name) {
    const note = this.getActiveNote();
    if (!note) throw new Error('저장할 메모가 없습니다.');
    if (this.templates.length >= MAX_TEMPLATES) {
      throw new Error(`템플릿은 최대 ${MAX_TEMPLATES}개까지 저장할 수 있습니다.`);
    }
    const now = Date.now();
    const template = sanitizeTemplate({
      ...this.cloneNoteSnapshot(note),
      id: uid('tpl'),
      name,
      createdAt: now,
      updatedAt: now,
    });
    if (!template) throw new Error('템플릿 이름을 입력해 주세요.');
    await saveTemplate(template);
    this.templates.push(template);
    this.emit('data-persisted', '템플릿 저장');
    const skippedImages = note.blocks.filter((b) => b.type === 'image').length;
    return { template, skippedImages };
  }

  async deleteTemplate(templateId) {
    await deleteTemplateRecord(templateId);
    this.templates = this.templates.filter((t) => t.id !== templateId);
    this.emit('data-persisted', '템플릿 삭제');
  }

  async restoreFromTrash(noteId) {
    const note = this.notes.find((n) => n.id === noteId);
    if (!note) return;
    note.trashed = false;
    delete note.deletedAt;
    note.updatedAt = Date.now();
    this.sortNotes();
    await saveNote(note);
    this.emit('list-update');
    this.emit('meta-update');
    this.emit('data-persisted', '휴지통 복구');
  }

  async deletePermanently(noteId) {
    await this.deleteManyPermanently([noteId]);
  }

  async deleteManyPermanently(noteIds, reason = '영구 삭제') {
    const ids = new Set(noteIds);
    const targets = this.notes.filter((n) => ids.has(n.id));
    if (targets.length === 0) return 0;
    await this._destroyNotes(targets);

    if (!this.notes.some((n) => n.id === this.activeNoteId)) await this._openAnotherNote();
    this.emit('active-note-changed');
    this.emit('list-update');
    this.emit('data-persisted', reason);
    return targets.length;
  }

  async emptyTrash() {
    const trashedIds = this.notes.filter((n) => n.trashed).map((n) => n.id);
    if (trashedIds.length === 0) return 0;
    this.filterTag = null;
    return this.deleteManyPermanently(trashedIds, '휴지통 비우기');
  }

  async reloadFromDB() {
    const [notes, folders] = await Promise.all([getAllNotes(), getAllFolders()]);
    this.notes = notes;
    this.folders = folders || [];
    this.templates = await getAllTemplates();
    unlockedNoteIds.clear();
    await this._backfillDeletedAt();
    this.sortNotes();
    this.sortFolders();
    if (
      this.filterFolderId &&
      this.filterFolderId !== '__unfiled__' &&
      !this.folders.some((f) => f.id === this.filterFolderId)
    ) {
      this.filterFolderId = null;
    }
    if (!this.notes.some((n) => n.id === this.activeNoteId)) {
      const first =
        this._firstOpenNote() || this.notes.find((n) => !n.trashed) || this.notes[0];
      if (first) {
        this.activeNoteId = first.id;
      } else {
        const created = createEmptyNote();
        this.notes.unshift(created);
        await saveNote(created);
        this.activeNoteId = created.id;
      }
    }
    this.resetHistory();
    this.dirty = false;
    this.saveStatus = 'saved';
    this.emit('active-note-changed');
    this.emit('list-update');
    this.emit('save-status');
    this.emit('data-persisted', '백업 복원');
  }

  /* ==================== FOLDER CRUD & FILTERING ==================== */

  async createFolder({ name, icon = '📁' }) {
    const cleanName = typeof name === 'string' ? name.trim().slice(0, 40) : '';
    if (!cleanName) {
      throw new Error('폴더 이름을 입력해 주세요.');
    }
    if (this.folders.some((f) => f.name.trim().toLowerCase() === cleanName.toLowerCase())) {
      throw new Error('같은 이름의 폴더가 이미 있습니다.');
    }
    const now = Date.now();
    const maxOrder = this.folders.reduce((max, f) => Math.max(max, Number(f.order) || 0), -1);
    const folder = {
      id: uid('fld'),
      name: cleanName,
      icon: typeof icon === 'string' && icon.trim() ? icon.trim().slice(0, 16) : '📁',
      order: maxOrder + 1,
      createdAt: now,
      updatedAt: now,
    };
    await saveFolder(folder);
    this.folders.push(folder);
    this.sortFolders();
    this.emit('list-update');
    this.emit('meta-update');
    this.emit('data-persisted', '폴더 생성');
    return folder;
  }

  async updateFolder(folderId, { name, icon }) {
    const folder = this.folders.find((f) => f.id === folderId);
    if (!folder) {
      throw new Error('폴더를 찾을 수 없습니다.');
    }
    const cleanName = typeof name === 'string' ? name.trim().slice(0, 40) : '';
    if (!cleanName) {
      throw new Error('폴더 이름을 입력해 주세요.');
    }
    if (
      this.folders.some(
        (f) => f.id !== folderId && f.name.trim().toLowerCase() === cleanName.toLowerCase()
      )
    ) {
      throw new Error('같은 이름의 폴더가 이미 있습니다.');
    }
    folder.name = cleanName;
    if (typeof icon === 'string' && icon.trim()) {
      folder.icon = icon.trim().slice(0, 16);
    }
    folder.updatedAt = Date.now();
    this.sortFolders();
    await saveFolder(folder);
    this.emit('list-update');
    this.emit('meta-update');
    this.emit('data-persisted', '폴더 수정');
    return folder;
  }

  async moveFolder(folderId, direction) {
    const result = reorderFolders(this.folders, folderId, direction);
    if (!result) return false;
    this.folders = result.folders;
    for (const folder of result.changed) {
      await saveFolder(folder);
    }
    this.emit('list-update');
    this.emit('data-persisted', '폴더 순서 변경');
    return true;
  }

  async deleteFolder(folderId) {
    await deleteFolderRecord(folderId);
    this.folders = this.folders.filter((f) => f.id !== folderId);
    for (const note of this.notes) {
      if (note.folderId === folderId) {
        note.folderId = null;
      }
    }
    if (this.filterFolderId === folderId) {
      this.filterFolderId = null;
    }
    this.emit('list-update');
    this.emit('meta-update');
    this.emit('data-persisted', '폴더 삭제');
  }

  async moveNoteToFolder(noteId = this.activeNoteId, folderId = null) {
    const note = this.notes.find((n) => n.id === noteId);
    if (!note || note.trashed) return false;
    const validId = folderId ? this.getValidFolderId(folderId) : null;
    if ((note.folderId || null) === validId) return false;

    const isActive = note.id === this.activeNoteId;
    if (isActive) {
      this.pushHistory(true);
      if (this.debounceTimer) {
        clearTimeout(this.debounceTimer);
        this.debounceTimer = null;
      }
    }
    note.folderId = validId;
    note.updatedAt = Date.now();
    this.sortNotes();
    await saveNote(note);

    if (isActive) {
      this.dirty = false;
      this.saveStatus = 'saved';
      this.lastSavedAt = Date.now();
      this.lastSaveReason = '폴더 이동';
      this.emit('save-status');
    }
    this.emit('list-update');
    this.emit('meta-update');
    this.emit('data-persisted', '폴더 이동');
    return true;
  }

  setFilterFolder(folderId) {
    const next =
      folderId === '__unfiled__'
        ? '__unfiled__'
        : folderId
          ? this.getValidFolderId(folderId)
          : null;
    this.filterFolderId = next;
    if (this.filterTag === '__trash__' || this.filterTag === '__archive__') {
      this.filterTag = null;
    } else if (this.filterTag === '__pinned__') {
      const hasPinned = this.notes.some(
        (n) => !n.trashed && !n.archived && n.pinned && this._noteMatchesFolderFilter(n, next)
      );
      if (!hasPinned) this.filterTag = null;
    } else if (this.filterTag && !this.filterTag.startsWith('__')) {
      const hasTag = this.notes.some(
        (n) =>
          !n.trashed &&
          !n.archived &&
          this._noteMatchesFolderFilter(n, next) &&
          (n.tags || []).includes(this.filterTag)
      );
      if (!hasTag) this.filterTag = null;
    }
    this.emit('list-update');
  }

  setFilterTag(tag) {
    this.filterTag = tag;
    this.emit('list-update');
  }

  setSearchQuery(query) {
    this.searchQuery = query;
    this.emit('list-update');
  }

  addTagToActive(rawTag) {
    const note = this.getActiveNote();
    if (!note) return false;
    const cleaned = cleanTagName(rawTag);
    if (!cleaned) return false;
    if (!Array.isArray(note.tags)) note.tags = [];
    if (note.tags.includes(cleaned)) return false;
    this.pushHistory(true);
    note.tags.push(cleaned);
    this.scheduleAutoSave('태그 추가');
    this.emit('meta-update');
    return true;
  }

  removeTagFromActive(tag) {
    const note = this.getActiveNote();
    if (!note || !Array.isArray(note.tags)) return;
    this.pushHistory(true);
    note.tags = note.tags.filter((t) => t !== tag);
    this.scheduleAutoSave('태그 제거');
    this.emit('meta-update');
  }

  updateActiveMeta(patch) {
    const note = this.getActiveNote();
    if (!note) return;
    this.pushHistory(true);
    Object.assign(note, patch);
    this.scheduleAutoSave('메모 속성 변경');
    this.emit('meta-update');
  }

  async getStats() {
    return getStorageStats(this.notes);
  }
}

export const store = new LiteMemoStore();
