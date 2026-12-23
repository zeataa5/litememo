// Test-only: injected into the index.html iframe (CSP forbids eval) to share the app's store.
import { store } from '../js/store.js';
window.__testStore = store;
