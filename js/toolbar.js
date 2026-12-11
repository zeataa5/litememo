/**
 * Keyboard-aware sticky bottom toolbar for LiteMemo.
 * Tracks `window.visualViewport` on mobile browsers so the toolbar stays
 * anchored right above the virtual keyboard.
 */

import { store } from './store.js';

export class KeyboardToolbar {
  constructor(elements, handlers = {}) {
    this.el = elements;
    this.handlers = handlers;
    this.bindViewportTracking();
    this.bindButtons();
  }

  bindViewportTracking() {
    const root = document.documentElement;

    const updateKeyboardOffset = () => {
      const vv = window.visualViewport;
      if (!vv) {
        root.style.setProperty('--kb-offset', '0px');
        return;
      }
      const offset = Math.max(0, Math.round(window.innerHeight - (vv.height + vv.offsetTop)));
      root.style.setProperty('--kb-offset', `${offset}px`);
      document.body.classList.toggle('keyboard-open', offset > 90);
    };

    if (window.visualViewport) {
      window.visualViewport.addEventListener('resize', updateKeyboardOffset);
      window.visualViewport.addEventListener('scroll', updateKeyboardOffset);
    }
    window.addEventListener('resize', updateKeyboardOffset);
    updateKeyboardOffset();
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
          this.el.albumInput.value = '';
          this.el.albumInput.click();
          break;
        case 'camera':
          this.el.cameraInput.value = '';
          this.el.cameraInput.click();
          break;
        case 'todo':
        case 'heading':
        case 'bullet':
        case 'quote':
        case 'callout':
        case 'divider':
          this.handlers.onInsertBlock?.(action);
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

  triggerAlbumPicker() {
    this.el.albumInput.value = '';
    this.el.albumInput.click();
  }

  updateActiveState(focusedBlock) {
    const activeType = focusedBlock?.type || '';
    const buttons = this.el.toolbar.querySelectorAll('button[data-action]');
    buttons.forEach((btn) => {
      const action = btn.dataset.action;
      let isActive = false;
      if (action === 'heading') {
        isActive = activeType === 'h1' || activeType === 'h2' || activeType === 'h3';
      } else if (['todo', 'bullet', 'quote', 'callout'].includes(action)) {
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
