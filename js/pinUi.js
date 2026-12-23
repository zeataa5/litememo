/**
 * PIN dialog and unlock flow. The PIN only lives in the password inputs, which are
 * cleared as soon as the dialog closes; only its PBKDF2 hash is stored.
 */

import { getPinLock, savePinLock } from './db.js';
import { createPinLock, verifyPin, PinThrottle, PIN_PATTERN } from './security.js';
import { isNoteHidden, unlockedNoteIds } from './pinLock.js';
import { store } from './store.js';

const $ = (id) => document.getElementById(id);

let throttle = null;
let verifying = false;
let settle = null;

function safeLocalStorage() {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/** Verifies `pin` with backoff; returns an error message or null on success. */
export async function checkPin(pin, pinLock) {
  throttle ||= new PinThrottle({ storage: safeLocalStorage() });
  const waiting = () =>
    `PIN을 여러 번 틀렸습니다. ${Math.ceil(throttle.remainingMs() / 1000)}초 뒤에 다시 시도해 주세요.`;
  if (throttle.remainingMs() > 0) return waiting();
  // One attempt at a time, so parallel submits cannot outrun the failure counter.
  if (verifying) return '확인 중입니다.';
  verifying = true;
  try {
    if (await verifyPin(pin, pinLock)) {
      throttle.succeed();
      return null;
    }
    throttle.fail();
    return throttle.remainingMs() > 0 ? waiting() : 'PIN이 올바르지 않습니다.';
  } finally {
    verifying = false;
  }
}

export function isPinModalOpen() {
  return !$('pinModal').hidden;
}

export function closePinModal() {
  settle?.(false);
}

/** `fields`: any of 'current' | 'new' | 'confirm'. Resolves true once `onSubmit` returns null. */
function openPinModal({ title, desc = '', fields, onSubmit }) {
  closePinModal();
  const modal = $('pinModal');
  const form = $('pinModalForm');
  const cancel = $('pinModalCancelBtn');
  const error = $('pinModalError');
  const inputs = {
    current: $('pinCurrentInput'),
    new: $('pinNewInput'),
    confirm: $('pinConfirmInput'),
  };

  $('pinModalTitle').textContent = title;
  $('pinModalDesc').textContent = desc;
  $('pinModalDesc').hidden = !desc;
  error.hidden = true;
  for (const [name, input] of Object.entries(inputs)) {
    input.value = '';
    input.hidden = !fields.includes(name);
  }
  modal.hidden = false;
  setTimeout(() => inputs[fields[0]].focus(), 40);

  return new Promise((resolve) => {
    let busy = false;
    const done = (result) => {
      settle = null;
      modal.hidden = true;
      for (const input of Object.values(inputs)) input.value = '';
      form.removeEventListener('submit', submit);
      cancel.removeEventListener('click', abort);
      resolve(result);
    };
    const abort = () => done(false);
    const submit = async (e) => {
      e.preventDefault();
      if (busy) return;
      busy = true;
      try {
        const message = await onSubmit({
          current: inputs.current.value,
          new: inputs.new.value,
          confirm: inputs.confirm.value,
        });
        if (settle !== done) return; // cancelled while verifying
        if (message === null) done(true);
        else {
          error.textContent = message;
          error.hidden = false;
          inputs[fields[0]].select();
        }
      } catch (err) {
        console.error('PIN dialog failed:', err?.message);
        error.textContent = 'PIN 처리 중 오류가 발생했습니다.';
        error.hidden = false;
      } finally {
        busy = false;
      }
    };
    settle = done;
    form.addEventListener('submit', submit);
    cancel.addEventListener('click', abort);
  });
}

async function saveNewPin(values) {
  if (!PIN_PATTERN.test(values.new)) return 'PIN은 4~8자리 숫자로 입력해 주세요.';
  if (values.new !== values.confirm) return '새 PIN이 서로 일치하지 않습니다.';
  await savePinLock(await createPinLock(values.new));
  return null;
}

/** Makes sure an app PIN exists, asking the user to set one the first time. */
export async function ensurePinConfigured() {
  if (await getPinLock()) return true;
  return openPinModal({
    title: '잠금 PIN 설정',
    desc: '4~8자리 숫자. 잠긴 메모를 여는 데 쓰며, 잊으면 복구할 수 없습니다.',
    fields: ['new', 'confirm'],
    onSubmit: saveNewPin,
  });
}

export async function changePin() {
  const pinLock = await getPinLock();
  if (!pinLock) return false;
  return openPinModal({
    title: 'PIN 변경',
    fields: ['current', 'new', 'confirm'],
    onSubmit: async (values) => {
      if (!PIN_PATTERN.test(values.new)) return 'PIN은 4~8자리 숫자로 입력해 주세요.';
      if (values.new !== values.confirm) return '새 PIN이 서로 일치하지 않습니다.';
      return (await checkPin(values.current, pinLock)) ?? saveNewPin(values);
    },
  });
}

/** One-off PIN check for actions such as backups; it never unlocks any note. */
export async function confirmPin(desc) {
  const pinLock = await getPinLock();
  if (!pinLock) {
    alert('저장된 PIN 정보가 없습니다. 잠긴 메모를 먼저 열어 새 PIN을 설정해 주세요.');
    return false;
  }
  return openPinModal({
    title: 'PIN 확인',
    desc,
    fields: ['current'],
    onSubmit: (values) => checkPin(values.current, pinLock),
  });
}

function markUnlocked(notes) {
  for (const note of notes) unlockedNoteIds.add(note.id);
  store.emit('active-note-changed');
  store.emit('list-update');
}

/** Gate for reading or destroying note bodies: true when every note in `notes` is unlocked. */
export async function ensureUnlocked(notes) {
  const hidden = notes.filter(isNoteHidden);
  if (!hidden.length) return true;
  const pinLock = await getPinLock();
  let ok;
  if (!pinLock) {
    // Stored PIN metadata was lost; without a new PIN the notes could never be opened again.
    ok =
      confirm('저장된 PIN 정보가 없습니다. 새 PIN을 설정하고 잠금을 해제할까요?') &&
      (await ensurePinConfigured());
  } else {
    ok = await openPinModal({
      title: '잠금 해제',
      desc: hidden.length > 1 ? `잠긴 메모 ${hidden.length}개의 PIN을 입력하세요.` : 'PIN을 입력하세요.',
      fields: ['current'],
      onSubmit: (values) => checkPin(values.current, pinLock),
    });
  }
  if (ok) markUnlocked(hidden);
  return ok;
}
