/**
 * Find-in-note bar.
 *
 * Note text lives in <textarea>/<input> values, which highlights cannot reach, so matches are
 * painted on read-only mirror overlays through the CSS Custom Highlight API. Field values and
 * note data are never modified. Without highlight support only the block classes and
 * scrolling are used.
 */

import { findMatchRanges } from './textHighlight.js';

const FIELD_SELECTOR =
  'textarea.block-input, textarea.toggle-detail-input, input.image-caption-input';
const MIRROR_STYLES = [
  'boxSizing', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft',
  'borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth',
  'fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'lineHeight', 'letterSpacing',
  'wordSpacing', 'textIndent', 'textTransform', 'textAlign', 'whiteSpace', 'wordBreak',
  'overflowWrap', 'tabSize',
];

export class FindInNote {
  constructor(elements) {
    this.el = elements;
    this.matches = [];
    this.index = 0;
    this.revealed = new Set();
    this._frame = 0;
    this.supportsHighlight = typeof Highlight === 'function' && Boolean(globalThis.CSS?.highlights);

    const { input, prevBtn, nextBtn, closeBtn, bar, editorBody, blocksList } = this.el;
    input.addEventListener('input', () => this.refresh({ reset: true }));
    input.addEventListener('keydown', (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Enter') {
        e.preventDefault();
        this.step(e.shiftKey ? -1 : 1);
      }
    });
    bar.addEventListener('mousedown', (e) => {
      if (e.target.closest('button')) e.preventDefault();
    });
    prevBtn.addEventListener('click', () => this.step(-1));
    nextBtn.addEventListener('click', () => this.step(1));
    closeBtn.addEventListener('click', () => this.close());

    editorBody.addEventListener('input', () => this.scheduleRefresh());
    editorBody.addEventListener('click', () => this.scheduleRefresh());
    window.addEventListener('resize', () => this.scheduleRefresh());
    new MutationObserver(() => this.scheduleRefresh()).observe(blocksList, { childList: true });
  }

  isOpen() {
    return !this.el.bar.hidden;
  }

  open() {
    this.el.bar.hidden = false;
    // Formatted blocks show raw text while finding, so match offsets line up.
    this.el.editorBody.classList.add('is-finding');
    this.el.input.focus();
    this.el.input.select();
    this.refresh({ reset: true });
  }

  close() {
    if (!this.isOpen()) return;
    this.el.bar.hidden = true;
    this.el.editorBody.classList.remove('is-finding');
    this.clearPaint();
    for (const wrap of this.revealed) wrap.hidden = !wrap.closest('.is-toggle-open');
    this.revealed.clear();
    this.matches = [];
    this.el.input.blur();
  }

  scheduleRefresh() {
    if (!this.isOpen() || this._frame) return;
    this._frame = requestAnimationFrame(() => {
      this._frame = 0;
      if (this.isOpen()) this.refresh();
    });
  }

  clearPaint() {
    if (this.supportsHighlight) {
      CSS.highlights.delete('find-results');
      CSS.highlights.delete('find-active');
    }
    const root = this.el.editorBody;
    root.querySelectorAll('.find-mirror').forEach((node) => node.remove());
    for (const cls of ['find-match', 'find-match-active', 'find-host']) {
      root.querySelectorAll(`.${cls}`).forEach((node) => node.classList.remove(cls));
    }
  }

  createMirror(field) {
    const host = field.parentElement;
    host.classList.add('find-host');
    const style = getComputedStyle(field);
    const mirror = document.createElement('div');
    mirror.className = 'find-mirror';
    mirror.setAttribute('aria-hidden', 'true');
    for (const prop of MIRROR_STYLES) mirror.style[prop] = style[prop];
    if (field.tagName === 'INPUT') mirror.style.whiteSpace = 'pre';
    mirror.style.left = `${field.offsetLeft}px`;
    mirror.style.top = `${field.offsetTop}px`;
    mirror.style.width = `${field.offsetWidth}px`;
    mirror.style.height = `${field.offsetHeight}px`;
    mirror.textContent = field.value;
    host.appendChild(mirror);
    return mirror.firstChild;
  }

  refresh({ reset = false } = {}) {
    this.clearPaint();
    for (const field of this.el.blocksList.querySelectorAll('.is-rendered textarea')) {
      field.style.height = 'auto';
      field.style.height = `${field.scrollHeight}px`;
    }
    const query = this.el.input.value;
    const fields = [this.el.titleInput, ...this.el.blocksList.querySelectorAll(FIELD_SELECTOR)];
    this.matches = [];
    const found = [];
    for (const field of fields) {
      const ranges = findMatchRanges(field.value, query);
      if (ranges.length) found.push({ field, ranges });
    }

    // Matches inside collapsed toggles are revealed for viewing only (not saved).
    for (const { field } of found) {
      const wrap = field.closest('.toggle-detail-wrap');
      if (wrap?.hidden) {
        wrap.hidden = false;
        this.revealed.add(wrap);
        field.style.height = 'auto';
        field.style.height = `${field.scrollHeight}px`;
      }
    }

    const painted = [];
    for (const { field, ranges } of found) {
      const container = field.closest('.block-row') || field;
      container.classList.add('find-match');
      const textNode = this.supportsHighlight ? this.createMirror(field) : null;
      for (const [start, end] of ranges) {
        let range = null;
        if (textNode) {
          range = document.createRange();
          range.setStart(textNode, start);
          range.setEnd(textNode, end);
          painted.push(range);
        }
        this.matches.push({ field, container, start, end, range });
      }
    }
    if (painted.length) {
      const highlight = new Highlight();
      for (const range of painted) highlight.add(range);
      CSS.highlights.set('find-results', highlight);
    }

    this.index = reset ? 0 : Math.min(this.index, Math.max(0, this.matches.length - 1));
    this.activate(reset);
  }

  step(delta) {
    const total = this.matches.length;
    if (!total) return;
    this.index = (this.index + delta + total) % total;
    this.activate(true);
  }

  activate(scroll) {
    const total = this.matches.length;
    this.el.count.textContent = `${total ? this.index + 1 : 0} / ${total}`;
    this.el.editorBody
      .querySelectorAll('.find-match-active')
      .forEach((node) => node.classList.remove('find-match-active'));
    const match = this.matches[this.index];
    if (!match) return;
    match.container.classList.add('find-match-active');
    if (match.range) {
      const highlight = new Highlight(match.range);
      highlight.priority = 1;
      CSS.highlights.set('find-active', highlight);
    }
    if (!scroll) return;
    if (!match.range) {
      match.field.scrollIntoView({ block: 'center' });
      return;
    }
    const scroller = this.el.scroller;
    const rect = match.range.getBoundingClientRect();
    const view = scroller.getBoundingClientRect();
    scroller.scrollTop += rect.top - view.top - view.height / 2;
  }
}
