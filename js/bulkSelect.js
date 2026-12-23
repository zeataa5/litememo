/**
 * Sidebar multi-select mode and its bottom bulk action bar.
 */

import { store } from './store.js';
import { countTags } from './noteOps.js';
import { promptText } from './dialogs.js';
import { ensureUnlocked } from './pinUi.js';

const $ = (id) => document.getElementById(id);

export class BulkSelection {
  constructor(sidebar, { onToast } = {}) {
    this.sidebar = sidebar;
    this.onToast = onToast;
    this.active = false;
    this.selected = new Set();
    this.busy = false;

    this.el = {
      toggle: $('selectModeBtn'),
      drawer: $('sidebarDrawer'),
      bar: $('bulkBar'),
      count: $('bulkCount'),
      selectAll: $('bulkSelectAllBtn'),
      folder: $('bulkFolderBtn'),
      tag: $('bulkTagBtn'),
      archive: $('bulkArchiveBtn'),
      trash: $('bulkTrashBtn'),
      restore: $('bulkRestoreBtn'),
      remove: $('bulkDeleteBtn'),
    };

    this.el.toggle.addEventListener('click', () => this.setActive(!this.active));
    this.el.selectAll.addEventListener('click', () => {
      const visible = store.getFilteredNotes();
      const all = visible.length > 0 && visible.every((n) => this.selected.has(n.id));
      this.selected = new Set(all ? [] : visible.map((n) => n.id));
      this.sidebar.renderNoteList();
    });
    this.el.folder.addEventListener('click', () => {
      const ids = [...this.selected];
      this.sidebar.openFolderPickerModal(null, {
        onPick: (folderId, name) =>
          this.run(
            () => store.bulkMoveToFolder(ids, folderId),
            (n) => `메모 ${n}개를 '${name}'(으)로 이동했습니다.`
          ),
      });
    });
    this.el.tag.addEventListener('click', async () => {
      const ids = [...this.selected];
      const tag = await promptText({
        title: '태그 추가',
        desc: `선택한 메모 ${ids.length}개에 태그를 추가합니다.`,
        placeholder: '태그 이름',
        okLabel: '추가',
        maxLength: 24,
        suggestions: countTags(store.notes).map((t) => t.name),
      });
      if (!tag) return;
      await this.run(
        () => store.bulkAddTag(ids, tag),
        (n) => `메모 ${n}개에 태그를 추가했습니다.`
      );
    });
    this.el.archive.addEventListener('click', () => {
      const archive = store.filterTag !== '__archive__';
      return this.run(
        () => store.setArchived([...this.selected], archive),
        (n) => `메모 ${n}개를 ${archive ? '보관했습니다' : '보관 해제했습니다'}.`
      );
    });
    const unlockSelected = (ids) => ensureUnlocked(store.notes.filter((n) => ids.includes(n.id)));
    this.el.trash.addEventListener('click', async () => {
      const ids = [...this.selected];
      if (!(await unlockSelected(ids))) return;
      await this.run(
        () => store.bulkMoveToTrash(ids),
        (n) => `메모 ${n}개를 휴지통으로 옮겼습니다.`
      );
    });
    this.el.restore.addEventListener('click', () =>
      this.run(
        () => store.bulkRestore([...this.selected]),
        (n) => `메모 ${n}개를 복원했습니다.`
      )
    );
    this.el.remove.addEventListener('click', async () => {
      const ids = [...this.selected];
      if (!(await unlockSelected(ids))) return;
      if (!confirm(`메모 ${ids.length}개와 첨부 이미지를 영구 삭제할까요?`)) return;
      return this.run(
        () => store.deleteManyPermanently(ids),
        (n) => `메모 ${n}개를 영구 삭제했습니다.`
      );
    });
  }

  async run(action, message) {
    if (this.busy) return;
    this.busy = true;
    try {
      const changed = await action();
      this.setActive(false);
      this.sidebar.refreshStorageStatsIfVisible();
      this.onToast?.(message(changed));
    } catch (err) {
      console.error('Bulk action failed:', err);
      this.onToast?.('일괄 처리 중 오류가 발생했습니다.');
    } finally {
      this.busy = false;
    }
  }

  setActive(active) {
    this.active = active;
    this.selected.clear();
    this.sidebar.render();
  }

  toggle(noteId) {
    if (!this.selected.delete(noteId)) this.selected.add(noteId);
    this.sidebar.renderNoteList();
  }

  /** Keeps the selection limited to what is on screen and refreshes the bar. */
  sync(visibleNotes) {
    const visible = new Set(visibleNotes.map((n) => n.id));
    for (const id of this.selected) {
      if (!visible.has(id)) this.selected.delete(id);
    }
    const inTrash = store.filterTag === '__trash__';
    const size = this.selected.size;

    this.el.drawer.classList.toggle('is-selecting', this.active);
    this.el.toggle.setAttribute('aria-pressed', String(this.active));
    this.el.toggle.textContent = this.active ? '취소' : '선택';
    this.el.bar.hidden = !this.active;
    this.el.count.textContent = `${size}개 선택`;
    this.el.selectAll.textContent =
      size > 0 && size === visible.size ? '전체 해제' : '전체 선택';
    this.el.archive.textContent = store.filterTag === '__archive__' ? '보관 해제' : '보관';
    for (const key of ['folder', 'tag', 'archive', 'trash']) this.el[key].hidden = inTrash;
    for (const key of ['restore', 'remove']) this.el[key].hidden = !inTrash;
    for (const key of ['folder', 'tag', 'archive', 'trash', 'restore', 'remove']) {
      this.el[key].disabled = size === 0;
    }
  }
}
