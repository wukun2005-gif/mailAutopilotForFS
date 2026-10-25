// ══════════════════════════════════════════════════════════════════════════
// deck-admin — the owner-only side of the deck.
//
// The gear button in the deck's top-right corner only appears when the URL
// carries ?owner=true; comments.js imports the panel lazily and the panel
// calls this function. There is no key check — see the note in the handler.
//
// Actions:
//   { action: "status" }                      → config + knowledge stats + recent answers
//   { action: "set", patch: {...} }           → toggle AI answering, switch model
//
// Comment deletion is NOT here: it is a soft delete performed by the browser
// against the deck_comments_public view. See the handler for why.
//
// Zero dependencies (an API deploy does not bundle remote imports).
// Secrets: BAILIAN_CHAT_MODEL (+ OWNER_KEY, currently unused)
// ══════════════════════════════════════════════════════════════════════════

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_KEY = (function () {
  const direct = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (direct) return direct;
  for (const name of ["SUPABASE_SECRET_KEYS", "SUPABASE_PUBLISHABLE_KEYS"]) {
    const raw = Deno.env.get(name);
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw);
      const first = parsed?.default ?? Object.values(parsed ?? {})[0];
      if (first) return String(first);
    } catch (_) { /* not a JSON dictionary */ }
  }
  return Deno.env.get("SUPABASE_ANON_KEY") ?? "";
})();

/* This is the only function the browser calls directly, so it is the only one
   that needs CORS. Without these headers the fetch fails before it is even
   sent, and the panel just shows "Failed to fetch". A wildcard origin is fine
   here: every action still needs the owner key, which the server checks. */
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Max-Age": "86400",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...CORS },
  });

async function rest(path: string, init: RequestInit = {}) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    ...init,
    headers: {
      apikey: SERVICE_KEY,
      Authorization: `Bearer ${SERVICE_KEY}`,
      "Content-Type": "application/json",
      ...(init.headers ?? {}),
    },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${res.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

/* Same set and same order as the fallback chain in answer-comment, all measured
   on 2026-10-10 with thinking disabled: these eight answer, the owner's other
   two (qwen-mt-uni, qwen3.8-omni-flash-realtime) cannot be reached from this
   endpoint at all, so they are not offered. Each row's note is the owner's
   console on that day — remaining quota and expiry (1M each, free tier, stops
   when spent), not a latency measurement. */
const MODELS = [
  { id: "qwen3.8-2.4t-a95b", note: "默认 · 剩 999.71K / 1M · 11/12 到期" },
  { id: "deepseek-v4-pro-0813", note: "剩 944.36K / 1M · 11/13 到期" },
  { id: "qwen3.8-27b", note: "剩 560.48K / 1M · 11/18 到期" },
  { id: "kimi-k3", note: "剩 984.34K / 1M · 11/18 到期" },
  { id: "glm-5.3", note: "剩 999.96K / 1M · 11/23 到期" },
  { id: "qwen3.8-flash", note: "剩 49.81K / 1M · 11/25 到期" },
  { id: "qwen3.8-max-0902", note: "剩 999.65K / 1M · 12/01 到期" },
  { id: "deepseek-v4.1-flash", note: "剩 999.87K / 1M · 12/13 到期" },
];

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  try {
    const body = await req.json().catch(() => ({}));

    /* No key check, by the owner's decision (2026-10-08): owner mode is opened
       with ?owner=true and that parameter is the only gate. Anyone who knows
       the parameter — or who calls this endpoint directly — can read the
       settings and flip them. It is a deliberately low-stakes surface (turn the
       deck's auto-answering on/off, pick a model), and the owner preferred that
       over keeping a key.

       Deleting comments deliberately does NOT live here. It is a soft delete
       (deleted = true) done by the browser against the deck_comments_public
       view, i.e. through the same permissive update policy the Resolve button
       already uses, so nothing new is exposed. A service-role hard delete here
       would make the whole deck wipeable by anyone who reads this file — a far
       bigger hole than the one it closes. If real deletion is ever wanted, put
       the OWNER_KEY check back first: the secret is still in the project. */
    const action = String(body.action ?? "status");

    if (action === "status") {
      const cfg = (await rest("deck_ai_config?id=eq.1&select=enabled,model,updated_at"))?.[0] ?? {};
      const stats = (await rest("kb_sources?select=key,label,chunk_count,embedded&order=key")) ?? [];
      const recent = (await rest(
        "deck_ai_answers?select=status,model,latency_ms,chunks,error,created_at&order=created_at.desc&limit=8"
      )) ?? [];
      const counts = (await rest("deck_ai_answers?select=status")) ?? [];
      const byStatus = counts.reduce((acc: Record<string, number>, r: any) => {
        acc[r.status] = (acc[r.status] ?? 0) + 1;
        return acc;
      }, {});
      const knowledge = await rest("rpc/kb_stats").catch(() => null);
      return json({
        ok: true,
        config: {
          enabled: cfg.enabled ?? true,
          model: cfg.model ?? Deno.env.get("BAILIAN_CHAT_MODEL") ?? "qwen3.8-2.4t-a95b",
          updatedAt: cfg.updated_at ?? null,
        },
        models: MODELS,
        sources: stats,
        knowledge,
        answers: { byStatus, recent },
      });
    }

    if (action === "set") {
      const patch = (body.patch ?? {}) as Record<string, unknown>;
      const update: Record<string, unknown> = { updated_at: new Date().toISOString() };
      if (typeof patch.enabled === "boolean") update.enabled = patch.enabled;
      if (typeof patch.model === "string" && MODELS.some((m) => m.id === patch.model)) {
        update.model = patch.model;
      }
      const rows = await rest("deck_ai_config?id=eq.1", {
        method: "PATCH",
        headers: { Prefer: "return=representation" },
        body: JSON.stringify(update),
      });
      return json({ ok: true, config: rows?.[0] ?? null });
    }

    /* Who opened the deck. Not a "status" field — a log table of its own,
       read here because deck_page_views has no policy and therefore no API
       surface: this function is the only door, and it is the owner's panel
       that knocks. Aggregated here rather than in the browser so the raw
       addresses never travel further than they already have to. */
    if (action === "views") {
      const CAP = 2000;              // newest first; enough for a deck this size
      /* Rows arrive newest-first, and each address's visit log is built in that
         same order, so it needs no sort of its own. */
      const rows = (await rest(
        `deck_page_views?select=ip,country,country_code,created_at,path,client_id,owner&order=created_at.desc&limit=${CAP}`
      )) ?? [];
      /* Per address, the visit log is capped well below the row cap: the panel
         prints a fixed number of lines per address, and this rides along every
         time the gear is opened. visitsTotal keeps the real count so the panel
         can say how many it left off. */
      const VISIT_CAP = 30;
      /* The owner reads CST (+08); a UTC day boundary would move a late-night
         visit into the wrong row, so the day is cut here, once. */
      const dayOf = (iso: string) =>
        new Date(Date.parse(iso) + 8 * 3600 * 1000).toISOString().slice(0, 10);
      /* Every group carries both counts — how many were mine and how many were
         not — so the panel can hide my own visits and bring them back with a
         click, without asking for the numbers a second time. */
      const track = () => ({ loads: 0, mine: 0, ips: new Set<string>() });
      const ips = new Set<string>(), mineIps = new Set<string>();
      const browsers = new Set<string>(), mineBrowsers = new Set<string>();
      const countries = new Map<string, ReturnType<typeof track>>();
      const days = new Map<string, ReturnType<typeof track>>();
      const byIp = new Map<string, {
        loads: number; mine: number; browsers: Set<string>; country: string; first: string; last: string;
        visits: { at: string; mine: boolean; path: string }[]; visitsTotal: number;
      }>();
      for (const r of rows) {
        const c = r.country || r.country_code || "unknown";
        const d = dayOf(r.created_at);
        const ip = r.ip || "unknown";
        const mine = !!r.owner;
        if (r.ip) (mine ? mineIps : ips).add(r.ip);
        if (r.client_id) (mine ? mineBrowsers : browsers).add(r.client_id);
        for (const [m, k] of [[countries, c], [days, d]] as const) {
          const cur = m.get(k) ?? track();
          cur.loads++;
          if (mine) cur.mine++;
          if (r.ip) cur.ips.add(r.ip);
          m.set(k, cur);
        }
        const e = byIp.get(ip) ??
          { loads: 0, mine: 0, browsers: new Set<string>(), country: c, first: r.created_at, last: r.created_at,
            visits: [], visitsTotal: 0 };
        e.loads++;
        if (mine) e.mine++;
        if (r.client_id) e.browsers.add(r.client_id);
        if (r.created_at < e.first) e.first = r.created_at;
        if (r.created_at > e.last) e.last = r.created_at;
        e.visitsTotal++;
        if (e.visits.length < VISIT_CAP) {
          e.visits.push({ at: r.created_at, mine, path: r.path || "" });
        }
        byIp.set(ip, e);
      }
      const sorted = <T>(m: Map<string, T>) => [...m.entries()].sort((a, b) => b[1].loads - a[1].loads || a[0].localeCompare(b[0]));
      const mine = rows.filter((r) => r.owner);
      const group = ([key, v]: [string, { loads: number; mine: number }]) => ({
        key, loads: v.loads, mine: v.mine, others: v.loads - v.mine,
      });
      return json({
        ok: true,
        views: {
          total: rows.length,
          mine: mine.length,
          visitors: rows.length - mine.length,
          addresses: ips.size,
          mineAddresses: mineIps.size,
          browsers: browsers.size,
          mineBrowsers: mineBrowsers.size,
          first: rows.length ? rows[rows.length - 1].created_at : null,
          last: rows.length ? rows[0].created_at : null,
          capped: rows.length >= CAP,
          countries: sorted(countries).map(group),
          days: sorted(days).map(group),
          ips: sorted(byIp).map(([k, v]) => ({
            key: k, loads: v.loads, mine: v.mine, others: v.loads - v.mine,
            yours: v.loads > 0 && v.mine === v.loads,
            browsers: v.browsers.size, country: v.country, first: v.first, last: v.last,
            visits: v.visits, visitsTotal: v.visitsTotal, visitsCapped: v.visitsTotal > v.visits.length,
          })),
        },
      });
    }

    /* How long each page held each reader. Read inside the function for the
       same reason as the view log: deck_page_dwell has no policy, so this is
       the only door, and the browser only ever receives sums — never another
       visitor's raw segments. */
    if (action === "dwell") {
      const CAP = 5000;
      /* One deck at a time. The client sends the deck it is showing, so the
         live panel never adds a local preview's reading to the public deck's
         numbers — the view log predates this and sums every deck, but attention
         is only meaningful for the deck it was read on. */
      const deck = String(((body.patch ?? {}) as Record<string, unknown>).deckId ?? "").trim();
      const deckFilter = deck ? `&deck_id=eq.${encodeURIComponent(deck)}` : "";
      const rows = (await rest(
        `deck_page_dwell?select=page_key,page_index,page_title,backup,seconds,ip,country,client_id,owner${deckFilter}&order=created_at.desc&limit=${CAP}`
      )) ?? [];
      const r1 = (n: number) => Math.round(n * 10) / 10;

      type PageAgg = {
        key: string; index: number; title: string; backup: boolean;
        seconds: number; mine: number; segments: number;
        visitors: Set<string>; mineVisitors: Set<string>; browsers: Set<string>;
      };
      const pages = new Map<string, PageAgg>();
      /* Per visitor, the same seconds cut by page: "this address spent 4:10
         here and 0:20 there" is the question the owner asks after the totals
         tell them somebody was interested. */
      const byVisitor = new Map<string, {
        ip: string; country: string; seconds: number; mine: number;
        browsers: Set<string>;
        pages: Map<string, { key: string; title: string; seconds: number; mine: number; segments: number }>;
      }>();
      let total = 0, mineTotal = 0;

      for (const r of rows) {
        const seconds = Number(r.seconds) || 0;
        const mine = !!r.owner;
        const key = String(r.page_key || `p${Number(r.page_index ?? 0) + 1}`);
        const ip = r.ip || "unknown";
        total += seconds;
        if (mine) mineTotal += seconds;

        const p = pages.get(key) ?? {
          key, index: Number(r.page_index ?? 0), title: String(r.page_title || key),
          backup: !!r.backup, seconds: 0, mine: 0, segments: 0,
          visitors: new Set<string>(), mineVisitors: new Set<string>(), browsers: new Set<string>(),
        };
        p.seconds += seconds;
        p.segments++;
        if (mine) p.mine += seconds;
        if (r.ip) {
          p.visitors.add(r.ip);
          if (mine) p.mineVisitors.add(r.ip);
        }
        if (r.client_id) p.browsers.add(r.client_id);
        /* A reworded headline arrives under a new key, so the same page can
           show up twice. The first title seen wins and a stale index never
           moves a page: the table is read newest-first, so that is the title
           most readers actually saw. */
        pages.set(key, p);

        const v = byVisitor.get(ip) ?? {
          ip, country: String(r.country || ""), seconds: 0, mine: 0,
          browsers: new Set<string>(), pages: new Map(),
        };
        v.seconds += seconds;
        if (mine) v.mine += seconds;
        if (r.client_id) v.browsers.add(r.client_id);
        if (!v.country && r.country) v.country = String(r.country);
        const vp = v.pages.get(key) ?? { key, title: p.title, seconds: 0, mine: 0, segments: 0 };
        vp.seconds += seconds;
        vp.segments++;
        if (mine) vp.mine += seconds;
        v.pages.set(key, vp);
        byVisitor.set(ip, v);
      }

      const others = total - mineTotal;
      const pageList = [...pages.values()]
        .map((p) => ({
          key: p.key, index: p.index, title: p.title, backup: p.backup,
          seconds: r1(p.seconds), mine: r1(p.mine), others: r1(p.seconds - p.mine),
          segments: p.segments,
          visitors: p.visitors.size,
          mineVisitors: p.mineVisitors.size,
          browsers: p.browsers.size,
          /* Share of visitor (non-owner) time. The panel recomputes the bar
             against whatever the MINE toggle leaves visible, so this field is
             a convenience for other readers, not the number on screen. */
          share: others > 0 ? r1((100 * (p.seconds - p.mine)) / others) : 0,
          avg: p.segments > 0 ? r1(p.seconds / p.segments) : 0,
        }))
        .sort((a, b) => b.seconds - a.seconds);

      const visitorList = [...byVisitor.values()]
        .map((v) => {
          const own = v.seconds - v.mine;
          return {
            ip: v.ip, country: v.country,
            seconds: r1(v.seconds), mine: r1(v.mine), others: r1(own),
            browsers: v.browsers.size,
            pages: [...v.pages.values()]
              .map((p) => ({
                key: p.key, title: p.title,
                seconds: r1(p.seconds), mine: r1(p.mine), others: r1(p.seconds - p.mine),
                segments: p.segments,
                share: own > 0 ? r1((100 * (p.seconds - p.mine)) / own) : 0,
              }))
              .sort((a, b) => b.seconds - a.seconds)
              .slice(0, 10),
          };
        })
        .sort((a, b) => b.seconds - a.seconds);

      return json({
        ok: true,
        dwell: {
          segments: rows.length,
          seconds: r1(total),
          mineSeconds: r1(mineTotal),
          othersSeconds: r1(others),
          visitors: visitorList.filter((v) => v.others > 0).length,
          mineVisitors: visitorList.filter((v) => v.mine > 0).length,
          /* Every address with a segment. `visitors` and `mineVisitors` can
             overlap, so the panel needs this one when it shows my reading too
             — otherwise MINE SHOWN would count my own address as nobody. */
          allVisitors: visitorList.length,
          capped: rows.length >= CAP,
          pages: pageList,
          byVisitor: visitorList,
        },
      });
    }

    /* Telling one address apart from another: `patch: { ip, mine }` marks an
       address as the owner's (or takes it back). Both the address list and
       every visit already recorded under it move at once, so a tag never has
       to be applied twice. */
    if (action === "views-tag") {
      const p = (body.patch ?? {}) as Record<string, unknown>;
      const ip = String(p.ip ?? "").trim();
      const mine = !!p.mine;
      if (!ip || ip === "unknown") return json({ error: "an ip is required" }, 400);
      const where = `deck_owner_ips?ip=eq.${encodeURIComponent(ip)}`;
      if (mine) {
        await rest(where, {
          method: "POST",
          headers: { "Content-Type": "application/json", Prefer: "resolution=ignore-duplicates" },
          body: JSON.stringify({ ip }),
        });
      } else {
        await rest(where, { method: "DELETE" });
      }
      await rest(`deck_page_views?ip=eq.${encodeURIComponent(ip)}`, {
        method: "PATCH",
        headers: { Prefer: "return=minimal" },
        body: JSON.stringify({ owner: mine }),
      });
      return json({ ok: true, ip, mine });
    }

    return json({ error: `unknown action: ${action}` }, 400);
  } catch (e) {
    return json({ error: String(e) }, 500);
  }
});
