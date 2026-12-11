/**
 * Runtime storage adapter selection for LiteMemo.
 *
 * Automatically chooses:
 * - CapacitorStorageAdapter (SQLite + Filesystem) inside native iOS/Android Capacitor apps
 * - IndexedDbStorageAdapter on web browsers / PWA
 */

import { createIndexedDbAdapter } from './indexedDbAdapter.js';
import { createCapacitorStorageAdapter } from './capacitorAdapter.js';

export function isCapacitorNative(cap = typeof window !== 'undefined' ? window.Capacitor : null) {
  try {
    return Boolean(cap && typeof cap.isNativePlatform === 'function' && cap.isNativePlatform());
  } catch {
    return false;
  }
}

export function hasCapacitorStoragePlugins(
  cap = typeof window !== 'undefined' ? window.Capacitor : null
) {
  return Boolean(cap?.Plugins?.CapacitorSQLite && cap?.Plugins?.Filesystem);
}

/**
 * Creates the best StorageAdapter for the current runtime environment.
 */
export function createDefaultStorageAdapter(
  cap = typeof window !== 'undefined' ? window.Capacitor : null
) {
  if (isCapacitorNative(cap) && hasCapacitorStoragePlugins(cap)) {
    return createCapacitorStorageAdapter({ capacitor: cap });
  }
  return createIndexedDbAdapter();
}
