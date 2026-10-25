-- ══════════════════════════════════════════════════════════════════════════
-- deck_page_dwell — how long each page held each reader.
--
-- One row per page segment, not per page load: a reader opens the deck once
-- and moves through twenty pages, so the visit row in deck_page_views says
-- "somebody arrived" and this table says "and where their attention went".
-- The client buffers segments and sends them in one batch every 15 seconds
-- and once more on the way out, so a normal visit costs three or four
-- requests, not one per page.
--
-- What a second means here:
--   · only time with the tab visible counts — a page left open overnight
--     while the reader slept is not attention
--   · a segment shorter than 0.4s is dropped by the client: flicking past a
--     page with the arrow key is not a visit to it
--   · the server clamps a segment at 3,600s. The client already pauses on
--     hidden, so this only catches a clock change or a wedged tab, and it
--     keeps one bad row from owning the average.
--
-- (visit_id, seq) is unique, so a batch that arrives twice counts once: the
-- duplicate is dropped by the index rather than added to the total. The client
-- does not retry a lost batch (it would rather lose fifteen seconds than grow
-- a buffer all session), so this is a guard against a double delivery, not a
-- routine path.
--
-- Same access rule as the view log: RLS on with no policies, nothing granted
-- to anon or authenticated, so the only door is the page-view Edge Function
-- (write) and the deck-admin function (read, for the owner panel).
--
-- Apply it: paste into the dashboard SQL editor, or POST the whole file to
--   POST https://api.supabase.com/v1/projects/<ref>/database/query
--   with { "query": "<file contents>" } and your PAT as the bearer token.
-- Read it back with:  SUPABASE_PAT=... node scripts/page-dwell.mjs
-- ══════════════════════════════════════════════════════════════════════════

create table if not exists public.deck_page_dwell (
  id           uuid primary key default gen_random_uuid(),
  visit_id     text not null,           -- one page load: client id + boot clock
  seq          int  not null,           -- segment order inside that visit
  deck_id      text not null default 'default',
  page_key     text,                    -- slug of the headline: survives a reorder
  page_index   int,                     -- zero-based position, for ordering only
  page_title   text,                    -- the headline as the reader saw it
  backup       boolean not null default false,  -- backup pages are rarely opened
  seconds      numeric(8,1) not null default 0,
  ip           text,
  country_code text,
  country      text,
  client_id    text,                    -- same browser = same id
  owner        boolean not null default false,
  created_at   timestamptz not null default now()
);

create unique index if not exists deck_page_dwell_segment
  on public.deck_page_dwell (visit_id, seq);

-- The panel reads newest-first and groups by page; this keeps both cheap.
create index if not exists deck_page_dwell_created
  on public.deck_page_dwell (created_at desc);

alter table public.deck_page_dwell enable row level security;
revoke all on public.deck_page_dwell from anon, authenticated;
grant all on public.deck_page_dwell to service_role;

-- ── attention by page ─────────────────────────────────────────────────────
-- `owner` sits in the grouping so the panel can take the owner's own reading
-- out of the numbers without a second query. `visitors` counts addresses, so
-- one person refreshing ten times does not look like ten readers who cared.
drop view if exists public.deck_page_dwell_by_page;
create view public.deck_page_dwell_by_page as
select
  deck_id,
  page_key,
  page_index,
  page_title,
  backup,
  owner,
  count(*)                        as segments,
  sum(seconds)                    as seconds,
  count(distinct ip)              as visitors,
  count(distinct client_id)       as browsers,
  sum(seconds) / nullif(count(*), 0) as seconds_per_segment
from public.deck_page_dwell
group by 1, 2, 3, 4, 5, 6;

revoke all on public.deck_page_dwell_by_page from anon, authenticated;

-- ── attention by visitor ──────────────────────────────────────────────────
-- One row per (address, page): the per-reader reading of the same log.
drop view if exists public.deck_page_dwell_by_visitor;
create view public.deck_page_dwell_by_visitor as
select
  ip,
  country,
  owner,
  page_key,
  page_title,
  sum(seconds)              as seconds,
  count(*)                  as segments,
  min(created_at)           as first_seen,
  max(created_at)           as last_seen
from public.deck_page_dwell
group by 1, 2, 3, 4, 5;

revoke all on public.deck_page_dwell_by_visitor from anon, authenticated;

-- ── the join the owner actually asks for ──────────────────────────────────
-- Seconds per page next to the page's share of everything read. The window
-- is over the filtered set, so "share" always sums to 100% of the period the
-- caller is looking at rather than of all time.
drop view if exists public.deck_page_attention;
create view public.deck_page_attention as
select
  deck_id,
  page_key,
  page_index,
  page_title,
  backup,
  owner,
  sum(seconds)                                                   as seconds,
  round(100.0 * sum(seconds) / nullif(sum(sum(seconds)) over (partition by deck_id, owner), 0), 1) as share_pct,
  count(distinct ip)                                             as visitors
from public.deck_page_dwell
group by 1, 2, 3, 4, 5, 6;

revoke all on public.deck_page_attention from anon, authenticated;

notify pgrst, 'reload schema';
