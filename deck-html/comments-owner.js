/* ══════════════════════════════════════════════════════════════════════════
   Owner panel — the gear in the top-right corner.

   Loaded only when ?owner=true is in the URL (comments.js imports this module
   lazily), so a reader never even downloads it. Every call goes to the
   deck-admin Edge Function. There is no key: the parameter is the whole gate,
   which is what the owner asked for — see the note in comments.js.

   What the owner gets:
     · a Delete control on EVERY comment, not just their own (comments.js)
     · switch AI answering on/off (takes effect on the next comment, no deploy)
     · pick which model answers
     · see the knowledge base and the last few answers, with latency and model
   ══════════════════════════════════════════════════════════════════════════ */

const STATE = { config: {}, models: [], sources: [], knowledge: null, answers: null, views: null, dwell: null, showMine: false };

/* Timestamps arrive as UTC; the owner reads them in CST (+08), so the shift
   lives here rather than in three places. */
const cstFmt = (iso, len) => {
  if (!iso) return '—';
  const t = new Date(iso).getTime() + 8 * 3600 * 1000;
  if (Number.isNaN(t)) return String(iso);
  return new Date(t).toISOString().replace('T', ' ').slice(0, len);
};

/* One visit carries the seconds. Several loads land inside the same minute
   (the owner opening ?owner= and the bare page at once), and to the minute
   those lines read as copies of each other. The range lines stay on the minute
   — they are a span, not a list. */
const cst = (iso) => cstFmt(iso, 16);

/* The panel is opened by ?owner=true in the URL, so no key travels with these
   calls — see the note in comments.js: this is obscurity, not authentication,
   which is what the owner asked for. */
export function mount({ config, deckId }) {
  const ENDPOINT = `${(config.supabaseUrl || '').replace(/\/+$/, '')}/functions/v1/deck-admin`;

  async function admin(action, patch) {
    const r = await fetch(ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.supabaseAnonKey}`,
        apikey: config.supabaseAnonKey,
      },
      body: JSON.stringify({ action, patch }),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
    return data;
  }

  /* ── gear button, sitting next to the Comments button ── */
  const gear = document.createElement('button');
  gear.id = 'cmtgear';
  gear.type = 'button';
  gear.title = 'Owner settings (only you see this)';
  gear.textContent = '⚙';
  document.body.appendChild(gear);

  const panel = document.createElement('div');
  panel.id = 'cmtadmin';
  panel.innerHTML = `
    <div class="ah">
      <h3>Owner settings</h3>
      <button class="ax" type="button" title="Close">✕</button>
    </div>
    <div class="abody"></div>`;
  document.body.appendChild(panel);

  const body = panel.querySelector('.abody');
  panel.querySelector('.ax').addEventListener('click', () => panel.classList.remove('on'));
  gear.addEventListener('click', async () => {
    const open = panel.classList.toggle('on');
    if (open) await refresh();
  });
  ['pointerdown', 'click'].forEach((t) => {
    panel.addEventListener(t, (e) => e.stopPropagation());
  });

  function row(label, value, extra) {
    const r = document.createElement('div');
    r.className = 'arow';
    const l = document.createElement('span'); l.className = 'al'; l.textContent = label;
    const v = document.createElement('span'); v.className = 'av'; v.textContent = value;
    r.appendChild(l); r.appendChild(v);
    if (extra) r.appendChild(extra);
    return r;
  }

  function render() {
    body.innerHTML = '';

    /* Readers read time, not counts: 3:20 on one page says more than nine
       loads across the deck. Both the per-page chart and the per-address
       lines use the same formatter and the same MINE rule, which is why they
       are resolved once here rather than inside each block. */
    const mmss = (s2) => {
      const t = Math.round(Number(s2) || 0);
      return t >= 60 ? `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}` : `${t}s`;
    };
    const dw = STATE.dwell;
    const showMineD = !!STATE.showMine;
    const dwValue = (g) => (showMineD ? g.seconds : g.others);

    /* ── AI answering on/off ── */
    const on = !!STATE.config.enabled;
    const toggle = document.createElement('button');
    toggle.className = 'atoggle' + (on ? ' on' : '');
    toggle.type = 'button';
    toggle.textContent = on ? 'ON' : 'OFF';
    toggle.addEventListener('click', async () => {
      toggle.disabled = true;
      try {
        const res = await admin('set', { enabled: !on });
        STATE.config = { ...STATE.config, ...(res.config || {}) };
        render();
      } catch (e) {
        alert('Could not change that: ' + e.message);
        toggle.disabled = false;
      }
    });
    body.appendChild(row('AI answers comments', '', toggle));

    /* ── model picker ── */
    const sel = document.createElement('select');
    sel.className = 'aselect';
    (STATE.models || []).forEach((m) => {
      const o = document.createElement('option');
      o.value = m.id;
      o.textContent = m.note ? `${m.id} — ${m.note}` : m.id;
      if (m.id === STATE.config.model) o.selected = true;
      sel.appendChild(o);
    });
    sel.addEventListener('change', async () => {
      sel.disabled = true;
      try {
        const res = await admin('set', { model: sel.value });
        STATE.config = { ...STATE.config, ...(res.config || {}) };
      } catch (e) {
        alert('Could not change the model: ' + e.message);
      } finally {
        sel.disabled = false;
      }
    });
    body.appendChild(row('Model', '', sel));

    /* ── knowledge base ── */
    const k = STATE.knowledge || {};
    const kbLine = `${k.chunks ?? '?'} chunks · ${k.embedded ?? '?'} embedded · ${((k.chars ?? 0) / 1000).toFixed(0)}k chars`;
    body.appendChild(row('Knowledge base', kbLine));
    (STATE.sources || []).forEach((s) => {
      const r = document.createElement('div');
      r.className = 'asub';
      r.textContent = `${s.label} — ${s.chunk_count} chunks${s.embedded ? '' : ' (not embedded)'}`;
      body.appendChild(r);
    });

    /* ── page views: who opened the deck, from where, how often ──
       My own visits are counted apart and hidden by default, so what is left
       reads as "somebody else opened it". The pill brings mine back into the
       numbers, and clicking an address claims it for me (or gives it back) —
       which is how a visit with no flag in the URL still lands on my side. */
    const v = STATE.views;
    const sec = (t) => {
      const d = document.createElement('div');
      d.className = 'asec';
      d.textContent = t;
      body.appendChild(d);
    };
    const sub = (t) => {
      const d = document.createElement('div');
      d.className = 'asub';
      d.textContent = t;
      body.appendChild(d);
      return d;
    };
    if (!v) {
      body.appendChild(row('Page views', 'loading…'));
    } else {
      const showMine = !!STATE.showMine;

      const pill = document.createElement('button');
      pill.className = 'atoggle' + (showMine ? ' on' : '');
      pill.type = 'button';
      pill.textContent = showMine ? 'MINE SHOWN' : 'MINE HIDDEN';
      pill.title = showMine
        ? 'Put my own visits back into the numbers'
        : 'Keep my own visits out of the numbers';
      pill.addEventListener('click', () => { STATE.showMine = !showMine; render(); });
      body.appendChild(row('My visits', '', pill));

      sub(`visitors ${v.visitors} visits · ${v.addresses} addr`);
      sub(`mine ${v.mine} visits · ${v.mineAddresses} addr`);
      sub(`period ${cst(v.first).slice(5)} → ${cst(v.last).slice(5)} CST${v.capped ? ' · newest 2,000 rows' : ''}`);

      /* one number per line: what the toggle leaves visible, plus the mine
         split only when it would say something */
      const shown = (g) => (showMine ? g.loads : g.others);
      const label = (g) => {
        const n = shown(g);
        if (!showMine || !g.mine) return `${n} visits`;
        return g.mine === g.loads ? `${n} visits · all mine` : `${n} visits · ${g.mine} mine`;
      };

      sec('by day');
      [...(v.days || [])].sort((a, b) => b.key.localeCompare(a.key)).slice(0, 7)
        .forEach((g) => { if (shown(g)) body.appendChild(row(g.key, label(g))); });

      sec('by country');
      (v.countries || []).forEach((g) => { if (shown(g)) body.appendChild(row(g.key, label(g))); });

      sec('by address — click to claim');
      (v.ips || []).slice(0, 10).forEach((p) => {
        if (!shown(p)) return;
        const r = row(p.key, label(p));
        if (p.yours) r.classList.add('yours');
        r.classList.add('aptag');
        r.title = (p.yours
          ? 'Counted as mine — click to count it as a visitor instead'
          : 'Click: this address is mine') +
          ` · ${p.country || 'unknown'} · ${p.browsers} browsers`;
        r.addEventListener('click', async () => {
          try {
            await admin('views-tag', { ip: p.key, mine: !p.yours });
            STATE.views = null;
            await refresh();
          } catch (e) {
            alert('Could not change that: ' + (e.message || e));
          }
        });
        body.appendChild(r);
        sub(`${p.country || 'unknown'} · ${p.browsers} browsers`);

        /* Every visit gets its own line with the date and the clock, in place
           of the first→last range it used to show: two visits five minutes
           apart read as a single number that way, and the list already ends on
           the first visit and starts on the last, so the range said nothing the
           lines do not. The list obeys the same MINE toggle as the counts
           above, so what is left reads as "somebody else opened it" by the
           same rule the totals use. */
        const shown_ = (p.visits || []).filter((t) => showMine || !t.mine);
        const VISIT_LINES = 12;
        shown_.slice(0, VISIT_LINES).forEach((t) => {
          const d = document.createElement('div');
          d.className = 'asub avisit';
          d.textContent = cstFmt(t.at, 19);
          d.title = `${t.mine ? 'my visit' : 'visitor'} · ${t.path || '/'}`;
          body.appendChild(d);
        });
        const cut = shown_.length - VISIT_LINES;
        if (cut > 0) sub(`…and ${cut} more`);
        /* Older visits the server never sent. How many of them were mine is
           unknown when my own visits are hidden, so this stays a bare note. */
        else if (p.visitsCapped) sub(`…older visits not listed`);

        /* What this address actually read, page by page. The visit lines
           above say when they came; this says where the time went, which is
           the question the owner has after seeing somebody came back three
           days running. Shares are taken against this visitor's own visible
           total, not the server's, so the MINE toggle applies here too. */
        const dv = ((dw && dw.byVisitor) || []).find((x) => x.ip === p.key);
        const readPages = dv ? (dv.pages || []).filter((g) => showMineD || g.others > 0) : [];
        if (readPages.length) {
          const dvTotal = readPages.reduce((sum, g) => sum + dwValue(g), 0);
          sub(`read ${mmss(dwValue(dv))} · top pages`);
          readPages.slice(0, 4).forEach((g) => {
            const line = document.createElement('div');
            line.className = 'asub adwpage';
            const share = dvTotal > 0 ? Math.round(100 * dwValue(g) / dvTotal) : 0;
            line.textContent = `${g.title || g.key} — ${mmss(dwValue(g))} · ${share}%`;
            body.appendChild(line);
          });
        }
      });
    }

    /* ── attention: which pages held the reader ──
       The bar is the share of everything read in the visible set, so the
       chart answers "which page do people actually care about" without a
       mental division, and it still adds to 100% when the MINE toggle flips.
       Backup pages stay in the list but are tagged: they are opened rarely,
       and one long read of an appendix would otherwise sit at the top and
       mean nothing. */
    sec('attention — how long each page held');
    if (!dw) {
      sub('loading…');
    } else if (!dw.segments) {
      sub('nothing recorded yet · a segment is sent every 15s and when the tab closes');
    } else {
      const pageRows = (dw.pages || []).filter((g) => dwValue(g) > 0);
      const readTotal = pageRows.reduce((sum, g) => sum + dwValue(g), 0);
      /* allVisitors, not visitors: when my reading is shown, the visitor-only
         count reads "0 visitors" next to a chart full of time. */
      const seen = showMineD ? (dw.allVisitors ?? dw.visitors + dw.mineVisitors) : dw.visitors;
      sub(`${mmss(readTotal)} read · ${seen} visitor${seen === 1 ? '' : 's'}${showMineD ? ` · incl. mine (${mmss(dw.mineSeconds)})` : ''}${dw.capped ? ' · newest 5,000 segments' : ''}`);
      if (!readTotal) {
        sub(showMineD ? 'no segments yet' : 'no segments from visitors yet');
      }
      pageRows.slice(0, 10).forEach((g) => {
        const seconds = dwValue(g);
        const share = readTotal > 0 ? seconds / readTotal : 0;
        const line = document.createElement('div');
        line.className = 'adwell';
        line.title = `${g.title || g.key} · ${mmss(seconds)} · ${Math.round(share * 100)}% of time read` +
          ` · ${g.visitors} visitor(s) · ~${mmss(g.avg)} per visit${g.backup ? ' · backup page' : ''}`;
        const name = document.createElement('div');
        name.className = 'adwelln';
        name.textContent = `${g.index + 1}. ${g.title || g.key}`;
        if (g.backup) {
          const b = document.createElement('em');
          b.textContent = 'backup';
          name.appendChild(b);
        }
        const track = document.createElement('div');
        track.className = 'abar';
        const fill = document.createElement('i');
        /* 2% floor: a page somebody did read should leave a visible mark,
           otherwise the tail of the chart is indistinguishable from zero. */
        fill.style.width = Math.max(2, Math.round(share * 100)) + '%';
        track.appendChild(fill);
        const num = document.createElement('div');
        num.className = 'adwv';
        num.textContent = `${mmss(seconds)} · ${Math.round(share * 100)}%`;
        line.appendChild(name);
        line.appendChild(track);
        line.appendChild(num);
        body.appendChild(line);
      });
      if (pageRows.length > 10) sub(`…and ${pageRows.length - 10} more pages`);
    }

    /* ── recent answers ── */
    const a = STATE.answers || {};
    const stat = Object.entries(a.byStatus || {}).map(([k2, v]) => `${k2} ${v}`).join(' · ') || 'none yet';
    body.appendChild(row('Answers so far', stat));
    (a.recent || []).slice(0, 5).forEach((r) => {
      const line = document.createElement('div');
      line.className = 'asub' + (r.status === 'failed' ? ' bad' : '');
      const ms = r.latency_ms ? `${(r.latency_ms / 1000).toFixed(1)}s` : '';
      line.textContent = `${r.status} · ${r.model || '-'} · ${ms} · ${r.chunks ?? '-'} chunks${r.error ? ' · ' + String(r.error).slice(0, 60) : ''}`;
      body.appendChild(line);
    });

    /* ── leave owner mode ── */
    const out = document.createElement('button');
    out.className = 'aout';
    out.type = 'button';
    out.textContent = 'Exit owner mode';
    out.title = 'Removes ?owner=true from the address bar';
    out.addEventListener('click', () => {
      /* Owner mode is the URL parameter now, so leaving means taking it out of
         the address bar — there is no stored flag to clear any more. Keeping
         the other parameters (?p=, ?c=) so an exit does not also lose your
         place in the deck. */
      try {
        const u = new URL(location.href);
        u.searchParams.delete('owner');
        location.href = u.pathname + (u.search || '') + u.hash;
      } catch (e) { location.href = location.pathname; }
    });
    body.appendChild(out);
  }

  async function refresh() {
    body.innerHTML = '<div class="aload">Loading…</div>';
    try {
      const d = await admin('status');
      STATE.config = d.config || {};
      STATE.models = d.models || [];
      STATE.sources = d.sources || [];
      STATE.knowledge = d.knowledge || null;
      STATE.answers = d.answers || null;
      render();

      /* Page views come second, on purpose: a slow log query must not hold the
         whole panel at "Loading…". A failure stays a single "loading…" line —
         the rest of the panel is still worth reading. */
      admin('views').then((res) => {
        STATE.views = res.views || null;
        render();
      }).catch(() => { /* keep the placeholder line */ });

      /* Attention rides on its own call for the same reason as the view log:
         a slow segment query must not hold the rest of the panel. When it
         fails, the section keeps saying "loading…" rather than showing stale
         numbers as if they were current. */
      admin('dwell', { deckId }).then((res) => {
        STATE.dwell = res.dwell || null;
        render();
      }).catch(() => { /* keep the placeholder line */ });
    } catch (e) {
      body.innerHTML = `<div class="aload bad">${String(e.message || e)}</div>`;
    }
  }
}
