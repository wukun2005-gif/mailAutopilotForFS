#!/usr/bin/env node
/* ══════════════════════════════════════════════════════════════════════════
   Fold dist-single/ into one self-contained index.html.

   A library page is imported as a single file, so the page build cannot ship
   `assets/*.js` next to it. This inlines the module script and the stylesheet,
   then deletes everything else so nothing can be referenced that won't exist.

   Run after: VITE_MOCK_MODE=inpage npx vite build -c vite.page.config.ts
   ══════════════════════════════════════════════════════════════════════════ */

import { readFileSync, writeFileSync, rmSync, readdirSync, existsSync, statSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DIR = resolve(ROOT, process.argv[2] || 'dist-single');
const HTML = resolve(DIR, 'index.html');

if (!existsSync(HTML)) {
  console.error(`no index.html in ${DIR} — build first`);
  process.exit(1);
}

let html = readFileSync(HTML, 'utf8');
const before = html.length;

const CSS = /<link[^>]+rel="stylesheet"[^>]*href="\.\/([^"]+\.css)"[^>]*>/g;
const JS = /<script[^>]+src="\.\/([^"]+\.js)"[^>]*><\/script>/g;

let cssCount = 0;
html = html.replace(CSS, (_m, href) => {
  cssCount++;
  return `<style>\n${readFileSync(resolve(DIR, href), 'utf8')}\n</style>`;
});

let jsCount = 0;
html = html.replace(JS, (_m, src) => {
  jsCount++;
  // A literal </script> inside the bundle would end the tag early.
  const code = readFileSync(resolve(DIR, src), 'utf8').replace(/<\/script>/gi, '<\\/script>');
  return `<script type="module">\n${code}\n</script>`;
});

if (!jsCount || !cssCount) {
  console.error(`inlined ${jsCount} js / ${cssCount} css — bundle references look different, aborting`);
  process.exit(1);
}
// No structural check here on purpose: the inlined bundle itself contains
// strings like `rel="stylesheet"` and `./assets/`, so any regex over the final
// document fires on our own payload. Correctness is proven by loading the page
// (scripts/verify-library-page.mjs), not by grepping it.

writeFileSync(HTML, html);

for (const entry of readdirSync(DIR)) {
  if (entry === 'index.html') continue;
  rmSync(resolve(DIR, entry), { recursive: true, force: true });
}

const kb = Math.round(statSync(HTML).size / 1024);
console.log(`inlined ${jsCount} script(s) + ${cssCount} stylesheet(s): ${before} → ${html.length} chars`);
console.log(`dist-single/index.html is now ${kb} kB and self-contained`);
