/**
 * Image lightbox showing every photo of the open note, with prev/next buttons,
 * arrow keys and horizontal touch swipe (ignored while pinch-zoomed).
 */

import { getImageRecord, getImageUrl } from './db.js';
import { formatBytes } from './imageCompressor.js';
import { shareOrDownloadBlob } from './nativeBridge.js';
import { sanitizeFileName } from './security.js';

const SWIPE_MIN_PX = 50;

export class LightboxGallery {
  constructor(elements, { onToast } = {}) {
    this.el = elements;
    this.onToast = onToast;
    this.blocks = [];
    this.index = 0;
    this._token = 0;
    this._touch = null;

    const { lightbox, lightboxClose, lightboxSaveBtn, lightboxPrevBtn, lightboxNextBtn } = this.el;
    lightboxClose.addEventListener('click', () => this.close());
    lightboxSaveBtn?.addEventListener('click', () => this.save());
    lightboxPrevBtn.addEventListener('click', () => this.step(-1));
    lightboxNextBtn.addEventListener('click', () => this.step(1));
    lightbox.addEventListener('click', (e) => {
      if (e.target === lightbox) this.close();
    });
    document.addEventListener('keydown', (e) => {
      if (!this.isOpen() || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return;
      e.preventDefault();
      this.step(e.key === 'ArrowLeft' ? -1 : 1);
    });

    lightbox.addEventListener(
      'touchstart',
      (e) => {
        const t = e.touches[0];
        this._touch = e.touches.length === 1 ? { x: t.clientX, y: t.clientY } : null;
      },
      { passive: true }
    );
    lightbox.addEventListener(
      'touchend',
      (e) => {
        const start = this._touch;
        this._touch = null;
        if (!start || e.touches.length || (window.visualViewport?.scale || 1) > 1.01) return;
        const dx = e.changedTouches[0].clientX - start.x;
        const dy = e.changedTouches[0].clientY - start.y;
        if (Math.abs(dx) >= SWIPE_MIN_PX && Math.abs(dx) > Math.abs(dy) * 1.5) {
          this.step(dx < 0 ? 1 : -1);
        }
      },
      { passive: true }
    );
  }

  get current() {
    return this.blocks[this.index] || null;
  }

  isOpen() {
    return !this.el.lightbox.hidden;
  }

  open(note, block) {
    this.blocks = (note.blocks || []).filter((b) => b.type === 'image' && b.imageId);
    this.index = Math.max(0, this.blocks.findIndex((b) => b.id === block.id));
    this.el.lightbox.hidden = false;
    return this.show();
  }

  step(delta) {
    const total = this.blocks.length;
    if (total < 2) return;
    this.index = (this.index + delta + total) % total;
    this.show();
  }

  async show() {
    const block = this.current;
    if (!block) return;
    const token = ++this._token;
    const total = this.blocks.length;
    this.el.lightboxPrevBtn.hidden = total < 2;
    this.el.lightboxNextBtn.hidden = total < 2;
    this.el.lightboxCounter.textContent = `${this.index + 1} / ${total}`;

    const meta = block.meta || {};
    const info = [];
    if (block.caption) info.push(block.caption);
    if (meta.width && meta.height) info.push(`${meta.width}×${meta.height}`);
    if (meta.originalSize && meta.compressedSize) {
      info.push(
        `${meta.formatLabel || 'WebP'} ${formatBytes(meta.originalSize)} → ${formatBytes(meta.compressedSize)} (-${meta.savingsPercent || 0}%)`
      );
    }
    this.el.lightboxInfo.textContent = info.join(' · ') || '첨부 이미지';
    this.el.lightboxImg.removeAttribute('src');
    const url = await getImageUrl(block.imageId).catch(() => null);
    // A newer step or a close may have happened while loading.
    if (token === this._token && url) this.el.lightboxImg.src = url;
  }

  async save() {
    const block = this.current;
    if (!block?.imageId) return;
    try {
      const record = await getImageRecord(block.imageId);
      if (!record?.blob) {
        this.onToast?.('저장할 이미지를 찾지 못했습니다.');
        return;
      }
      const ext =
        record.mimeType === 'image/jpeg' ? 'jpg' : record.mimeType === 'image/png' ? 'png' : 'webp';
      const safeCap = (block.caption || '').trim().slice(0, 32);
      const fileName = sanitizeFileName(safeCap || block.imageId, {
        fallback: 'memo-lite-image',
        ext,
        maxLength: 64,
      });
      const outcome = await shareOrDownloadBlob({
        blob: record.blob,
        fileName,
        title: safeCap || '메모 라이트 이미지',
      });
      this.onToast?.(
        outcome === 'shared' ? '이미지 공유 창을 열었습니다.' : '압축 이미지를 저장했습니다.'
      );
    } catch (err) {
      console.error(err);
      this.onToast?.('이미지 저장 중 오류가 발생했습니다.');
    }
  }

  close() {
    if (!this.isOpen()) return;
    this._token++;
    this.el.lightbox.hidden = true;
    this.el.lightboxImg.removeAttribute('src');
    this.blocks = [];
  }
}
