// ══════════════════════════════════════════════════════════════════════════
// page-view — one row per deck page load: IP, country, when, how often.
//
// The deck calls this with `keepalive` fetch as soon as it has booted. It
// sends only its own identity key and the URL; the address and the country
// come from the request headers here, because a browser cannot be asked for
// its own IP.
//
// Header order matters. Behind Supabase's gateway the client address may
// arrive under several names depending on the year the project was created
// and what sits in front of it, so every candidate is tried and the one that
// worked is recorded in `hdr` — a row whose IP is empty tells you exactly
// which header to read instead of leaving you guessing.
//
// Country: CDN header first (free, no round trip). If it is missing, one
// call to ipwho.is (https, no key, no account) gets the country for that IP.
// If that also fails the row is still written — a visit with an unknown
// country is worth more than no row at all.
//
// Zero dependencies (an API deploy does not bundle remote imports).
// Secrets: none — it uses the project's own injected service key.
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

async function rest(path: string) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    headers: {
      apikey: SERVICE_KEY,
      Authorization: `Bearer ${SERVICE_KEY}`,
      "Content-Type": "application/json",
    },
    signal: AbortSignal.timeout(2500),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${res.status} ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : null;
}

/* Every name the client address has ever arrived under, in the order they
   are worth trying. `x-forwarded-for` is a list — the visitor is the first
   entry, the proxies come after. */
const IP_HEADERS = ["cf-connecting-ip", "x-real-ip", "x-forwarded-for", "true-client-ip"];
/* Cloudflare's country code, plus the equivalents from other edges. */
const CC_HEADERS = ["cf-ipcountry", "x-vercel-ip-country", "x-country-code", "x-appengine-country", "cloudfront-viewer-country"];

function firstHeader(req: Request, names: string[]): { value: string; name: string } {
  const picked: Record<string, string> = {};
  for (const n of names) {
    const v = (req.headers.get(n) ?? "").trim();
    if (v) picked[n] = v;
  }
  for (const n of names) {
    const v = picked[n];
    if (!v) continue;
    const first = n === "x-forwarded-for" ? (v.split(",")[0] ?? "").trim() : v;
    if (first && first !== "unknown") return { value: first, name: n };
  }
  return { value: "", name: "" };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });

  let body: Record<string, unknown> = {};
  try { body = await req.json(); } catch (_) { /* no body — still a view */ }

  const ipFrom = firstHeader(req, IP_HEADERS);
  const ccFrom = firstHeader(req, CC_HEADERS);
  let ip = ipFrom.value;
  let countryCode = ccFrom.value.toUpperCase() === "XX" || ccFrom.value.toUpperCase() === "T1" ? "" : ccFrom.value;
  let country = "";

  /* One lookup, only when a header left something out. ipwho.is answers with
     the caller's own address when given no IP, which here would be this
     function's egress IP rather than the reader's — so an empty `ip` is
     never passed to it as "no argument", only an actual address. */
  if ((!countryCode || !ip) && ip) {
    try {
      const res = await fetch(`https://ipwho.is/${encodeURIComponent(ip)}`, {
        signal: AbortSignal.timeout(2500),
      });
      const geo = await res.json();
      if (geo && geo.success !== false) {
        if (!countryCode) countryCode = String(geo.country_code ?? "").trim();
        country = String(geo.country ?? "").trim();
        if (!ip && geo.ip) ip = String(geo.ip);
      }
    } catch (_) { /* the row still gets written, country left blank */ }
  }

  /* Whose visit this is. Two answers, and either one is enough: the page
     admits it when it was opened with ?owner=true, and the address is one the
     owner marked as theirs by clicking it in the panel — which covers the
     ordinary case, where the owner browses the deck with no flag in the URL. */
  let owner = body.owner === true;
  if (ip && !owner) {
    try {
      const mine = await rest(`deck_owner_ips?ip=eq.${encodeURIComponent(ip)}&select=ip&limit=1`);
      owner = Array.isArray(mine) && mine.length > 0;
    } catch (_) { /* logged unmarked rather than not logged */ }
  }

  /* ── a batch of page segments rather than a load ──
     Same request, same identity resolution above; what changes is the table
     it lands in. The deck buffers one segment per page and sends them every
     15 seconds plus once on the way out, so this is three or four calls per
     visit instead of one per page.

     A duplicate delivery must not count twice, so the batch is written with
     `resolution=ignore-duplicates` against the unique (visit_id, seq) index.
     That is also why the client never reuses a seq: the number is the
     idempotency key, not a counter to be repaired. */
  if (Array.isArray(body.dwell)) {
    const visitId = String(body.visitId ?? "").slice(0, 120);
    if (!visitId) return json({ ok: false, error: "visitId is required" }, 200);

    const rows: Record<string, unknown>[] = [];
    for (const raw of (body.dwell as unknown[]).slice(0, 60)) {
      const seg = (raw ?? {}) as Record<string, unknown>;
      const seq = Number(seg.seq);
      if (!Number.isFinite(seq) || seq < 0 || seq > 100000) continue;
      const seconds = Number(seg.seconds);
      const index = Number(seg.pageIndex);
      rows.push({
        visit_id: visitId,
        seq: Math.trunc(seq),
        deck_id: String(body.deckId ?? "default").slice(0, 120),
        page_key: String(seg.pageKey ?? "").slice(0, 64) || null,
        page_index: Number.isFinite(index) ? Math.trunc(index) : null,
        page_title: String(seg.pageTitle ?? "").slice(0, 160) || null,
        backup: seg.backup === true,
        /* Clamped, not rejected: a clock that jumped or a tab that was
           throttled should not be able to own the average. */
        seconds: Number.isFinite(seconds) ? Math.min(3600, Math.max(0, Math.round(seconds * 10) / 10)) : 0,
        ip: ip.slice(0, 60) || null,
        country_code: countryCode.slice(0, 8) || null,
        country: country.slice(0, 80) || null,
        client_id: typeof body.clientId === "string" ? body.clientId.slice(0, 80) : null,
        owner,
      });
    }
    if (!rows.length) return json({ ok: true, written: 0 }, 200);

    try {
      /* on_conflict is not optional. PostgREST resolves `ignore-duplicates`
         against the primary key unless told otherwise, and the primary key here
         is a generated uuid — so without naming (visit_id, seq) the duplicate
         fails the unique index with a 409 instead of being dropped. */
      const res = await fetch(`${SUPABASE_URL}/rest/v1/deck_page_dwell?on_conflict=visit_id,seq`, {
        method: "POST",
        headers: {
          apikey: SERVICE_KEY,
          Authorization: `Bearer ${SERVICE_KEY}`,
          "Content-Type": "application/json",
          Prefer: "resolution=ignore-duplicates,return=minimal",
        },
        body: JSON.stringify(rows),
        signal: AbortSignal.timeout(4000),
      });
      if (!res.ok) return json({ ok: false, status: res.status, detail: (await res.text()).slice(0, 300) }, 200);
    } catch (e) {
      /* A lost segment is not an error the deck may see, and the client does
         not retry it: the batch is emptied before the request is made, so the
         worst case is one 15-second gap. Holding unsent segments until a
         later tick would grow the buffer for the rest of the session on a
         network that never recovers. */
      return json({ ok: false, error: String(e).slice(0, 200) }, 200);
    }
    return json({ ok: true, written: rows.length }, 200);
  }

  const row = {
    deck_id: String(body.deckId ?? "default").slice(0, 120),
    path: typeof body.path === "string" ? body.path.slice(0, 300) : null,
    ip: ip.slice(0, 60) || null,
    country_code: countryCode.slice(0, 8) || null,
    country: country.slice(0, 80) || null,
    client_id: typeof body.clientId === "string" ? body.clientId.slice(0, 80) : null,
    user_agent: (req.headers.get("user-agent") ?? "").slice(0, 300) || null,
    owner,
    hdr: {
      ip: ipFrom.name || null,
      cc: ccFrom.name || null,
      names: IP_HEADERS.concat(CC_HEADERS).filter((n) => req.headers.has(n)),
    },
  };

  try {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/deck_page_views`, {
      method: "POST",
      headers: {
        apikey: SERVICE_KEY,
        Authorization: `Bearer ${SERVICE_KEY}`,
        "Content-Type": "application/json",
        Prefer: "return=minimal",
      },
      body: JSON.stringify(row),
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) return json({ ok: false, status: res.status, detail: (await res.text()).slice(0, 300) }, 200);
  } catch (e) {
    /* Never surface an error to the deck: a failed log must look like a
       successful one from the caller's side, or the console shows it. */
    return json({ ok: false, error: String(e).slice(0, 200) }, 200);
  }

  return json({ ok: true }, 200);
});
