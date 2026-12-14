/**
 * Sidebar / Mobile Drawer for LiteMemo.
 * Handles note list, real-time search, tag filter chips, trash view,
 * separated IndexedDB storage metrics, and JSON backup / restore.
 */

import { store, extractNotePreview, countChecklistStats } from './store.js';
import { exportBackupStream, importBackupJSON } from './db.js';
import { validateBackupPayload } from './backupValidator.js';
import {
  MAX_BACKUP_JSON_BYTES,
  MAX_BACKUP_PLAINTEXT_BYTES,
  BACKUP_PASSWORD_MIN_LENGTH,
  BACKUP_PASSWORD_RECOMMENDED_LENGTH,
  MAX_ENCRYPTED_BACKUP_PLAINTEXT_BYTES,
  NATIVE_SHARE_CACHE_CLEANUP_MS,
  assertBackupFileSize,
  decryptBackupEnvelope,
  encryptBackupText,
  getBackupPasswordStatus,
  isEncryptedBackupEnvelope,
  supportsBackupEncryption,
} from './security.js';
import { isCapacitorNative } from './storage/index.js';
import { formatBytes } from './imageCompressor.js';
import {
  ensurePersistentStorage,
  getPersistenceInfo,
  isStandalonePwa,
  recordBackup,
  getLastBackupAt,
} from './persistence.js';
import {
  getLinkedFolderStatus,
  linkLocalBackupFolder,
  mirrorLinkedFolderNow,
  reconnectLinkedFolder,
  restoreFromLinkedFolder,
  unlinkLocalBackupFolder,
} from './localFileBackup.js';

function formatRelativeTime(ts) {
  if (!ts) return '';
  const diff = Date.now() - ts;
  const sec = Math.floor(diff / 1000);
  if (sec < 45) return '방금';
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}분 전`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}시간 전`;
  const d = new Date(ts);
  return `${d.getMonth() + 1}월 ${d.getDate()}일`;
}

export class SidebarDrawer {
  constructor(elements, callbacks = {}) {
    this.el = elements;
    this.callbacks = callbacks;
    this.isOpen = false;
    this._statsDirty = true;
    this.pendingRestorePayload = null;
    this.pendingEncryptedPayload = null;
    this.passwordModalMode = null; // 'export' | 'decrypt' | null
    this.passwordModalBusy = false;
    this.deferredInstallPrompt = null;
    this.bindEvents();
    this.bindInstallPromptEvents();
  }

  bindEvents() {
    this.el.backdrop.addEventListener('click', () => this.close());
    this.el.closeBtn.addEventListener('click', () => this.close());

    this.el.newNoteBtn.addEventListener('click', async () => {
      await store.createNote();
      this.close();
      this.callbacks.onAfterCreateNote?.();
    });

    // Search
    this.el.searchInput.addEventListener('input', () => {
      const q = this.el.searchInput.value;
      this.el.searchClearBtn.hidden = !q;
      store.setSearchQuery(q);
    });

    this.el.searchClearBtn.addEventListener('click', () => {
      this.el.searchInput.value = '';
      this.el.searchClearBtn.hidden = true;
      store.setSearchQuery('');
      this.el.searchInput.focus();
    });

    // Sort cycle button (updated -> created -> title)
    this.el.sortBtn?.addEventListener('click', () => {
      const order = ['updated', 'created', 'title'];
      const labels = { updated: '수정순', created: '생성순', title: '제목순' };
      const next = order[(order.indexOf(store.sortBy) + 1) % order.length];
      store.setSortBy(next);
      this.callbacks.onToast?.(`정렬 기준: ${labels[next]}`);
    });

    // Empty trash button
    this.el.emptyTrashBtn?.addEventListener('click', async () => {
      const trashCount = store.notes.filter((n) => n.trashed).length;
      if (trashCount === 0) return;
      if (!confirm(`휴지통의 메모 ${trashCount}개와 첨부 이미지를 모두 영구 삭제할까요?`)) return;
      const removed = await store.emptyTrash();
      this.refreshStorageStats();
      this.callbacks.onToast?.(`휴지통에서 메모 ${removed}개를 영구 삭제했습니다.`);
    });

    // JSON Backup export (opens password choice modal)
    this.el.backupBtn.addEventListener('click', () => {
      if (this.el.backupPasswordModal) {
        this.openBackupPasswordModal('export');
      } else {
        this.executeJsonBackup({ encrypt: false });
      }
    });

    // Backup password modal events
    this.el.backupPasswordPrimaryBtn?.addEventListener('click', () => {
      this.handleBackupPasswordPrimary();
    });
    this.el.backupPasswordPlainBtn?.addEventListener('click', () => {
      if (this.passwordModalBusy || this.passwordModalMode !== 'export') return;
      this.closeBackupPasswordModal();
      this.executeJsonBackup({ encrypt: false });
    });
    this.el.backupPasswordCancelBtn?.addEventListener('click', () => {
      if (!this.passwordModalBusy) this.closeBackupPasswordModal();
    });
    this.el.backupPasswordModal?.addEventListener('click', (e) => {
      if (e.target === this.el.backupPasswordModal && !this.passwordModalBusy) {
        this.closeBackupPasswordModal();
      }
    });
    this.el.backupPasswordInput?.addEventListener('input', () => {
      if (this.pendingShortPassword === null || this.pendingShortPassword === undefined) return;
      if (this.el.backupPasswordInput.value !== this.pendingShortPassword) {
        this.pendingShortPassword = null;
        this.setBackupPasswordError('');
        if (this.el.backupPasswordPrimaryBtn && this.passwordModalMode === 'export') {
          this.el.backupPasswordPrimaryBtn.textContent = '비밀번호로 암호화 백업';
        }
      }
    });
    this.el.backupPasswordInput?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        this.handleBackupPasswordPrimary();
      }
    });

    // JSON Backup restore file picker
    this.el.restoreBtn.addEventListener('click', () => {
      this.el.restoreInput.value = '';
      this.el.restoreInput.click();
    });

    this.el.restoreInput.addEventListener('change', async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      try {
        assertBackupFileSize(file, MAX_BACKUP_JSON_BYTES, 'JSON 백업 파일');
        const text = await file.text();
        const parsed = JSON.parse(text);
        if (isEncryptedBackupEnvelope(parsed)) {
          this.pendingEncryptedPayload = parsed;
          this.openBackupPasswordModal('decrypt');
          return;
        }
        this.openRestoreConfirmForPayload(parsed);
      } catch (err) {
        console.error(err);
        const msg =
          err instanceof SyntaxError
            ? 'JSON 형식이 손상되었습니다. 올바른 백업 파일인지 확인해 주세요.'
            : err?.message || 'JSON 파일을 읽을 수 없습니다.';
        this.callbacks.onToast?.(msg);
      }
    });

    // Restore modal buttons
    this.el.restoreMergeBtn.addEventListener('click', () => this.executeRestore('merge'));
    this.el.restoreReplaceBtn.addEventListener('click', () => this.executeRestore('replace'));
    this.el.restoreCancelBtn.addEventListener('click', () => this.closeRestoreModal());
    this.el.restoreModal.addEventListener('click', (e) => {
      if (e.target === this.el.restoreModal) this.closeRestoreModal();
    });

    // PWA Install prompt button
    this.el.installPwaBtn?.addEventListener('click', async () => {
      const promptEvent = this.deferredInstallPrompt;
      if (!promptEvent) return;
      this.deferredInstallPrompt = null;
      this.refreshInstallPromptBtn();
      try {
        await promptEvent.prompt();
        await promptEvent.userChoice;
      } catch {
        /* user dismissed */
      }
    });

    // Local Folder Incremental Auto-Backup buttons (File System Access API)
    this.el.localBackupBtn?.addEventListener('click', async () => {
      try {
        const status = await getLinkedFolderStatus();
        if (!status.supported) return;
        if (!status.linked) {
          const res = await linkLocalBackupFolder({
            onExistingBackup: async ({ name }) => {
              const choice = await this.promptFolderBackupConflict(name);
              if (choice === 'restore-merge' && store.dirty) {
                await store.flushSave('폴더 복원 전 저장');
              }
              return choice;
            },
          });
          if (res?.cancelled) return;
          if (res?.restoredResult) {
            await store.reloadFromDB();
            this.render();
          }
          await this.refreshLocalBackupStatus();
          this.refreshPersistStatus();
          if (res?.restoredResult) {
            const rr = res.restoredResult;
            const keptText = rr.keptLocalCount > 0 ? `, 최신 로컬 유지 ${rr.keptLocalCount}개` : '';
            this.callbacks.onToast?.(
              `기존 백업 병합(반영 ${rr.notesCount}개${keptText}) 후 폴더 자동 백업 연결됨 · ${res.name}`
            );
          } else {
            this.callbacks.onToast?.(`폴더 자동 백업 연결됨 · ${res.name}`);
          }
          return;
        }
        if (status.permission === 'granted') {
          const meta = await mirrorLinkedFolderNow();
          await this.refreshLocalBackupStatus();
          this.refreshPersistStatus();
          if (meta) {
            const imgDetail =
              meta.writtenImages > 0
                ? `새 이미지 ${meta.writtenImages}장 저장`
                : '변경된 본문만 동기화';
            this.callbacks.onToast?.(
              `폴더 동기화 완료 (${imgDetail}) · 메모 ${meta.notesCount}개`
            );
          }
          return;
        }
        const reconnected = await reconnectLinkedFolder();
        await this.refreshLocalBackupStatus();
        this.refreshPersistStatus();
        if (reconnected.granted) {
          this.callbacks.onToast?.(`폴더 자동 백업 재연결됨 · ${reconnected.name}`);
        } else {
          this.callbacks.onToast?.('폴더 쓰기 권한이 허용되지 않았습니다.');
        }
      } catch (err) {
        console.error('Local folder backup action failed:', err);
        await this.refreshLocalBackupStatus();
        this.callbacks.onToast?.(err?.message || '로컬 폴더 백업 연결 중 오류가 발생했습니다.');
      }
    });

    this.el.localBackupRestoreBtn?.addEventListener('click', async () => {
      try {
        if (
          !confirm(
            '연결된 폴더의 백업(notes.json + memo-lite-images)을 현재 메모와 비교해 더 최근 수정본 기준으로 병합 복원할까요?'
          )
        ) {
          return;
        }
        if (store.dirty) {
          await store.flushSave('폴더 복원 전 저장');
        }
        const res = await restoreFromLinkedFolder('merge');
        await store.reloadFromDB();
        this.render();
        this.refreshStorageStats();
        const keptText = res.keptLocalCount > 0 ? `, 최신 로컬 유지 ${res.keptLocalCount}개` : '';
        this.callbacks.onToast?.(
          `폴더 백업 병합 완료 · 반영 ${res.notesCount}개${keptText}, 이미지 ${res.imagesCount}장`
        );
      } catch (err) {
        console.error('Local folder restore failed:', err);
        this.callbacks.onToast?.(err?.message || '폴더 백업 복원 중 오류가 발생했습니다.');
      }
    });

    this.el.localBackupUnlinkBtn?.addEventListener('click', async () => {
      await unlinkLocalBackupFolder();
      await this.refreshLocalBackupStatus();
      this.callbacks.onToast?.('로컬 폴더 자동 백업 연결을 해제했습니다.');
    });
  }

  promptFolderBackupConflict(folderName) {
    const modal = this.el.folderConflictModal;
    const summary = this.el.folderConflictSummary;
    const mergeBtn = this.el.folderConflictMergeBtn;
    const overwriteBtn = this.el.folderConflictOverwriteBtn;
    const cancelBtn = this.el.folderConflictCancelBtn;
    if (!modal || !mergeBtn || !overwriteBtn || !cancelBtn) {
      return Promise.resolve('cancel');
    }

    if (summary) {
      summary.textContent = `선택한 '${folderName}' 폴더에 기존 백업(notes.json)이 있습니다. 병합 시 더 최근 수정본이 우선 유지됩니다. 어떻게 진행할까요?`;
    }
    modal.hidden = false;

    return new Promise((resolve) => {
      const cleanup = (choice) => {
        modal.hidden = true;
        mergeBtn.removeEventListener('click', onMerge);
        overwriteBtn.removeEventListener('click', onOverwrite);
        cancelBtn.removeEventListener('click', onCancel);
        modal.removeEventListener('click', onBackdrop);
        resolve(choice);
      };
      const onMerge = () => cleanup('restore-merge');
      const onOverwrite = () => cleanup('overwrite');
      const onCancel = () => cleanup('cancel');
      const onBackdrop = (e) => {
        if (e.target === modal) cleanup('cancel');
      };

      mergeBtn.addEventListener('click', onMerge);
      overwriteBtn.addEventListener('click', onOverwrite);
      cancelBtn.addEventListener('click', onCancel);
      modal.addEventListener('click', onBackdrop);
    });
  }

  bindInstallPromptEvents() {
    if (typeof window === 'undefined') return;
    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      this.deferredInstallPrompt = e;
      this.refreshInstallPromptBtn();
    });
    window.addEventListener('appinstalled', async () => {
      this.deferredInstallPrompt = null;
      this.refreshInstallPromptBtn();
      const granted = await ensurePersistentStorage();
      this.refreshPersistStatus();
      this.callbacks.onToast?.(
        granted
          ? '앱으로 설치되어 데이터가 영구 보호됩니다.'
          : '앱 설치가 완료되었습니다.'
      );
    });
  }

  refreshInstallPromptBtn() {
    const btn = this.el.installPwaBtn;
    if (!btn) return;
    btn.hidden =
      isCapacitorNative() || isStandalonePwa() || !this.deferredInstallPrompt;
  }

  async refreshLocalBackupStatus() {
    const row = this.el.localBackupRow;
    const btn = this.el.localBackupBtn;
    const restoreBtn = this.el.localBackupRestoreBtn;
    const unlinkBtn = this.el.localBackupUnlinkBtn;
    if (!row || !btn || !unlinkBtn) return;

    const status = await getLinkedFolderStatus();
    if (!status.supported) {
      row.hidden = true;
      return;
    }

    row.hidden = false;
    if (!status.linked) {
      btn.dataset.state = 'unlinked';
      btn.textContent = '로컬 폴더 자동 백업 연결';
      if (restoreBtn) restoreBtn.hidden = true;
      unlinkBtn.hidden = true;
    } else if (status.lastError) {
      btn.dataset.state = 'error';
      btn.textContent = `백업 오류 (재시도) · ${status.name}`;
      if (restoreBtn) restoreBtn.hidden = status.permission !== 'granted';
      unlinkBtn.hidden = false;
    } else if (status.permission === 'granted') {
      btn.dataset.state = 'active';
      btn.textContent = `폴더 자동 백업 중 · ${status.name}`;
      if (restoreBtn) restoreBtn.hidden = false;
      unlinkBtn.hidden = false;
    } else {
      btn.dataset.state = 'reconnect';
      btn.textContent = `클릭해 재연결 · ${status.name}`;
      if (restoreBtn) restoreBtn.hidden = true;
      unlinkBtn.hidden = false;
    }
  }

  openRestoreConfirmForPayload(payload) {
    const validated = validateBackupPayload(payload);
    this.pendingRestorePayload = payload;
    const skippedParts = [];
    if (validated.skippedNotes > 0) skippedParts.push(`메모 ${validated.skippedNotes}개`);
    if (validated.skippedImages > 0) skippedParts.push(`이미지 ${validated.skippedImages}장`);
    const skippedNote =
      skippedParts.length > 0 ? ` (유효하지 않은 ${skippedParts.join(', ')} 제외)` : '';
    this.el.restoreSummary.textContent = `메모 ${validated.notes.length}개와 압축 이미지 ${validated.images.length}장이 포함된 백업 파일입니다.${skippedNote} 복원 방식을 선택해 주세요.`;
    this.el.restoreModal.hidden = false;
  }

  openBackupPasswordModal(mode) {
    const modal = this.el.backupPasswordModal;
    if (!modal) return;
    this.passwordModalMode = mode;
    this.passwordModalBusy = false;
    this.pendingShortPassword = null;

    const cryptoAvailable = supportsBackupEncryption();
    const input = this.el.backupPasswordInput;
    const errEl = this.el.backupPasswordError;
    const primaryBtn = this.el.backupPasswordPrimaryBtn;
    const plainBtn = this.el.backupPasswordPlainBtn;

    if (input) {
      input.value = '';
      input.disabled = false;
    }
    if (errEl) {
      errEl.textContent = '';
      errEl.hidden = true;
    }
    if (primaryBtn) primaryBtn.disabled = false;
    if (plainBtn) plainBtn.disabled = false;
    if (this.el.backupPasswordCancelBtn) this.el.backupPasswordCancelBtn.disabled = false;

    if (mode === 'export') {
      if (this.el.backupPasswordTitle) {
        this.el.backupPasswordTitle.textContent = 'JSON 백업';
      }
      if (cryptoAvailable) {
        if (this.el.backupPasswordDesc) {
          this.el.backupPasswordDesc.textContent =
            '비밀번호를 입력하면 AES-256-GCM으로 암호화해 백업합니다. 비밀번호를 잊으면 복원할 수 없습니다.';
        }
        if (input) {
          input.hidden = false;
          input.placeholder = '암호화 비밀번호 (4자 이상)';
        }
        if (primaryBtn) {
          primaryBtn.hidden = false;
          primaryBtn.textContent = '비밀번호로 암호화 백업';
        }
      } else {
        if (this.el.backupPasswordDesc) {
          this.el.backupPasswordDesc.textContent =
            '현재 환경은 암호화 백업(Web Crypto API)을 지원하지 않아 일반 평문 백업만 사용할 수 있습니다.';
        }
        if (input) input.hidden = true;
        if (primaryBtn) primaryBtn.hidden = true;
      }
      if (plainBtn) {
        plainBtn.hidden = false;
        plainBtn.textContent = '일반 평문 백업';
      }
    } else {
      if (this.el.backupPasswordTitle) {
        this.el.backupPasswordTitle.textContent = '암호화된 JSON 백업 복원';
      }
      if (this.el.backupPasswordDesc) {
        this.el.backupPasswordDesc.textContent = cryptoAvailable
          ? '암호화된 백업 파일입니다. 백업 시 설정한 비밀번호를 입력해 주세요.'
          : '현재 환경은 암호화 백업 복호화(Web Crypto API)를 지원하지 않습니다.';
      }
      if (input) {
        input.hidden = !cryptoAvailable;
        input.placeholder = '백업 비밀번호 입력';
      }
      if (primaryBtn) {
        primaryBtn.hidden = !cryptoAvailable;
        primaryBtn.textContent = '복호화하여 복원';
      }
      if (plainBtn) plainBtn.hidden = true;
    }

    modal.hidden = false;
    if (input && !input.hidden) {
      setTimeout(() => input.focus(), 40);
    }
  }

  closeBackupPasswordModal() {
    if (this.el.backupPasswordInput) {
      this.el.backupPasswordInput.value = '';
    }
    if (this.el.backupPasswordError) {
      this.el.backupPasswordError.textContent = '';
      this.el.backupPasswordError.hidden = true;
    }
    if (this.el.backupPasswordModal) {
      this.el.backupPasswordModal.hidden = true;
    }
    this.passwordModalMode = null;
    this.passwordModalBusy = false;
    this.pendingEncryptedPayload = null;
    this.pendingShortPassword = null;
  }

  setBackupPasswordError(message) {
    if (!this.el.backupPasswordError) return;
    this.el.backupPasswordError.textContent = message;
    this.el.backupPasswordError.hidden = !message;
  }

  setBackupPasswordBusy(busy) {
    this.passwordModalBusy = busy;
    if (this.el.backupPasswordInput) this.el.backupPasswordInput.disabled = busy;
    if (this.el.backupPasswordPrimaryBtn) this.el.backupPasswordPrimaryBtn.disabled = busy;
    if (this.el.backupPasswordPlainBtn) this.el.backupPasswordPlainBtn.disabled = busy;
    if (this.el.backupPasswordCancelBtn) this.el.backupPasswordCancelBtn.disabled = busy;
  }

  async handleBackupPasswordPrimary() {
    if (this.passwordModalBusy || !this.passwordModalMode) return;
    const password = this.el.backupPasswordInput?.value || '';

    if (this.passwordModalMode === 'export') {
      const status = getBackupPasswordStatus(password);
      if (status === 'too-short') {
        this.pendingShortPassword = null;
        this.setBackupPasswordError(`비밀번호는 ${BACKUP_PASSWORD_MIN_LENGTH}자 이상 입력해 주세요.`);
        this.el.backupPasswordInput?.focus();
        return;
      }
      if (status === 'weak' && this.pendingShortPassword !== password) {
        // First click: warn and require a second click to continue with the short password.
        this.pendingShortPassword = password;
        this.setBackupPasswordError(
          `비밀번호가 짧습니다. ${BACKUP_PASSWORD_RECOMMENDED_LENGTH}자 이상을 권장합니다. 그대로 사용하려면 '짧은 비밀번호로 계속'을 누르고, 바꾸려면 비밀번호를 수정해 주세요.`
        );
        if (this.el.backupPasswordPrimaryBtn) {
          this.el.backupPasswordPrimaryBtn.textContent = '짧은 비밀번호로 계속';
        }
        this.el.backupPasswordInput?.focus();
        return;
      }
      this.pendingShortPassword = null;
      this.setBackupPasswordError('');
      this.closeBackupPasswordModal();
      await this.executeJsonBackup({ encrypt: true, password });
      return;
    }

    if (this.passwordModalMode === 'decrypt') {
      if (!password) {
        this.setBackupPasswordError('비밀번호를 입력해 주세요.');
        this.el.backupPasswordInput?.focus();
        return;
      }
      const envelope = this.pendingEncryptedPayload;
      if (!envelope) {
        this.closeBackupPasswordModal();
        return;
      }
      this.setBackupPasswordError('');
      this.setBackupPasswordBusy(true);
      try {
        const decrypted = await decryptBackupEnvelope(envelope, password);
        this.closeBackupPasswordModal();
        this.openRestoreConfirmForPayload(decrypted);
      } catch (err) {
        this.setBackupPasswordBusy(false);
        this.setBackupPasswordError(
          err?.message || '비밀번호가 틀렸거나 암호화된 백업 파일이 손상되었습니다.'
        );
        this.el.backupPasswordInput?.focus();
        this.el.backupPasswordInput?.select();
      }
    }
  }

  async executeJsonBackup({ encrypt = false, password = '' } = {}) {
    try {
      if (store.dirty) await store.flushSave('백업 전 저장');
      this.callbacks.onToast?.(
        encrypt ? '암호화된 JSON 백업 파일 생성 중…' : 'JSON 백업 파일 생성 중…'
      );

      const now = new Date();
      const pad = (n) => String(n).padStart(2, '0');
      const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`;
      const fileName = encrypt
        ? `memo-lite-backup-${stamp}-encrypted.json`
        : `memo-lite-backup-${stamp}.json`;

      let result;
      const cap = typeof window !== 'undefined' ? window.Capacitor : null;
      const isNativeShare = Boolean(
        isCapacitorNative(cap) && cap?.Plugins?.Filesystem && cap?.Plugins?.Share
      );

      const encoder = new TextEncoder();

      if (encrypt) {
        const chunks = [];
        let totalUtf8Bytes = 0;
        const encLimitMb = Math.round(MAX_ENCRYPTED_BACKUP_PLAINTEXT_BYTES / (1024 * 1024));
        result = await exportBackupStream((chunk) => {
          totalUtf8Bytes += encoder.encode(chunk).length;
          if (totalUtf8Bytes > MAX_ENCRYPTED_BACKUP_PLAINTEXT_BYTES) {
            throw new Error(
              `암호화 JSON 백업은 최대 ${encLimitMb}MB까지만 지원합니다. 일반 평문 백업 또는 로컬 폴더 자동 백업을 이용해 주세요.`
            );
          }
          chunks.push(chunk);
        });
        const envelope = await encryptBackupText(chunks.join(''), password);
        const encryptedJson = JSON.stringify(envelope);

        if (isNativeShare) {
          let wroteFile = false;
          try {
            const written = await cap.Plugins.Filesystem.writeFile({
              path: fileName,
              data: encryptedJson,
              directory: 'CACHE',
              encoding: 'utf8',
            });
            wroteFile = true;
            await cap.Plugins.Share.share({
              title: fileName,
              url: written.uri,
              dialogTitle: '메모 라이트 암호화 JSON 백업 내보내기',
            });
            setTimeout(() => {
              cap.Plugins.Filesystem.deleteFile({ path: fileName, directory: 'CACHE' }).catch(
                () => {}
              );
            }, NATIVE_SHARE_CACHE_CLEANUP_MS);
          } catch (nativeErr) {
            if (wroteFile) {
              cap.Plugins.Filesystem.deleteFile({ path: fileName, directory: 'CACHE' }).catch(
                () => {}
              );
            }
            throw nativeErr;
          }
        } else {
          const blob = new Blob([encryptedJson], { type: 'application/json;charset=utf-8' });
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url;
          a.download = fileName;
          document.body.appendChild(a);
          a.click();
          a.remove();
          setTimeout(() => URL.revokeObjectURL(url), 1000);
        }
      } else if (isNativeShare) {
        let writtenUri = null;
        let isFirstChunk = true;
        let totalUtf8Bytes = 0;
        const plainLimitMb = Math.round(MAX_BACKUP_PLAINTEXT_BYTES / (1024 * 1024));
        try {
          result = await exportBackupStream(async (chunk) => {
            totalUtf8Bytes += encoder.encode(chunk).length;
            if (totalUtf8Bytes > MAX_BACKUP_PLAINTEXT_BYTES) {
              throw new Error(
                `JSON 백업 크기가 허용 한도(${plainLimitMb}MB)를 초과합니다. 로컬 폴더 자동 백업을 이용해 주세요.`
              );
            }
            if (isFirstChunk) {
              isFirstChunk = false;
              const written = await cap.Plugins.Filesystem.writeFile({
                path: fileName,
                data: chunk,
                directory: 'CACHE',
                encoding: 'utf8',
              });
              writtenUri = written.uri;
            } else {
              await cap.Plugins.Filesystem.appendFile({
                path: fileName,
                data: chunk,
                directory: 'CACHE',
                encoding: 'utf8',
              });
            }
          });
          await cap.Plugins.Share.share({
            title: fileName,
            url: writtenUri,
            dialogTitle: '메모 라이트 JSON 백업 내보내기',
          });
          setTimeout(() => {
            cap.Plugins.Filesystem.deleteFile({ path: fileName, directory: 'CACHE' }).catch(
              () => {}
            );
          }, NATIVE_SHARE_CACHE_CLEANUP_MS);
        } catch (nativeErr) {
          if (!isFirstChunk) {
            cap.Plugins.Filesystem.deleteFile({ path: fileName, directory: 'CACHE' }).catch(
              () => {}
            );
          }
          throw nativeErr;
        }
      } else {
        const parts = [];
        let totalUtf8Bytes = 0;
        const plainLimitMb = Math.round(MAX_BACKUP_PLAINTEXT_BYTES / (1024 * 1024));
        result = await exportBackupStream((chunk) => {
          totalUtf8Bytes += encoder.encode(chunk).length;
          if (totalUtf8Bytes > MAX_BACKUP_PLAINTEXT_BYTES) {
            throw new Error(
              `JSON 백업 크기가 허용 한도(${plainLimitMb}MB)를 초과합니다. 로컬 폴더 자동 백업을 이용해 주세요.`
            );
          }
          parts.push(new Blob([chunk]));
        });
        const blob = new Blob(parts, { type: 'application/json;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = fileName;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      }

      recordBackup();
      this.refreshPersistStatus();

      this.callbacks.onToast?.(
        `${encrypt ? '암호화 백업' : '백업'} 완료 · 메모 ${result.notesCount}개, 이미지 ${result.imagesCount}장`
      );
    } catch (err) {
      console.error(err);
      this.callbacks.onToast?.(err?.message || 'JSON 백업 중 오류가 발생했습니다.');
    }
  }

  closeRestoreModal() {
    this.el.restoreModal.hidden = true;
    this.pendingRestorePayload = null;
  }

  async executeRestore(mode) {
    if (!this.pendingRestorePayload) return;
    const payload = this.pendingRestorePayload;
    this.closeRestoreModal();
    try {
      const result = await importBackupJSON(payload, mode);
      await store.reloadFromDB();
      this.render();
      this.refreshStorageStats();
      this.callbacks.onToast?.(
        `복원 완료 (${mode === 'replace' ? '덮어쓰기' : '병합'}) · 메모 ${result.notesCount}개, 이미지 ${result.imagesCount}장`
      );
    } catch (err) {
      console.error(err);
      this.callbacks.onToast?.('복원 중 오류가 발생했습니다.');
    }
  }

  open() {
    this.isOpen = true;
    this.el.drawer.classList.add('is-open');
    this.el.backdrop.hidden = false;
    requestAnimationFrame(() => this.el.backdrop.classList.add('is-visible'));
    this.render();
    this.refreshStorageStats();
  }

  close() {
    this.isOpen = false;
    this.el.drawer.classList.remove('is-open');
    this.el.backdrop.classList.remove('is-visible');
    setTimeout(() => {
      if (!this.isOpen) this.el.backdrop.hidden = true;
    }, 220);
  }

  isVisible() {
    if (window.innerWidth >= 960) {
      const shell = document.querySelector('.app-shell');
      return !shell?.classList.contains('is-desktop-collapsed');
    }
    return this.isOpen;
  }

  toggle() {
    if (window.innerWidth >= 960) {
      const shell = document.querySelector('.app-shell');
      const collapsed = shell?.classList.toggle('is-desktop-collapsed');
      if (!collapsed && this._statsDirty) {
        this.refreshStorageStats();
      }
      return;
    }
    if (this.isOpen) this.close();
    else this.open();
  }

  filterByTagAndOpen(tag) {
    store.setFilterTag(tag);
    if (window.innerWidth < 960) {
      this.open();
    } else {
      this.render();
    }
  }

  render() {
    this.renderSortButton();
    this.renderTagFilters();
    this.renderTrashBar();
    this.renderNoteList();
  }

  renderSortButton() {
    if (!this.el.sortBtn) return;
    const labels = { updated: '수정순', created: '생성순', title: '제목순' };
    this.el.sortBtn.textContent = labels[store.sortBy] || '수정순';
  }

  renderTrashBar() {
    if (!this.el.trashBar) return;
    const trashCount = store.notes.filter((n) => n.trashed).length;
    const show = store.filterTag === '__trash__' && trashCount > 0;
    this.el.trashBar.hidden = !show;
    if (show && this.el.trashCount) {
      this.el.trashCount.textContent = `휴지통 ${trashCount}개`;
    }
  }

  refreshStorageStatsIfVisible() {
    if (!this.isVisible()) {
      this._statsDirty = true;
      return;
    }
    this.refreshStorageStats();
  }

  renderTagFilters() {
    const wrap = this.el.tagFilters;
    wrap.replaceChildren();

    const activeCount = store.notes.filter((n) => !n.trashed).length;
    const pinnedCount = store.notes.filter((n) => !n.trashed && n.pinned).length;
    const trashCount = store.notes.filter((n) => n.trashed).length;

    const addChip = (label, value, count, extraClass = '') => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `filter-chip ${extraClass} ${store.filterTag === value ? 'is-active' : ''}`;
      const labelEl = document.createElement('span');
      labelEl.className = 'chip-label';
      labelEl.textContent = label;
      const countEl = document.createElement('span');
      countEl.className = 'chip-count';
      countEl.textContent = String(count);
      btn.append(labelEl, countEl);
      btn.addEventListener('click', () => store.setFilterTag(value));
      wrap.appendChild(btn);
    };

    addChip('전체', null, activeCount);
    if (pinnedCount > 0) {
      addChip('★ 고정', '__pinned__', pinnedCount);
    }

    const tags = store.getAllTagsWithCounts();
    for (const t of tags) {
      addChip(`#${t.name}`, t.name, t.count);
    }

    if (trashCount > 0 || store.filterTag === '__trash__') {
      addChip('휴지통', '__trash__', trashCount, 'chip-trash');
    }
  }

  renderNoteList() {
    const list = this.el.noteList;
    list.replaceChildren();

    const notes = store.getFilteredNotes();
    if (notes.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'sidebar-empty';
      if (store.filterTag === '__trash__') {
        empty.textContent = '휴지통이 비어 있습니다.';
      } else if (store.searchQuery.trim()) {
        empty.textContent = '검색 결과가 없습니다.';
      } else {
        empty.textContent = '해당 태그의 메모가 없습니다.';
      }
      list.appendChild(empty);
      return;
    }

    for (const note of notes) {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = `note-list-item ${note.id === store.activeNoteId ? 'is-active' : ''}`;

      const stats = countChecklistStats(note);
      const preview = extractNotePreview(note);

      const headerRow = document.createElement('div');
      headerRow.className = 'note-item-head';

      const titleWrap = document.createElement('div');
      titleWrap.className = 'note-item-title-wrap';
      const iconEl = document.createElement('span');
      iconEl.className = 'note-item-icon';
      iconEl.textContent = note.icon || '📝';
      const titleEl = document.createElement('span');
      titleEl.className = 'note-item-title';
      titleEl.textContent = (note.title || '').trim() || '제목 없음';
      titleWrap.append(iconEl, titleEl);

      const timeEl = document.createElement('span');
      timeEl.className = 'note-item-time';
      timeEl.textContent = `${note.pinned ? '★ ' : ''}${formatRelativeTime(note.updatedAt)}`;

      headerRow.appendChild(titleWrap);
      headerRow.appendChild(timeEl);

      const previewEl = document.createElement('div');
      previewEl.className = 'note-item-preview';
      previewEl.textContent = preview;

      const metaRow = document.createElement('div');
      metaRow.className = 'note-item-meta';

      for (const tag of (note.tags || []).slice(0, 3)) {
        const tEl = document.createElement('span');
        tEl.className = 'note-item-tag';
        tEl.textContent = `#${tag}`;
        metaRow.appendChild(tEl);
      }

      if (stats.images > 0) {
        const badge = document.createElement('span');
        badge.className = 'note-item-badge';
        badge.textContent = `사진 ${stats.images}`;
        metaRow.appendChild(badge);
      }
      if (stats.total > 0) {
        const badge = document.createElement('span');
        badge.className = 'note-item-badge';
        badge.textContent = `✓ ${stats.done}/${stats.total}`;
        metaRow.appendChild(badge);
      }

      item.appendChild(headerRow);
      item.appendChild(previewEl);
      if (metaRow.childElementCount > 0) {
        item.appendChild(metaRow);
      }

      item.addEventListener('click', async () => {
        await store.selectNote(note.id);
        if (window.innerWidth < 960) {
          this.close();
        }
      });

      list.appendChild(item);
    }
  }

  async refreshStorageStats() {
    this._statsDirty = false;
    try {
      const stats = await store.getStats();
      const savedText =
        stats.savedBytes > 0 ? ` · ${formatBytes(stats.savedBytes)} 절감` : '';
      const label = stats.adapterLabel || '로컬 분리 저장';
      this.el.storageStats.textContent = `${label} · 본문 ${formatBytes(stats.notesBytes)} · 이미지 ${stats.imageCount}장 (${formatBytes(stats.imagesBytes)})${savedText}`;
    } catch {
      this.el.storageStats.textContent = 'IndexedDB 로컬 저장소 활성';
    }
    this.refreshPersistStatus();
    this.refreshInstallPromptBtn();
    this.refreshLocalBackupStatus();
  }

  async refreshPersistStatus() {
    const el = this.el.persistStatus;
    if (!el) return;
    const info = await getPersistenceInfo();
    let label;
    if (info.native) {
      el.dataset.state = 'persisted';
      label = '기기 영구 보관 · 클라우드 자동 백업 꺼짐';
    } else if (info.persisted === true) {
      el.dataset.state = 'persisted';
      label = info.standalone ? '앱 모드 영구 보관됨' : '영구 보관됨';
    } else if (info.persisted === false) {
      el.dataset.state = 'evictable';
      label = '브라우저가 지울 수 있음 — 백업 권장';
    } else {
      el.dataset.state = 'unknown';
      label = '보관 상태 확인 불가 — 백업 권장';
    }
    if (info.nearQuota) {
      el.dataset.quota = 'near';
    } else {
      delete el.dataset.quota;
    }
    const parts = [label];
    if (info.usage != null && info.quota) {
      const fmt = (b) =>
        b >= 1024 ** 3 ? `${(b / 1024 ** 3).toFixed(1)} GB` : formatBytes(b);
      parts.push(`사용 ${fmt(info.usage)} / 한도 ${fmt(info.quota)}`);
    }
    if (info.nearQuota) {
      parts.push('저장 공간 80% 이상');
    }
    const lastBackup = getLastBackupAt();
    parts.push(lastBackup ? `마지막 백업 ${formatRelativeTime(lastBackup)}` : '백업 기록 없음');
    el.textContent = parts.join(' · ');
  }
}
