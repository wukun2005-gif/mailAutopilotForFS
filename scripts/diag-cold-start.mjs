#!/usr/bin/env node
/* ══════════════════════════════════════════════════════════════════════════
   Where do the first-load seconds go?

   Reported symptom: a *fresh* browser (private window / incognito, no cache,
   no cookies) takes 30-60 s before the app is usable, which reads as "link is
   broken" to a reviewer. This breaks that wait down by phase instead of
   guessing: HTML, each asset, service-worker registration, first paint, mount.

   Usage: node scripts/diag-cold-start.mjs <url>
   (pass the full URL including any access code — never hard-code one here)
   ══════════════════════════════════════════════════════════════════════════ */

import { chromium } from 'playwright-core';

const URL_ARG = process.argv[2];
if (!URL_ARG) {
  console.error('usage: node scripts/diag-cold-start.mjs <url>');
  process.exit(1);
}

const browser = await chromium.launch({ channel: 'chrome', headless: true });
// A private window: nothing cached, nothing shared with the previous run.
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await ctx.newPage();

const t0 = Date.now();
const marks = [];
const mark = (label) => marks.push({ label, ms: Date.now() - t0 });
const reqs = [];

page.on('request', (r) => { r.__start = Date.now(); });
page.on('requestfinished', (r) => {
  reqs.push({ url: r.url(), start: (r.__start ?? t0) - t0, end: Date.now() - t0, size: null });
});
page.on('requestfailed', (r) => {
  reqs.push({ url: r.url(), start: (r.__start ?? t0) - t0, end: Date.now() - t0, failed: r.failure()?.errorText });
});

// `commit` = the response headers arrived. Waiting for domcontentloaded here
// would hang on the 2 MB module script and tell us nothing about where the
// time went; DCL is measured as its own milestone below.
const nav = page
  .goto(URL_ARG, { waitUntil: 'commit', timeout: 180_000 })
  .then(() => mark('html committed (headers)'))
  .catch((e) => mark(`html commit failed: ${String(e).slice(0, 60)}`));

page.waitForLoadState('domcontentloaded', { timeout: 180_000 })
  .then(() => mark('domcontentloaded'))
  .catch(() => mark('domcontentloaded did NOT fire (180s)'));

try {
  await page.waitForSelector("[data-id='top.demo']", { timeout: 180_000 });
  mark('app mounted');
} catch {
  mark('app did NOT mount (180s)');
}
await nav.catch(() => {});

// service worker state at the moment the app became usable
const sw = await page.evaluate(async () => {
  if (!('serviceWorker' in navigator)) return { supported: false };
  const reg = await navigator.serviceWorker.getRegistration();
  return {
    supported: true,
    registered: !!reg,
    active: !!reg?.active,
    controlling: !!navigator.serviceWorker.controller,
    scriptURL: navigator.serviceWorker.controller?.scriptURL ?? null,
  };
}).catch(() => ({ supported: 'evaluate failed' }));

const paints = await page.evaluate(() => {
  const out = {};
  for (const e of performance.getEntriesByType('paint')) out[e.name] = Math.round(e.startTime);
  const navEntry = performance.getEntriesByType('navigation')[0];
  if (navEntry) {
    out['nav.responseStart'] = Math.round(navEntry.responseStart);
    out['nav.responseEnd'] = Math.round(navEntry.responseEnd);
    out['nav.domInteractive'] = Math.round(navEntry.domInteractive);
  }
  return out;
}).catch(() => ({}));

console.log(`\nURL: ${URL_ARG}`);
console.log(`total to mount: ${marks.find((m) => m.label.startsWith('app'))?.ms ?? '?'} ms\n`);

console.log('milestones:');
for (const m of marks) console.log(`  ${String(m.ms).padStart(7)} ms  ${m.label}`);

console.log('\npaint / navigation (ms):');
for (const [k, v] of Object.entries(paints)) console.log(`  ${String(v).padStart(7)}  ${k}`);

console.log('\nservice worker:');
console.log(' ', JSON.stringify(sw));

const slow = reqs
  .map((r) => ({ ...r, dur: r.end - r.start }))
  .sort((a, b) => b.dur - a.dur)
  .slice(0, 12);
console.log('\nslowest requests (start → end, duration):');
for (const r of slow) {
  const name = r.url.replace(/^https?:\/\/[^/]+/, '').slice(0, 70) || '/';
  console.log(`  ${String(r.start).padStart(7)} → ${String(r.end).padStart(7)}  ${String(r.dur).padStart(6)} ms  ${name}${r.failed ? ` [${r.failed}]` : ''}`);
}

await page.screenshot({ path: '_shots/cold-start.png' });
await browser.close();
