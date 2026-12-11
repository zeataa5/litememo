/**
 * Copies static web assets into `dist/` for Capacitor `webDir` sync
 * while keeping the repository root directly deployable on GitHub Pages.
 */

import { cpSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const distDir = resolve(rootDir, 'dist');

const WEB_ENTRIES = [
  'index.html',
  'manifest.webmanifest',
  'sw.js',
  'css',
  'js',
];

rmSync(distDir, { recursive: true, force: true });
mkdirSync(distDir, { recursive: true });

for (const entry of WEB_ENTRIES) {
  const src = resolve(rootDir, entry);
  if (!existsSync(src)) {
    throw new Error(`Missing web asset: ${entry}`);
  }
  cpSync(src, resolve(distDir, entry), { recursive: true });
}

console.log(`Prepared Capacitor webDir at ${distDir} (${WEB_ENTRIES.join(', ')})`);
