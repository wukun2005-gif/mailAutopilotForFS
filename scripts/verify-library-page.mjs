#!/usr/bin/env node
/* ══════════════════════════════════════════════════════════════════════════
   Verify the *library-page* build (no Service Worker).

   Why this exists: the sites deploy serves the app from a domain root, so
   MSW's worker can intercept `/mock/*`. A library page is served under a
   sub-path (`/p/<id>/`), where a worker cannot claim `/mock/*` — that build
   ships `mocks/inpage.ts` instead and patches `fetch`. The failure mode is
   silent (the app mounts, then every tool call 404s), so it needs driving.

   Checks:
     1. the app mounts
     2. NO service worker is registered (this build must not depend on one)
     3. /mock/* is answered in-page, not 404'd by the static host
     4. a scripted demo run plays to completion
     5. no console errors other than expected static-host noise

   Usage:
     node scripts/verify-library-page.mjs dist-page              # stage under /p/demo/
     node scripts/verify-library-page.mjs https://…/p/<id>/      # verify a live page
   ══════════════════════════════════════════════════════════════════════════ */

import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const SHOTS = resolve(ROOT, '_shots');

const arg = process.argv[2] || 'dist-page';
const REMOTE = /^https?:\/\//.test(arg) ? arg : null;
const PORT = Number(process.argv[3] || 8791);

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}

let server = null;
let stage = null;
const stop = () => { if (server) try { server.kill('SIGKILL'); } catch { /* gone */ } };
process.on('exit', stop);

async function waitFor(url, timeoutMs = 20_000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try { if ((await fetch(url)).ok) return true; } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  return false;
}

let browser;
try {
  mkdirSync(SHOTS, { recursive: true });

  let BASE;
  if (REMOTE) {
    BASE = REMOTE.replace(/\/$/, '');
  } else {
    // Stage the build under a sub-path so relative asset URLs are exercised.
    stage = mkdtempSync(join(tmpdir(), 'pagehost-'));
    cpSync(resolve(ROOT, arg), join(stage, 'p', 'demo'), { recursive: true });
    server = spawn(process.execPath, [resolve(HERE, 'serve-deck.mjs'), stage, String(PORT), '--no-open'], {
      cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'],
    });
    BASE = `http://127.0.0.1:${PORT}/p/demo`;
    if (!(await waitFor(`${BASE}/index.html`))) throw new Error(`staging server never answered on ${BASE}`);
  }
  console.log(`\nverifying library-page build at ${BASE}\n`);

  browser = await chromium.launch({ channel: 'chrome', headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });

  const consoleErrors = [];
  const failed = [];
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
  page.on('pageerror', (e) => consoleErrors.push(`pageerror: ${e.message}`));
  page.on('requestfailed', (r) => failed.push(`${r.url()} ${r.failure()?.errorText ?? ''}`));

  console.log('checks:');
  await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });

  let mounted = true;
  try { await page.waitForSelector("[data-id='top.demo']", { timeout: 30_000 }); } catch { mounted = false; }
  check('app mounts (top bar rendered)', mounted);
  if (!mounted) {
    await page.screenshot({ path: resolve(SHOTS, 'library-page-mount-failure.png') });
    throw new Error('app did not mount; screenshot at _shots/library-page-mount-failure.png');
  }

  const sw = await page.evaluate(() => ('serviceWorker' in navigator ? !!navigator.serviceWorker.controller : false));
  check('no service worker required', !sw, sw ? 'a worker is controlling — wrong build' : 'none');

  const probe = await page.evaluate(async () => {
    try {
      const res = await fetch('/mock/accounts?customerId=CUS-100231');
      return { status: res.status, ok: res.ok };
    } catch (e) { return { status: 0, ok: false, error: String(e) }; }
  });
  check('mock backend answers in-page', probe.ok,
    `GET /mock/accounts → ${probe.status}${probe.error ? ` (${probe.error})` : ''}`);

  await page.click("[data-id='top.demo']");
  await page.waitForSelector("[data-id='demo.script.email1']", { timeout: 15_000 });
  await page.click("[data-id='demo.script.email1']");
  await page.waitForSelector("[data-id='demo.bar']", { timeout: 15_000 });
  await page.click("[data-id='demo.speed']");
  await page.click("[data-id='demo.speed']");

  let done = false;
  let beat = null;
  for (let i = 0; i < 150 && !done; i++) {
    try {
      const s = await page.evaluate(() => {
        const bar = document.querySelector("[data-id='demo.bar']");
        return { status: bar?.getAttribute('data-status') ?? null, beat: bar?.getAttribute('data-beat') ?? null };
      });
      beat = s.beat ?? beat;
      if (s.status === 'done') done = true;
      else await new Promise((r) => setTimeout(r, 2000));
    } catch (err) {
      if (!/Execution context was destroyed|navigation/i.test(String(err))) throw err;
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  check('scripted demo plays to completion', done, `beat=${beat ?? 'n/a'}`);

  await page.screenshot({ path: resolve(SHOTS, 'library-page-final.png') });

  const NOISE = /Failed to load resource|favicon|net::ERR|msw|ERR_ABORTED/i;
  const hard = consoleErrors.filter((e) => !NOISE.test(e));
  check('no unexpected console errors', hard.length === 0,
    hard.length ? hard.slice(0, 4).join(' | ') : `${consoleErrors.length} filtered`);

  if (failed.length) {
    console.log('\n  failed requests (informational):');
    for (const f of failed.slice(0, 6)) console.log(`    · ${f.replace(BASE, '')}`);
  }

  const bad = results.filter((r) => !r.ok);
  console.log(`\n${results.length - bad.length}/${results.length} checks passed`);
  if (bad.length) {
    console.log('FAILED: ' + bad.map((b) => b.name).join(', '));
    process.exitCode = 1;
  }
} catch (err) {
  console.error('\nverification threw:', err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
} finally {
  if (browser) await browser.close().catch(() => {});
  stop();
}
