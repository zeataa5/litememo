/**
 * Small text-input dialog and the tag manager modal. All user strings are set via
 * textContent / value only.
 */

import { store } from './store.js';
import { countTags, cleanTagName } from './noteOps.js';

const $ = (id) => document.getElementById(id);

let settlePrompt = null;

/** Resolves with the trimmed input value, or null when cancelled. */
export function promptText({
  title,
  desc = '',
  value = '',
  placeholder = '',
  okLabel = '확인',
  maxLength = 40,
  suggestions = [],
}) {
  settlePrompt?.(null);
  const modal = $('inputModal');
  const input = $('inputModalField');
  const form = $('inputModalForm');
  const cancel = $('inputModalCancelBtn');

  $('inputModalTitle').textContent = title;
  $('inputModalDesc').textContent = desc;
  $('inputModalDesc').hidden = !desc;
  $('inputModalOkBtn').textContent = okLabel;
  input.value = value;
  input.placeholder = placeholder;
  input.maxLength = maxLength;
  $('inputModalSuggestions').replaceChildren(
    ...suggestions.map((s) => {
      const option = document.createElement('option');
      option.value = s;
      return option;
    })
  );
  modal.hidden = false;
  setTimeout(() => {
    input.focus();
    input.select();
  }, 40);

  return new Promise((resolve) => {
    const onSubmit = (e) => {
      e.preventDefault();
      const text = input.value.trim();
      if (text) done(text);
    };
    const onCancel = () => done(null);
    const onBackdrop = (e) => {
      if (e.target === modal) done(null);
    };
    const done = (result) => {
      settlePrompt = null;
      modal.hidden = true;
      form.removeEventListener('submit', onSubmit);
      cancel.removeEventListener('click', onCancel);
      modal.removeEventListener('click', onBackdrop);
      resolve(result);
    };
    settlePrompt = done;
    form.addEventListener('submit', onSubmit);
    cancel.addEventListener('click', onCancel);
    modal.addEventListener('click', onBackdrop);
  });
}

export function createTagManager({ onToast } = {}) {
  const modal = $('tagManagerModal');
  const list = $('tagManagerList');
  const deleteBtn = $('tagManagerDeleteBtn');
  const selected = new Set();

  const render = () => {
    const tags = countTags(store.notes);
    for (const name of selected) {
      if (!tags.some((t) => t.name === name)) selected.delete(name);
    }
    deleteBtn.disabled = selected.size === 0;
    deleteBtn.textContent = selected.size ? `선택 태그 삭제 (${selected.size})` : '선택 태그 삭제';
    list.replaceChildren();
    if (tags.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'sidebar-empty';
      empty.textContent = '사용 중인 태그가 없습니다.';
      list.appendChild(empty);
      return;
    }
    for (const { name, count } of tags) {
      const row = document.createElement('div');
      row.className = 'tag-manager-row';

      const label = document.createElement('label');
      label.className = 'tag-manager-label';
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.checked = selected.has(name);
      box.addEventListener('change', () => {
        if (box.checked) selected.add(name);
        else selected.delete(name);
        render();
      });
      const nameEl = document.createElement('span');
      nameEl.className = 'tag-manager-name';
      nameEl.textContent = `#${name}`;
      const countEl = document.createElement('span');
      countEl.className = 'tag-manager-count';
      countEl.textContent = `메모 ${count}개`;
      label.append(box, nameEl, countEl);

      const renameBtn = document.createElement('button');
      renameBtn.type = 'button';
      renameBtn.className = 'checklist-tool-btn';
      renameBtn.textContent = '이름 변경';
      renameBtn.addEventListener('click', async () => {
        const raw = await promptText({
          title: '태그 이름 변경',
          desc: `#${name} 태그가 있는 메모 ${count}개를 모두 갱신합니다.`,
          value: name,
          okLabel: '변경',
          maxLength: 24,
        });
        const next = cleanTagName(raw);
        if (!next || next === name) return;
        if (
          tags.some((t) => t.name === next) &&
          !confirm(`이미 있는 #${next} 태그와 합칠까요?`)
        ) {
          return;
        }
        const changed = await store.renameTag(name, next);
        selected.delete(name);
        render();
        onToast?.(`메모 ${changed}개의 태그를 #${next}(으)로 바꿨습니다.`);
      });

      row.append(label, renameBtn);
      list.appendChild(row);
    }
  };

  const close = () => {
    modal.hidden = true;
    selected.clear();
  };

  deleteBtn.addEventListener('click', async () => {
    const names = [...selected];
    if (names.length === 0) return;
    const preview = names.map((n) => `#${n}`).join(', ');
    if (!confirm(`태그 ${preview} 를 모든 메모에서 삭제할까요?\n메모는 삭제되지 않습니다.`)) return;
    const changed = await store.deleteTags(names);
    selected.clear();
    render();
    onToast?.(`메모 ${changed}개에서 태그 ${names.length}개를 삭제했습니다.`);
  });
  $('tagManagerCloseBtn').addEventListener('click', close);
  modal.addEventListener('click', (e) => {
    if (e.target === modal) close();
  });

  return {
    open() {
      selected.clear();
      render();
      modal.hidden = false;
    },
    close,
  };
}
