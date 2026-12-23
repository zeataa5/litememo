/**
 * Notion-style Block Editor for LiteMemo.
 * Supports:
 * - Paragraph, H1, H2, H3, To-do checkbox, Bullet, Quote, Callout, Divider, Image
 * - Korean IME-safe auto-expanding textareas
 * - Instant Markdown shortcuts (# , ## , ### , [] , - , > , ! , ---)
 * - `/` Slash command menu
 * - Image compression badge, caption, lightbox zoom, drag & drop, and clipboard paste
 */

import { createBlock, countChecklistStats, store } from './store.js';
import { getImageUrl, saveImageRecord, cleanupOrphanImages } from './db.js';
import { hasInlineFormat, renderInline, sourceOffsetAtPoint, toggleWrap } from './inlineFormat.js';
import { createTitleResolver, findBacklinks } from './wikiLink.js';
import { LOCKED_LABEL, canEditNote, isNoteHidden } from './pinLock.js';
import { ensureUnlocked } from './pinUi.js';
import { LightboxGallery } from './lightboxGallery.js';
import { ALLOWED_BLOCK_TYPES } from './backupValidator.js';
import { compressImageToWebP, formatBytes } from './imageCompressor.js';
import { isQuotaExceededError } from './persistence.js';
import { escapeCssAttrValue, extractSafeUrls, sanitizeCodeLang } from './security.js';
import { uid } from './store.js';
import { copyTextToClipboard } from './nativeBridge.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const CODE_FENCE_RE = /^```([A-Za-z0-9+#._-]{0,20})$/;
const FORMAT_SHORTCUTS = { KeyB: '**', KeyI: '*', KeyE: '`' };

function createCheckmarkSvg() {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('fill', 'none');
  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', 'M3.5 8.5L6.5 11.5L12.5 4.5');
  path.setAttribute('stroke', 'currentColor');
  path.setAttribute('stroke-width', '2');
  path.setAttribute('stroke-linecap', 'round');
  path.setAttribute('stroke-linejoin', 'round');
  svg.appendChild(path);
  return svg;
}

const SLASH_ITEMS = [
  { type: 'h2', icon: 'H2', label: '소제목', desc: '섹션을 나누는 중간 제목', keywords: '소제목 제목 heading h2' },
  { type: 'h3', icon: 'H3', label: '작은 제목', desc: '세부 항목 제목', keywords: '작은제목 소제목 heading h3' },
  { type: 'todo', icon: '☑', label: '할일 체크박스', desc: '완료 여부를 체크하는 할일', keywords: '할일 체크박스 todo task' },
  { type: 'image', icon: '🖼', label: '사진 첨부 (WebP)', desc: '1080px 자동 압축 이미지', keywords: '사진 이미지 photo image' },
  { type: 'bullet', icon: '•', label: '글머리 목록', desc: '간단한 불릿 리스트', keywords: '목록 불릿 list bullet' },
  { type: 'numbered', icon: '1.', label: '번호 목록', desc: '순서가 있는 숫자 리스트', keywords: '번호 숫자 순서 list numbered ol' },
  { type: 'toggle', icon: '▸', label: '토글 목록', desc: '내용을 접고 펼치는 노션 토글', keywords: '토글 접기 펼치기 toggle collapse' },
  { type: 'quote', icon: '❝', label: '인용문', desc: '핵심 문장 강조', keywords: '인용 quote' },
  { type: 'callout', icon: '💡', label: '콜아웃', desc: '눈에 띄는 메모 박스', keywords: '콜아웃 알림 callout tip' },
  { type: 'code', icon: '</>', label: '코드 블록', desc: '고정폭 글꼴과 복사 버튼', keywords: '코드 code snippet' },
  { type: 'divider', icon: '―', label: '구분선', desc: '문단을 깔끔하게 분리', keywords: '구분선 선 divider hr' },
  { type: 'paragraph', icon: '¶', label: '본문 텍스트', desc: '일반 문단으로 전환', keywords: '본문 텍스트 paragraph text' },
];

const PAGE_ICONS = ['📝', '✦', '🌿', '💡', '📌', '📷', '⚡', '🎯', '📚', '☕', '🧭', '🗂️', '✨', '🎨', '🔧', '🗓️'];
const COVER_PRESETS = [
  { id: '', label: '없음' },
  { id: 'warm-paper', label: '샌드' },
  { id: 'sage-mist', label: '세이지' },
  { id: 'sky-fog', label: '스카이' },
  { id: 'rose-clay', label: '로즈' },
  { id: 'slate-ink', label: '슬레이트' },
];

const PLACEHOLDERS = {
  paragraph: "내용을 입력하거나 '/'로 블록 추가…",
  h1: '큰 제목',
  h2: '소제목',
  h3: '작은 제목',
  todo: '할 일을 입력하세요',
  bullet: '목록 항목',
  numbered: '순서 항목',
  toggle: '토글 제목을 입력하세요',
  quote: '인용할 문장을 입력하세요',
  callout: '핵심 포인트나 팁을 적어 보세요',
  code: '코드를 입력하세요',
};

export class BlockEditor {
  constructor(elements, callbacks = {}) {
    this.el = elements;
    this.callbacks = callbacks;
    this.focusedBlockId = null;
    this.gallery = new LightboxGallery(elements, { onToast: callbacks.onToast });
    this.slashState = {
      open: false,
      blockId: null,
      query: '',
      selectedIndex: 0,
      items: SLASH_ITEMS,
    };

    this.bindStaticEvents();
  }

  bindStaticEvents() {
    // Title input
    this.el.titleInput.addEventListener('input', () => {
      const note = store.getActiveNote();
      if (!canEditNote(note)) return;
      store.pushHistory();
      note.title = this.el.titleInput.value;
      this.autoResizeTextarea(this.el.titleInput);
      store.scheduleAutoSave('제목 수정');
      this.renderFooterStats();
      this.renderBacklinks();
    });

    this.el.titleInput.addEventListener('keydown', (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Enter') {
        e.preventDefault();
        const note = store.getActiveNote();
        if (!note || isNoteHidden(note)) return;
        if (!note.blocks.length) {
          note.blocks.push(createBlock('paragraph'));
          this.renderBlocks();
        }
        this.focusBlock(note.blocks[0].id, 0);
      }
    });

    // Icon picker button
    this.el.iconBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      this.toggleIconPopover();
    });

    // Cover toggle button
    this.el.coverBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      this.cycleCover();
    });

    // Folder badge picker button
    this.el.pageFolderBtn?.addEventListener('click', (e) => {
      e.stopPropagation();
      const note = store.getActiveNote();
      if (!canEditNote(note)) return;
      this.callbacks.onOpenFolderPicker?.(note.id);
    });

    // Add tag inline input
    this.el.tagInput.addEventListener('keydown', (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Enter' || e.key === ',') {
        e.preventDefault();
        if (!canEditNote(store.getActiveNote())) return;
        const val = this.el.tagInput.value.trim();
        if (val && store.addTagToActive(val)) {
          this.el.tagInput.value = '';
          this.renderTags();
        } else {
          this.el.tagInput.value = '';
        }
      }
    });

    this.el.tagInput.addEventListener('blur', () => {
      const val = this.el.tagInput.value.trim();
      if (val && canEditNote(store.getActiveNote()) && store.addTagToActive(val)) {
        this.el.tagInput.value = '';
        this.renderTags();
      }
    });

    // Click empty area below blocks to focus last paragraph or append new one
    this.el.editorTail.addEventListener('click', () => {
      const note = store.getActiveNote();
      if (!canEditNote(note)) return;
      const last = note.blocks[note.blocks.length - 1];
      if (!last || last.type === 'image' || last.type === 'divider' || last.type === 'code') {
        store.pushHistory(true);
        const blk = createBlock('paragraph');
        note.blocks.push(blk);
        store.scheduleAutoSave('문단 추가');
        this.renderBlocks();
        this.focusBlock(blk.id, 0);
      } else {
        this.focusBlock(last.id, (last.text || '').length);
      }
    });

    // Drag & drop image files onto editor
    const dropZone = this.el.scrollContainer;
    dropZone.addEventListener('dragover', (e) => {
      if (e.dataTransfer && Array.from(e.dataTransfer.types).includes('Files')) {
        e.preventDefault();
        dropZone.classList.add('is-dragover');
      }
    });
    dropZone.addEventListener('dragleave', (e) => {
      if (!dropZone.contains(e.relatedTarget)) {
        dropZone.classList.remove('is-dragover');
      }
    });
    dropZone.addEventListener('drop', async (e) => {
      dropZone.classList.remove('is-dragover');
      const files = Array.from(e.dataTransfer?.files || []).filter(
        (f) => f.type.startsWith('image/') && f.type.toLowerCase() !== 'image/svg+xml'
      );
      if (files.length > 0) {
        e.preventDefault();
        await this.insertImageFiles(files);
      }
    });

    // Clipboard paste image support
    document.addEventListener('paste', async (e) => {
      const items = Array.from(e.clipboardData?.items || []);
      const imageFiles = items
        .filter((item) => item.type.startsWith('image/') && item.type.toLowerCase() !== 'image/svg+xml')
        .map((item) => item.getAsFile())
        .filter(Boolean);
      if (imageFiles.length > 0) {
        e.preventDefault();
        await this.insertImageFiles(imageFiles);
      }
    });

    // Close popovers on outside click
    document.addEventListener('click', (e) => {
      if (!this.el.slashMenu.contains(e.target)) {
        this.closeSlashMenu();
      }
      if (!this.el.iconPopover.contains(e.target) && e.target !== this.el.iconBtn) {
        this.el.iconPopover.hidden = true;
      }
    });

    // Checklist organization actions
    this.el.sortDoneTodosBtn?.addEventListener('click', () => this.sortCompletedTodosDown());
    this.el.uncheckAllTodosBtn?.addEventListener('click', () => this.uncheckAllTodos());

    // Trash banner actions
    this.el.trashRestoreBtn.addEventListener('click', async () => {
      const note = store.getActiveNote();
      if (!note) return;
      await store.restoreFromTrash(note.id);
      this.render();
      this.callbacks.onToast?.('메모를 복구했습니다.');
    });

    this.el.trashDeleteBtn.addEventListener('click', async () => {
      const note = store.getActiveNote();
      if (!note || !(await ensureUnlocked([note]))) return;
      if (!confirm('이 메모와 첨부 이미지를 영구 삭제할까요?')) return;
      await store.deletePermanently(note.id);
      this.callbacks.onToast?.('메모를 영구 삭제했습니다.');
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        this.closeLightbox();
        this.closeSlashMenu();
        this.el.iconPopover.hidden = true;
      }
    });

    // Re-measure all textareas on orientation / viewport / container resize
    const resizeAll = () => {
      this.autoResizeTextarea(this.el.titleInput);
      this.el.blocksList.querySelectorAll('textarea.block-input, textarea.toggle-detail-input').forEach((ta) => {
        this.autoResizeTextarea(ta);
      });
    };
    window.addEventListener('resize', resizeAll);
    if (typeof ResizeObserver === 'function') {
      this.resizeObserver = new ResizeObserver(resizeAll);
      this.resizeObserver.observe(this.el.blocksList);
    }
    if (document.fonts && document.fonts.ready) {
      document.fonts.ready.then(resizeAll).catch(() => {});
    }
  }

  render() {
    const note = store.getActiveNote();
    if (!note) return;

    // Cover strip
    this.el.coverStrip.dataset.cover = note.cover || '';
    this.el.coverStrip.hidden = !note.cover;

    // Trash banner
    this.el.trashBanner.hidden = !note.trashed;
    this.el.editorBody.classList.toggle('is-readonly', Boolean(note.trashed));
    if (isNoteHidden(note)) {
      this.closeLightbox();
      this.closePopovers();
    }

    // Icon & Title
    this.el.iconBtn.textContent = note.icon || '📝';
    if (this.el.titleInput.value !== (note.title || '')) {
      this.el.titleInput.value = note.title || '';
    }
    this.el.titleInput.readOnly = !canEditNote(note);
    this.autoResizeTextarea(this.el.titleInput);

    this.renderFolderBadge();
    this.renderTags();
    this.renderBlocks();
    this.renderFooterStats();
    this.renderBacklinks();
  }

  renderMetaOnly() {
    const note = store.getActiveNote();
    if (!note) return;
    this.el.coverStrip.dataset.cover = note.cover || '';
    this.el.coverStrip.hidden = !note.cover;
    this.el.iconBtn.textContent = note.icon || '📝';
    this.el.trashBanner.hidden = !note.trashed;
    this.el.editorBody.classList.toggle('is-readonly', Boolean(note.trashed));
    this.renderFolderBadge();
    this.renderTags();
    this.renderFooterStats();
    this.renderBacklinks();
  }

  renderFolderBadge() {
    const btn = this.el.pageFolderBtn;
    if (!btn) return;
    const note = store.getActiveNote();
    if (!note) return;
    const folder = store.getFolderById(note.folderId);
    if (this.el.pageFolderIcon) {
      this.el.pageFolderIcon.textContent = folder ? folder.icon : '📄';
    }
    if (this.el.pageFolderName) {
      this.el.pageFolderName.textContent = folder ? folder.name : '미분류';
    }
    btn.classList.toggle('has-folder', Boolean(folder));
    btn.disabled = !canEditNote(note);
  }

  renderTags() {
    const note = store.getActiveNote();
    if (!note) return;
    const container = this.el.tagsList;
    container.replaceChildren();

    for (const tag of note.tags || []) {
      const chip = document.createElement('span');
      chip.className = 'tag-pill';
      const hashEl = document.createElement('span');
      hashEl.className = 'tag-hash';
      hashEl.textContent = '#';
      const textEl = document.createElement('span');
      textEl.className = 'tag-text';
      textEl.textContent = tag;
      chip.append(hashEl, textEl);

      if (canEditNote(note)) {
        const removeBtn = document.createElement('button');
        removeBtn.type = 'button';
        removeBtn.className = 'tag-remove';
        removeBtn.setAttribute('aria-label', `${tag} 태그 삭제`);
        removeBtn.textContent = '×';
        removeBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          store.removeTagFromActive(tag);
        });
        chip.appendChild(removeBtn);
      }

      chip.addEventListener('click', () => {
        this.callbacks.onTagClick?.(tag);
      });

      container.appendChild(chip);
    }

    this.el.tagInput.hidden = !canEditNote(note);
    if (this.el.tagInput.hidden) this.el.tagInput.value = '';
    this.el.iconBtn.disabled = !canEditNote(note);
    this.el.coverBtn.disabled = !canEditNote(note);
  }

  renderFooterStats() {
    const note = store.getActiveNote();
    if (!note) return;
    if (isNoteHidden(note)) {
      this.el.footerMeta.textContent = LOCKED_LABEL;
      if (this.el.checklistToolsBar) this.el.checklistToolsBar.hidden = true;
      return;
    }
    const { total, done, chars, images } = countChecklistStats(note);

    const parts = [];
    if (total > 0) {
      const pct = Math.round((done / total) * 100);
      parts.push(`할일 ${done}/${total} (${pct}%)`);
    }
    if (images > 0) {
      parts.push(`사진 ${images}장`);
    }
    parts.push(`${chars.toLocaleString('ko-KR')}자`);

    const updated = new Date(note.updatedAt || Date.now());
    const timeStr = updated.toLocaleTimeString('ko-KR', {
      hour: '2-digit',
      minute: '2-digit',
    });
    parts.push(`수정 ${timeStr}`);

    this.el.footerMeta.textContent = parts.join(' · ');

    // Update checklist micro-bar visibility & progress
    if (this.el.checklistToolsBar) {
      const show = total > 0 && !note.trashed;
      this.el.checklistToolsBar.hidden = !show;
      if (show) {
        const pct = Math.round((done / total) * 100);
        if (this.el.checklistProgressFill) {
          this.el.checklistProgressFill.style.width = `${pct}%`;
        }
        if (this.el.checklistProgressLabel) {
          this.el.checklistProgressLabel.textContent = `${done}/${total}`;
        }
        if (this.el.sortDoneTodosBtn) {
          this.el.sortDoneTodosBtn.disabled = done === 0 || done === total;
        }
        if (this.el.uncheckAllTodosBtn) {
          this.el.uncheckAllTodosBtn.disabled = done === 0;
        }
      }
    }
  }

  /**
   * Moves checked todo blocks to the bottom of each contiguous todo group
   * while preserving surrounding headings and paragraphs.
   */
  sortCompletedTodosDown() {
    const note = store.getActiveNote();
    if (!canEditNote(note)) return;

    const blocks = note.blocks;
    let changed = false;
    let i = 0;
    while (i < blocks.length) {
      if (blocks[i].type !== 'todo') {
        i++;
        continue;
      }
      let j = i;
      while (j < blocks.length && blocks[j].type === 'todo') {
        j++;
      }
      const group = blocks.slice(i, j);
      const unchecked = group.filter((b) => !b.checked);
      const checked = group.filter((b) => b.checked);
      const reordered = [...unchecked, ...checked];
      for (let k = 0; k < group.length; k++) {
        if (group[k] !== reordered[k]) {
          changed = true;
          break;
        }
      }
      if (changed) break;
      i = j;
    }

    if (!changed) {
      this.callbacks.onToast?.('이미 완료 항목이 아래에 정리되어 있습니다.');
      return;
    }

    store.pushHistory(true);
    let idx = 0;
    while (idx < note.blocks.length) {
      if (note.blocks[idx].type !== 'todo') {
        idx++;
        continue;
      }
      let end = idx;
      while (end < note.blocks.length && note.blocks[end].type === 'todo') {
        end++;
      }
      const group = note.blocks.slice(idx, end);
      const reordered = [
        ...group.filter((b) => !b.checked),
        ...group.filter((b) => b.checked),
      ];
      note.blocks.splice(idx, group.length, ...reordered);
      idx = end;
    }

    store.scheduleAutoSave('완료 할일 정리');
    this.renderBlocks();
    this.renderFooterStats();
    this.callbacks.onToast?.('완료된 할일을 아래로 정리했습니다.');
  }

  uncheckAllTodos() {
    const note = store.getActiveNote();
    if (!canEditNote(note)) return;
    const checkedBlocks = note.blocks.filter((b) => b.type === 'todo' && b.checked);
    if (checkedBlocks.length === 0) return;

    store.pushHistory(true);
    for (const b of checkedBlocks) {
      b.checked = false;
    }
    store.scheduleAutoSave('할일 체크 일괄 해제');
    this.renderBlocks();
    this.renderFooterStats();
    this.callbacks.onToast?.(`체크 ${checkedBlocks.length}건을 모두 해제했습니다.`);
  }

  renderBlocks() {
    const note = store.getActiveNote();
    if (!note) return;
    if (!Array.isArray(note.blocks) || note.blocks.length === 0) {
      note.blocks = [createBlock('paragraph')];
    }

    const listEl = this.el.blocksList;
    listEl.replaceChildren();

    const hidden = isNoteHidden(note);
    this.el.lockScreen.hidden = !hidden;
    this.el.editorTail.hidden = hidden;
    this.el.lockError.hidden = true;
    this.el.lockPinInput.value = '';
    if (hidden) {
      this.callbacks.onFocusChange?.(null);
      return;
    }

    let numberedIndex = 0;
    note.blocks.forEach((block, index) => {
      if (block.type === 'numbered') {
        numberedIndex += 1;
      } else {
        numberedIndex = 0;
      }
      const row = this.createBlockRow(block, index, note, numberedIndex);
      listEl.appendChild(row);
    });

    // Auto-size all textareas after DOM insertion
    requestAnimationFrame(() => {
      listEl.querySelectorAll('textarea.block-input, textarea.toggle-detail-input').forEach((ta) => {
        this.autoResizeTextarea(ta);
      });
    });

    this.callbacks.onFocusChange?.(this.getFocusedBlock());
  }

  createBlockRow(block, index, note, numberedIndex = 1) {
    const safeType = ALLOWED_BLOCK_TYPES.has(block.type) ? block.type : 'paragraph';
    const row = document.createElement('div');
    row.className = `block-row block-type-${safeType}`;
    row.dataset.blockId = block.id;
    if (block.id === this.focusedBlockId) {
      row.classList.add('is-focused');
    }

    if (safeType === 'divider') {
      const hrWrap = document.createElement('div');
      hrWrap.className = 'block-divider-wrap';
      const hrLine = document.createElement('hr');
      hrLine.className = 'block-divider-line';
      hrWrap.appendChild(hrLine);
      if (!note.trashed) {
        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'block-mini-delete';
        delBtn.title = '구분선 삭제';
        delBtn.textContent = '×';
        delBtn.addEventListener('click', () => this.deleteBlock(block.id));
        hrWrap.appendChild(delBtn);
      }
      row.appendChild(hrWrap);
      return row;
    }

    if (block.type === 'image') {
      row.appendChild(this.createImageBlockElement(block, note));
      return row;
    }

    if (block.type === 'code') {
      row.appendChild(this.createCodeBlock(block, note, index));
      return row;
    }

    // Prefix adornments for todo / bullet / callout
    if (block.type === 'todo') {
      const checkBtn = document.createElement('button');
      checkBtn.type = 'button';
      checkBtn.className = `todo-checkbox ${block.checked ? 'is-checked' : ''}`;
      checkBtn.setAttribute('aria-pressed', String(Boolean(block.checked)));
      checkBtn.setAttribute('aria-label', '할일 완료 토글');
      if (block.checked) {
        checkBtn.appendChild(createCheckmarkSvg());
      }
      checkBtn.addEventListener('click', () => {
        if (note.trashed) return;
        store.pushHistory(true);
        block.checked = !block.checked;
        checkBtn.classList.toggle('is-checked', block.checked);
        checkBtn.setAttribute('aria-pressed', String(block.checked));
        checkBtn.replaceChildren();
        if (block.checked) {
          checkBtn.appendChild(createCheckmarkSvg());
        }
        row.classList.toggle('is-checked', block.checked);
        store.scheduleAutoSave('할일 체크');
        this.renderFooterStats();
      });
      if (block.checked) row.classList.add('is-checked');
      row.appendChild(checkBtn);
    } else if (safeType === 'bullet') {
      const dot = document.createElement('span');
      dot.className = 'bullet-marker';
      dot.setAttribute('aria-hidden', 'true');
      dot.textContent = '•';
      row.appendChild(dot);
    } else if (safeType === 'numbered') {
      const numEl = document.createElement('span');
      numEl.className = 'numbered-marker';
      numEl.setAttribute('aria-hidden', 'true');
      numEl.textContent = `${numberedIndex}.`;
      row.appendChild(numEl);
    } else if (safeType === 'toggle') {
      const toggleBtn = document.createElement('button');
      toggleBtn.type = 'button';
      toggleBtn.className = `toggle-arrow-btn ${block.open ? 'is-open' : ''}`;
      toggleBtn.setAttribute('aria-expanded', String(Boolean(block.open)));
      toggleBtn.setAttribute('aria-label', block.open ? '토글 접기' : '토글 펼치기');
      toggleBtn.textContent = '▸';
      toggleBtn.addEventListener('click', () => {
        block.open = !block.open;
        toggleBtn.classList.toggle('is-open', block.open);
        toggleBtn.setAttribute('aria-expanded', String(block.open));
        toggleBtn.setAttribute('aria-label', block.open ? '토글 접기' : '토글 펼치기');
        row.classList.toggle('is-toggle-open', block.open);
        const detailEl = row.querySelector('.toggle-detail-wrap');
        if (detailEl) {
          detailEl.hidden = !block.open;
          if (block.open) {
            const detailTa = detailEl.querySelector('textarea');
            if (detailTa) this.autoResizeTextarea(detailTa);
          }
        }
        if (!note.trashed) store.scheduleAutoSave('토글 전환');
      });
      if (block.open) row.classList.add('is-toggle-open');
      row.appendChild(toggleBtn);
    } else if (safeType === 'callout') {
      const emojiBtn = document.createElement('button');
      emojiBtn.type = 'button';
      emojiBtn.className = 'callout-emoji-btn';
      emojiBtn.textContent = block.emoji || '💡';
      emojiBtn.title = '아이콘 변경';
      const calloutEmojis = ['💡', '📸', '📌', '⚡', '✅', '⚠️', '📝', '✨'];
      emojiBtn.addEventListener('click', () => {
        if (note.trashed) return;
        store.pushHistory(true);
        const curIdx = calloutEmojis.indexOf(block.emoji || '💡');
        block.emoji = calloutEmojis[(curIdx + 1) % calloutEmojis.length];
        emojiBtn.textContent = block.emoji;
        store.scheduleAutoSave('콜아웃 아이콘 변경');
      });
      row.appendChild(emojiBtn);
    }

    const textarea = document.createElement('textarea');
    textarea.className = 'block-input';
    textarea.rows = 1;
    textarea.value = block.text || '';
    textarea.placeholder = PLACEHOLDERS[block.type] || PLACEHOLDERS.paragraph;
    textarea.readOnly = Boolean(note.trashed);
    textarea.dataset.blockId = block.id;

    textarea.addEventListener('focus', () => {
      this.setFocusedBlock(block.id);
    });

    const contentCol = document.createElement('div');
    contentCol.className = 'block-content-col';

    const linkChipsEl = document.createElement('div');
    linkChipsEl.className = 'block-link-chips';
    const renderLinkChips = () => {
      const urls = extractSafeUrls(block.text, block.type === 'toggle' ? block.detail : '');
      linkChipsEl.replaceChildren();
      linkChipsEl.hidden = urls.length === 0;
      for (const { href, label } of urls) {
        const a = document.createElement('a');
        a.className = 'block-link-chip';
        a.href = href;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        a.textContent = `↗ ${label}`;
        linkChipsEl.appendChild(a);
      }
    };

    textarea.addEventListener('input', (e) => {
      if (note.trashed) return;
      store.pushHistory();
      block.text = textarea.value;
      this.autoResizeTextarea(textarea);
      renderLinkChips();

      // Markdown shortcut conversion (only when not composing Hangul)
      if (!e.isComposing) {
        if (this.tryMarkdownShortcut(block, textarea)) {
          return;
        }
      }

      // Slash menu trigger
      if (block.type === 'paragraph' && block.text.startsWith('/') && !block.text.includes('\n')) {
        const query = block.text.slice(1).trim();
        if (query.length <= 16) {
          this.openSlashMenu(block.id, textarea, query);
        } else {
          this.closeSlashMenu();
        }
      } else if (this.slashState.open && this.slashState.blockId === block.id) {
        this.closeSlashMenu();
      }

      store.scheduleAutoSave('내용 입력');
      this.renderFooterStats();
    });

    textarea.addEventListener('keydown', (e) => {
      if (note.trashed) return;
      if (e.isComposing || e.keyCode === 229) return;
      if (this.handleFormatShortcut(e)) return;

      const fence = block.type === 'paragraph' && CODE_FENCE_RE.exec(textarea.value);
      if (e.key === 'Enter' && fence) {
        e.preventDefault();
        this.convertToCode(block, fence[1]);
        return;
      }

      // Slash menu keyboard navigation
      if (this.slashState.open && this.slashState.blockId === block.id) {
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          this.moveSlashSelection(1);
          return;
        }
        if (e.key === 'ArrowUp') {
          e.preventDefault();
          this.moveSlashSelection(-1);
          return;
        }
        if (e.key === 'Enter') {
          e.preventDefault();
          this.confirmSlashSelection();
          return;
        }
        if (e.key === 'Escape') {
          e.preventDefault();
          this.closeSlashMenu();
          return;
        }
      }

      // Enter: split block or continue list/todo
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        this.handleBlockEnter(block, textarea);
        return;
      }

      // Backspace at position 0: downgrade block type or merge with previous block
      if (
        e.key === 'Backspace' &&
        textarea.selectionStart === 0 &&
        textarea.selectionEnd === 0
      ) {
        this.handleBlockBackspaceAtStart(block, index, e);
        return;
      }

      // ArrowUp at start -> focus previous block
      if (e.key === 'ArrowUp' && textarea.selectionStart === 0 && index > 0) {
        const prev = this.findAdjacentTextBlock(index, -1);
        if (prev) {
          e.preventDefault();
          this.focusBlock(prev.id, (prev.text || '').length);
        }
      }

      // ArrowDown at end -> focus next block
      if (
        e.key === 'ArrowDown' &&
        textarea.selectionStart === textarea.value.length &&
        index < note.blocks.length - 1
      ) {
        const next = this.findAdjacentTextBlock(index, 1);
        if (next) {
          e.preventDefault();
          this.focusBlock(next.id, 0);
        }
      }
    });

    contentCol.appendChild(textarea);

    if (safeType === 'toggle') {
      const detailWrap = document.createElement('div');
      detailWrap.className = 'toggle-detail-wrap';
      detailWrap.hidden = !block.open;

      const detailTa = document.createElement('textarea');
      detailTa.className = 'toggle-detail-input';
      detailTa.rows = 1;
      detailTa.placeholder = '토글 안의 세부 내용을 입력하세요…';
      detailTa.value = block.detail || '';
      detailTa.readOnly = Boolean(note.trashed);
      detailTa.addEventListener('focus', () => this.setFocusedBlock(block.id));
      detailTa.addEventListener('input', () => {
        if (note.trashed) return;
        store.pushHistory();
        block.detail = detailTa.value;
        this.autoResizeTextarea(detailTa);
        renderLinkChips();
        store.scheduleAutoSave('토글 내용 수정');
        this.renderFooterStats();
      });
      detailTa.addEventListener('keydown', (e) => {
        if (note.trashed || e.isComposing || e.keyCode === 229) return;
        this.handleFormatShortcut(e);
      });
      detailWrap.appendChild(detailTa);
      contentCol.appendChild(detailWrap);
      this.attachRendered(detailTa);
    }
    this.attachRendered(textarea);

    renderLinkChips();
    contentCol.appendChild(linkChipsEl);
    row.appendChild(contentCol);
    return row;
  }

  createImageBlockElement(block, note) {
    const figure = document.createElement('figure');
    figure.className = 'image-block-card';

    const mediaWrap = document.createElement('div');
    mediaWrap.className = 'image-media-wrap';

    const imgEl = document.createElement('img');
    imgEl.className = 'image-block-img';
    imgEl.alt = block.caption || '첨부 사진';
    imgEl.decoding = 'async';

    const placeholder = document.createElement('div');
    placeholder.className = 'image-loading-placeholder';
    placeholder.textContent = '이미지 불러오는 중…';

    mediaWrap.appendChild(imgEl);
    mediaWrap.appendChild(placeholder);

    // Compression savings badge overlay
    const meta = block.meta || {};
    const badgeBar = document.createElement('div');
    badgeBar.className = 'image-badge-row';

    const savingsBadge = document.createElement('span');
    savingsBadge.className = 'compression-badge';
    const dotEl = document.createElement('span');
    dotEl.className = 'badge-dot';
    const fmtStrong = document.createElement('strong');
    if (meta.originalSize && meta.compressedSize) {
      const pct = Number.isFinite(Number(meta.savingsPercent)) ? Number(meta.savingsPercent) : 0;
      const fmt = typeof meta.formatLabel === 'string' && meta.formatLabel ? meta.formatLabel : 'WebP';
      fmtStrong.textContent = fmt;
      savingsBadge.append(
        dotEl,
        fmtStrong,
        document.createTextNode(
          ` ${formatBytes(meta.originalSize)} → ${formatBytes(meta.compressedSize)}`
        )
      );
      if (pct > 0) {
        const pctEm = document.createElement('em');
        pctEm.textContent = `-${pct}%`;
        savingsBadge.append(document.createTextNode(' '), pctEm);
      }
    } else {
      fmtStrong.textContent = 'WebP';
      savingsBadge.append(dotEl, fmtStrong, document.createTextNode(' 분리 저장'));
    }
    badgeBar.appendChild(savingsBadge);

    if (meta.width && meta.height) {
      const dimBadge = document.createElement('span');
      dimBadge.className = 'dimension-badge';
      dimBadge.textContent = `${meta.width}×${meta.height}`;
      badgeBar.appendChild(dimBadge);
    }

    if (!note.trashed) {
      const actions = document.createElement('div');
      actions.className = 'image-block-actions';

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'image-delete-btn';
      delBtn.setAttribute('aria-label', '이미지 삭제');
      delBtn.textContent = '삭제';
      delBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.deleteBlock(block.id);
      });
      actions.appendChild(delBtn);
      badgeBar.appendChild(actions);
    }

    // Load blob asynchronously from IndexedDB
    this.loadImageObjectUrl(block.imageId)
      .then((url) => {
        if (!url) {
          placeholder.textContent = '이미지를 찾을 수 없습니다.';
          return;
        }
        const markLoaded = () => {
          placeholder.remove();
          imgEl.classList.add('is-loaded');
        };
        imgEl.onload = markLoaded;
        imgEl.onerror = () => {
          placeholder.textContent = '이미지를 표시할 수 없습니다.';
        };
        imgEl.src = url;
        if (imgEl.complete && imgEl.naturalWidth > 0) {
          markLoaded();
        }
        imgEl.addEventListener('click', () => {
          this.gallery.open(note, block);
        });
      })
      .catch(() => {
        placeholder.textContent = '이미지 로드 오류';
      });

    figure.appendChild(mediaWrap);
    figure.appendChild(badgeBar);

    // Optional Notion-style caption
    const captionInput = document.createElement('input');
    captionInput.type = 'text';
    captionInput.className = 'image-caption-input';
    captionInput.placeholder = '이미지 설명(캡션) 추가…';
    captionInput.value = block.caption || '';
    captionInput.readOnly = Boolean(note.trashed);
    captionInput.addEventListener('focus', () => this.setFocusedBlock(block.id));
    captionInput.addEventListener('input', () => {
      if (note.trashed) return;
      store.pushHistory();
      block.caption = captionInput.value;
      store.scheduleAutoSave('캡션 수정');
      this.renderFooterStats();
    });
    figure.appendChild(captionInput);

    figure.addEventListener('click', () => this.setFocusedBlock(block.id));

    return figure;
  }

  async loadImageObjectUrl(imageId) {
    if (!imageId) return null;
    return getImageUrl(imageId);
  }

  /* ==================== RENDERED INLINE FORMATTING ==================== */

  /**
   * While `textarea` is unfocused and holds formatting, shows a DOM-built preview instead.
   * A click (or keyboard focus) on the preview swaps straight back to the textarea.
   */
  attachRendered(textarea) {
    const view = document.createElement('div');
    view.className = `${textarea.className} block-rendered`;
    view.tabIndex = 0;
    textarea.after(view);
    const host = textarea.parentElement;

    const update = () => {
      const show = hasInlineFormat(textarea.value);
      if (show) renderInline(view, textarea.value, { onLink: (title) => this.openWikiLink(title) });
      else view.replaceChildren();
      host.classList.toggle('is-rendered', show);
    };
    const edit = (caret) => {
      host.classList.remove('is-rendered');
      this.autoResizeTextarea(textarea);
      textarea.focus({ preventScroll: true });
      if (typeof caret === 'number') textarea.setSelectionRange(caret, caret);
    };

    view.addEventListener('click', (e) => {
      if (e.target.closest('.wiki-link') || !window.getSelection().isCollapsed) return;
      edit(sourceOffsetAtPoint(e.clientX, e.clientY) ?? textarea.value.length);
    });
    view.addEventListener('focus', (e) => {
      // Only keyboard focus; pointer focus is handled by the click above.
      if (e.target === view && view.matches(':focus-visible')) edit(textarea.value.length);
    });
    textarea.addEventListener('focus', () => host.classList.remove('is-rendered'));
    textarea.addEventListener('blur', () => {
      // A window switch blurs while keeping the element active; keep editing then.
      if (document.activeElement !== textarea) update();
    });
    update();
  }

  async openWikiLink(title) {
    const target = createTitleResolver(store.notes)(title);
    if (target) {
      await store.selectNote(target.id);
      return;
    }
    if (!confirm(`'${title}' 메모가 없습니다. 새로 만들까요?`)) return;
    await store.createNote({ title });
  }

  renderBacklinks() {
    const panel = this.el.backlinksPanel;
    const note = store.getActiveNote();
    if (!note) return;
    const links = isNoteHidden(note) ? [] : findBacklinks(store.notes, note, isNoteHidden);
    panel.hidden = links.length === 0;
    this.el.backlinksSummary.textContent = `백링크 (${links.length})`;
    this.el.backlinksList.replaceChildren(
      ...links.map(({ note: source, snippet }) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'backlink-item';
        const title = document.createElement('span');
        title.className = 'backlink-title';
        title.textContent = `${source.icon || '📝'} ${source.title || '제목 없음'}`;
        const text = document.createElement('span');
        text.className = 'backlink-snippet';
        text.textContent = snippet;
        btn.append(title, text);
        btn.addEventListener('click', () => store.selectNote(source.id));
        return btn;
      })
    );
  }

  /** Wraps / unwraps the selection of the focused text block in a markdown marker. */
  applyInlineFormat(marker) {
    const ta = document.activeElement;
    const note = store.getActiveNote();
    if (
      !canEditNote(note) ||
      !ta?.matches?.('textarea.block-input:not(.code-input), textarea.toggle-detail-input') ||
      !this.el.blocksList.contains(ta)
    ) {
      return;
    }
    const next = toggleWrap(ta.value, ta.selectionStart, ta.selectionEnd, marker);
    store.pushHistory(true);
    ta.value = next.value;
    ta.setSelectionRange(next.start, next.end);
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  }

  handleFormatShortcut(e) {
    if (!(e.ctrlKey || e.metaKey) || e.altKey) return false;
    const marker = e.shiftKey ? (e.code === 'KeyH' ? '==' : null) : FORMAT_SHORTCUTS[e.code];
    if (!marker) return false;
    e.preventDefault();
    this.applyInlineFormat(marker);
    return true;
  }

  /* ==================== CODE BLOCK ==================== */

  convertToCode(block, lang = '') {
    store.pushHistory(true);
    block.type = 'code';
    block.lang = sanitizeCodeLang(lang);
    block.text = '';
    this.closeSlashMenu();
    store.scheduleAutoSave('코드 블록 변환');
    this.renderBlocks();
    this.focusBlock(block.id, 0);
  }

  createCodeBlock(block, note, index) {
    const box = document.createElement('div');
    box.className = 'code-block';
    const head = document.createElement('div');
    head.className = 'code-block-head';

    const lang = document.createElement('input');
    lang.type = 'text';
    lang.className = 'code-lang-input';
    lang.placeholder = '언어';
    lang.maxLength = 20;
    lang.value = block.lang || '';
    lang.readOnly = Boolean(note.trashed);
    lang.setAttribute('aria-label', '코드 언어');
    lang.addEventListener('focus', () => this.setFocusedBlock(block.id));
    lang.addEventListener('input', () => {
      if (note.trashed) return;
      store.pushHistory();
      block.lang = sanitizeCodeLang(lang.value);
      if (lang.value !== block.lang) lang.value = block.lang;
      store.scheduleAutoSave('코드 언어 수정');
    });

    const copy = document.createElement('button');
    copy.type = 'button';
    copy.className = 'code-copy-btn';
    copy.textContent = '복사';
    copy.addEventListener('click', async () => {
      try {
        await copyTextToClipboard(block.text || '');
        this.callbacks.onToast?.('코드를 복사했습니다.');
      } catch {
        this.callbacks.onToast?.('복사에 실패했습니다.');
      }
    });
    head.append(lang, copy);

    const ta = document.createElement('textarea');
    ta.className = 'block-input code-input';
    ta.rows = 1;
    ta.spellcheck = false;
    ta.setAttribute('autocapitalize', 'off');
    ta.setAttribute('autocomplete', 'off');
    ta.placeholder = PLACEHOLDERS.code;
    ta.value = block.text || '';
    ta.readOnly = Boolean(note.trashed);
    ta.dataset.blockId = block.id;
    const commit = () => {
      block.text = ta.value;
      this.autoResizeTextarea(ta);
      store.scheduleAutoSave('코드 입력');
      this.renderFooterStats();
    };
    ta.addEventListener('focus', () => this.setFocusedBlock(block.id));
    ta.addEventListener('input', () => {
      if (note.trashed) return;
      store.pushHistory();
      commit();
    });
    ta.addEventListener('keydown', (e) => {
      if (note.trashed || e.isComposing || e.keyCode === 229) return;
      const start = ta.selectionStart;
      if (e.key === 'Tab' && !e.shiftKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        store.pushHistory();
        ta.setRangeText('  ', start, ta.selectionEnd, 'end');
        commit();
      } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey || e.shiftKey)) {
        // Plain Enter is a newline inside code; a modifier leaves the block.
        e.preventDefault();
        store.pushHistory(true);
        const next = createBlock('paragraph');
        note.blocks.splice(note.blocks.indexOf(block) + 1, 0, next);
        store.scheduleAutoSave('문단 추가');
        this.renderBlocks();
        this.focusBlock(next.id, 0);
      } else if (e.key === 'Backspace' && !ta.value) {
        e.preventDefault();
        this.handleBlockBackspaceAtStart(block, index, e);
      }
    });

    box.append(head, ta);
    return box;
  }

  tryMarkdownShortcut(block, textarea) {
    if (block.type !== 'paragraph') return false;
    const val = textarea.value;

    const fence = /^```([A-Za-z0-9+#._-]{0,20})[ \n]$/.exec(val);
    if (fence) {
      this.convertToCode(block, fence[1]);
      return true;
    }
    const rules = [
      { prefix: '### ', type: 'h3' },
      { prefix: '## ', type: 'h2' },
      { prefix: '# ', type: 'h1' },
      { prefix: '[] ', type: 'todo' },
      { prefix: '[ ] ', type: 'todo' },
      { prefix: '- ', type: 'bullet' },
      { prefix: '* ', type: 'bullet' },
      { prefix: '>> ', type: 'toggle' },
      { prefix: '> ', type: 'quote' },
      { prefix: '! ', type: 'callout' },
    ];

    // Numbered list shortcut: `1. ` (or any digits + `. `)
    const numMatch = val.match(/^(\d+\.\s)/);
    if (numMatch) {
      store.pushHistory(true);
      block.type = 'numbered';
      block.text = val.slice(numMatch[1].length);
      this.closeSlashMenu();
      store.scheduleAutoSave('번호 목록 변환');
      this.renderBlocks();
      this.focusBlock(block.id, 0);
      return true;
    }

    for (const rule of rules) {
      if (val.startsWith(rule.prefix)) {
        store.pushHistory(true);
        block.type = rule.type;
        block.text = val.slice(rule.prefix.length);
        if (rule.type === 'todo') block.checked = false;
        if (rule.type === 'callout') block.emoji = '💡';
        if (rule.type === 'toggle') {
          block.detail = '';
          block.open = true;
        }
        this.closeSlashMenu();
        store.scheduleAutoSave('블록 변환');
        this.renderBlocks();
        this.focusBlock(block.id, 0);
        return true;
      }
    }

    if (val === '---' || val === '--- ') {
      const note = store.getActiveNote();
      if (!note) return false;
      const idx = note.blocks.findIndex((b) => b.id === block.id);
      if (idx === -1) return false;
      store.pushHistory(true);
      block.type = 'divider';
      block.text = '';
      const nextPara = createBlock('paragraph');
      note.blocks.splice(idx + 1, 0, nextPara);
      this.closeSlashMenu();
      store.scheduleAutoSave('구분선 추가');
      this.renderBlocks();
      this.focusBlock(nextPara.id, 0);
      return true;
    }

    return false;
  }

  handleBlockEnter(block, textarea) {
    const note = store.getActiveNote();
    if (!note) return;
    const idx = note.blocks.findIndex((b) => b.id === block.id);
    if (idx === -1) return;

    const pos = textarea.selectionStart;
    const before = block.text.slice(0, pos);
    const after = block.text.slice(textarea.selectionEnd);

    // Empty todo/bullet/numbered/quote -> convert back to paragraph on Enter (like Notion)
    if (
      (block.type === 'todo' ||
        block.type === 'bullet' ||
        block.type === 'numbered' ||
        block.type === 'quote') &&
      block.text.trim() === ''
    ) {
      store.pushHistory(true);
      block.type = 'paragraph';
      delete block.checked;
      store.scheduleAutoSave('문단 전환');
      this.renderBlocks();
      this.focusBlock(block.id, 0);
      return;
    }

    store.pushHistory(true);
    block.text = before;

    // Continue todo, bullet, or numbered automatically; headings/quote/callout/toggle drop to paragraph
    const nextType =
      block.type === 'todo' || block.type === 'bullet' || block.type === 'numbered'
        ? block.type
        : 'paragraph';
    const nextBlock = createBlock(nextType, { text: after });
    note.blocks.splice(idx + 1, 0, nextBlock);

    store.scheduleAutoSave('줄바꿈');
    this.renderBlocks();
    this.focusBlock(nextBlock.id, 0);
    this.renderFooterStats();
  }

  handleBlockBackspaceAtStart(block, index, e) {
    const note = store.getActiveNote();
    if (!note) return;

    // First downgrade styled block to paragraph
    if (block.type !== 'paragraph') {
      e.preventDefault();
      store.pushHistory(true);
      if (block.type === 'toggle' && block.detail) {
        block.text = block.text ? `${block.text}\n${block.detail}` : block.detail;
      }
      block.type = 'paragraph';
      delete block.checked;
      delete block.emoji;
      delete block.detail;
      delete block.open;
      delete block.lang;
      store.scheduleAutoSave('문단 전환');
      this.renderBlocks();
      this.focusBlock(block.id, 0);
      this.renderFooterStats();
      return;
    }

    if (index === 0) return;
    const prev = note.blocks[index - 1];
    e.preventDefault();
    store.pushHistory(true);

    if (prev.type === 'divider' || prev.type === 'image') {
      if (block.text === '') {
        note.blocks.splice(index, 1);
        store.scheduleAutoSave('빈 블록 삭제');
        this.renderBlocks();
        const prevText = this.findAdjacentTextBlock(index, -1);
        if (prevText) this.focusBlock(prevText.id, (prevText.text || '').length);
      } else {
        note.blocks.splice(index - 1, 1);
        store.scheduleAutoSave('이전 블록 삭제');
        this.renderBlocks();
        this.focusBlock(block.id, 0);
      }
      return;
    }

    // Merge into previous text block
    let caretPos = (prev.text || '').length;
    // Text merged into a code block starts on its own line.
    const joiner = prev.type === 'code' && prev.text && block.text ? '\n' : '';
    caretPos += joiner.length;
    prev.text = (prev.text || '') + joiner + (block.text || '');
    note.blocks.splice(index, 1);
    store.scheduleAutoSave('블록 병합');
    this.renderBlocks();
    this.focusBlock(prev.id, caretPos);
    this.renderFooterStats();
  }

  findAdjacentTextBlock(startIndex, dir) {
    const note = store.getActiveNote();
    if (!note) return null;
    for (let i = startIndex + dir; i >= 0 && i < note.blocks.length; i += dir) {
      const b = note.blocks[i];
      if (b.type !== 'divider' && b.type !== 'image') return b;
    }
    return null;
  }

  /* ==================== TOOLBAR & PROGRAMMATIC BLOCK OPS ==================== */

  getFocusedBlock() {
    const note = store.getActiveNote();
    if (!note) return null;
    return note.blocks.find((b) => b.id === this.focusedBlockId) || null;
  }

  setFocusedBlock(blockId) {
    if (this.focusedBlockId === blockId) return;
    this.focusedBlockId = blockId;
    this.el.blocksList.querySelectorAll('.block-row.is-focused').forEach((el) => {
      el.classList.remove('is-focused');
    });
    const activeRow = this.el.blocksList.querySelector(
      `[data-block-id="${escapeCssAttrValue(blockId)}"]`
    );
    if (activeRow) activeRow.classList.add('is-focused');
    this.callbacks.onFocusChange?.(this.getFocusedBlock());
  }

  focusBlock(blockId, caretPos = null) {
    this.setFocusedBlock(blockId);
    const textarea = this.el.blocksList.querySelector(
      `textarea[data-block-id="${escapeCssAttrValue(blockId)}"]`
    );
    if (!textarea) return;
    if (textarea.parentElement.classList.contains('is-rendered')) {
      textarea.parentElement.classList.remove('is-rendered');
      this.autoResizeTextarea(textarea);
    }
    textarea.focus({ preventScroll: true });
    if (typeof caretPos === 'number') {
      const clamped = Math.max(0, Math.min(caretPos, textarea.value.length));
      textarea.setSelectionRange(clamped, clamped);
    }
    const scroller = this.el.scrollContainer;
    if (scroller) {
      const cRect = scroller.getBoundingClientRect();
      const tRect = textarea.getBoundingClientRect();
      const margin = 16;
      if (tRect.top < cRect.top + margin) {
        scroller.scrollTop += tRect.top - (cRect.top + margin);
      } else if (tRect.bottom > cRect.bottom - margin) {
        scroller.scrollTop += tRect.bottom - (cRect.bottom - margin);
      }
    }
  }

  /**
   * Called by bottom toolbar buttons (todo, h2/h3, bullet, quote, callout, divider).
   * If current block is an empty paragraph, converts it in-place; otherwise toggles or inserts right below.
   */
  applyOrInsertBlock(type) {
    const note = store.getActiveNote();
    if (!canEditNote(note)) return;

    store.pushHistory(true);
    const curIndex = note.blocks.findIndex((b) => b.id === this.focusedBlockId);
    const cur = curIndex >= 0 ? note.blocks[curIndex] : null;

    if (type === 'divider') {
      const div = createBlock('divider');
      const nextPara = createBlock('paragraph');
      const insertAt = curIndex >= 0 ? curIndex + 1 : note.blocks.length;
      note.blocks.splice(insertAt, 0, div, nextPara);
      store.scheduleAutoSave('구분선 추가');
      this.renderBlocks();
      this.focusBlock(nextPara.id, 0);
      return;
    }

    // Heading smart toggle: paragraph -> h2 -> h3 -> paragraph
    if (type === 'heading') {
      if (cur && !['image', 'divider', 'code'].includes(cur.type)) {
        cur.type = cur.type === 'h2' ? 'h3' : cur.type === 'h3' ? 'paragraph' : 'h2';
        delete cur.checked;
        delete cur.emoji;
        store.scheduleAutoSave('소제목 전환');
        this.renderBlocks();
        this.focusBlock(cur.id, (cur.text || '').length);
        return;
      }
      type = 'h2';
    }

    // If current block is a text block and either empty or toggling same type
    if (cur && cur.type !== 'image' && cur.type !== 'divider') {
      if (cur.type === type) {
        cur.type = 'paragraph';
        delete cur.checked;
        delete cur.emoji;
        delete cur.detail;
        delete cur.open;
        delete cur.lang;
        store.scheduleAutoSave('문단 전환');
        this.renderBlocks();
        this.focusBlock(cur.id, (cur.text || '').length);
        return;
      }
      if ((cur.text || '').trim() === '') {
        cur.type = type;
        if (type === 'todo') cur.checked = false;
        if (type === 'callout') cur.emoji = '💡';
        if (type === 'code') cur.lang = '';
        if (type === 'toggle') {
          cur.detail = '';
          cur.open = true;
        }
        store.scheduleAutoSave('블록 전환');
        this.renderBlocks();
        this.focusBlock(cur.id, 0);
        return;
      }
    }

    // Otherwise insert new block right after current block (or at end)
    const newBlock = createBlock(type);
    const insertAt = curIndex >= 0 ? curIndex + 1 : note.blocks.length;
    note.blocks.splice(insertAt, 0, newBlock);
    store.scheduleAutoSave('블록 추가');
    this.renderBlocks();
    this.focusBlock(newBlock.id, 0);
    this.renderFooterStats();
  }

  moveFocusedBlock(direction) {
    const note = store.getActiveNote();
    if (!canEditNote(note) || !this.focusedBlockId) return;
    const idx = note.blocks.findIndex((b) => b.id === this.focusedBlockId);
    const targetIdx = idx + direction;
    if (idx === -1 || targetIdx < 0 || targetIdx >= note.blocks.length) return;

    store.pushHistory(true);
    const [moved] = note.blocks.splice(idx, 1);
    note.blocks.splice(targetIdx, 0, moved);
    store.scheduleAutoSave('블록 순서 변경');
    this.renderBlocks();
    this.focusBlock(moved.id, (moved.text || '').length);
  }

  deleteBlock(blockId) {
    const note = store.getActiveNote();
    if (!canEditNote(note)) return;
    const idx = note.blocks.findIndex((b) => b.id === blockId);
    if (idx === -1) return;

    store.pushHistory(true);
    const [removed] = note.blocks.splice(idx, 1);
    if (note.blocks.length === 0) {
      note.blocks.push(createBlock('paragraph'));
    }

    store.scheduleAutoSave('블록 삭제');
    this.renderBlocks();
    this.renderFooterStats();

    if (removed?.type === 'image') {
      // Delay orphan cleanup slightly and protect any in-memory image references
      setTimeout(
        () =>
          cleanupOrphanImages({ extraReferencedIds: store.getAllInMemoryImageIds() }).catch(
            () => {}
          ),
        3000
      );
      this.callbacks.onToast?.('이미지를 삭제했습니다.');
    }
  }

  /* ==================== IMAGE COMPRESSION & INSERTION ==================== */

  async insertImageFiles(fileList) {
    const note = store.getActiveNote();
    if (!canEditNote(note)) return;
    const files = Array.from(fileList || []).filter(
      (f) => f && f.type.startsWith('image/') && f.type.toLowerCase() !== 'image/svg+xml'
    );
    if (files.length === 0) {
      this.callbacks.onToast?.('SVG를 제외한 이미지 파일만 첨부할 수 있습니다.');
      return;
    }

    this.callbacks.onToast?.(
      files.length > 1
        ? `이미지 ${files.length}장 WebP 압축 중…`
        : '이미지 1080px WebP 압축 중…'
    );

    store.pushHistory(true);
    let insertAt = note.blocks.findIndex((b) => b.id === this.focusedBlockId);
    if (insertAt === -1) {
      insertAt = note.blocks.length - 1;
    }

    let totalOrig = 0;
    let totalComp = 0;
    let addedCount = 0;
    let lastAddedId = null;
    const sessionImageIds = [];

    for (const file of files) {
      try {
        const result = await compressImageToWebP(file, { maxWidth: 1080, quality: 0.82 });
        const imageId = uid('img');

        const imageRecord = {
          id: imageId,
          noteId: note.id,
          mimeType: result.mimeType,
          originalSize: result.originalSize,
          compressedSize: result.compressedSize,
          width: result.width,
          height: result.height,
          fileName: file.name || '',
          createdAt: Date.now(),
          blob: result.blob,
        };

        try {
          await saveImageRecord(imageRecord);
        } catch (saveErr) {
          if (isQuotaExceededError(saveErr)) {
            await cleanupOrphanImages({
              extraReferencedIds: [
                ...store.getAllInMemoryImageIds(),
                ...sessionImageIds,
                imageRecord.id,
              ],
            }).catch(() => {});
            await saveImageRecord(imageRecord);
          } else {
            throw saveErr;
          }
        }
        sessionImageIds.push(imageRecord.id);

        const imgBlock = createBlock('image', {
          imageId,
          caption: '',
          meta: {
            formatLabel: result.formatLabel,
            originalSize: result.originalSize,
            compressedSize: result.compressedSize,
            savingsPercent: result.savingsPercent,
            width: result.width,
            height: result.height,
          },
        });

        insertAt += 1;
        note.blocks.splice(insertAt, 0, imgBlock);
        lastAddedId = imgBlock.id;
        totalOrig += result.originalSize;
        totalComp += result.compressedSize;
        addedCount++;
      } catch (err) {
        console.error('Image insert failed:', err);
        if (isQuotaExceededError(err)) {
          this.callbacks.onToast?.(
            '저장 공간이 부족해 이미지를 저장할 수 없습니다. 휴지통을 비우거나 JSON 백업 후 정리해 주세요.'
          );
        } else {
          this.callbacks.onToast?.('일부 이미지 압축에 실패했습니다.');
        }
      }
    }

    if (addedCount > 0) {
      // Ensure there is a trailing paragraph below if image was added at the very end
      if (insertAt === note.blocks.length - 1) {
        note.blocks.push(createBlock('paragraph'));
      }
      await store.flushSave('이미지 첨부 즉시 저장');
      this.renderBlocks();
      this.renderFooterStats();

      const savedPct =
        totalOrig > 0 ? Math.max(0, Math.round(((totalOrig - totalComp) / totalOrig) * 100)) : 0;
      this.callbacks.onToast?.(
        `사진 ${addedCount}장 저장 완료 · ${formatBytes(totalOrig)} → ${formatBytes(totalComp)}${savedPct > 0 ? ` (-${savedPct}%)` : ''}`
      );

      if (lastAddedId) {
        const card = this.el.blocksList.querySelector(
          `[data-block-id="${escapeCssAttrValue(lastAddedId)}"]`
        );
        card?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    }
  }

  /* ==================== SLASH MENU ==================== */

  openSlashMenu(blockId, anchorEl, query = '') {
    const q = query.toLowerCase();
    const filtered = SLASH_ITEMS.filter(
      (item) =>
        !q ||
        item.label.toLowerCase().includes(q) ||
        item.keywords.toLowerCase().includes(q) ||
        item.type.includes(q)
    );

    if (filtered.length === 0) {
      this.closeSlashMenu();
      return;
    }

    this.slashState = {
      open: true,
      blockId,
      query,
      selectedIndex: 0,
      items: filtered,
    };

    this.renderSlashMenu();

    const menu = this.el.slashMenu;
    menu.hidden = false;

    const rect = anchorEl.getBoundingClientRect();
    const vv = window.visualViewport;
    const viewportH = vv ? vv.height : window.innerHeight;
    const viewportW = vv ? vv.width : window.innerWidth;
    const menuHeight = Math.min(310, filtered.length * 48 + 16);
    const spaceBelow = viewportH - rect.bottom - 72;
    const top =
      spaceBelow >= menuHeight
        ? rect.bottom + 6
        : Math.max(56, rect.top - menuHeight - 6);
    const left = Math.min(Math.max(12, rect.left), viewportW - 272);

    menu.style.top = `${top}px`;
    menu.style.left = `${left}px`;
  }

  renderSlashMenu() {
    const menu = this.el.slashMenu;
    menu.replaceChildren();
    const header = document.createElement('div');
    header.className = 'slash-menu-header';
    header.textContent = '블록 삽입';
    menu.appendChild(header);

    this.slashState.items.forEach((item, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `slash-item ${idx === this.slashState.selectedIndex ? 'is-selected' : ''}`;

      const iconEl = document.createElement('span');
      iconEl.className = 'slash-item-icon';
      iconEl.textContent = item.icon;

      const bodyEl = document.createElement('span');
      bodyEl.className = 'slash-item-body';

      const labelEl = document.createElement('span');
      labelEl.className = 'slash-item-label';
      labelEl.textContent = item.label;

      const descEl = document.createElement('span');
      descEl.className = 'slash-item-desc';
      descEl.textContent = item.desc;

      bodyEl.append(labelEl, descEl);
      btn.append(iconEl, bodyEl);
      btn.addEventListener('mousedown', (e) => {
        e.preventDefault(); // preserve focus smoothly
        this.slashState.selectedIndex = idx;
        this.confirmSlashSelection();
      });
      menu.appendChild(btn);
    });
  }

  moveSlashSelection(delta) {
    const len = this.slashState.items.length;
    if (!len) return;
    this.slashState.selectedIndex = (this.slashState.selectedIndex + delta + len) % len;
    this.renderSlashMenu();
  }

  confirmSlashSelection() {
    const item = this.slashState.items[this.slashState.selectedIndex];
    const blockId = this.slashState.blockId;
    this.closeSlashMenu();
    if (!item || !blockId) return;

    const note = store.getActiveNote();
    if (!note) return;
    const idx = note.blocks.findIndex((b) => b.id === blockId);
    if (idx === -1) return;

    store.pushHistory(true);
    const block = note.blocks[idx];

    if (item.type === 'image') {
      block.text = '';
      this.renderBlocks();
      this.focusedBlockId = block.id;
      this.callbacks.onRequestAlbumImage?.();
      return;
    }

    if (item.type === 'divider') {
      block.type = 'divider';
      block.text = '';
      const nextPara = createBlock('paragraph');
      note.blocks.splice(idx + 1, 0, nextPara);
      store.scheduleAutoSave('구분선 삽입');
      this.renderBlocks();
      this.focusBlock(nextPara.id, 0);
      return;
    }

    block.type = item.type;
    block.text = '';
    if (item.type === 'todo') block.checked = false;
    if (item.type === 'callout') block.emoji = '💡';
    if (item.type === 'code') block.lang = '';
    if (item.type === 'toggle') {
      block.detail = '';
      block.open = true;
    }
    store.scheduleAutoSave('블록 변경');
    this.renderBlocks();
    this.focusBlock(block.id, 0);
  }

  closeSlashMenu() {
    if (!this.slashState.open) return;
    this.slashState.open = false;
    this.el.slashMenu.hidden = true;
  }

  /* ==================== ICON & COVER PICKER ==================== */

  toggleIconPopover() {
    const note = store.getActiveNote();
    if (!canEditNote(note)) return;
    const pop = this.el.iconPopover;
    if (!pop.hidden) {
      pop.hidden = true;
      return;
    }
    pop.replaceChildren();
    for (const emoji of PAGE_ICONS) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `icon-pick-btn ${note.icon === emoji ? 'is-active' : ''}`;
      btn.textContent = emoji;
      btn.addEventListener('click', () => {
        store.updateActiveMeta({ icon: emoji });
        pop.hidden = true;
      });
      pop.appendChild(btn);
    }
    pop.hidden = false;
  }

  cycleCover() {
    const note = store.getActiveNote();
    if (!canEditNote(note)) return;
    const curIdx = COVER_PRESETS.findIndex((c) => c.id === (note.cover || ''));
    const next = COVER_PRESETS[(curIdx + 1) % COVER_PRESETS.length];
    store.updateActiveMeta({ cover: next.id });
    this.callbacks.onToast?.(
      next.id ? `커버 스타일: ${next.label}` : '커버를 숨겼습니다.'
    );
  }

  /* ==================== LIGHTBOX ==================== */

  closeLightbox() {
    this.gallery.close();
  }

  isLightboxOpen() {
    return this.gallery.isOpen();
  }

  hasOpenPopover() {
    return this.slashState.open || !this.el.iconPopover.hidden;
  }

  closePopovers() {
    this.closeSlashMenu();
    this.el.iconPopover.hidden = true;
  }

  autoResizeTextarea(ta) {
    if (!ta) return;
    ta.style.height = 'auto';
    ta.style.height = `${ta.scrollHeight}px`;
  }
}
