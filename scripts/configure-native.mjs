/**
 * Idempotently patches generated native Capacitor projects (`android/` and `ios/`)
 * so required backup and permission settings are preserved even though native
 * directories are gitignored.
 *
 * Usage:
 *   node scripts/configure-native.mjs
 *   node scripts/configure-native.mjs --root <dir>
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ANDROID_MANIFEST_REL = ['android', 'app', 'src', 'main', 'AndroidManifest.xml'];
const ANDROID_DATA_EXTRACTION_REL = [
  'android',
  'app',
  'src',
  'main',
  'res',
  'xml',
  'data_extraction_rules.xml',
];
const IOS_INFO_PLIST_REL = ['ios', 'App', 'App', 'Info.plist'];

const ANDROID_APPLICATION_ATTRS = [
  ['android:allowBackup', 'false'],
  ['android:fullBackupContent', 'false'],
  ['android:dataExtractionRules', '@xml/data_extraction_rules'],
  ['android:usesCleartextTraffic', 'false'],
];

const ANDROID_ACTIVITY_ATTRS = [['android:windowSoftInputMode', 'adjustResize']];

const ANDROID_DATA_EXTRACTION_XML = `<?xml version="1.0" encoding="utf-8"?>
<data-extraction-rules>
  <cloud-backup>
    <exclude domain="root" path="." />
    <exclude domain="file" path="." />
    <exclude domain="database" path="." />
    <exclude domain="sharedpref" path="." />
  </cloud-backup>
  <device-transfer>
    <exclude domain="root" path="." />
    <exclude domain="file" path="." />
    <exclude domain="database" path="." />
    <exclude domain="sharedpref" path="." />
  </device-transfer>
</data-extraction-rules>
`;

const IOS_USAGE_DESCRIPTIONS = [
  [
    'NSCameraUsageDescription',
    '메모에 사진을 촬영해 첨부하기 위해 카메라 접근 권한이 필요합니다.',
  ],
  [
    'NSPhotoLibraryUsageDescription',
    '앨범에서 사진을 선택해 메모에 첨부하기 위해 사진 보관함 접근 권한이 필요합니다.',
  ],
  [
    'NSPhotoLibraryAddUsageDescription',
    '압축 보관된 메모 이미지를 기기 앨범에 저장하기 위해 사진 추가 권한이 필요합니다.',
  ],
];

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function escapeXml(value) {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function detectEol(content) {
  return content.includes('\r\n') ? '\r\n' : '\n';
}

function upsertXmlTagAttrs(openBody, attrs, eol) {
  let nextBody = openBody;
  for (const [attrName, attrValue] of attrs) {
    const existingAttrRe = new RegExp(
      `(\\s)${escapeRegExp(attrName)}\\s*=\\s*(?:"[^"]*"|'[^']*')`,
      'g',
    );

    let found = false;
    nextBody = nextBody.replace(existingAttrRe, (_, ws) => {
      found = true;
      return `${ws}${attrName}="${attrValue}"`;
    });

    if (!found) {
      const trailingWsMatch = nextBody.match(/([\r\n \t]*)$/);
      const trailingWs = trailingWsMatch ? trailingWsMatch[1] : '';
      const trimmedBody = nextBody.slice(0, nextBody.length - trailingWs.length);

      if (nextBody.includes('\n')) {
        const indentMatch = nextBody.match(/\r?\n([ \t]+)\S/);
        const indent = indentMatch ? indentMatch[1] : '        ';
        nextBody = `${trimmedBody}${eol}${indent}${attrName}="${attrValue}"${trailingWs}`;
      } else {
        nextBody = `${trimmedBody} ${attrName}="${attrValue}"${trailingWs}`;
      }
    }
  }
  return nextBody;
}

function patchTagInXml(content, tagName, attrs, eol, predicate = null) {
  const tokenRe = new RegExp(
    `<!--[\\s\\S]*?-->|(<${escapeRegExp(tagName)}(?=\\s|\\/?>)(?:"[^"]*"|'[^']*'|[^>"'/])*)(\\/?>)`,
    'g',
  );
  let matched = false;
  let match;
  while ((match = tokenRe.exec(content)) !== null) {
    if (!match[1]) continue;
    if (predicate && !predicate(match[1])) continue;
    matched = true;
    const openBody = upsertXmlTagAttrs(match[1], attrs, eol);
    const closeToken = match[2];
    const start = match.index;
    const end = start + match[0].length;
    return {
      matched,
      content: `${content.slice(0, start)}${openBody}${closeToken}${content.slice(end)}`,
    };
  }
  return { matched, content };
}

/**
 * Ensures `<application ...>` and main `<activity ...>` in AndroidManifest.xml have:
 * - `android:allowBackup="false"`
 * - `android:fullBackupContent="false"`
 * - `android:dataExtractionRules="@xml/data_extraction_rules"`
 * - `android:usesCleartextTraffic="false"`
 * - `android:windowSoftInputMode="adjustResize"` on main `<activity>`
 *
 * Handles multiline tags, single-line tags, self-closing tags, existing
 * single/double-quoted values, and ignores XML comments.
 */
export function patchAndroidManifest(content) {
  const eol = detectEol(content);
  const appResult = patchTagInXml(content, 'application', ANDROID_APPLICATION_ATTRS, eol);
  if (!appResult.matched) {
    throw new Error('Could not find <application> tag in AndroidManifest.xml');
  }

  let updated = appResult.content;
  const mainActivityPredicate = (openBody) =>
    /android:name\s*=\s*(?:"[^"]*MainActivity"|'[^']*MainActivity')/.test(openBody);
  const activityResult = patchTagInXml(
    updated,
    'activity',
    ANDROID_ACTIVITY_ATTRS,
    eol,
    mainActivityPredicate,
  );
  if (activityResult.matched) {
    updated = activityResult.content;
  } else {
    const fallbackActivity = patchTagInXml(updated, 'activity', ANDROID_ACTIVITY_ATTRS, eol);
    updated = fallbackActivity.content;
  }

  return updated;
}

/**
 * Ensures required camera and photo library usage description keys exist in
 * iOS Info.plist with the expected Korean strings.
 *
 * Updates existing `<string>...</string>` (or `<string/>`) values in place and
 * inserts missing keys immediately before the closing `</dict>` of the root
 * `<plist>` dictionary.
 */
export function patchIosInfoPlist(content) {
  const eol = detectEol(content);
  let updated = content;

  const keyIndentMatch = updated.match(/\r?\n([ \t]+)<key>/);
  const keyIndent = keyIndentMatch ? keyIndentMatch[1] : '\t';

  const missingEntries = [];

  for (const [key, description] of IOS_USAGE_DESCRIPTIONS) {
    const xmlValue = escapeXml(description);
    // Match XML comments first so commented-out <key> entries are skipped untouched.
    const existingEntryRe = new RegExp(
      `<!--([\\s\\S]*?)-->|(<key>\\s*${escapeRegExp(key)}\\s*</key>(?:\\s|<!--[^>]*-->)*)(?:<string>[\\s\\S]*?</string>|<string\\s*/>)`,
      'g',
    );

    let found = false;
    updated = updated.replace(existingEntryRe, (fullMatch, commentBody, prefix) => {
      if (commentBody !== undefined) {
        return fullMatch;
      }
      found = true;
      return `${prefix}<string>${xmlValue}</string>`;
    });

    if (!found) {
      missingEntries.push(
        `${keyIndent}<key>${key}</key>${eol}${keyIndent}<string>${xmlValue}</string>`,
      );
    }
  }

  if (missingEntries.length === 0) {
    return updated;
  }

  const insertionBlock = missingEntries.join(eol);

  // Match the closing </dict> of the root plist dictionary (the one right before </plist>).
  const rootDictCloseRe = /([ \t]*)(<\/dict>)(?=(?:\s|<!--[\s\S]*?-->)*<\/plist>)/;
  const closeMatch = rootDictCloseRe.exec(updated);
  if (closeMatch) {
    const insertAt = closeMatch.index;
    const prefix = insertAt > 0 && updated[insertAt - 1] !== '\n' ? eol : '';
    return `${updated.slice(0, insertAt)}${prefix}${insertionBlock}${eol}${updated.slice(insertAt)}`;
  }

  // Fallback: handle an empty self-closing root <dict/> inside <plist>...</plist>.
  const emptyRootDictRe = /([ \t]*)<dict\s*\/>(?=(?:\s|<!--[\s\S]*?-->)*<\/plist>)/;
  const emptyMatch = emptyRootDictRe.exec(updated);
  if (emptyMatch) {
    const dictIndent = emptyMatch[1];
    const start = emptyMatch.index;
    const end = start + emptyMatch[0].length;
    return `${updated.slice(0, start)}${dictIndent}<dict>${eol}${insertionBlock}${eol}${dictIndent}</dict>${updated.slice(end)}`;
  }

  throw new Error('Could not find root <dict> closing tag in Info.plist');
}

export function configureAndroidManifest(rootDir) {
  const manifestPath = resolve(rootDir, ...ANDROID_MANIFEST_REL);
  if (!existsSync(manifestPath)) {
    console.log(
      `[configure-native] Android project not found (${manifestPath}); skipping AndroidManifest.xml.`,
    );
    return { status: 'skipped', path: manifestPath };
  }

  const original = readFileSync(manifestPath, 'utf8');
  const updated = patchAndroidManifest(original);
  let status = 'unchanged';

  if (updated !== original) {
    writeFileSync(manifestPath, updated, 'utf8');
    status = 'updated';
    console.log(
      `[configure-native] Updated ${manifestPath} (allowBackup="false", fullBackupContent="false", dataExtractionRules, usesCleartextTraffic="false", windowSoftInputMode="adjustResize").`,
    );
  } else {
    console.log(`[configure-native] ${manifestPath} is already up to date.`);
  }

  const rulesPath = resolve(rootDir, ...ANDROID_DATA_EXTRACTION_REL);
  const rulesExisting = existsSync(rulesPath) ? readFileSync(rulesPath, 'utf8') : null;
  if (rulesExisting !== ANDROID_DATA_EXTRACTION_XML) {
    mkdirSync(dirname(rulesPath), { recursive: true });
    writeFileSync(rulesPath, ANDROID_DATA_EXTRACTION_XML, 'utf8');
    status = 'updated';
    console.log(`[configure-native] Wrote ${rulesPath} (Android 12+ backup/transfer exclusions).`);
  }

  return { status, path: manifestPath, rulesPath };
}

export function configureIosInfoPlist(rootDir) {
  const plistPath = resolve(rootDir, ...IOS_INFO_PLIST_REL);
  if (!existsSync(plistPath)) {
    console.log(
      `[configure-native] iOS project not found (${plistPath}); skipping Info.plist.`,
    );
    return { status: 'skipped', path: plistPath };
  }

  const original = readFileSync(plistPath, 'utf8');
  const updated = patchIosInfoPlist(original);

  if (updated !== original) {
    writeFileSync(plistPath, updated, 'utf8');
    console.log(
      `[configure-native] Updated ${plistPath} (Camera & Photo Library usage descriptions).`,
    );
    return { status: 'updated', path: plistPath };
  }

  console.log(`[configure-native] ${plistPath} is already up to date.`);
  return { status: 'unchanged', path: plistPath };
}

export function configureNative(rootDir) {
  const android = configureAndroidManifest(rootDir);
  const ios = configureIosInfoPlist(rootDir);
  return { android, ios };
}

function parseArgs(argv) {
  let rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--root') {
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        throw new Error('Missing value for --root');
      }
      rootDir = resolve(next);
      i += 1;
    } else if (arg.startsWith('--root=')) {
      const value = arg.slice('--root='.length);
      if (!value) {
        throw new Error('Missing value for --root=');
      }
      rootDir = resolve(value);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { rootDir };
}

const currentFile = fileURLToPath(import.meta.url);
const entryFile = process.argv[1] ? resolve(process.argv[1]) : '';
const isMain =
  process.platform === 'win32'
    ? entryFile.toLowerCase() === currentFile.toLowerCase()
    : entryFile === currentFile;

if (isMain) {
  const { rootDir } = parseArgs(process.argv.slice(2));
  configureNative(rootDir);
}
