#!/usr/bin/env node
/**
 * page-dwell — which pages held a reader, and for how long.
 *
 * The view log says somebody opened the deck. This one says where their
 * attention went: one row per page segment, written by the page-view Edge
 * Function from batches the deck sends every 15s and once on the way out.
 *
 * Prints three blocks:
 *
 *   1  summary          time read, segments, addresses, mine vs visitors
 *   2  by page          seconds, share of the total, visitors, per-visit mean
 *   3  by visitor       each address, then its top pages
 *
 * A second here is time with the tab visible on that page: the client pauses
 * on hidden, drops segments under 0.4s, and the server clamps at 3,600s.
 *
 * Usage:
 *   node scripts/page-dwell.mjs                     # visitors only (mine excluded)
 *   node scripts/page-dwell.mjs --all               # include my own reading
 *   node scripts/page-dwell.mjs --deck mail-autopilot-fs   # one deck only
 *   node scripts/page-dwell.mjs --since 2026-10-08  # rows on or after that date
 *   node scripts/page-dwell.mjs --top 12            # pages and addresses shown
 *   node scripts/page-dwell.mjs --json              # raw rows for piping
 *
 * Requires SUPABASE_PAT in the environment or in .env (never committed).
 * No network beyond the Supabase Management API; no writes.
 */

import { readFileSync } from 'node:fs';

const REF = 'ifiqhyzcklwueqsijtnq';
const API = `https://api.supabase.com/v1/projects/${REF}/database/query`;

/* PAT comes from the environment first, then .env — .env keys are written
   with spaces around the =, so it is split by hand rather than parsed. */
const patFromDotEnv = (() => {
  try {
    const line = readFileSync('.env', 'utf8').split('\n').find((l) => /^\s*SUPABASE_PAT\s*=/.test(l));
    return line ? line.replace(/^\s*SUPABASE_PAT\s*=\s*/, '').trim() : '';
  } catch { return ''; }
})();
const PAT = process.env.SUPABASE_PAT || patFromDotEnv;
if (!PAT) {
  console.error('SUPABASE_PAT is not set (environment or .env).');
  process.exit(1);
}

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(name);
  return i > -1 ? args[i + 1] : fallback;
};
const sinceRaw = flag('--since', null);
/* The value is interpolated into the SQL below, so it has to look like a date
   and nothing else. */
const since = sinceRaw && /^\d{4}-\d{2}-\d{2}$/.test(sinceRaw) ? sinceRaw : null;
if (sinceRaw && !since) {
  console.error('--since wants YYYY-MM-DD (got: ' + sinceRaw + ')');
  process.exit(1);
}
const top = Number(flag('--top', 10)) || 10;
const deck = flag('--deck', null);
/* Interpolated into SQL, so it has to look like a deck id and nothing else. */
if (deck && !/^[A-Za-z0-9._-]{1,120}$/.test(deck)) {
  console.error('--deck wants letters, digits, dot, dash or underscore (got: ' + deck + ')');
  process.exit(1);
}
const withMine = args.includes('--all');
const asJson = args.includes('--json');

const TZ_OFFSET = 8 * 60 * 60 * 1000;
const cst = (iso) => {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(+d)) return String(iso);
  return new Date(d.getTime() + TZ_OFFSET).toISOString().replace('T', ' ').slice(0, 19);
};

async function sql(query) {
  const res = await fetch(API, {
    method: 'POST',
    headers: { Authorization: `Bearer ${PAT}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query }),
  });
  const body = await res.json();
  if (!res.ok || body.message) {
    console.error('query failed:', body.message ?? res.status);
    process.exit(1);
  }
  return body;
}

const where = [
  deck ? `deck_id = '${deck}'` : null,
  since ? `created_at >= '${since} 00:00:00+08'::timestamptz` : null,
  withMine ? null : 'owner = false',
].filter(Boolean).join(' and ');

const rows = await sql(
  `select deck_id, page_key, page_index, page_title, backup, seconds, ip, country, client_id, owner, created_at
   from deck_page_dwell ${where ? 'where ' + where : ''}
   order by created_at desc limit 5000`
);

if (asJson) {
  console.log(JSON.stringify({ rows }, null, 2));
  process.exit(0);
}

const mmss = (n) => {
  const t = Math.round(Number(n) || 0);
  return t >= 60 ? `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}` : `${t}s`;
};

/* ── aggregate ───────────────────────────────────────────────────────────── */
const pages = new Map();
const visitors = new Map();
let total = 0;

for (const r of rows) {
  const seconds = Number(r.seconds) || 0;
  const key = r.page_key || `p${Number(r.page_index ?? 0) + 1}`;
  const ip = r.ip || '(unknown)';
  total += seconds;

  const p = pages.get(key) ?? {
    key, index: Number(r.page_index ?? 0), title: r.page_title || key,
    backup: !!r.backup, seconds: 0, segments: 0,
    ips: new Set(), browsers: new Set(),
  };
  p.seconds += seconds;
  p.segments++;
  if (r.ip) p.ips.add(r.ip);
  if (r.client_id) p.browsers.add(r.client_id);
  pages.set(key, p);

  const v = visitors.get(ip) ?? { ip, country: r.country || '', seconds: 0, pages: new Map() };
  v.seconds += seconds;
  if (!v.country && r.country) v.country = r.country;
  const vp = v.pages.get(key) ?? { key, title: p.title, seconds: 0, segments: 0 };
  vp.seconds += seconds;
  vp.segments++;
  v.pages.set(key, vp);
  visitors.set(ip, v);
}

const pageList = [...pages.values()].sort((a, b) => b.seconds - a.seconds);
const visitorList = [...visitors.values()].sort((a, b) => b.seconds - a.seconds);

/* ── summary ─────────────────────────────────────────────────────────────── */
console.log('══ page dwell ═══════════════════════════════════════════════');
console.log(`  time read    ${mmss(total)}`);
console.log(`  segments     ${rows.length}`);
console.log(`  addresses    ${visitorList.length}`);
console.log(`  pages read   ${pageList.length}`);
if (deck) console.log(`  deck         ${deck}`);
if (since) console.log(`  window       since ${since} (CST)`);
if (rows.length >= 5000) console.log('  note         newest 5,000 segments only');
const decks = new Set(rows.map((r) => r.deck_id));
if (!deck && decks.size > 1) {
  console.log(`  note         ${decks.size} decks mixed (${[...decks].join(', ')}) — pass --deck <id> to isolate one`);
}

/* ── by page ─────────────────────────────────────────────────────────────── */
console.log('\n── by page ─────────────────────────────────────────────────');
const WIDTH = 22;
pageList.slice(0, top).forEach((p) => {
  const share = total > 0 ? p.seconds / total : 0;
  const bar = '█'.repeat(Math.max(1, Math.round(share * WIDTH)));
  const name = `${p.index + 1}. ${p.title}${p.backup ? ' [backup]' : ''}`;
  console.log(
    '  ' + name.slice(0, 46).padEnd(48) +
    String(mmss(p.seconds)).padStart(6) +
    `  ${String(Math.round(share * 100)).padStart(3)}%  ${bar.padEnd(WIDTH)}` +
    `  ${String(p.ips.size).padStart(3)} addr  ~${mmss(p.seconds / p.segments)}/visit`
  );
});
if (pageList.length > top) console.log(`  …and ${pageList.length - top} more pages`);

/* ── by visitor ──────────────────────────────────────────────────────────── */
console.log('\n── by visitor ──────────────────────────────────────────────');
visitorList.slice(0, top).forEach((v) => {
  console.log(`  ${v.ip.padEnd(34)} ${String(mmss(v.seconds)).padStart(6)}  ${v.country || '??'}`);
  [...v.pages.values()]
    .sort((a, b) => b.seconds - a.seconds)
    .slice(0, 3)
    .forEach((p) => {
      const share = v.seconds > 0 ? p.seconds / v.seconds : 0;
      console.log(`      ${mmss(p.seconds).padStart(6)}  ${String(Math.round(share * 100)).padStart(3)}%  ${p.title}`);
    });
});
if (visitorList.length > top) console.log(`  …and ${visitorList.length - top} more addresses`);
if (!withMine) console.log('\n  note: my own reading is excluded — pass --all to include it.');
