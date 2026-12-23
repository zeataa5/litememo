// Test-only: injected into the index.html iframe (CSP forbids eval) to share the app's store.
import { store } from '../js/store.js';
window.__testStore = store;
import { confirmPin } from '../js/pinUi.js';
import { unlockedNoteIds } from '../js/pinLock.js';
window.__testPin = { confirmPin, unlockedNoteIds };
