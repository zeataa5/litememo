/**
 * LiteMemo (라이트메모) Main Application Bootstrap
 */

import { store, NOTE_TEMPLATES, noteToMarkdown, noteToPlainText } from './store.js';
import { getStorageAdapter } from './db.js';
import { isCapacitorNative } from './storage/index.js';
import {
  bindNativeBackButton,
  cleanupNativeShareCache,
  copyTextToClipboard,
  shareOrCopyText,
} from './nativeBridge.js';
import { sanitizeFileName } from './security.js';
import { BlockEditor } from './editor.js';
import { KeyboardToolbar } from './toolbar.js';
import { SidebarDrawer } from './sidebar.js';
import {
  ensurePersistentStorage,
  getBackupReminder,
  retryPersistentStorageOnInteraction,
} from './persistence.js';
import { scheduleLocalFileMirror } from './localFileBackup.js';
import { FindInNote } from './findInNote.js';
import { promptText } from './dialogs.js';
import { canEditNote, isNoteHidden, unlockedNoteIds } from './pinLock.js';
import {
  changePin,
  checkPin,
  closePinModal,
  ensurePinConfigured,
  ensureUnlocked,
  isPinModalOpen,
} from './pinUi.js';
import { getPinLock } from './db.js';

const THEME_KEY = 'litememo_theme';
const FONT_SIZE_KEY = 'litememo_font_size';

let toastTimer = null;
function showToast(message, { multiline = false, duration = 2800 } = {}) {
  const el = document.getElementById('toast');
  if (!el) return;
  el.textContent = message;
  el.classList.toggle('is-multiline', multiline);
  el.classList.add('is-visible');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.classList.remove('is-visible');
  }, duration);
}

function initTheme() {
  const saved = localStorage.getItem(THEME_KEY);
  const prefersDark =
    window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
  const theme = saved || (prefersDark ? 'dark' : 'light');
  applyTheme(theme);
}

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  const btn = document.getElementById('themeToggleBtn');
  if (btn) {
    btn.textContent = theme === 'dark' ? '라이트 모드' : '다크 모드';
  }
  const metaTheme = document.querySelector('meta[name="theme-color"]');
  if (metaTheme) {
    metaTheme.setAttribute('content', theme === 'dark' ? '#191919' : '#ffffff');
  }
}

function toggleTheme() {
  const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  localStorage.setItem(THEME_KEY, next);
  applyTheme(next);
  showToast(next === 'dark' ? '다크 모드로 전환했습니다.' : '라이트 모드로 전환했습니다.');
}

function initFontSize() {
  let saved = 'md';
  try {
    const v = localStorage.getItem(FONT_SIZE_KEY);
    if (v === 'sm' || v === 'md' || v === 'lg') saved = v;
  } catch {
    /* ignore */
  }
  applyFontSize(saved);
}

function applyFontSize(size) {
  const valid = size === 'sm' || size === 'lg' ? size : 'md';
  document.documentElement.dataset.fontSize = valid;
  document.querySelectorAll('.font-seg-btn[data-font-size]').forEach((btn) => {
    btn.classList.toggle('is-active', btn.dataset.fontSize === valid);
  });
}

function setFontSize(size) {
  const valid = size === 'sm' || size === 'lg' ? size : 'md';
  try {
    localStorage.setItem(FONT_SIZE_KEY, valid);
  } catch {
    /* ignore */
  }
  applyFontSize(valid);
  window.dispatchEvent(new Event('resize'));
  const labels = { sm: '작게', md: '보통', lg: '크게' };
  showToast(`글자 크기: ${labels[valid]}`);
}

function updateSaveIndicator() {
  const dot = document.getElementById('saveDot');
  const label = document.getElementById('saveStatusText');
  if (!dot || !label) return;

  dot.dataset.status = store.saveStatus;
  switch (store.saveStatus) {
    case 'pending':
      label.textContent = '입력 중…';
      break;
    case 'saving':
      label.textContent = '저장 중…';
      break;
    case 'error':
      label.textContent = '저장 오류';
      break;
    default: {
      const reason = store.lastSaveReason;
      if (reason && reason.includes('30초')) {
        label.textContent = '안전 저장됨';
      } else {
        label.textContent = '저장됨';
      }
      break;
    }
  }
}

function updateHeaderPinButton() {
  const note = store.getActiveNote();
  const pinBtn = document.getElementById('pinNoteBtn');
  if (!pinBtn || !note) return;
  pinBtn.classList.toggle('is-pinned', Boolean(note.pinned));
  pinBtn.title = note.pinned ? '상단 고정 해제' : '메모 상단 고정';
  pinBtn.setAttribute('aria-pressed', String(Boolean(note.pinned)));
}

const TEXT_ENTRY_IDS = new Set([
  'searchNotesInput', 'addTagInput', 'findInput', 'inputModalField',
  'lockPinInput', 'pinCurrentInput', 'pinNewInput', 'pinConfirmInput',
]);
const isTextEntry = (id) => TEXT_ENTRY_IDS.has(id);

function updateRelockButton() {
  const note = store.getActiveNote();
  document.getElementById('relockBtn').hidden = !note?.locked || isNoteHidden(note);
}

/** Active note after the PIN gate, or null when locked and the user did not unlock it. */
async function getReadableNote() {
  const note = store.getActiveNote();
  return note && (await ensureUnlocked([note])) ? note : null;
}

function downloadMarkdown(note) {
  const md = noteToMarkdown(note);
  const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = sanitizeFileName(note.title, { fallback: 'memo-lite', ext: 'md' });
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  showToast('Markdown(.md) 파일로 내보냈습니다.');
}

async function bootstrap() {
  initTheme();
  initFontSize();

  const editor = new BlockEditor(
    {
      scrollContainer: document.getElementById('editorScroll'),
      coverStrip: document.getElementById('coverStrip'),
      trashBanner: document.getElementById('trashBanner'),
      trashRestoreBtn: document.getElementById('trashRestoreBtn'),
      trashDeleteBtn: document.getElementById('trashDeleteBtn'),
      editorBody: document.getElementById('editorBody'),
      iconBtn: document.getElementById('pageIconBtn'),
      iconPopover: document.getElementById('iconPopover'),
      coverBtn: document.getElementById('coverCycleBtn'),
      pageFolderBtn: document.getElementById('pageFolderBtn'),
      pageFolderIcon: document.getElementById('pageFolderIcon'),
      pageFolderName: document.getElementById('pageFolderName'),
      titleInput: document.getElementById('noteTitleInput'),
      tagsList: document.getElementById('noteTagsList'),
      tagInput: document.getElementById('addTagInput'),
      checklistToolsBar: document.getElementById('checklistToolsBar'),
      checklistProgressFill: document.getElementById('checklistProgressFill'),
      checklistProgressLabel: document.getElementById('checklistProgressLabel'),
      sortDoneTodosBtn: document.getElementById('sortDoneTodosBtn'),
      uncheckAllTodosBtn: document.getElementById('uncheckAllTodosBtn'),
      blocksList: document.getElementById('blocksList'),
      editorTail: document.getElementById('editorTail'),
      footerMeta: document.getElementById('editorFooterMeta'),
      slashMenu: document.getElementById('slashMenu'),
      lightbox: document.getElementById('imageLightbox'),
      lightboxImg: document.getElementById('lightboxImg'),
      lightboxInfo: document.getElementById('lightboxInfo'),
      lightboxClose: document.getElementById('lightboxCloseBtn'),
      lightboxSaveBtn: document.getElementById('lightboxSaveBtn'),
      lightboxPrevBtn: document.getElementById('lightboxPrevBtn'),
      lightboxNextBtn: document.getElementById('lightboxNextBtn'),
      lightboxCounter: document.getElementById('lightboxCounter'),
      lockScreen: document.getElementById('lockScreen'),
      lockPinInput: document.getElementById('lockPinInput'),
      lockError: document.getElementById('lockError'),
      backlinksPanel: document.getElementById('backlinksPanel'),
      backlinksSummary: document.getElementById('backlinksSummary'),
      backlinksList: document.getElementById('backlinksList'),
    },
    {
      onToast: showToast,
      onFocusChange: (block) => toolbar.updateActiveState(block),
      onRequestAlbumImage: () => toolbar.triggerAlbumPicker(),
      onTagClick: (tag) => sidebar.filterByTagAndOpen(tag),
      onOpenFolderPicker: (noteId) => sidebar.openFolderPickerModal(noteId),
    }
  );

  const toolbar = new KeyboardToolbar(
    {
      toolbar: document.getElementById('keyboardToolbar'),
      albumInput: document.getElementById('albumFileInput'),
      cameraInput: document.getElementById('cameraFileInput'),
    },
    {
      onInsertBlock: (type) => editor.applyOrInsertBlock(type),
      onMoveBlock: (dir) => editor.moveFocusedBlock(dir),
      onImageFiles: (files) => editor.insertImageFiles(files),
      onFormat: (marker) => editor.applyInlineFormat(marker),
      onUndo: () => {
        if (store.undo()) showToast('실행 취소');
      },
      onRedo: () => {
        if (store.redo()) showToast('다시 실행');
      },
    }
  );

  const sidebar = new SidebarDrawer(
    {
      drawer: document.getElementById('sidebarDrawer'),
      backdrop: document.getElementById('sidebarBackdrop'),
      closeBtn: document.getElementById('sidebarCloseBtn'),
      newNoteBtn: document.getElementById('sidebarNewNoteBtn'),
      searchInput: document.getElementById('searchNotesInput'),
      searchClearBtn: document.getElementById('searchClearBtn'),
      sortBtn: document.getElementById('sortNotesBtn'),
      foldersSection: document.getElementById('foldersSection'),
      foldersCollapseBtn: document.getElementById('foldersCollapseBtn'),
      addFolderBtn: document.getElementById('addFolderBtn'),
      reorderFoldersBtn: document.getElementById('reorderFoldersBtn'),
      folderList: document.getElementById('folderList'),
      folderFormModal: document.getElementById('folderFormModal'),
      folderFormTitle: document.getElementById('folderFormTitle'),
      folderIconGrid: document.getElementById('folderIconGrid'),
      folderNameInput: document.getElementById('folderNameInput'),
      folderFormError: document.getElementById('folderFormError'),
      folderFormSubmitBtn: document.getElementById('folderFormSubmitBtn'),
      folderFormDeleteBtn: document.getElementById('folderFormDeleteBtn'),
      folderFormCancelBtn: document.getElementById('folderFormCancelBtn'),
      folderPickerModal: document.getElementById('folderPickerModal'),
      folderPickerList: document.getElementById('folderPickerList'),
      folderPickerNewBtn: document.getElementById('folderPickerNewBtn'),
      folderPickerCancelBtn: document.getElementById('folderPickerCancelBtn'),
      tagFilters: document.getElementById('tagFilterBar'),
      trashBar: document.getElementById('sidebarTrashBar'),
      trashCount: document.getElementById('sidebarTrashCount'),
      emptyTrashBtn: document.getElementById('emptyTrashBtn'),
      noteList: document.getElementById('noteList'),
      storageStats: document.getElementById('storageStatsText'),
      persistStatus: document.getElementById('persistStatusText'),
      installPwaBtn: document.getElementById('installPwaBtn'),
      localBackupRow: document.getElementById('localBackupRow'),
      localBackupBtn: document.getElementById('localBackupBtn'),
      localBackupRestoreBtn: document.getElementById('localBackupRestoreBtn'),
      localBackupUnlinkBtn: document.getElementById('localBackupUnlinkBtn'),
      folderConflictModal: document.getElementById('folderConflictModal'),
      folderConflictSummary: document.getElementById('folderConflictSummary'),
      folderConflictMergeBtn: document.getElementById('folderConflictMergeBtn'),
      folderConflictOverwriteBtn: document.getElementById('folderConflictOverwriteBtn'),
      folderConflictCancelBtn: document.getElementById('folderConflictCancelBtn'),
      backupBtn: document.getElementById('backupJsonBtn'),
      backupPasswordModal: document.getElementById('backupPasswordModal'),
      backupPasswordTitle: document.getElementById('backupPasswordTitle'),
      backupPasswordDesc: document.getElementById('backupPasswordDesc'),
      backupPasswordInput: document.getElementById('backupPasswordInput'),
      backupPasswordError: document.getElementById('backupPasswordError'),
      backupPasswordPrimaryBtn: document.getElementById('backupPasswordPrimaryBtn'),
      backupPasswordPlainBtn: document.getElementById('backupPasswordPlainBtn'),
      backupPasswordCancelBtn: document.getElementById('backupPasswordCancelBtn'),
      restoreBtn: document.getElementById('restoreJsonBtn'),
      restoreInput: document.getElementById('restoreJsonInput'),
      restoreModal: document.getElementById('restoreModal'),
      restoreSummary: document.getElementById('restoreModalSummary'),
      restoreMergeBtn: document.getElementById('restoreMergeBtn'),
      restoreReplaceBtn: document.getElementById('restoreReplaceBtn'),
      restoreCancelBtn: document.getElementById('restoreCancelBtn'),
    },
    {
      onToast: showToast,
      onAfterCreateNote: () => {
        setTimeout(() => document.getElementById('noteTitleInput')?.focus(), 60);
      },
    }
  );

  // Quick Template Picker Modal
  const templateModal = document.getElementById('templateModal');
  const templateGrid = document.getElementById('templateGrid');
  const openTemplateModal = () => {
    templateGrid.replaceChildren();
    const customTemplates = store.templates.map((t) => ({
      id: t.id,
      icon: t.icon,
      name: t.name,
      desc: t.title || '내 템플릿',
      custom: true,
    }));
    for (const tpl of [...NOTE_TEMPLATES, ...customTemplates]) {
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'template-card';
      const iconEl = document.createElement('span');
      iconEl.className = 'template-card-icon';
      iconEl.textContent = tpl.icon;
      const nameEl = document.createElement('span');
      nameEl.className = 'template-card-name';
      nameEl.textContent = tpl.name;
      const descEl = document.createElement('span');
      descEl.className = 'template-card-desc';
      descEl.textContent = tpl.desc;
      card.append(iconEl, nameEl, descEl);
      card.addEventListener('click', async () => {
        templateModal.hidden = true;
        if (sidebar.isOpen && window.innerWidth < 960) {
          sidebar.close();
        }
        await store.createNoteFromTemplate(tpl.id);
        showToast(`'${tpl.name}' 메모를 만들었습니다.`);
        setTimeout(() => document.getElementById('noteTitleInput')?.focus(), 60);
      });
      if (!tpl.custom) {
        templateGrid.appendChild(card);
        continue;
      }
      const cell = document.createElement('div');
      cell.className = 'template-cell';
      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'template-delete-btn';
      delBtn.textContent = '×';
      delBtn.title = '템플릿 삭제';
      delBtn.setAttribute('aria-label', `${tpl.name} 템플릿 삭제`);
      delBtn.addEventListener('click', async () => {
        if (!confirm(`'${tpl.name}' 템플릿을 삭제할까요?`)) return;
        await store.deleteTemplate(tpl.id);
        openTemplateModal();
        showToast('템플릿을 삭제했습니다.');
      });
      cell.append(card, delBtn);
      templateGrid.appendChild(cell);
    }
    templateModal.hidden = false;
  };

  const findInNote = new FindInNote({
    bar: document.getElementById('findBar'),
    input: document.getElementById('findInput'),
    count: document.getElementById('findCount'),
    prevBtn: document.getElementById('findPrevBtn'),
    nextBtn: document.getElementById('findNextBtn'),
    closeBtn: document.getElementById('findCloseBtn'),
    scroller: document.getElementById('editorScroll'),
    editorBody: document.getElementById('editorBody'),
    titleInput: document.getElementById('noteTitleInput'),
    blocksList: document.getElementById('blocksList'),
  });
  const openFind = () => {
    if (sidebar.isOpen && window.innerWidth < 960) sidebar.close();
    findInNote.open();
  };
  document.getElementById('findInNoteBtn').addEventListener('click', () => {
    if (findInNote.isOpen()) findInNote.close();
    else openFind();
  });

  /** Closes the top-most batch-2 overlay; returns true when something was closed. */
  const closeExtraOverlay = () => {
    if (isPinModalOpen()) {
      closePinModal();
      return true;
    }
    const inputModal = document.getElementById('inputModal');
    if (!inputModal.hidden) {
      document.getElementById('inputModalCancelBtn').click();
      return true;
    }
    if (!document.getElementById('tagManagerModal').hidden) {
      sidebar.tagManager.close();
      return true;
    }
    if (document.querySelector('.modal-backdrop:not([hidden])')) return false;
    if (findInNote.isOpen()) {
      findInNote.close();
      return true;
    }
    if (sidebar.bulk.active && sidebar.isVisible()) {
      sidebar.bulk.setActive(false);
      return true;
    }
    return false;
  };

  document.getElementById('sidebarTemplateBtn')?.addEventListener('click', openTemplateModal);
  document.getElementById('openTemplateMenuBtn')?.addEventListener('click', () => {
    moreMenu.hidden = true;
    openTemplateModal();
  });
  document.getElementById('moveFolderMenuBtn')?.addEventListener('click', () => {
    moreMenu.hidden = true;
    sidebar.openFolderPickerModal();
  });
  document.getElementById('templateModalCloseBtn')?.addEventListener('click', () => {
    templateModal.hidden = true;
  });
  templateModal?.addEventListener('click', (e) => {
    if (e.target === templateModal) templateModal.hidden = true;
  });

  // Header controls
  document.getElementById('openSidebarBtn').addEventListener('click', () => {
    sidebar.toggle();
  });

  document.getElementById('quickNewNoteBtn').addEventListener('click', async () => {
    await store.createNote();
    showToast('새 메모를 만들었습니다.');
    setTimeout(() => document.getElementById('noteTitleInput')?.focus(), 60);
  });

  document.getElementById('pinNoteBtn').addEventListener('click', async () => {
    const note = store.getActiveNote();
    if (!note || note.trashed) return;
    await store.togglePin(note.id);
    showToast(note.pinned ? '메모를 상단에 고정했습니다.' : '고정을 해제했습니다.');
  });

  // More menu popover
  const moreBtn = document.getElementById('moreMenuBtn');
  const moreMenu = document.getElementById('moreMenuPopover');
  const moveFolderMenuBtn = document.getElementById('moveFolderMenuBtn');
  moreBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    const current = store.getActiveNote();
    if (moveFolderMenuBtn) {
      moveFolderMenuBtn.hidden = Boolean(current?.trashed);
    }
    const archiveBtn = document.getElementById('archiveNoteBtn');
    archiveBtn.hidden = Boolean(current?.trashed);
    archiveBtn.textContent = current?.archived ? '보관 해제' : '보관';
    const lockBtn = document.getElementById('lockNoteBtn');
    lockBtn.hidden = Boolean(current?.trashed);
    lockBtn.textContent = current?.locked ? '잠금 제거' : '메모 잠그기';
    const changePinBtn = document.getElementById('changePinBtn');
    changePinBtn.hidden = true;
    getPinLock().then((lock) => (changePinBtn.hidden = !lock));
    moreMenu.hidden = !moreMenu.hidden;
  });
  document.addEventListener('click', (e) => {
    if (!moreMenu.contains(e.target) && e.target !== moreBtn) {
      moreMenu.hidden = true;
    }
  });

  document.getElementById('lockNoteBtn').addEventListener('click', async () => {
    moreMenu.hidden = true;
    const note = store.getActiveNote();
    if (!note || note.trashed) return;
    if (note.locked) {
      if (!(await ensureUnlocked([note]))) return;
      await store.setLocked(note.id, false);
      showToast('잠금을 제거했습니다.');
    } else {
      if (!(await ensurePinConfigured())) return;
      findInNote.close();
      await store.setLocked(note.id, true);
      showToast('메모를 잠갔습니다. 화면 잠금이며, 평문·폴더 백업에는 본문이 그대로 저장됩니다.', {
        multiline: true,
        duration: 5000,
      });
    }
  });

  document.getElementById('changePinBtn').addEventListener('click', async () => {
    moreMenu.hidden = true;
    if (await changePin()) showToast('PIN을 변경했습니다.');
  });

  document.getElementById('relockBtn').addEventListener('click', async () => {
    const note = store.getActiveNote();
    if (!note?.locked) return;
    if (store.dirty) await store.flushSave('다시 잠그기 전 저장');
    unlockedNoteIds.delete(note.id);
    // Undo snapshots must not outlive the lock.
    store.resetHistory();
    findInNote.close();
    store.emit('active-note-changed');
  });

  document.getElementById('lockForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const note = store.getActiveNote();
    if (!note) return;
    const input = document.getElementById('lockPinInput');
    const error = document.getElementById('lockError');
    const pinLock = await getPinLock();
    if (!pinLock) {
      await ensureUnlocked([note]);
      return;
    }
    const message = await checkPin(input.value, pinLock);
    input.value = '';
    // The user may have moved to another note while the hash was computed.
    if (store.getActiveNote()?.id !== note.id) return;
    if (message) {
      error.textContent = message;
      error.hidden = false;
      return;
    }
    unlockedNoteIds.add(note.id);
    store.emit('active-note-changed');
  });

  document.getElementById('copyTextBtn').addEventListener('click', async () => {
    moreMenu.hidden = true;
    const note = await getReadableNote();
    if (!note) return;
    const text = noteToPlainText(note);
    if (!text) {
      showToast('복사할 내용이 없습니다.');
      return;
    }
    try {
      await copyTextToClipboard(text);
      showToast('메모 본문을 클립보드에 복사했습니다.');
    } catch {
      showToast('복사에 실패했습니다.');
    }
  });

  document.getElementById('shareTextBtn').addEventListener('click', async () => {
    moreMenu.hidden = true;
    const note = await getReadableNote();
    if (!note) return;
    const text = noteToPlainText(note);
    if (!text) {
      showToast('공유할 내용이 없습니다.');
      return;
    }
    try {
      const res = await shareOrCopyText({
        title: (note.title || '메모 라이트').trim(),
        text,
      });
      if (res === 'copied') {
        showToast('공유할 내용을 클립보드에 복사했습니다.');
      }
    } catch {
      showToast('공유 중 오류가 발생했습니다.');
    }
  });

  document.querySelectorAll('.font-seg-btn[data-font-size]').forEach((btn) => {
    btn.addEventListener('click', () => {
      setFontSize(btn.dataset.fontSize);
    });
  });

  document.getElementById('themeToggleBtn').addEventListener('click', () => {
    moreMenu.hidden = true;
    toggleTheme();
  });

  document.getElementById('exportMdBtn').addEventListener('click', async () => {
    moreMenu.hidden = true;
    const note = await getReadableNote();
    if (note) downloadMarkdown(note);
  });

  document.getElementById('archiveNoteBtn').addEventListener('click', async () => {
    moreMenu.hidden = true;
    const note = store.getActiveNote();
    if (!note || note.trashed) return;
    const archive = !note.archived;
    await store.setArchived([note.id], archive);
    showToast(archive ? '메모를 보관함으로 옮겼습니다.' : '보관을 해제했습니다.');
  });

  document.getElementById('saveTemplateBtn').addEventListener('click', async () => {
    moreMenu.hidden = true;
    const note = await getReadableNote();
    if (!note) return;
    const hasImages = note.blocks.some((b) => b.type === 'image');
    const name = await promptText({
      title: '템플릿으로 저장',
      desc: hasImages
        ? '제목·아이콘·커버·태그·본문 블록을 저장합니다. 사진은 템플릿에서 제외됩니다.'
        : '제목·아이콘·커버·태그·본문 블록을 저장합니다.',
      value: (note.title || '').trim().slice(0, 40),
      placeholder: '템플릿 이름',
      okLabel: '저장',
    });
    if (!name) return;
    try {
      const { skippedImages } = await store.saveActiveAsTemplate(name);
      showToast(
        skippedImages
          ? `템플릿을 저장했습니다. (사진 ${skippedImages}장 제외)`
          : '템플릿을 저장했습니다.'
      );
    } catch (err) {
      console.error(err);
      showToast(err?.message || '템플릿 저장에 실패했습니다.');
    }
  });

  document.getElementById('duplicateNoteBtn').addEventListener('click', async () => {
    moreMenu.hidden = true;
    if (!(await getReadableNote())) return;
    await store.duplicateActiveNote();
    showToast('메모를 복제했습니다.');
  });

  document.getElementById('manualSaveBtn').addEventListener('click', async () => {
    moreMenu.hidden = true;
    await store.flushSave('수동 즉시 저장');
    showToast(`${getStorageAdapter().label}에 즉시 저장했습니다.`);
  });

  document.getElementById('trashNoteBtn').addEventListener('click', async () => {
    moreMenu.hidden = true;
    const note = await getReadableNote();
    if (!note) return;
    if (note.trashed) {
      if (!confirm('이 메모를 영구 삭제할까요?')) return;
      await store.deletePermanently(note.id);
      showToast('메모를 영구 삭제했습니다.');
    } else {
      await store.moveToTrash(note.id);
      showToast('메모를 휴지통으로 옮겼습니다.');
    }
  });

  // Global keyboard shortcuts (Escape for modals, Ctrl/Cmd + S, Ctrl/Cmd + Z, Ctrl/Cmd + Shift + Z)
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'f') {
      if (!document.querySelector('.modal-backdrop:not([hidden])')) {
        e.preventDefault();
        openFind();
      }
      return;
    }
    if (e.key === 'Escape') {
      if (e.isComposing) return;
      if (closeExtraOverlay()) return;
      const backupPasswordModal = document.getElementById('backupPasswordModal');
      if (backupPasswordModal && !backupPasswordModal.hidden && !sidebar.passwordModalBusy) {
        sidebar.closeBackupPasswordModal();
        return;
      }
      const restoreModal = document.getElementById('restoreModal');
      if (restoreModal && !restoreModal.hidden) {
        sidebar.closeRestoreModal();
        return;
      }
      const folderConflictModal = document.getElementById('folderConflictModal');
      if (folderConflictModal && !folderConflictModal.hidden) {
        document.getElementById('folderConflictCancelBtn')?.click();
        return;
      }
      if (templateModal && !templateModal.hidden) {
        templateModal.hidden = true;
        return;
      }
      const folderFormModal = document.getElementById('folderFormModal');
      if (folderFormModal && !folderFormModal.hidden) {
        sidebar.closeFolderFormModal();
        return;
      }
      const folderPickerModal = document.getElementById('folderPickerModal');
      if (folderPickerModal && !folderPickerModal.hidden) {
        sidebar.closeFolderPickerModal();
        return;
      }
    }
    const mod = e.ctrlKey || e.metaKey;
    if (!mod) return;
    if (e.key.toLowerCase() === 's') {
      e.preventDefault();
      store.flushSave('단축키 즉시 저장').then(() => showToast('즉시 저장 완료'));
    } else if (e.key.toLowerCase() === 'z' && !e.shiftKey) {
      // Allow native undo inside focused text inputs only if no block-level undo needed?
      // Actually intercept only when not inside search/tag input
      const tag = document.activeElement?.id;
      if (isTextEntry(tag)) return;
      if (store.canUndo() && canEditNote(store.getActiveNote())) {
        e.preventDefault();
        store.undo();
      }
    } else if ((e.key.toLowerCase() === 'z' && e.shiftKey) || e.key.toLowerCase() === 'y') {
      const tag = document.activeElement?.id;
      if (isTextEntry(tag)) return;
      if (store.canRedo()) {
        e.preventDefault();
        store.redo();
      }
    }
  });

  // Subscribe UI to store events
  store.subscribe((event) => {
    if (event === 'init' || event === 'active-note-changed' || event === 'note-replaced') {
      editor.render();
      sidebar.render();
      updateHeaderPinButton();
      updateRelockButton();
      updateSaveIndicator();
      toolbar.updateActiveState(editor.getFocusedBlock());
      if (event === 'init' || event === 'active-note-changed') {
        sidebar.refreshStorageStatsIfVisible();
      }
    } else if (event === 'meta-update') {
      editor.renderMetaOnly();
      sidebar.render();
      updateHeaderPinButton();
    } else if (event === 'list-update') {
      sidebar.render();
    } else if (event === 'save-status') {
      updateSaveIndicator();
      toolbar.updateActiveState(editor.getFocusedBlock());
      if (store.saveStatus === 'saved') {
        sidebar.refreshStorageStatsIfVisible();
      }
    } else if (event === 'data-persisted') {
      sidebar.refreshStorageStatsIfVisible();
      if (!isCapacitorNative()) {
        retryPersistentStorageOnInteraction().then((granted) => {
          if (granted) sidebar.refreshPersistStatus();
        });
        scheduleLocalFileMirror({
          onMirrored: () => {
            sidebar.refreshPersistStatus();
            sidebar.refreshLocalBackupStatus();
          },
          onError: () => {
            sidebar.refreshLocalBackupStatus();
          },
        });
      }
    } else if (event === 'quota-exceeded') {
      showToast(
        '저장 공간이 부족해 저장에 실패했습니다. 휴지통을 비우거나 JSON 백업 후 정리해 주세요.',
        { multiline: true, duration: 6000 }
      );
    }
  });

  window.addEventListener('litememo:db-blocked', () => {
    showToast(
      '다른 탭에서 메모 라이트가 열려 있어 저장소 업그레이드가 대기 중입니다. 다른 탭을 닫아 주세요.',
      { multiline: true, duration: 6000 }
    );
  });

  window.addEventListener('litememo:db-versionchange', () => {
    showToast('새 버전이 감지되어 저장소 연결을 닫았습니다. 페이지를 새로고침해 주세요.', {
      multiline: true,
      duration: 6000,
    });
  });

  await store.init();

  // Ask the browser not to evict IndexedDB data, then show the status and,
  // at most once a day, a gentle backup reminder.
  ensurePersistentStorage().then((persisted) => {
    sidebar.refreshPersistStatus();
    const hasContent = store.notes.some((n) => !n.trashed);
    const reminder = getBackupReminder({ persisted, hasContent });
    if (reminder) {
      setTimeout(() => showToast(reminder, { multiline: true, duration: 6500 }), 1500);
    }
  });

  // Native Capacitor Android backButton handler (closes overlays before exiting)
  bindNativeBackButton(
    () => {
      if (editor.isLightboxOpen()) {
        editor.closeLightbox();
        return true;
      }
      if (isPinModalOpen()) {
        closePinModal();
        return true;
      }
      if (closeExtraOverlay()) return true;
      const backupPasswordModal = document.getElementById('backupPasswordModal');
      if (backupPasswordModal && !backupPasswordModal.hidden) {
        if (!sidebar.passwordModalBusy) sidebar.closeBackupPasswordModal();
        return true;
      }
      const restoreModal = document.getElementById('restoreModal');
      if (restoreModal && !restoreModal.hidden) {
        sidebar.closeRestoreModal();
        return true;
      }
      const folderConflictModal = document.getElementById('folderConflictModal');
      if (folderConflictModal && !folderConflictModal.hidden) {
        document.getElementById('folderConflictCancelBtn')?.click();
        return true;
      }
      const templateModal = document.getElementById('templateModal');
      if (templateModal && !templateModal.hidden) {
        templateModal.hidden = true;
        return true;
      }
      const folderFormModal = document.getElementById('folderFormModal');
      if (folderFormModal && !folderFormModal.hidden) {
        sidebar.closeFolderFormModal();
        return true;
      }
      const folderPickerModal = document.getElementById('folderPickerModal');
      if (folderPickerModal && !folderPickerModal.hidden) {
        sidebar.closeFolderPickerModal();
        return true;
      }
      if (!moreMenu.hidden) {
        moreMenu.hidden = true;
        return true;
      }
      if (editor.hasOpenPopover()) {
        editor.closePopovers();
        return true;
      }
      if (sidebar.isOpen && window.innerWidth < 960) {
        sidebar.close();
        return true;
      }
      return false;
    },
    showToast,
    async () => {
      if (store.dirty) await store.flushSave('앱 종료 전 즉시 저장');
    }
  );

  // Native Capacitor lifecycle hook: flush immediately when app goes to background
  const cap = typeof window !== 'undefined' ? window.Capacitor : null;
  if (isCapacitorNative(cap)) {
    cleanupNativeShareCache().catch(() => {});
  }
  if (isCapacitorNative(cap) && typeof cap?.Plugins?.App?.addListener === 'function') {
    cap.Plugins.App.addListener('appStateChange', ({ isActive }) => {
      if (isActive) {
        toolbar.syncViewportAfterResume();
      } else if (store.dirty) {
        store.flushSave('앱 백그라운드 즉시 저장');
      }
    });
  }

  // Register lightweight offline Service Worker (web/PWA only, skipped inside native Capacitor)
  if (
    !isCapacitorNative(cap) &&
    'serviceWorker' in navigator &&
    location.protocol.startsWith('http')
  ) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }
}

bootstrap().catch((err) => {
  console.error('Failed to bootstrap LiteMemo:', err);
  showToast('앱 초기화 중 오류가 발생했습니다.');
});
