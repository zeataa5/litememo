#!/usr/bin/env node
/**
 * Zero-dependency test runner:
 *  (a) `node --check` for js/**\/*.js, sw.js and scripts/*.mjs
 *  (b) serves the repo on 127.0.0.1:<random> and runs each tests/*-selftest.html page
 *      in a headless Chromium-family browser, which POSTs its results back.
 */
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, dirname, extname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TIMEOUT_MS = 60_000;
const TEST_PAGES = [
  'tests/security-selftest.html',
  'tests/features-selftest.html',
  'tests/batch3-selftest.html',
];
const MAX_REPORT_BYTES = 1024 * 1024;
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
};

function syntaxCheck() {
  const list = (dir, ext, recursive) =>
    readdirSync(join(ROOT, dir), { withFileTypes: true, recursive })
      .filter((e) => e.isFile() && e.name.endsWith(ext))
      .map((e) => join(e.parentPath, e.name));
  const files = [...list('js', '.js', true), join(ROOT, 'sw.js'), ...list('scripts', '.mjs', false)];
  let errors = 0;
  for (const file of files) {
    const res = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
    if (res.status !== 0) {
      errors += 1;
      console.error(`[SYNTAX FAIL] ${relative(ROOT, file)}\n${res.stderr || res.error?.message}`);
    }
  }
  if (errors) throw new Error(`${errors} file(s) failed the syntax check`);
  console.log(`Syntax check OK: ${files.length} files`);
}

function findBrowser() {
  if (process.env.CHROME_BIN) return process.env.CHROME_BIN;

  const pathDirs = (process.env.PATH || '').split(delimiter).filter(Boolean);
  const winRoots = [
    process.env['ProgramFiles(x86)'],
    process.env.ProgramFiles,
    process.env.LOCALAPPDATA,
  ].filter(Boolean);
  // Default install locations for browsers that are usually not on PATH.
  const installed = {
    msedge:
      process.platform === 'win32'
        ? winRoots.map((r) => join(r, 'Microsoft', 'Edge', 'Application', 'msedge.exe'))
        : process.platform === 'darwin'
          ? ['/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge']
          : [],
    chrome:
      process.platform === 'win32'
        ? winRoots.map((r) => join(r, 'Google', 'Chrome', 'Application', 'chrome.exe'))
        : process.platform === 'darwin'
          ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']
          : [],
  };

  for (const name of ['msedge', 'chrome', 'google-chrome', 'chromium']) {
    const exe = process.platform === 'win32' ? `${name}.exe` : name;
    const found = [...pathDirs.map((d) => join(d, exe)), ...(installed[name] || [])].find((p) =>
      existsSync(p)
    );
    if (found) return found;
  }
  throw new Error('No headless browser found. Set CHROME_BIN to an Edge/Chrome/Chromium binary.');
}

function startServer(token, onReport) {
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const reply = (status, body = '', type = 'text/plain; charset=utf-8') => {
      res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
      res.end(body);
    };

    if (url.pathname === '/__test_report') {
      if (req.method !== 'POST' || url.searchParams.get('reportToken') !== token) return reply(403);
      const chunks = [];
      let size = 0;
      req.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_REPORT_BYTES) req.destroy();
        else chunks.push(chunk);
      });
      req.on('end', () => {
        try {
          const report = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          reply(204);
          onReport(report);
        } catch {
          reply(400);
        }
      });
      return undefined;
    }

    try {
      const file = resolve(ROOT, `.${decodeURIComponent(url.pathname)}`);
      if (req.method !== 'GET' || !file.startsWith(ROOT + sep) || !statSync(file).isFile()) {
        return reply(404);
      }
      return reply(200, readFileSync(file), MIME_TYPES[extname(file)] || 'application/octet-stream');
    } catch {
      return reply(404);
    }
  });
  return new Promise((ok, fail) => {
    server.once('error', fail);
    server.listen(0, '127.0.0.1', () => ok(server));
  });
}

async function stopBrowser(child) {
  if (!child?.pid) return;
  const exited =
    child.exitCode !== null || child.signalCode !== null
      ? Promise.resolve()
      : new Promise((ok) => child.once('exit', ok));
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  } else {
    try {
      process.kill(-child.pid, 'SIGKILL'); // whole process group (spawned detached)
    } catch {
      /* already gone */
    }
  }
  await Promise.race([exited, new Promise((ok) => setTimeout(ok, 5000).unref())]);
}

async function runBrowserTests(page) {
  const token = randomBytes(16).toString('hex');
  const browser = findBrowser();
  let server;
  let child;
  let profile;
  let timer;
  try {
    let onReport;
    const reported = new Promise((ok) => {
      onReport = ok;
    });
    server = await startServer(token, (report) => onReport(report));
    profile = mkdtempSync(join(tmpdir(), 'litememo-test-'));

    const args = [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      `--user-data-dir=${profile}`,
    ];
    if (process.platform === 'linux' || process.env.CI) {
      args.push('--no-sandbox', '--disable-dev-shm-usage');
    }
    args.push(`http://127.0.0.1:${server.address().port}/${page}?reportToken=${token}`);

    console.log(`Browser: ${browser}`);
    child = spawn(browser, args, { stdio: 'ignore', detached: process.platform !== 'win32' });

    const failure = new Promise((_, fail) => {
      timer = setTimeout(() => fail(new Error(`Timed out after ${TIMEOUT_MS / 1000}s`)), TIMEOUT_MS);
      child.once('error', (err) => fail(new Error(`Browser failed to start: ${err.message}`)));
      child.once('exit', (code, signal) => {
        // Exit code 0 can be a launcher handing off to another process; keep waiting.
        if (code !== 0) fail(new Error(`Browser exited early (code=${code}, signal=${signal})`));
      });
    });
    return await Promise.race([reported, failure]);
  } finally {
    clearTimeout(timer);
    await stopBrowser(child);
    server?.closeAllConnections();
    server?.close();
    if (profile) {
      try {
        rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      } catch (err) {
        console.warn(`Could not remove temp profile ${profile}: ${err.message}`);
      }
    }
  }
}

try {
  syntaxCheck();
  const sum = { passed: 0, failed: 0, total: 0 };
  let emptyPage = false;
  for (const page of TEST_PAGES) {
    console.log(`\n== ${page}`);
    const { passed, failed, total, results } = await runBrowserTests(page);
    for (const line of results || []) console.log(line);
    if (!total) emptyPage = true;
    sum.passed += passed;
    sum.failed += failed;
    sum.total += total;
  }
  console.log(`\nTotal: ${sum.total}, Passed: ${sum.passed}, Failed: ${sum.failed}`);
  process.exitCode = sum.failed === 0 && !emptyPage ? 0 : 1;
} catch (err) {
  console.error(`Test run failed: ${err.message}`);
  process.exitCode = 1;
}
