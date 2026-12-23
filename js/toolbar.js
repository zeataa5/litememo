/**
 * Keyboard-aware sticky bottom toolbar for LiteMemo.
 * Tracks `window.visualViewport` on mobile browsers so the toolbar stays
 * anchored right above the virtual keyboard.
 */

import { store } from './store.js';
import { pickNativePhotos, bindNativeKeyboardSync, hideNativeKeyboard } from './nativeBridge.js';

export class KeyboardToolbar {
  constructor(elements, handlers = {}) {
    this.el = elements;
    this.handlers = handlers;
    this._syncViewportFn = null;
    this._resetNativeKbStateFn = null;
    this._settleTimers = [];
    this.bindViewportTracking();
    this.bindButtons();
  }

  _clearSettleTimers() {
    while (this._settleTimers.length > 0) {
      clearTimeout(this._settleTimers.pop());
    }
  }

  _scheduleSettleSync(delayMs) {
    const id = setTimeout(() => {
      this._settleTimers = this._settleTimers.filter((t) => t !== id);
      this._syncViewportFn?.();
    }, delayMs);
    this._settleTimers.push(id);
  }

  _isEditableFocused() {
    const active = document.activeElement;
    if (!active || active === document.body || active === document.documentElement) {
      return false;
    }
    if (active.isContentEditable) return true;
    const tag = active.tagName;
    if (tag === 'TEXTAREA') return !active.readOnly && !active.disabled;
    if (tag === 'INPUT') {
      if (active.readOnly || active.disabled) return false;
      const nonTextTypes = new Set(['button', 'submit', 'reset', 'checkbox', 'radio', 'file', 'hidden', 'range', 'color']);
      return !nonTextTypes.has((active.type || 'text').toLowerCase());
    }
    return false;
  }

  bindViewportTracking() {
    const root = document.documentElement;
    let lastWidth = window.innerWidth;
    let baselineHeight = Math.round(window.visualViewport?.height || window.innerHeight);
    let nativeKbOpen = false;
    let nativeKbHeight = 0;
    let nativeFallbackInset = 0;
    let fallbackCheckTimer = null;

    const resetScroll = () => {
      if (window.scrollY !== 0 || window.scrollX !== 0) {
        window.scrollTo(0, 0);
      }
      if (document.documentElement.scrollTop !== 0) {
        document.documentElement.scrollTop = 0;
      }
      if (document.body.scrollTop !== 0) {
        document.body.scrollTop = 0;
      }
    };

    const syncViewport = () => {
      resetScroll();

      const vv = window.visualViewport;
      const winW = window.innerWidth;
      const winH = window.innerHeight;

      if (Math.abs(winW - lastWidth) > 2) {
        lastWidth = winW;
        baselineHeight = Math.round(vv ? vv.height : winH);
        nativeFallbackInset = 0;
      }

      if (vv && Math.abs((vv.scale || 1) - 1) > 0.05) {
        return;
      }

      const vvH = vv ? vv.height : winH;
      const vvTop = vv ? Math.max(0, vv.offsetTop) : 0;
      const shrunkFromWindow = Math.max(0, winH - vvH);
      const shrunkFromBaseline = Math.max(0, baselineHeight - vvH);

      if (
        vvH > baselineHeight ||
        (!nativeKbOpen && !this._isEditableFocused() && shrunkFromWindow < 20)
      ) {
        baselineHeight = Math.round(vvH);
      }

      // Guard against double-offset when the WebView/OS already resized
      if (nativeKbOpen && (shrunkFromWindow >= 80 || shrunkFromBaseline >= 80)) {
        nativeFallbackInset = 0;
      }

      if (nativeFallbackInset > 0) {
        root.style.setProperty(
          '--app-height',
          `${Math.max(200, Math.round(vvH - nativeFallbackInset))}px`
        );
        root.style.setProperty('--vv-top', `${Math.round(vvTop)}px`);
      } else if (vv && (shrunkFromWindow > 1 || vvTop > 1)) {
        root.style.setProperty('--app-height', `${Math.round(vvH)}px`);
        root.style.setProperty('--vv-top', `${Math.round(vvTop)}px`);
      } else {
        root.style.setProperty('--app-height', '100%');
        root.style.setProperty('--vv-top', '0px');
      }

      const kbOpen = nativeKbOpen || shrunkFromWindow > 90 || shrunkFromBaseline > 100;
      document.body.classList.toggle('keyboard-open', kbOpen);
    };

    this._syncViewportFn = syncViewport;
    this._resetNativeKbStateFn = () => {
      nativeKbOpen = false;
      nativeKbHeight = 0;
      nativeFallbackInset = 0;
      if (fallbackCheckTimer) {
        clearTimeout(fallbackCheckTimer);
        fallbackCheckTimer = null;
      }
    };

    bindNativeKeyboardSync({
      onShow: (h) => {
        nativeKbOpen = true;
        nativeKbHeight = Math.max(0, Math.round(h));
        if (fallbackCheckTimer) clearTimeout(fallbackCheckTimer);
        syncViewport();

        fallbackCheckTimer = setTimeout(() => {
          fallbackCheckTimer = null;
          if (!nativeKbOpen) return;
          const curVvH = window.visualViewport ? window.visualViewport.height : window.innerHeight;
          const curShrunkWin = Math.max(0, window.innerHeight - curVvH);
          const curShrunkBase = Math.max(0, baselineHeight - curVvH);
          if (Math.max(curShrunkWin, curShrunkBase) < 80 && nativeKbHeight > 80) {
            nativeFallbackInset = nativeKbHeight;
            syncViewport();
          }
        }, 140);
      },
      onHide: () => {
        this._resetNativeKbStateFn();
        syncViewport();
        this._scheduleSettleSync(80);
        this._scheduleSettleSync(260);
      },
    });

    if (window.visualViewport) {
      window.visualViewport.addEventListener('resize', syncViewport);
      window.visualViewport.addEventListener('scroll', syncViewport);
    }
    window.addEventListener('resize', syncViewport);
    window.addEventListener('orientationchange', () => {
      this._scheduleSettleSync(120);
      this._scheduleSettleSync(320);
      syncViewport();
    });
    window.addEventListener('focus', syncViewport);
    window.addEventListener('scroll', () => {
      resetScroll();
      syncViewport();
    });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        this.syncViewportAfterResume();
      }
    });
    document.addEventListener('focusout', () => {
      requestAnimationFrame(() => {
        if (!this._isEditableFocused()) {
          this._scheduleSettleSync(120);
          this._scheduleSettleSync(320);
        }
      });
    });

    syncViewport();
  }

  syncViewportAfterResume() {
    if (!this._isEditableFocused()) {
      this._resetNativeKbStateFn?.();
    }
    window.scrollTo(0, 0);
    this._syncViewportFn?.();
    this._scheduleSettleSync(160);
  }

  bindButtons() {
    // Keep editor keyboard focus when tapping toolbar buttons
    this.el.toolbar.addEventListener('mousedown', (e) => {
      const btn = e.target.closest('button');
      if (!btn) return;
      if (btn.dataset.action === 'dismiss-kb') return;
      e.preventDefault();
    });

    this.el.toolbar.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-action]');
      if (!btn) return;
      const action = btn.dataset.action;

      switch (action) {
        case 'album':
          this.handlePhotoAction('album');
          break;
        case 'camera':
          this.handlePhotoAction('camera');
          break;
        case 'todo':
        case 'heading':
        case 'bullet':
        case 'numbered':
        case 'toggle':
        case 'quote':
        case 'callout':
        case 'divider':
          this.handlers.onInsertBlock?.(action);
          break;
        case 'code':
          this.handlers.onInsertBlock?.('code');
          break;
        case 'fmt-bold':
          this.handlers.onFormat?.('**');
          break;
        case 'fmt-italic':
          this.handlers.onFormat?.('*');
          break;
        case 'fmt-highlight':
          this.handlers.onFormat?.('==');
          break;
        case 'fmt-code':
          this.handlers.onFormat?.('`');
          break;
        case 'move-up':
          this.handlers.onMoveBlock?.(-1);
          break;
        case 'move-down':
          this.handlers.onMoveBlock?.(1);
          break;
        case 'undo':
          this.handlers.onUndo?.();
          break;
        case 'redo':
          this.handlers.onRedo?.();
          break;
        case 'dismiss-kb':
          if (document.activeElement && typeof document.activeElement.blur === 'function') {
            document.activeElement.blur();
          }
          hideNativeKeyboard();
          break;
      }
    });

    this.el.albumInput.addEventListener('change', (e) => {
      if (e.target.files && e.target.files.length > 0) {
        this.handlers.onImageFiles?.(e.target.files);
      }
    });

    this.el.cameraInput.addEventListener('change', (e) => {
      if (e.target.files && e.target.files.length > 0) {
        this.handlers.onImageFiles?.(e.target.files);
      }
    });
  }

  async handlePhotoAction(source) {
    try {
      const nativeFiles = await pickNativePhotos(source);
      if (nativeFiles !== null) {
        if (nativeFiles.length > 0) {
          this.handlers.onImageFiles?.(nativeFiles);
        }
        return;
      }
    } catch (err) {
      console.error('Native photo picker failed, falling back to file input:', err);
    }

    const input = source === 'camera' ? this.el.cameraInput : this.el.albumInput;
    input.value = '';
    input.click();
  }

  triggerAlbumPicker() {
    this.handlePhotoAction('album');
  }

  updateActiveState(focusedBlock) {
    const activeType = focusedBlock?.type || '';
    const buttons = this.el.toolbar.querySelectorAll('button[data-action]');
    buttons.forEach((btn) => {
      const action = btn.dataset.action;
      let isActive = false;
      if (action === 'heading') {
        isActive = activeType === 'h1' || activeType === 'h2' || activeType === 'h3';
      } else if (['todo', 'bullet', 'numbered', 'toggle', 'quote', 'callout', 'code'].includes(action)) {
        isActive = activeType === action;
      }
      btn.classList.toggle('is-active', isActive);

      if (action === 'undo') {
        btn.disabled = !store.canUndo();
      } else if (action === 'redo') {
        btn.disabled = !store.canRedo();
      }
    });
  }
}
