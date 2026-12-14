# Sentinel — durable project memory

Last updated: 2026-09-17. Phase 0 complete + fix wave + re-review; Phase 1 complete; Phase 2
and Phase 2.5 plans written; branch merged to `main`.
Post-merge: Supabase provisioned (secrets in GH Actions), production double-count fixed,
statement-ingestion workstream (photo → LLM proposal → owner confirm → owner lot). Read this
at session start (see `CLAUDE.md`). Update it when a durable fact changes.

---

## Web app bundling — the Next.js build (2026-09-19)

- **`web/` was never typechecked before this.** `web/lib/data.ts` imported `evaluateRails`,
  `loadOwnerRails` and `OwnerRail` from `src/domain/rails.ts`; none existed. The real
  function is `checkPortfolioRails(db, positions, total)` → `{code, detail}[]`, and
  `getRails` uses it now. `pnpm --dir web typecheck` is part of the gate from here on.
- **Nothing in `src/` may read a file at module scope.** webpack rewrites
  `new URL(…, import.meta.url)` into an inert asset handle, and Vercel never ships the
  file anyway. That is why `src/config/ips-v1.md` is now `src/config/ips-v1.ts`, a plain
  template literal. Adding another `readFileSync` to a module the web app imports breaks
  the deploy, not the tests.
- **Deleted with it:** `web/lib/domain-ips-shim.ts` and the `NormalModuleReplacementPlugin`
  in `web/next.config.ts`. The shim was a second copy of `currentIps`/`ipsClause`/`renderIps`
  that had silently drifted *ahead* of the real module — it normalised `effective_at`,
  `src/domain/ips.ts` did not, so `/ips` 500'd the moment the shim went. Fixed at the root:
  **postgres-js returns a `Date` for timestamptz, PGlite returns a string.** Any `Promise<{
  …: string }>` over a timestamp column is a lie under Supabase that the PGlite test suite
  cannot catch.
- **Every page and route handler carries `export const dynamic = 'force-dynamic'`**, so
  `next build` never opens a DB connection. Verify a web change with `DATABASE_URL= pnpm
  --dir web build` (must pass with the var *empty*) and then `next start` against Supabase.
- **Some owner rails are read from the DB; the rest are constants.** PRD §11 says
  “all rails live in `settings_rails`”. As of 2026-10-14 four do, via `railPaise` /
  `checkCashCeiling` with `DEFAULT_OWNER_RAILS` (`src/domain/rail-values.ts`) as fallback:
  `cash_ceiling_pct`, `max_order_paise`, `tactical_monthly_paise`, `monthly_budget_paise`.
  Still constants: the 12-month hold, drawdown gates, 3-strike breaker and the
  `CAPS` in `src/domain/allocation.ts`. **Four seeded values contradict the PRD** — `employer_cap_pct` 25 vs
  10, `mf_scheme_cap_pct` 10 vs 35, `sector_cap_pct` 20 vs 25, `issuer_cap_pct` 15 vs 10 —
  so wiring the rest to the table means fixing those first, not copying constants across.
- **The cash ceiling is 10%, and it is an owner amendment, not a PRD original.** The PRD
  gave no cash number (§3.3: “Debt/EPF/cash: remainder”); the seeded 20% was invented.
  Owner set 10% on 2026-09-19; §3.3 and `src/config/ips-v1.ts` now carry the clause
  byte-identically (`ips-verbatim` fails if they drift) and `installIps` will write IPS v2.
  CASH is `classify()`'s CASH class only — bank balances; EPF, bonds and liquid/debt funds
  are DEBT. Ceiling inclusive. **The funded B3 balance is subtracted before measuring**
  (owner decision, same day): holding the emergency fund the IPS mandates is compliance,
  not idleness, and ₹6L is 10.7% of the ₹55.97L base. Only the balance in `bucket_flows`
  is excused, never the target — B3 is unfunded today, so it subtracts nothing yet.
  `bucket_flows` is read directly: `buckets.ts` re-exports the reporting-only FI metric
  and the Task 10 architecture test refuses a risk function any path to it, **including
  the identifier appearing in a comment**.
- **`settings_rails` keys carry their unit in the name.** `_pct` is a percent (10),
  `_paise` is money; the retired `cash.ceiling` was a bare fraction (0.2). The /rails page
  formats by suffix — it used to push everything through `<Pct>` (×100) and printed the
  new rail as 1000.0%.
- **`getRails` filters `settings_rails` to scalar values** rather than to a key list —
  whatever rows the DB has, show them. `0018_cash_ceiling_rail.sql` reconciles the legacy
  dotted-and-fraction `cash.ceiling = 0.2` key into `cash_ceiling_pct = 10`.
- **The rails engine reports; it does not gate.** `checkRails` (the per-order gate) is
  imported by `digest.ts` and never called — by anything. `validateOrderGate`
  (`orders.ts:212`), the FR-30/31 gate on order create/modify, checks staleness and
  FR-11/12 structure only and never consults rails. `checkFreeze`, `setFreeze` and
  `recordFalsification` are referenced only by their own tests. `last_rail_change` has
  three readers and no writer, so FR-34's 48-hour cooling-off and the drawdown
  loosening-block are both unreachable. The one live path is `checkPortfolioRails`, which
  feeds the digest breach list and /rails. Verified 2026-09-19 — do not read the Phase 2
  ledger's “rails enforced” as meaning enforced on the order path.
- ~~`checkPortfolioRails` raises a permanent false `TACTICAL_BUDGET_EXCEEDED`~~ — **fixed in
  SIP Task 6 (2026-10-14):** it now compares this month's BUY spend to `loadFreeEnvelope`.

## Fidelity RSU flow — SHIPPED 2026-09-05 (evening)

Fidelity screenshot → `extractRsuVestsFromImage` (`sources/fidelity-ingest.ts`) → priced
`FidelityProposal[]` queued in `telegram-bot.ts` `fidelityPending` → `/confirm <#>|all`
writes ACTUAL `rsu_vests` + audit row; `/reject` clears both queues; the digest stops
announcing a vest once it is ACTUAL.

- **Money math shares `rsu.ts` constants.** `UNITS_SCALE` and `toUnitsMicros` are now
  EXPORTED from `src/domain/rsu.ts`; `fidelityVestsToProposals` uses them, so the
  proposal's `grossPaise` literally equals `confirmVest`'s recomputed gross and
  `netPaise ≤ gross` passes by construction. The old 10⁴ scale inflation (proposal net
  ~100× the true figure) is gone. `priceUsdCents = cents(BigInt(Math.round(priceUsd*100)))`.
- **Row-ensure is two top-level calls, never nested:** `persistVests(db, [PROJECTED], {asOf})`
  (FR-03-safe upsert, never touches ACTUAL) → select id by `(grant_id, vest_on)` →
  `confirmVest`. `Db.withTransaction` does not nest.
- **Grants are never auto-created** (FR-02). A vest whose grant has no `rsu_grants` row is
  skipped ("no such grant — add it to seed data first"), and skipped entries are CONSUMED:
  `handleConfirm` routes to `fidelityPending` first, so a stuck entry would silently block
  later cost confirmations until removed.
- **`saveStatementPhoto` short-circuits** when `join(dir, fileId)` already exists on disk —
  kills the callback-path "file not found" dead-end for brokerage AND fidelity keyboards.
- **PGlite DATE→Date gotcha now has TWO sites.** digest's `buildDigestInput` filter
  normalizes `vest_on` exactly like `granted_on`:
  `instanceof Date ? toISOString().slice(0,10) : String(...).slice(0,10)`. Building a key
  from bare `String(r.vest_on)` never matched `'YYYY-MM-DD'` and re-announced confirmed vests.
- **13 new tests** (fidelity-ingest 6, telegram-bot-fidelity 5, digest ACTUAL-filter 1).
  Suite 444 passed / 55 files, plus the one stale `workflow-schedule` cron failure —
  surfaced, not fixed (see Gotchas below).
- **A real Fidelity statement is the live test** — and it also resolves the open RSU
  per-grant split true-up (₹57.05L vs PRD ₹53.25L): the statement carries per-grant units
  and dates, which is exactly what that gap asks for.

---

## 2026-09-05 session — seed reality + Fidelity flow gap + digest gating

**Seed is now the real Fidelity picture.** `pnpm seed` writes a fresh manual-seed snapshot
(2026-09-04): US:NOW **78 shares @ ₹10,72,974** (`107_297_400` paise), total assets
**₹53,41,973.61**. The old 2026-08-24 snapshot (US:NOW qty **1** @ ₹5L, ₹47.69L total) still
sits in the DB and the latest-per-source reader (`networth.ts:103` `distinct on (source)`)
now returns the new one. The ₹46.54L / ₹13,422-fidelity digest the owner saw was the OLD
snapshot revalued: **1 share × live NOW (~$142) × FX (~94.5) ≈ ₹13,422**, exactly what printed.
Any consumer must use latest-per-source, never a fixed date.

**GOTCHA — `pnpm seed` writes can vanish silently via the pooler.** Three seed runs against
`aws-0-ap-south-1.pooler.supabase.com:6543` (transaction-mode pgbouncer + postgres-js
`max:2`) printed "Seeded snapshot <id>" yet persisted nothing; a later run stuck. Verify a
seed by querying `snapshots where source='manual-seed'` for the expected date rather than
trusting the printed id. The digest itself is fine (reads only), but a manual re-seed that
"cheerfully" failed is what fooled us this session. Read + write share the same pooler.

**Fidelity Telegram flow — dead end diagnosed this morning, SHIPPED this evening** (see
`§ Fidelity RSU flow` above). The 78 shares did NOT come through Telegram; they were hardcoded
into `SEED_HOLDINGS` (`seed-data.ts:116`) from numbers the owner pasted in chat.

**Stale test surfaced, decision needed (2026-09-05 evening).** Since commit `30b47d3`
moved digest.yml from a fixed cron to `workflow_run` on sync success, the shared `cronOf()`
in `tests/jobs/workflow-schedule.test.ts` throws "no cron in digest.yml" — the suite's one
persistent red test. `digest.yml` intentionally has no cron. Do not silently edit the test's
assertion; the owner decides whether digest freshness is still gated by a workflow (then the
test is updated to assert the `workflow_run` shape) or the assertion is dropped.

**Digest gating (commit `30b47d3`).** `digest.yml` no longer has a fixed cron; it fires on
`workflow_run` of `sync`, gated `conclusion == 'success'`. Sync cron `30 13 * * *` (19:00 IST
since 2026-09-15 — must run AFTER NSE publishes the whole-market file ~18:00 IST, or `prices_eod`
stays empty every day). Trade-off accepted: failed/missing sync ⇒ no digest that day.

**Cleanups (commit `472d801`).** `.claude/`, `.serena/`, `zoox_finalTEMP_MPY_wvf_snd.mp4`
were swept into `bc728b4`; untracked + gitignored. Temp `check-*.ts` / `test-insert.ts`
scripts deleted. Working tree clean apart from intended changes.

---

## Phase 1 kickoff — 2026-09-05 (late session)

Plan written: `docs/superpowers/plans/2026-09-05-sentinel-phase-1.md` — 13 tasks, mirrors the
Phase 0 plan shape (Goal / Global constraints / **Scope Calls** / File structure / tasks with
interfaces + acceptance criteria, deliberately near-zero reference code — Phase 0's snippets
shipped defects 4×). **13 tasks**: Sammaan maturity (1, time-boxed — bond matures 26-Sep-2026
~3 weeks out) → schema 0007/0008 (2) → bhavcopy + index series (3) → AMFI NAV (4) → staleness
extension w/ blocked-by-stale **DoD proof** (5) → watchlist + screener importer (6) → signal
engine (7) → alloc engine (8) → sell triggers (9) → FR-11 recommendations + paper mode (10) →
weekly report + narration + schedule re-derive (11) → scoring harness (12) → workflows/env/
README/provisioning (13). DoD from PRD §14: first weekly report ≥1 fully-formed FR-11 paper
recommendation with all timestamps, and a deliberately stale price provably blocks a
recommendation.

**Owner decisions (2026-09-05, do not re-litigate):**
- **Watchlist is advisor-owned.** Owner curates only at setup; quarterly revision = an advisor
  *proposal* (adds from screening, removals for failed gate / red flag / sustained
  underperformance) surfaced in the weekly report for sign-off. No auto-mutation; every change
  logged in `watchlist` (source + reason).
- **Screener CSV: pinned format spec + committed fixture now; the owner's real export is the
  live test** (same pattern as the Fidelity statement). Real exports may add columns — parser
  consolidates with a warnings list shown in the weekly report.
- **Weekly-review LLM runs on the existing OpenRouter key**, not a new Anthropic API key
  (PRD §12.1 names Anthropic; OpenRouter hosts same-class models, zero new secrets). Model id
  is env-driven (`WEEKLY_LLM_MODEL`, default `anthropic/claude-sonnet-4-5`). Narration only
  (PRD 6.7); the LLM never originates a number or rank.
- **Sammaan maturity = Phase 1 Task 1.** Legacy cleanup queue + LTCG harvest calendar (FR-14)
  stay Phase 2 per owner; sell trigger 6 is the documented no-op stub.
- **Weekly cadence Sat 08:00 → Sunday 10:00 IST (PRD §12.2)** is in the plan but requires owner
  sign-off; the same step re-derives the stale `workflow-schedule` digest.yml assertion and
  reports the owner-decision, never silently.
- **Local preview UI added (Task 11A, port 8081).** PRD's real Next.js UI stays Phase 2; Phase 1
  gets a throwaway read-only `tsx`+`node:http` preview (`pnpm ui`, `tsx --env-file=.env
  src/ui/server.ts`) that renders the weekly-report sections as HTML from the same pure
  composition, reading the local PGlite DB. First slice = real data (net worth/drift/staleness/
  holdings) + "lights up in Task N" placeholders. No mutating path imported. Content functions
  carry into Phase 2's Next.js app untouched. **(SUPERSEDED 2026-09-05 (same session's later
  turn) — the owner pulled the real Next.js app forward instead; see `§ Local web app` below.**
  The 8081 preview was the trigger, not the destination.)

**Schema note:** Phase 0's 16 tables have NO `prices_eod`, `navs`, `fundamentals`,
`recommendations`, `signal_scores`, `watchlist`, or holiday calendar — that's what 0007/0008
add. `blockedInstruments` + `ipsClause` already exist and are the Phase 1 choke points.

---

## Local web app — pulled forward 2026-09-05

PRD's real Next.js product UI is built NOW, as a standalone **`web/`** app for local review
only — still no deployment, still single-user, still read-only. **No pnpm workspace** (root
CI untouched). This supersedes the "throwaway preview, UI stays Phase 2" note above.

- **Run:** `pnpm web` → `pnpm --dir web dev` (`next dev -p 3001`). 16 routes, all verified
  200 against the live Supabase pooler: `/` Overview · `/holdings` · `/allocation` ·
  `/buckets` · `/rails` · `/rsu` · `/ips` · `/freshness` · `/audit` render real data through
  the same pure domain functions the jobs use; `/watchlist` (T6) · `/signals` (T7) ·
  `/recommendations` (T10) · `/maturity` (T1) · `/narrative` (T11) · `/scoring` (T12) are
  honest "builds in Task N" shells with disabled buttons that name their reason; `/product`
  is the AREAS ledger.
- **Read-only by construction.** `web/lib/data.ts` imports only read-only readers — never
  `raiseIncidents`/`installIps`/`confirmVest`/`persistVests`/`writeSnapshot`. Buttons are
  inert `PendingButton`s with reason tooltips; there is no mutating path.
- **Env.** Next has **no `envDir` option**. `web/next.config.ts` parses repo-root `.env`
  itself (`resolve(process.cwd(), '..', '.env')`, `KEY=value` lines, skips `#` comments,
  sets `process.env` only when unset) so the Supabase pooler `DATABASE_URL` +
  `TOKEN_ENCRYPTION_KEY` + `LLM_API_KEY` (OpenRouter) reach the server bundle. Tests/jobs
  still use `loadEnv` per job; the app has its own loader and is NOT covered by
  `workflow-env.test.ts`. **Server must be restarted after `.env` changes** — env is read
  at process start and cached.
  **Never overwrite `.env` with `Set-Content`** — it's gitignored with no backup or history,
  and clobbered it wiped `DATABASE_URL` + `TOKEN_ENCRYPTION_KEY` on 2026-09-06 (only
  `LLM_API_KEY`/`KITE_*` survived). Only append or surgically edit one key at a time. GitHub
  secrets can't be read back at all, so a clobbered key is gone — **rotate, don't recover**
  (`TOKEN_ENCRYPTION_KEY` was rotated this way 2026-09-07; see § Key rotation below). A
  `recover-key.yml` workflow that echoed the secret into a run log was written and then
  deleted unrun — never reintroduce it: it converts one lost secret into a permanent leak.
- **Two webpack quirks, both solved in `web/next.config.ts`:** (1) `resolve.extensionAlias =
  {'.js': ['.ts', '.tsx', '.js', '.jsx']}` — `src/` uses ESM-style `.js` specifiers;
  (2) `src/domain/ips.ts` does `readFileSync(new URL('../config/ips-v1.md',
  import.meta.url))` at import time — webpack rewrites that `new URL` into an inert asset
  handle that dies at runtime — so the bundle swaps the module for
  `web/lib/domain-ips-shim.ts` via `NormalModuleReplacementPlugin(/\/domain\/ips\.js$/)`
  (use the real webpack constructor from the hook's context arg; `next/dist/compiled/webpack`
  does not expose it). The seed text lives in `src/config/ips-v1.md` (not repo-root
  `config/`); the shim re-exports `IPS_V1_TEXT`/`currentIps`/`ipsClause`/`renderIps`.
- **Perf:** `web/lib/data.ts` memoizes the expensive live build (RSU price + FX fetch) 60s
  so page navs are fast.
- **Layout gotcha (2026-09-06):** layout primitives are hand-rolled in `web/app/globals.css`
  (no Tailwind). Pages depend on `.grid` (2-col, 24px gap), `.two-thirds` (2fr/1fr wide+rail),
  `.stats`, `.stack`, `.one`, `.span-2`, `.legend`, `.ips-text`, `.tr-*` row tones — all defined
  there. ArenaAI reference (owner's design source): `C:\Users\Anirban\AppData\Local\Temp\opencode\arenaai`.
  Kite "auth" today = env-status card + statement upload on `/import`; real OAuth connect is
  Phase 2 (no stored passwords — human-in-loop unlock is the security model). **App Router
  gotcha:** `NextResponse.redirect()` in API route handlers (`app/api/*/route.ts`) requires
  an **absolute** URL (e.g. `${req.nextUrl.origin}/import?...`) — a bare relative path
  like `/import?...` throws `ERR_INVALID_URL` (500). Both `kite/login` and
  `kite/callback` were fixed for this (2026-09-06).
- Files: `web/lib/{ui,data,product}.ts(x)`, `web/lib/domain-ips-shim.ts`, `web/app/*/page.tsx`,
  `web/next.config.ts`. `.gitignore` gained `web/node_modules/` + `web/.next/`;
  `web/pnpm-lock.yaml` and `web/next-env.d.ts` are tracked. **Commit pending owner.**
- Known benign boot warnings: Next "inferred workspace root / multiple lockfiles" (could be
  silenced with `outputFileTracingRoot`); `web/tsconfig.json` was auto-given
  `exclude: ['node_modules']` — keep.

---
 
## Screener CSV columns — RESOLVED 2026-09-15
 
The owner's signed-in CSV export `sentinel2_screener.csv` (412 lines / 17 columns) was the
missing "real exported file" that the plan flagged as the live test for the CSV parser. The
public page serves only 13 old columns; the new columns (Profit Var 5Yrs %, Sales Var 5Yrs %,
Free Cash Flow 5Yrs) exist only in the signed-in author view. The CSV is login-gated; the owner
provided it via the signed-in session (created by Claude and placed at repo root).
 
**New parser:** `parseScreenPaste(text)` in `src/sources/screener-screen.ts` auto-detects
delimiter (tab for pasted TSV, comma for CSV) from the first line. Header rows (first cell
`S.No.`/`Seq.`) reset the column map every ~15 rows (screener repeats headers on paginated
exports). Maps:
  - `Profit Var 5Yrs %` → `Profit 5Y CAGR`
  - `Sales Var 5Yrs %` → `Sales 5Y CAGR`
  - `Free Cash Flow 5Yrs Rs.Cr.` → `FCF 5Y`
  - `Debt / Eq` → `D/E`
  - `EPS 12M Rs.` → `EPS`
Rows carry `slug: ''` → name-only resolution via `slugToInstrumentId` fuzzy match;
`ensureScreenInstrument` returns `null` for `slug.length < 3` (no creation from paste/CSV).
`fcfPos5y` = FCF>0 true, ≤0 false, empty null.
 
**Import paths:**
  - CLI: `pnpm screener:import --paste <file>` → `screenerImportPaste` → `importScreenRows`
  - Web: `POST /screener/upload` (multipart `csv` field) in `src/ui/server.ts`
Both idempotent on `as_of` + filename (`screener-paste:sentinel2_screener.csv`).
 
**Import result:** 389/411 rows landed (22 name mismatches warned, not created — per design).
Fundamentals `fcf_pos_5y` + `Profit 5Y CAGR`/`Sales 5Y CAGR`/`FCF 5Y` keys populated.
Signal engine quality gate unblocks on fresh upload. Parser tests added (TSV+CSV fixtures),
630 tests pass, tsc clean.
 
**Quarterly reminder:** `pnpm screener:remind` (`src/jobs/screener-reminder.ts`) checks
`assessStaleness` for `screener` source (fundamentals 1 quarter = 90 days). If stale AND no
reminder in last 30 days (audit_log dedupe), sends Telegram nudge to owner. Workflow
`.github/workflows/screener-reminder.yml` runs weekly (Mon 07:00 UTC) — data-driven, not
fragile quarterly cron. Reuses existing staleness engine (FR-31).
 
---
 
## Kite retired — INDmoney is the only portfolio source (owner decision 2026-09-07)

The web "Connect Kite" flow worked on its first real run and that is exactly how the bug
surfaced: it wrote 31 holdings worth ₹14,72,851 as a `kite` snapshot, and **INDmoney already
aggregates the same Zerodha account** (28 holdings, ₹8,07,773 — the gap is bonds, which Kite
also reports). Net worth went ₹57,12,936 → ₹71,85,786 (+26%) with no money moving.

- **Root cause is a precondition, not a defect.** `loadPositions` reconciles *seed vs live*
  only; its own comment says "Live-live rows are never merged: each source manages its own
  aggregation." Correct while INDmoney is the sole live source; adding a second live source
  over the same account silently sums. The note now lives in the docstring above
  `loadPositions` so the next source can't repeat it. Overlap also crosses account labels
  (the bonds sit under INDmoney's `indmoney` account and Kite's `zerodha`), so keying on
  `(canonical, account)` alone would not have caught it either.
- **Owner's call: drop Kite entirely rather than build a precedence rule.** Removed:
  `src/sources/kite.ts` + its tests, the `web/app/api/kite/*` routes, `web/lib/kite-auth.ts`,
  the `/import` provider card, sync + telegram-bot wiring, the four `kite*` fields on `Env`,
  `'kite'` from `KNOWN_PORTFOLIO_SOURCES`, and the workflow/`.env.example` entries. All of it
  is recoverable from git history if Kite ever returns for Phase 3 order placement.
- **Two Kite constraints that made it a poor fit anyway:** the access token expires 06:00 IST
  daily and Kite returned **no refresh token**, so an unattended daily sync was never possible
  — it needed a human click every morning. And `sync.ts` gated on the `KITE_ACCESS_TOKEN`
  **env var** while the web flow stored the token in `oauth_tokens`, so the scheduled sync
  would never have picked it up regardless.
- `'Brokerage / Kite'` upload labels and the bot's `kite`/`zerodha` caption keywords are
  KEPT — they route Zerodha *statement screenshots*, an unrelated path.
- **Removing a source means resolving its incidents in the same breath.** `raiseIncidents`
  only ever resolves a subject that `assessStaleness` still returns (`staleness.ts:167`), so
  dropping `'kite'` from `KNOWN_PORTFOLIO_SOURCES` stranded its open `STALE_DATA/BLOCK`
  forever — the precise failure the `unimplemented` state exists to prevent ("trains the owner
  to ignore the loudest safety signal"). Caught and resolved during cleanup. Any future source
  removal must do the same.
- Cleanup of the bad rows was `_retire-kite.mts` (run 2026-09-07, then deleted). **`snapshots` is APPEND-ONLY and the trigger
  lives in `0001` (lines 202–205), NOT in `0004`** — `0004` only adds RLS for it, so grepping
  `0004` alone says "deletable" and is wrong. The first cleanup attempt tried to delete the
  snapshot row and was correctly refused (`P0001: append-only table: snapshots may not be
  DELETEd`); the transaction rolled back with nothing lost. Correct move: delete the
  **holdings** (no trigger — `writeSnapshot` deletes them on every sync) and the
  `oauth_tokens` row, and KEEP the snapshot as the immutable record that a sync happened. An
  empty snapshot joins to zero holdings and contributes zero positions.
  Backup: `data/kite-snapshot-backup-2026-09-07.json`, gitignored via `data/*backup*.json`.

---

## `.env` values must be UNQUOTED (2026-09-07)

`DATABASE_URL`, `KITE_API_KEY` and `KITE_API_SECRET` were written into `.env` wrapped in
double quotes. Node's `--env-file` strips those; **a hand-rolled loader does not**, and
`web/next.config.ts` is hand-rolled. The result was a live bug: `/api/kite/login` emitted
`api_key=%22…%22` and Kite answered `{"error_type":"InputException","message":"Invalid
api_key."}`. `KITE_API_SECRET` was quoted too, which would have broken the sha256 checksum
on `/session/token` at the next leg.

- Quote-stripping was added to `next.config.ts`, but **do not rely on it** — write values
  bare. Nothing in `.env` needs quoting: every loader here takes everything after the first
  `=` to end of line, so spaces and `:/@` are all safe unquoted.
- Real Kite formats, useful as a sanity check: **api_key 16 chars, api_secret 32**.
- The file also carries a UTF-8 BOM on line 1. Harmless only because line 1 is blank — a
  BOM directly in front of the first `KEY=` would make that key silently invisible.
- **Restart the server after editing `.env`.** The running process had cached the quoted
  value, so the config fix alone changed nothing until a restart.

---

## Key rotation — `TOKEN_ENCRYPTION_KEY` (2026-09-07)

Rotated after the old value was found sitting in plaintext in this repo's own Claude Code
transcripts (`~/.claude/projects/D--Sentinel-Ollama/*.jsonl`, 6 of 11 files). Recovery was
possible and was deliberately **declined** in favour of rotation.

- **Blast radius is `oauth_tokens` only.** `oauth_clients.client_secret_enc` is NULL — the
  INDmoney OAuth client is public — so no dynamic re-registration is needed and `client_id`
  (plaintext) survives. Nothing else in the schema is encrypted.
- **Done:** new 32-byte key in `.env` (surgical one-line replace, other keys untouched) and
  pushed to the GH Actions secret via `gh secret set`. `sync.yml`/`weekly.yml` reference the
  secret by name, so they needed no edit; `.env.example`/docs carry no value.
- **Closed 2026-09-07:** `pnpm indmoney:login` re-minted the tokens against the new key and
  `loadTokens(db,'indmoney',key)` decrypts OK (scope `portfolio:read`, refresh token present).
  Re-login upserted over the dead row; no manual DELETE was needed. The existing
  `oauth_clients` registration (`82e2a319…`, 2026-08-24) was reused — dynamic re-registration
  did NOT happen, and `client_secret_enc` stays NULL.
- Had it not been re-minted, the failure degrades safely: the decrypt throws inside
  `ensureAccessToken` at `getToken()` time (not in `indmoneySource()`'s try/catch, which only
  touches the null client secret), landing in `runSync`'s `step()` as a `SYNC_FAILURE`
  incident (WARN, then BLOCK) and falling back to `FileIndmoneySource`. The job still exits 0,
  so the digest still fires.
- **Beware `.pglite` vs Supabase when spot-checking OAuth state.** The local embedded DB
  carries its own stale `oauth_clients`/`oauth_tokens` rows with a DIFFERENT `client_id`
  (`d421a08f…`). Reading one and reasoning about the other invents discrepancies.
- Transcripts are unencrypted JSONL on disk. Treat anything ever pasted into a chat as
  burned — the Telegram bot token and Supabase DB password are still un-rotated (PENDING).

---

## Owner-gated statement import via `/import` (2026-09-05, same session) + visual redesign

The local app is no longer strictly read-only: an owner-gated **statement-import flow** lives
at `/import` — upload brokerage/Kite or Fidelity RSU statements → LLM extraction into
proposals → owner confirm/reject → real DB writes through the **same platform functions the
Telegram bot uses** (FR-02/FR-03 discipline). Redesigned with an ultra-modern hand-rolled CSS
theme (near-black `#070910` base, indigo/violet radial glows, translucent glass panels/sidebar;
no Tailwind — `web/app/globals.css`).

- **Backing store = migration `0009_web_uploads.sql`** (`web_uploads` queue). Numbering is
  0009 because 0007/0008 are reserved by the Phase 1 plan. First `/import` load
  self-applies 0009 to the **live** Supabase via `ensureWebIngestion` (reads the 0009 file
  and `db.exec`s it — deliberately NOT importing `src/db/migrate.ts`, sidestepping a webpack
  `import.meta.url` risk). The file is idempotent (triggers guarded in DO blocks), so a later
  CLI `pnpm migrate` re-apply is harmless — but `schema_migrations` won't record the web-applied
  run. **The `/import` live load ALREADY applied 0009 to live Supabase** (2026-09-05 session).
- **Confirm semantics mirror the bot exactly.** Brokerage = `insertOwnerCostLot(via:'llm')`
  per proposal (skip when instrumentId null; outcomes created/superseded/unchanged). Fidelity =
  grant-exists check → PROJECTED `persistVests` → `confirmVest`. Each resolution writes an
  `audit_log` row (`entity 'web_upload'`, actor `owner`). `web_uploads` trigger allows only
  status/summary/resolved_at updates; DELETE/TRUNCATE blocked.
- **Web must not import `telegram-bot.ts`** (heavy telegram/jobs deps would break webpack).
  Shared `displayOrder`/`resolveProposalTarget` live in new `src/sources/proposal-target.ts`;
  the bot imports+re-exports them (local import for internal `/holdings`/`/cost` AND `export`
  for `tests/notify/telegram-bot-ingest.test.ts`; a bare `export … from` broke the internal
  call at runtime — fixed).
- **Verification (live, 2026-09-05):** `/import` 200 + nav renders; POST `/api/import`
  (no-key) → `unusable` + archived `data/screenshots/web-<uuid>.png`; confirm/reject on a
  terminal row → `{"error":"that upload is not pending"}`; bad index → 404 `index out of
  range`; unknown id → 404 `no such upload`. **Earlier key-state confusion:** `LLM_API_KEY`
  living only in the shell env (not `.env`) made extraction dormant for any Next server not
  started from that terminal; **fixed 2026-09-06** by moving the OpenRouter key into `.env`
  (gitignored, read by `web/next.config.ts` at startup). Python PS5.1's `Get-Process` has no
  `CommandLine` property, so the `Where-Object` filter matched nothing and the original
  key-bearing server kept port 3001. Kill by the port owner from `netstat -ano`.
- **BigInt in proposals** must be stringified (`costPaise`, `priceUsdCents`, `usdInrMicros`,
  `grossPaise`, `netPaise` as strings; convert back with `BigInt()` at confirm).
- **`web/app/api/import/[id]/confirm|reject/route.ts` import `lib/ingest` via
  `../../../../../lib/…`** (one level deeper than the other routes — they live under `[id]/`).
- **tsc/typecheck:** root `package.json` has no typecheck script; web verification is
  `pnpm --dir web exec tsc --noEmit` (clean as of 2026-09-05).
- Files added: `web/lib/{ingest,format,product}.ts`, `web/app/nav.tsx`,
  `web/app/import/{page,upload-form,review-panel}.tsx`,
  `web/app/api/import/route.ts`, `[id]/confirm/route.ts`, `[id]/reject/route.ts`,
  `migrations/0009_web_uploads.sql`, `src/sources/proposal-target.ts`.

---

## Where we are

Phase 0, 17 tasks (1–11, 11A, 11B, 12–15). Plan:
`docs/superpowers/plans/2026-08-12-sentinel-phase-0.md` (committed at `ab91f87`).
Per-task ledger: `.superpowers/sdd/2026-08-12-sentinel-phase-0/progress.md`.

| Task | Subject | Status |
|---|---|---|
| 1 | scaffold + `ASSUMPTIONS` | complete |
| 2 | Db client + migration runner | complete (2 fix rounds) |
| 3 | Phase 0 schema, 16 tables | complete (1 fix round) |
| 4 | money primitives + FX | complete |
| 5 | seed data (real balance sheet) | complete (2 fix rounds) |
| 6 | loan amortization + prepayment cascade | complete, review clean, 44/44 green |
| 7 | investable surplus curve | complete, 1 fix round (6 review issues), 61/61 green |
| 8 | RSU vest projection | complete, 1 fix round (FR-03 in SQL), 82/82 green |
| 9 | net worth + allocation drift | complete, 114/114 green |
| 10 | buckets, milestones, funded status (+ no-catch-up arch test) | complete. **The architecture test was REWRITTEN 2026-08-23 in the fix wave.** The Task 10 version enforced NOTHING (no filesystem access, no module-graph walk, no allowlist; `sizeRisk`, `riskScore` and `resolveSpec` were stubs declared inside the test file, and its own stated mutation check was false). It now walks the real `src/` tree, builds the real import graph and asserts that transitive reachers of `funded-status.ts` are exactly `buckets.ts`, `notify/digest.ts`, `jobs/digest.ts`. Proved by mutation: a direct import from a non-allowlisted module, a TWO-HOP path through an allowed one, a stale allowlist entry and an empty graph all go RED. `tests/fixtures/funded-ratio-types.ts` is still NOT in the branch and is not needed. |
| 11 | source adapters (env, Kite read-only, File INDmoney, FX, writeSnapshot) | complete — 14 new tests, 164/164 green, tsc clean. `src/config/env.ts` (loadEnv), `src/sources/types.ts` (SourceRow, Source, writeSnapshot), `src/sources/kite.ts` (read-only, method allowlist: fetch, getHoldings), `src/sources/indmoney.ts` (FileIndmoneySource — file fallback), `src/sources/fx.ts` (fetchUsdInr, frankfurter.app, sanity band 50-200). KiteSource exposes NO order methods — allowlist test + source scan for /orders, /gtt, POST/PUT/DELETE/PATCH. FileIndmoneySource reads owner-refreshed snapshot; staleness (Task 12) nags when it ages. RemoteIndmoneySource (Task 11B) implements same Source interface. writeSnapshot upserts instruments, replaces same source+date holdings, writes audit_log. Every row carries as_of + source. |
| 11A | INDmoney OAuth: DCR + PKCE + encrypted token store + `pnpm indmoney:login` | complete — 13 tests, 178/178 green, tsc clean. `migrations/0002_oauth.sql` (oauth_clients.client_secret_enc, oauth_tokens.refresh_token_enc — AES-256-GCM), `src/sources/oauth.ts` (discoverMetadata, registerClient, pkcePair, authorizeUrl, exchangeCode, refreshTokens, saveTokens, loadTokens, saveClientSecret, loadClientSecret, ensureAccessToken, ReauthRequired), `src/jobs/indmoney-login.ts` (loopback on 127.0.0.1:8765, PKCE S256, state verification, timeout cleared on success/failure), `package.json` indmoney:login script. Audit #4 FIXED (client_secret encrypted), #16 FIXED (timeout handle). |
| 11B | MCP client + `RemoteIndmoneySource` | complete, **remapped 2026-08-22** against a real capture — the Task 11B mapper was written to an invented fixture and was non-functional against the live tool. 11 tests, 198/198 green, tsc clean. See § Task 11B below. |
| 12 | staleness engine | complete — 13 tests, 211/211 green, tsc clean. `src/sources/staleness.ts` (FRESHNESS_HOURS, assessStaleness, raiseIncidents, blockedInstruments, StalenessRow). Queries `holdings` for portfolio sources and `fx_rates` for FX (fixes audit #6). Reports amfi/bhavcopy/screener as stale (no tables yet). Boundary tests at exactly 36h/48h limits + 1min past (fixes audit #19). Incidents open/resolve correctly for each source. `blockedInstruments` returns FR-31 block list. |
| 13 | IPS v1 stored / versioned / rendered | complete — 6 tests, 217/217 green, tsc clean |
| 14 | Telegram notifier + daily digest | complete — 9 digest tests, 5 Telegram tests, 235/235 green, tsc clean. `src/notify/telegram.ts` (owner-locked, dry-run; **NOT MarkdownV2-safe — corrected 2026-08-22**: it sends unescaped free text with `parse_mode: 'Markdown'`, so one stray `_`/`*`/backtick from the DB throws and the owner gets nothing), `src/notify/digest.ts` (pure `buildDigestInput` + `composeDigest`), `src/jobs/ips.ts` (CLI clause printer) |
| 15 | jobs, GitHub Actions schedules, provisioning checklist | complete — 4 sync tests, 235/235 green, tsc clean. `src/jobs/sync.ts` (failure contract PRD §8.2, loan schedules + projected vests refreshed), `src/jobs/digest.ts` (CLI, `['telegram']` env), `src/jobs/keepalive.ts` (weekly Supabase ping), `.github/workflows/sync.yml` (12:00 UTC Mon-Fri), `.github/workflows/digest.yml` (03:15 UTC Mon-Fri), `.github/workflows/keepalive.yml` (04:00 UTC Sun), `.env.example`, `data/indmoney-snapshot.example.json`, `README.md` |

After task 15: whole-branch review (most capable model) → one fix wave → scoped
re-review → delete SDD workspace → `superpowers:finishing-a-development-branch`.

## Post-fix-wave additions (2026-08-24)

- **Telegram command bot** (commit `d3e45ab`; written in an earlier session, sat untracked
  until then — no dedicated review round yet). `TelegramBot` in `src/notify/telegram-bot.ts`
  is a long-polling `getUpdates` loop answering `/sync`, `/status`, `/help`,
  owner-locked via `Telegram.isOwner`; sync sources built via exported `indmoneySource`
  + optional Kite. CLI entrypoint `src/jobs/telegram-bot.ts`, script `pnpm telegram:bot`;
  needs `['telegram']` AND `['crypto']` env (all four vars). Known wart, strike on touch:
  `notify/telegram-bot.ts` carries a redundant inline main-module entrypoint duplicating
  the jobs one.
- **Repo pushed**: private `github.com/pnanisar0806/Sentinel-Ollama`. `main` =
  plan-only `ab91f87` and IS the default branch; `phase-0` tracks origin; PR #1 open.
  Scheduled workflows run ONLY from the default branch — they stay inert until the PR
  merges. *(Stale: PR has since merged; `main` is the working line — see § Statement ingestion.)*

## Statement ingestion (2026-08-24/25, post-merge)

Owner sends brokerage/MF statement photos to the bot → archived to `data/screenshots/`
(gitignored) → optional LLM extraction proposes cost lines anchored to the numbered
`/holdings` list → **owner replies `/confirm yes`, and only then** an OPEN lot lands on
`lots`. Same approval-gate philosophy as trading; FR-02 holds upstream (unreadable cost
dropped, never inferred).

- `src/sources/owner-ingest.ts`: `parseCostCommand`, `insertOwnerCostLot` (lot +
  audit_log in ONE transaction, `source: 'owner-telegram'`), `saveStatementPhoto`.
  Cost lives on `lots`, NOT `holdings.avg_cost_paise` — holdings rows are replaced per
  sync and a cost written there dies tomorrow. Quantity defaults to 1 because aggregated
  holdings model totals.
- `src/sources/llm-extract.ts`: OpenRouter free vision chain (`LLM_MODEL_CHAIN`,
  gemma-4-31b primary, one retry then walk on 429). Multiple images = pages of ONE
  statement, buffered by `media_group_id` and sent in a single request. Output is
  proposals only: `{line|null, name, costPaise, acquiredOn, confidence}`.
- Bot commands now `/sync /status /holdings /cost /confirm /help`; env adds optional
  `LLM_API_KEY` / `LLM_MODEL` (no key = archive + manual `/cost` guidance).

### Live test 2026-08-25 — 3 defects found, all fixed & pinned by tests

The owner ran the real flow against PRODUCTION Supabase (their shell exported the
pooler DATABASE_URL over .env's pglite). It surfaced what 417 green PGlite tests could not:

1. **`/cost` wrote to the wrong instrument.** `/holdings` renders alphabetically but
   `/cost` resolved its line number against loadPositions' NATURAL order. Fixed by
   `displayOrder()` — the ONE ordering both handlers share (`notify/telegram-bot.ts`).
2. **Partial `/confirm` double-wrote lots.** Confirmed entries stayed queued; every new
   album + `/confirm all` re-wrote them. Production accumulated 89 lots for ~31
   instruments (28 duplicate groups). Fixed: written AND skipped entries leave the queue.
3. **Every audit payload stored to Supabase was double-encoded.** `JSON.stringify(x)` fed
   to `$n::jsonb` makes postgres-js store a jsonb SCALAR STRING (`jsonb_typeof='string'`),
   so `payload->>'…'` reads NULL — the whole production audit trail was SQL-opaque.
   PGlite parses either form, which is why tests passed. Fixed at the 8 write sites then
   known (rsu, ips, types/writeSnapshot, staleness, owner-ingest, seed ×2, indmoney-login) —
   **not all: ~25 more still stringify (2026-10-23 audit; see the log batch A prod fix below)**:
   pass the OBJECT. Verified against the live pooler inside rolled-back transactions;
   existing rows are immutable (append-only) and stay opaque forever — content intact,
   just not queryable. **Never feed JSON.stringify to a ::jsonb placeholder.**

Methodology worth keeping: rollback-probes against production (insert inside
`withTransaction`, throw to roll back, assert 0 persisted) verify driver behavior
without polluting the append-only tables. This is the only "test" the postgres-js path
has — see deferred minor #5, vindicated twice today.

Fix-on-touch struck: the redundant inline main-module entrypoint in
`notify/telegram-bot.ts` is gone; `pnpm telegram:bot` via `jobs/telegram-bot.ts` is the
only entrypoint.

### Upload idempotency (2026-08-25, migration 0006)

`insertOwnerCostLot` is now an UPSERT-BY-VALUE: same cost open → `'unchanged'` (no-op);
different → `'superseded'` (close old via closed_on + insert new, audit names both);
none → `'created'`. Migration `0006_owner_lot_idempotency.sql` adds a partial unique
index — **at most one OPEN owner-telegram lot per (instrument, account)** — so the
invariant holds against raw SQL from any code path, FR-03 style. Bot messages speak the
outcome (Recorded / Updated ₹old→₹new / Unchanged). Production applied; a test in
networth-cost-fallback.test.ts was updated because two OPEN lots per position are no
longer representable — deliberate schema change, not a widened assertion.

### Portfolio verification (owner answers, 2026-08-25 evening)

- ICICI Nifty 50 under BOTH indmoney (₹6.57L) and zerodha Coin (₹46.7k): **both real**.
- Tata Motors dual entities: **both real** (TMCV 100u + TMPV 100u per Zerodha
  screenshot) — and the screenshot exposed that our two lots carried SWAPPED costs;
  corrected in production through the supersede path (`via: 'owner-correction'`):
  Tata Motors Ltd ← ₹18,789.88, TMPV ← ₹41,530.77.
- "US fractional basket" line was never a product: INDmoney code 118186 IS Apple Inc.
  (fixture proves it; owner screenshot shows the US book = 6 named holdings, summing
  exactly to the app's portfolio value). Fixed `INDMONEY_TO_CANONICAL['118186']`
  → `US:AAPL`; Apple had been wearing the seed basket's name and carrying the whole
  book's invested figure as its own cost.
- Reliance Power (groww, manual closure) ₹2,565: **owner-confirmed**.
- GOTCHA → FIXED STRUCTURALLY (2026-08-26): the LLM's line-anchoring flips on
  near-identical names (TMCV/TMPV) nondeterministically — it bit THREE times in one
  night, once writing TMCV's cost onto TATAPOWER's row. Fix, layered: (1)
  `src/sources/statement-tickers.ts` — owner-verified Zerodha symbol → instrument map
  (28 pairs from the owner's own statements/confirmations; nothing inferred); a ticker
  hit OVERRIDES the model's guessed line (`resolveProposalTarget`). (2) The extraction
  prompt now carries "KNOWN SYMBOL MAPPINGS" so anchoring improves at the source.
  (3) Accumulating proposals that target the same holding with DIFFERENT costs are
  flagged ⚠️ and `/confirm all` SKIPS them — only explicit `/confirm <#>` writes a
  conflict, so last-write-wins roulette is dead. New holdings must be ADDED to the map
  (owner-verified only) or they fall back to line anchoring.

---

## Whole-branch review — 2026-08-22, READ THIS BEFORE THE FIX WAVE

Four parallel reviewers over `ab91f87..3aada17`. **7 Critical, ~35 Important, none visible to the
235/235 green suite.** No reviewer voted merge. Full register:
`.superpowers/sdd/2026-08-12-sentinel-phase-0/branch-review-findings.md` — read it before touching
anything on this branch. Five MEMORY.md statements were proved false and are corrected in place above;
the register lists them.

Clean and not to be re-litigated: IPS 3.1-3.10 byte-identical to the PRD, Tasks 6-9 arithmetic
recomputed and reconciled, AES-256-GCM correct, append-only triggers on `audit_log`/`snapshots`
verified, Telegram owner-lock unbypassable.

## Plan audit — tasks 7–15 audited 2026-08-14 BEFORE implementation

**21 findings. Full register:
`.superpowers/sdd/2026-08-12-sentinel-phase-0/plan-audit-findings.md` — read it before
starting any task from 7 onward.** Do not implement a task until its findings are struck.

Five critical, in priority order:

1. **T7** reference test contradicts the plan's own derived value (₹82,124 vs a `< 82,000`
   band) — fails on first run.
2. **T10** the no-catch-up architecture test does **not** enforce the firewall. It greps for
   an import string; passing `fundedRatio: number` as a parameter from an allowed file
   defeats it entirely, as do dynamic imports, double quotes, and any file outside `src/`.
3. **T11** the Kite read-only test forbids only the literal name `placeOrder`.
   `submitOrder()` passes. Needs a full method allowlist.
4. **T11A** `oauth_clients.client_secret` is stored in plaintext while the token table beside
   it is AES-256-GCM encrypted.
5. **T13** requires PRD §3.1–§3.10 **verbatim** (shown to the owner at −20% drawdown, so a
   paraphrase is a product failure) — and §3.2–§3.10 exist in no artifact in this repo.
   **Resolved 2026-08-22** — owner supplied PRD text in `PRD_investment_agent.md`; copied verbatim into `src/config/ips-v1.md`.

Two structural ones worth holding in mind: **T15 never wires the OAuth INDmoney source**, so
11A and 11B would be built and then never used; and **T12's staleness engine reads only
`holdings`**, so it may be structurally blind to stale prices, NAVs and FX.

## Owner decisions (do not re-litigate)

- **Batch C holding rules (2026-10-31/11-02).** Four kinds per holding: NO_ADD, HOLD_UNTIL (date, IST), NO_REBUY,
  CAP_PCT (bps of the WHOLE portfolio = sum of all positions, same as sizing). Matched by `fundAliases`/`sameFund`.
  `ruleBlock` returns the first UNWAIVED breaking rule. Money a rule refuses is spread over other eligible funds.
  Allow once = `holding_rule_exceptions` scoped to an IST month OR a lump sum, never both; a month exception never
  covers a lump sum. Enforced in gateRecommendation (every leg, suppressed_by HOLDING_RULE), checkRails (order's
  IST month), sizeCandidates (via `ruleCheck` closure — sizing.ts must not import holding-rules, advisor firewall),
  SIP suggestions, switch check, index picks, exits (heldByRule), lump sizing. HOLD_UNTIL never hides red-flag
  evidence; it only stops a sell recommendation.
- **Batch C life events.** SALARY_CHANGE, JOB_LOSS, NEW_DEPENDENT, RETIREMENT_AGE, MEDICAL_EXPENSE (+ ENDED);
  WINDFALL is refused — it is Money received. Events never change a number: they raise review lines (rail →
  closes on an unrefused rail proposal after the event; constant → Still right / Needs changing (waits for a code
  change); goal → web only). Stop-events (job loss ≥ 3 months, medical > ₹30L, not ENDED) only FLAG that pausing
  SIPs is permitted. Owner is already married — no marriage event.

- **EPF: passive, not a target (decided 2026-08-23).** The ₹13.54L is mandatory ServiceNow
  payroll EPF and ServiceNow keeps contributing. The owner adds **nothing further** — no VPF,
  no FDs. It stays in net worth and counts as DEBT per PRD §3.3 ("EPF counts as debt-like"),
  but it is **not a lever**: never propose adding to it, and never let it satisfy a debt goal.
  It is 68.7% of the debt bucket, so any debt-percentage rail is really an EPF rail.
- **Bonds are the owner's ONLY chosen debt (decided 2026-08-23).** No EPF top-ups, no FDs.
  Consequence: chosen debt is ₹6.16L = 12.9% of the portfolio, and it **halves** when
  Sammaan matures 26-Sep-2026.
- **IPS bands: DEBT floor DROPPED, cash ceiling becomes an OWNER RAIL (decided 2026-08-23).**
  PRD §3.3 says "Debt/EPF/cash: remainder", so `DEBT.min = 0.25` was an invented floor that
  would have nagged the owner to buy debt he has explicitly decided against — permanently,
  since chosen debt sits at 12.9%. `IPS_BANDS` now carries **only PRD-verbatim rails**
  (EQUITY ≤60%, GOLD 5–10%), so every IPS breach can cite a clause, as the PRD preamble
  requires. The 20% cash ceiling is kept as an explicit **owner rail in `settings_rails`**,
  reported separately from "Allocation vs IPS §3.3" and subject to the 48h cooling-off.

- **Fixture PII: accepted, repo stays private (decided 2026-08-23).**
  `tests/fixtures/indmoney-holdings-mcp.json` is a real capture — INDmoney internal user
  id, masked account tails, employer legal entity, exact balances. No credentials, so not
  a secrets violation. The owner is the only user and the repo is private, so it stays as
  captured; several tests derive their expectations from it and redacting would either
  break them or require invented values.
  **Revisit trigger: if this is ever turned into an app for anyone else.** At that point
  the whole security model changes (multi-tenancy, RLS policies with real roles, secret
  handling, this fixture) — treat it as a redesign, not a patch.

- **Runtime: TypeScript everywhere.** One package. Next.js UI + jobs as TS scripts. vitest.
- **Infra: nothing provisioned yet.** No Supabase project, no Telegram bot, no Kite app.
- **Execution: subagent-driven.**
- **INDmoney login: CLI loopback** (`pnpm indmoney:login`, 127.0.0.1 listener) for now —
  not a web button, and not a Next.js dependency in Phase 0. **Ran successfully 2026-08-22**:
  scope `portfolio:read`, refresh token stored encrypted in the local `.pglite`.

- **Funds first (2026-10-13, amended 2026-10-23; spec `2026-10-23-funds-first-design.md` §4).**
  - Funds take priority over stocks in the monthly advice.
  - No owner watchlist sign-off for a stock; the universe is the stocks scored today.
  - Five stock checks (debt, pledge, valuation, growth, management): any FAIL is a no; UNKNOWN is a FAIL.
  - A stock must also be HIGH band: composite ≥ `BANDS.high` (85), plus the quality gate.
  - The monthly fund pick tops up **held** funds only (category-rank top half; index/ETF exempt).
  - **IPS §3.4 amended: core ≥ 70% of equity flows** (was 75%); mid/small funds and stocks share the 30%.
  - Funds before stocks in a month: stocks are sized only when no fund type is below its signed
    midpoint, and never before a mix is signed (owner-approved 2026-10-26).
  - Sentinel proposes the per-type ranges; the owner signs them whole on `/funds` (no edits).
  - On signing, Sentinel suggests SIP amounts per fund (never a sale; total unchanged).
  - For US index and Nifty Next 50 the owner opens new index MFs; Sentinel names the fund.
  - **FR-12 amended 2026-10-27:** fund top-ups into MF, ETFs and gold (instrument kind MF/ETF/GOLD, rec
    kind `rebalance`) are exempt from the 12-month repeat-buy hold; stocks and fund switches are not.
    Gold ETFs and SGBs are both kind GOLD, so both are exempt.
    The ≤4/month cap still counts them.

## Documented scope calls (deviations from a literal PRD reading)

1. **No Next.js UI in Phase 0.** IPS is rendered via Telegram and a `pnpm ips` CLI.
2. **INDmoney sync via OAuth refresh tokens** (revised — see Gotchas). `FileIndmoneySource`
   is demoted to fallback / test double. **NOT TRUE OF THE SHIPPED BRANCH (corrected 2026-08-22):**
   `sync.ts:81` wires `FileIndmoneySource` only; `RemoteIndmoneySource`, `McpClient`,
   `ensureAccessToken` and `fetchUsdInr` have no production caller. Tasks 11A/11B are dead code
   until the fix wave wires them.
3. **Supabase not provisioned.** PGlite locally, identical SQL.

---

## Contracts

### `Db` — `src/db/client.ts` — **THE PLAN'S BRIEFS ARE STALE ON THIS**

The briefs describe a 2-method interface. The shipped one has four. Restate this
verbatim in every subagent dispatch that touches the DB:

```ts
export interface Db {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  /** Executes one or more statements over the simple protocol (DDL / migration files). */
  exec(sql: string): Promise<void>;
  /** Runs fn inside a transaction on a single pinned connection; rolls back if fn throws. */
  withTransaction<T>(fn: (tx: Db) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}
```

`openDb(url?)` → PGlite when `url` is undefined or `pglite://`-prefixed, else postgres-js.
postgres-js `withTransaction` is built on `sql.begin()`. Inside the tx wrapper: `query`
passes params, `exec` passes none, `close()` is a no-op, `withTransaction` does not nest.

### Money — `src/money/paise.ts`, `src/money/fx.ts`

`Paise` / `Cents` are unique-symbol-branded `bigint`. Exports: `rupees`, `paise`,
`dollars`, `cents`, `addP`, `subP`, `mulP`, `pctOf`, `formatInr`, `rateMicros`, `usdToInr`.
`parseMinorUnits` rejects sub-paise precision. `mulP` goes through integer micros,
truncating toward zero. `formatInr` does Indian digit grouping (₹2,15,000) and compact
units (₹13.54L / ₹1.24Cr) with exact thresholds at 100000 / 10000000 whole rupees.

### Schema — `migrations/0001_phase0.sql`

16 tables: `instruments, snapshots, holdings, lots, buckets, bucket_flows, milestones,
rsu_grants, rsu_vests, loans, loan_schedule, ips_versions, fx_rates, incidents,
settings_rails, audit_log`. Money columns are `BIGINT`. `holdings.avg_cost_paise` is
deliberately NULLABLE (NULL = unknown cost). Append-only enforced on `audit_log` and
`snapshots` by four statement triggers — UPDATE/DELETE **and** TRUNCATE.

### Planning assumptions — `src/config/assumptions.ts`

Single source of truth for PRD §15.2. Equity CAGR 12% ±3%, inflation 6%, SWR 3.5%/4%,
SIP step-up 10%, **`salaryStepUp` 10% — separate key from `sipStepUp` on purpose** (equal
today; do not re-merge them), RSU refresher $20k/yr over 4 years net 70%, seed USDINR 95.3,
seed NOW price $127.54, child arrives 2028 (−₹10k/mo), FI at age 55, owner born 1995,
FI income floor ₹3L/mo, stretch ₹5L/mo.

### Free envelope — `loadFreeEnvelope(db, nowIso)` in `src/domain/sips.ts` (2026-10-14)

Every sizing / order-gate / portfolio-rail / rebalance / advisor / web path reads
`loadFreeEnvelope` — **never `tactical_monthly_paise` directly**. Envelope =
`max(0, min(tactical, budget − live SIPs − goal set-aside))` (set-aside =
`goal_setaside_monthly_paise`, default 0, on `FreeEnvelope.setAsidePaise`; 2026-10-22). Unknown (no snapshot, snapshot older than
`SIP_MAX_AGE_DAYS` = 7, any non-MONTHLY SIP, unparseable clock) ⇒ `envelopePaise: null`
with a named `reason` ⇒ every BUY withheld. Never the full budget as a fallback.

**SIP gaps (2026-10-15):** `FreeEnvelope` also carries `spentPaise` (always known) and
`remainingPaise` (null iff envelope null); remaining = `max(0, envelope − spent)`. Spent
(`loadMonthSpend`) = Sentinel BUY orders (latest revision quantity; the order's own intent
excluded via `excludeOrderIntentId` when re-gated on modify/resurface) + `owner_purchases`.
SIP instalments are never in spent. **All month logic is the IST calendar month**
(`istMonth`/`istDate` in `sips.ts`; order spend moved from UTC). Departed SIPs (seen this
IST month on/after their instalment day, then gone) still count in the commitment.
INDmoney keeps `sip_id` across a step-up/start-date edit (live evidence 2026-10-13/14), so
no double count. Rebalance route capacity stays on the envelope; only the BUY tranche uses
remaining (spend must not push the engine toward a SALE). At a ₹0 tranche the redirect A1
names the target fund (FR-11). Owner-log "today" is the IST date.

**Owner SIP payments (2026-10-16, migration 0034):** `owner_sip_payments` holds an
owner-stated instalment the feed cannot see (HDFC Mid Cap ₹3,001, 12 Oct, stopped before
tracking began). `loadSipCommitment` adds, per fund (ISIN/canonical aliases joined by
`sipInstrumentKey`), only `max(0, recorded − feed amount incl. departed)` and only in the
row's IST month — never on top of the feed. Surfaced as `SipCommitment.ownerPaidThisMonth`
(`countedPaise`). Stale/absent feed still ⇒ total null. Written only by
`recordSipPayment` (required `source`, e.g. `owner-chat`); no web form by owner decision.
Pending mandates (Invesco) are NOT modelled — deferred to a later batch. `advisorBudget`
lists the counted part too, so its SIP list still sums to `sipTotal`.
**RLS posture restored (0035, 2026-10-16):** no public-schema policy may exist; a new table
gets `enable row level security` and nothing else. Test-enforced (`pg_policies` = 0).

**Rebalance capacity with SIP drag (Task 7 ruling, replaces the spec's
`dilution − inflow`):** `capacity = max(0, dilution − inflow·(1−max)/max)`. The spec's form
called a shrinking overshoot unclosable and proposed a SALE. **Owner note:** the
pre-existing `flowCloses` compares drift to dilution capacity without the ×max factor, so
it overstates flow closure ~1/max (biased toward REDIRECT, away from sales). Not fixed.

---

### Goal plan — `src/domain/goal-plan.ts` (2026-10-21, branch `feat/goal-plan`)

- `loadGoalTracker(db, nowIso, signedCeilingPct?)` → `GoalTracker { asOf, monthlyBudgetPaise, cards, fiPots }`;
  `GoalCard.balancePaise` null = unknown (stale/missing NOW price), never ₹0. `loadGoalPlan(db, nowIso)` →
  `{ tracker, plan: GoalPlan { money, totalExtraMonthlyPaise, proposedBudgetPaise, risk, signedCeilingPct } }`.
  Both **throw** on a stored ceiling outside 60–92; web getters (`getGoals`, `getAdvisor().goalPlan`)
  catch → null + reason.
- **Firewall rewritten, not removed:** only `web/` imports goal-plan.ts; no `src/` module may
  (`tests/architecture/no-catch-up.test.ts`). The plan acts only through owner-signed 48-hour rail
  changes: `monthly_budget_paise` (+ `tactical_monthly_paise` when it binds), and
  `goal_equity_ceiling_pct` (60–92, default 60). The engine applies it as the rebalance's
  **portfolio** equity OVER threshold (not new money only); raising it never triggers a sale.
- **House and emergency are signable via the goal set-aside (owner 2026-10-22, replaces I-1):**
  signing raises `monthly_budget_paise` AND `goal_setaside_monthly_paise` by X (set-aside proposed
  first), so the envelope is unchanged. `signable` = not a future route. `proposedBudgetPaise` =
  budget + every signable extra; `proposedSetAsidePaise` = set-aside + house + emergency extras.
  A higher set-aside is a TIGHTENING (`isLoosening` exception); 0 is allowed for that key only.
  FI projects on budget − set-aside. The owner still moves the money and logs it on /log.
- **House default fund (owner 2026-10-22):** the HOUSE route is one DEBT leg labelled `HOUSE_FUND`
  (Edelweiss Arbitrage Fund (Direct Growth)), linked to a held position matching both /edelweiss arbitrage/i and /direct/i
  (a Regular plan or the Edelweiss 2033 bond never links),
  else `instrumentId` null — never `addTarget`, never LIQUIDBEES.
- **Advisor budget hold:** the monthly advisor waits until the month's budget is confirmed
  (`confirmBudget`, the "Keep ₹X" button) or changed, or the 7th IST passes; a pending budget
  budget, tactical or goal set-aside change holds even after the 7th (`loadBudgetMonth`); the key set
  is `BUDGET_RAIL_NAMES` in `rail-values.ts`, shared with `pendingBlocks` and the budget editor.

### Log batch A contracts (2026-10-22)
- **Bucket balances:** `src/domain/bucket-balances.ts` is the one reader (`loadBucketBalances`,
  `loadSpLabels`, `idleBankCash`); it skips reversed flows. Sizing and the cash ceiling hold back
  B3 **and SP** from bank cash via `idleBankCash` (CASH positions − B3 − SP; null if no CASH).
- **SP "Planned spending":** a bucket, not a goal card; per-label pots (`bucket_flows.label`, SP
  only). A label closes at ₹0. A spend from SP picks an open label (web picker); money into SP
  takes an open or new label.
- **Earmark cash rule:** an earmark into SP or B3 from a non-cash source (FI, B2, B4) needs idle
  bank cash; SP↔B3 needs the source only. FI corpus is caller-supplied (`/api/log` sums
  `loadGoalTracker().fiPots`; null → refused). Only money already in a goal can leave it.
- **Reversals** (`src/domain/reversals.ts`): a `log_reversals` row, never an edit. Groups
  (earmark, spend, owner_sale) key on their audit row id and reverse together; singles key on
  their table id. Refused if any final balance (per bucket, per SP label) would go below zero,
  naming the outflow to reverse first. Owner rows (`source` `owner-*`) only; only entries logged
  since batch A (audit `rowId`/`rowIds`); notes and reversals are not reversible. The web shows
  Reverse only when `canReverse` (web/lib/log.ts).
- **Deferred minor:** the sale oversell check assumes one manual-seed row per instrument.
- **Prod fix 2026-10-23 (browser QA):** every /log reversal was refused on prod — owner-log,
  reversals and owner-sips stringified their audit payloads (see Gotcha 3 above). Now objects;
  SQL readers go through `auditPayload(alias)` (`owner-sales.ts`), which unwraps legacy string
  rows. A synced holding is now oversell-checked: units ≤ the max per-snapshot sum over accounts
  from the last feed snapshot strictly *before* the sale (the evening sync on the sale day already
  shows the reduced quantity); never reported anywhere = holds 0. Test row: owner_sales id 1
  (999999 IND:GOOGL, audit 728) — reverse it on /log once deployed.
- **Deferred to the fix wave (cross-cutting):** ~25 other `JSON.stringify(...)` → `::jsonb` sites
  (controls.ts ×11, bond-redemptions ×2, proposals, replay, cadence, rails, report-runs,
  watchlist-signoff, cleanup, order-drafting). Nothing reads them by key in SQL today, so nothing
  breaks; the guard test (`reversals.test.ts`) only covers the three owner-log writers.
- **Deferred minor (pre-existing):** `sizing-input` sums the latest rows from every source, including
  seed rows `loadPositions` has replaced with live data; an instrument in both seed and a live feed
  could have its units counted twice when a sale is sized. US:NOW is not affected.

### Funds-first contracts (2026-10-26, branch `feat/funds-first`)
- **Stock checks** (`src/domain/stock-checks.ts`): `evaluateChecks` (pure, always five results in
  order debt, pledge, valuation, growth, management; each with value, threshold, as_of, source);
  `isPassed` = quality gate ∧ composite ≥ 85 ∧ five PASS. `loadStockChecks(db, asOf, now)` reads the
  latest `signal_scores` date ≤ asOf; P/E is **recomputed on read** (latest close ÷ uploaded EPS) and
  compared to ≤ 1.5× sector median over the whole latest upload (`uploadSectorPe`). Management FAILs
  whenever governance events exist (even UNCHECKED); 5y PAT ≤ 0 FAILs; promoter "a year ago" must be
  365–400 days before the latest upload, else UNKNOWN.
- **Governance** (`src/sources/news.ts`): `governanceStatus(db, id, now)` → CLEAR only on a
  successful 3-year BSE run ≤ 35 days old, else UNCHECKED; events listed whatever the status.
  Rating downgrade is read from the headline only. `backfillGovernance` takes `scrips` (fetch once).
- **Signed mix** (`src/domain/fund-mix.ts`, `fund_mix_signed`, 0037): append-only; the latest row is
  in force. `approveMix` refuses if the proposal band moved. `typeOf` resolves the ISIN from the
  instrument or any canonical sibling, then `FUND_TYPE_BY_ID` for ISIN-less held funds
  (IND:INDS20619 → NEXT50, IND:VOO and IND:118951 → US; all topUp false).
- **Advisor firewall covers fund-mix.ts** (`tests/advisor/firewall.test.ts` FORBIDDEN): the owner's
  signature lives there. Pure types (`FundType`, `FUND_TYPE_LABEL`, `RangeRow`, `midBps`, `FundBuy`,
  `FundCandidates`, `byGap`) live in the leaf `fund-types.ts` (re-exported by fund-mix.ts); sizer and
  anything advisor-reachable import the leaf. `Candidate.fund` carries the signed `minBps`/`maxBps`.
- **Fund candidates:** `loadFundCandidates(db, asOf)` → held, topUp, type below its **raw** signed
  midpoint (raws sum 97.5%), active funds in
  the category's top half; sorted `byGap`. `Candidate.vehicle` ('FUND' | 'STOCK') and `Candidate.fund`
  ({fundType, actualBps, midBps, quality} | null) carry it to the advisor.
- **advise-v3** (`src/advisor/recommend.ts`): funds shown first and exempt from the news gate; a stock
  BUY must return `whyNotFund` (refused otherwise; kept only on a stock BUY).
- **Fund rec** (`signAdvice`): kind `'rebalance'`, intent "top up <type> toward the approved fund mix",
  clauses 3.4/3.5, machine falsification `null` (the fund exit is the category-rank switch). Named
  alternates may be ELIGIBLE or WITHHELD for `TRANCHE_USED` only; with none, a fund primary gets a
  no-instrument REDIRECT leg "reach <type> through next month's SIP" — never NSE:NIFTYBEES.
- **`suggestSips`:** typed SIP total re-split; weight = mid + max(0, mid − actual), 0 for a no-new-money
  type; non-core capped at 30% (core scaled up); pro rata within a type, else the largest held
  top-uppable fund, else a new-fund row; each row floored to ₹100, remainder to the largest Nifty 50 row.
- **Index chooser** (`src/sources/index-funds.ts`, `index_fund_candidates`, 0038): daily INDmoney
  listing in sync; `chooseIndexFund` eligible = benchmark match ∧ AMFI Direct Growth code ∧ SIP open;
  ranked by expense ratio, tracking error (only if any eligible row has it), AUM. Missing values are
  shown as not-proposed, never ranked as 0.

### Fund switch contracts (2026-10-29, branch `fix/sip-suggestions`)
- **`sip_moves`** (0039): from/to instrument ids, `amount_paise` > 0, `first_month` `YYYY-MM`,
  `occurred_on`, `as_of`, `source` 'owner-web'; append-only + RLS; reversed only via `log_reversals`
  entity `'sip_move'`. `logSipMove` refuses unless both funds share an AMFI category **and the same
  `indexType`** (NIFTY50/NEXT50/US or null, `sipMoveFunds`; Nifty 50 → Next 50 refused); one active
  move per "from" fund. /log pickers group index funds by `"<category> · <index label>"`. No FK to `instruments`; `loadActiveSipMoves` inner-joins.
- **Move semantics:** a move = stop the old SIP + start the same amount in the new fund. An active
  move's "from" feed SIP is **dropped** even while the feed still lists it, and the "to" stands in
  (logged amount until the feed shows it, then the feed amount): the money is counted once. Moves and
  SIPs join funds by `fundAliases`/`sameFund` (canonical id + ISINs + feed ISIN), never raw id.
  Logged starts (`sip_starts`) and moves stand in from their first month only (`loadSipCommitment`, sipId `logged:start:N` / `logged:move:N`);
  a stand-in retires once any snapshot after its log listed the fund, and is dropped if a move this month has it as "from";
  feed rows match by their own `sips.isin` (an IND:* feed id is often no instrument). `fundAliases`/`sameFund` live in sips.ts, re-exported by fund-mix.
- **Switch check** (`loadFundMoves`): one challenger and one bar decide both the SIP and the units
  answer. Active funds: `SWITCH_MARGIN`. Index funds (Nifty 50 / Next 50 / US): same-index peers
  only, on expense ratio, **bar `INDEX_SWITCH_MIN_BPS` = 10 bps**. No tax rupee figure (no fund
  purchase dates). An active holding with a **null expense ratio gets no challenger** ("expense ratio
  unknown"). `SipAnswer` has `'unknown'` (stale/unknown feed, with `sipUnknownReason`). The SIP card
  and `loadFundCandidates` read "leave this fund" from `loadFundMoves` (units `move`), not `evaluateSwitches`.
- **Index challengers are instruments:** the daily index job registers each ranked same-index fund as
  `MFU:<scheme>` (metadata `indexChallenger`, `category` = the held same-index fund's AMFI category,
  `indexType`, `benchmark`, `asOf`, `source`), skipping funds already held. They appear in `loadUniverse`.
- **`expensePctToBps(0)` → null** (a 0% expense ratio is a missing value, not free).
- **`holdings.avg_cost_paise` on a live INDmoney MF row is the fund's total invested**, not per unit;
  gain if sold = value − invested, null (rendered "unknown") when any account's invested is null **or
  the cost was carried over from a retired seed row** (`Position.costFromSeed`).

## Gotchas learned the hard way (each cost a fix round)

- **GitHub cron runs hours late.** `sync.yml` is `30 13 * * *` (19:00 IST) but fires 8–15 h late,
  often past UTC midnight. Never key a fetch on the run's own date alone; the price step catches up
  the last 10 sessions (`backfillPrices`). `backfill:prices` has no `--env-file`: it writes local
  PGlite unless run as `tsx --env-file=.env src/jobs/backfill-prices.ts`.
- **INDmoney refresh token dies ~30 days after `pnpm indmoney:login`** (2026-11-12 login, dead
  2026-12-13), whatever the refresh traffic. Last login = latest `audit_log` row `oauth AUTHORIZED`.

- **`mf_sips` `step_up_by` carries no unit** (`1000` meant ₹1,000, `10` means 10%).
  `inferStepUp` reads ≤100 as percent, else rupees, and stores `step_up_inferred`.
- **`incidents.id` is a uuid** — "latest incident" must order by `opened_at`, never `id`.

- **Scheduled scripts must not require `.env` (2026-09-18).** GitHub runners receive env
  directly and have no gitignored file. `sync`, `digest`, `report`, `screener:remind` use
  `tsx --env-file-if-exists=.env` under Node 22; existing environment wins over local file.
  Startup probes cover both modes without executing jobs. Vitest does not typecheck, and
  regex workflow tests do not validate YAML: run tsc and parse YAML independently.

- **PGlite returns `bigint` columns as JS numbers, not strings**, and `date` columns as
  `Date` objects. The plan's own T8 test asserted `net_paise === '900000'` and would have
  failed on that alone. Always widen through `BigInt()`; never compare a bigint column to a
  string literal. (Precision is lost above 2^53 paise ≈ ₹90,000Cr — not reachable here.)
- **PGlite is a SINGLE connection**, so a query issued on the outer `Db` while a
  `withTransaction` is open still lands *inside* that transaction. A test cannot distinguish
  "inside the tx" from "outside" that way — mutation-check transaction wrapping by removing
  `withTransaction` outright, not by moving one statement out of it.
- **Multi-statement SQL needs the simple protocol.** Neither driver accepts it through
  the parameterized/extended path. Hence `Db.exec`.
- **postgres-js is a pool.** Raw `begin`/`commit` as separate `sql.unsafe()` calls can land
  on different connections. Transactions must go through `sql.begin()`.
- **Postgres does not fire DELETE triggers on TRUNCATE.** Append-only needs its own
  `before truncate ... for each statement` trigger or the audit trail can be wiped.
- **`snapshots` refuses UPDATE and DELETE** (append-only trigger), so an upsert on it must
  be `on conflict ... do nothing` + select, never `do update ... returning`. Since `0003` it
  also carries `unique (business_date, source)` — writeSnapshot's select-then-insert was
  check-then-act, and two racing syncs would each insert and double-count the portfolio.
- **Append-only now covers four tables, and `lots` is a special case.** `audit_log`,
  `snapshots`, `ips_versions` and `bucket_flows` refuse UPDATE, DELETE and TRUNCATE.
  `lots` cannot be blanket append-only — closing a lot on disposal is a legitimate
  UPDATE of `closed_on` — so `sentinel_lots_immutable()` refuses DELETE/TRUNCATE and
  allows an UPDATE only when every column except `closed_on` is unchanged.
- **RLS is enabled on all 18 tables in `0004`, with no policies.** That denies `anon` and
  `authenticated` outright while the owner/service role bypasses, which is the right
  posture for a single-user agent. **Not** `force row level security` — that applies to
  the owner too and would lock the jobs out. `DATABASE_URL` must therefore be the
  service-role/owner string. The PRD constraint was triggers *plus* RLS, and RLS had
  existed only as a comment saying it would be added at provisioning — migrations are the
  only path to Supabase, so it would never have been applied.
- **A curated instrument row beats the payload.** `writeSnapshot`'s `on conflict (id)` used
  to `set name = excluded.name`, which overwrote the owner-verified "Sammaan Capital Limited"
  with the API's stale pre-rebrand "Indiabulls Housing Finance Ltd". It now enriches only
  columns the curated row left NULL (`isin`, `sector`, `issuer`) and never touches `name`.
- **`import.meta.url === "file://" + process.argv[1]` NEVER matches on Windows.** argv[1] is
  a drive path (`D:.ts`), the URL is `file:///D:/a/b.ts`. Every CLI entrypoint guarded
  that way was a silent no-op that exited 0 — `pnpm migrate` reported success against an
  empty database. Use `isMainModule()` from `src/util/main-module.ts`, never a hand-rolled
  comparison.
- **An unset GitHub Actions secret interpolates to `''`, not `undefined`.** `openDb` read
  that as "use the embedded PGlite" and produced a confident ₹0 net-worth digest at exit 0.
  A blank-but-present `DATABASE_URL` now throws. Apply the same reasoning to any env read
  that has a "sensible default" — in CI the default fires on a typo, not on absence.
- **`loadEnv` demands nothing by default** (it used to default to `['all']`, which crashed
  both scheduled jobs on startup over credentials neither reads). A job must name its
  purpose, which is also the only way it gets the narrowed `CryptoEnv` / `TelegramEnv` type.
  Each job module exports `ENV_PURPOSES`, and `tests/jobs/workflow-env.test.ts` derives the
  environment from the real workflow YAML and asserts the job starts under it.
- **A NOT NULL test can test nothing.** If the row omits *other* NOT NULL columns, Postgres
  rejects on those first and the test passes regardless. Use real parent fixtures, omit
  exactly one column per negative case, and include a positive control.
- **A guard-rail test that hard-codes both sides catches no regression.** Derive the actual
  side from the real data structure; mutation-check that it goes red.
- **A wide test band hides transcription slips.** An 8%-wide band let a ₹1L error through
  (`555_400` vs the correct `655_400` for SMALLCASE-RESIDUE).
- **INDmoney sync design (corrected).** The earlier reasoning — "a CI runner can't complete
  OTP + MPIN, therefore sync must be file-based" — had a true premise and a false
  conclusion. The runner never logs in; it uses a **refresh token minted once
  interactively**. Verified metadata: issuer `https://mcp.indmoney.com/`, endpoints
  `/authorize` `/token` `/register`, scopes `portfolio:read` `market:read`, grants
  `authorization_code` + `refresh_token`. Read-only is enforced by the token's scope.
- **Kite Connect:** order + account APIs free since Mar 2025; market data ₹500/mo; **static
  IP mandatory for order placement** — a Phase 3 concern only, and the deep-link bridge
  avoids it. Phase 0 is read-only.

### Task 10 gotchas (2026-08-22)

- **FundedRatio brand does NOT close parameter injection.** The brand `number & { readonly __brand: unique symbol }` is a subtype of `number`, so it is assignable to a bare `number` parameter. The architecture test documents this honestly: enforcement is via the import graph + allowlist, NOT the type system. Two routes are acceptable: (a) make the type structurally non-numeric (opaque object with `.value` unwrap — a speed bump, not a wall), or (b) drop the brand claim and state plainly that import-graph enforcement is the mechanism, with TODO(Phase 1). The project adopts approach (b) honestly.
- **Money is never a float.** Use `rupees(monthlyInr) * 12n` pattern (not `rupees(monthlyInr * 12)`) to avoid float-before-money anti-pattern. The `rupees()` wrapper then multiplies by the bigint `12n`, keeping everything in integer paise.
- **`funded_status` is unreadable by any sizing or risk function.** This task *is* that constraint. Do not weaken the architecture test to make anything pass. No catch-up behavior.
- **Architecture test enforces the funded_status firewall via a REAL import-graph walk.** `tests/architecture/no-catch-up.test.ts` reads `src/**/*.ts` off disk, extracts every relative specifier (static, side-effect and dynamic), and computes the TRANSITIVE closure of modules that reach `src/domain/funded-status.ts`. That set must equal the allowlist exactly — currently `src/domain/buckets.ts`, `src/notify/digest.ts`, `src/jobs/digest.ts` — so both an unlisted reacher AND a stale listing fail. Three further guards: no module matching `/(sizing|size|risk|recommend|rebalanc|allocat|order|trade|position)/i` may be allowlisted; no module outside the allowlist may even NAME `fundedRatio`/`fundedStatus`/`funded_status` (this is the parameter-injection path the type brand cannot close); and the graph must be non-empty, so the suite cannot pass vacuously. **The earlier note here — that the allowlist was `['src/notify/','src/jobs/','src/render/']` and needed narrowing — was false: there was no checker and no allowlist at all.**
- **Two acceptable routes for the FundedRatio brand**: (a) structurally non-numeric opaque object, or (b) honest brand with import-graph enforcement + TODO(Phase 1). Project adopts (b).
- **Architecture test no-catch-up** must assert: every relative specifier in `resolveSpec` resolves to a known key; mutation-check by breaking the assertion; funded ratio bands asserted exactly in paise (not loose `toBeCloseTo`); no `rupees(monthlyInr * 12)` float pattern.

### Task 11A/11B gotchas — the live login (2026-08-22)

- **`cmd /c start "" <url>` truncates an OAuth URL at the first `&`.** cmd.exe treats `&`
  as a command separator and the URL has no spaces, so Node never quotes it: the browser got
  `...authorize?response_type=code` with no client_id, redirect_uri, state or PKCE challenge,
  and cmd then tried to run `client_id=...` as a command. Verified directly. Use
  `rundll32 url.dll,FileProtocolHandler <url>` — the URL stays a single argv element and no
  shell parses it.
- **A callback handler must not collapse its failure modes.** The original rejected with a
  single ternary, so an OAuth error response, a missing `state`, and a stray probe all
  reported as "state mismatch (possible CSRF)" — which sent the first debugging pass at a
  phantom CSRF. Report the provider's own `error` / `error_description`.
- **One stray request must not kill the login window.** The old handler called `reject()` on
  the first non-conforming request to `/callback`, ending a five-minute window. A request
  carrying neither a code nor an error is answered 204 and the server keeps listening.
- **`loadEnv()` blocked a job on credentials it never reads.** `pnpm indmoney:login` died on
  `Missing required environment variable: TELEGRAM_BOT_TOKEN` — and no Telegram bot is
  provisioned. `loadEnv(source, purposes)` now validates per job; `['crypto']` returns a
  `CryptoEnv` whose `tokenEncryptionKey` is a plain `string`, which is what lets
  `Buffer.from(...)` typecheck without a redundant runtime guard.
- **`openDb()` with no DATABASE_URL is an IN-MEMORY PGlite.** The login would have printed
  "Refresh token stored encrypted" and then discarded the database on `close()`. `.env` sets
  `DATABASE_URL=pglite://.pglite`. Nothing in the repo loads `.env` (no dotenv dependency);
  `indmoney:login` runs `tsx --env-file=.env`, every other script still needs exported vars.
- **`TOKEN_ENCRYPTION_KEY` is durable state, not a per-run value.** It decrypts the stored
  refresh token; losing it means re-running the interactive login. It lives in gitignored
  `.env`, generated with `crypto.randomBytes(32)`.
- **DCR persists.** The client is registered once (`d421a08f-…`, public/PKCE-only,
  `has_secret: false`) and reused; a re-run does not re-register.

### Task 11 gotchas (2026-08-22)

- **Kite read-only surface is enforced by an exact method allowlist**, not a negative grep. The test at `tests/sources/kite.test.ts` asserts `Object.getOwnPropertyNames(KiteSource.prototype).filter(...)` equals `['fetch', 'getHoldings', 'name']`; a companion scan of the source file for `/orders|gtt|POST|PUT|DELETE|PATCH` must stay clean. Any mutating endpoint added is a hard failure, not a warning.
- **FileIndmoneySource is a fallback, not the production path.** It reads an owner-refreshed JSON snapshot. Staleness (Task 12) will nag when the file ages. The production `RemoteIndmoneySource` (Task 11B) implements the same `Source` interface and uses a refresh token minted once interactively (`pnpm indmoney:login`). The CI runner never completes OTP+MPIN.
- **`writeSnapshot` is the single upsert path for ALL sources.** It upserts `instruments`, replaces `holdings` for the same (source, business_date), and writes `audit_log`. Never write to `instruments`/`holdings` directly. Every row it inserts carries `as_of` (ISO string from the source) and `source` (the caller's source name).
- **FX sanity band is a data integrity guard, not a config.** `MIN_PLAUSIBLE=50`, `MAX_PLAUSIBLE=200` are hard-coded in `src/sources/fx.ts` because a bad USDINR rate silently misprices the largest single-stock position (US:NOW at ~₹1.2Cr). The band is intentionally wide enough for structural INR depreciation but narrow enough to catch API drift, missing key, or accidental `toFixed` coercion.
- **PGlite bigint columns are JS numbers.** The test in `write-snapshot.test.ts` uses `Number(result[0]!.n)` because `select count(*)` returns a `bigint` column that PGlite surfaces as a JS `number`. This is the same gotcha as Task 8 — widen through `BigInt()` when comparing to a literal, never compare to a string.

### Task 11B — MCP client & RemoteIndmoneySource contracts

**`McpClient`** — `src/sources/mcp-client.ts` is unchanged and works against the live
server (verified end-to-end 2026-08-22): Streamable HTTP POST, `Authorization: Bearer`,
`MCP-Protocol-Version: 2025-06-18`, lazy init, JSON + SSE. Endpoint `https://mcp.indmoney.com/mcp`.

**The original mapper was written against an invented fixture and never worked.** Every
field name in `tests/fixtures/indmoney-holdings-mcp.json` was made up, and the three tests
passed because they fed that invention back to themselves. The real contract, captured
2026-08-22 through the live tool:

- **`networth_holdings` REQUIRES `asset_type`.** Calling it with `{}` returns a pydantic
  `Field required` error. There is NO all-assets call — one call per asset class.
- **The reply is an envelope**: `callTool` returns `{ result: "<JSON string>" }`. Parse
  `result` to get `{ holdings: [...] }`. `payload.holdings` on the envelope is `undefined`.
- **Real row fields**: `investment_code`, `investment`, `asset_type`, `assetclass_l2`,
  `invested_amount`, `market_value`, `holding_percent`, `total_pnl`, `pnl_per`, `xirr`,
  `total_units`, `unit_price`, `broker`, `market_cap`. There is **no `issuer` field at all**
  and no `isin` field — the plan's `name`/`current_value`/`invested_value`/`isin` are fiction.
- **A row's `asset_type` is not the argument that fetched it.** Asking for `IND_STOCK`
  returns rows stamped `STOCK`.
- **`invested_amount` can be the string `'unknown'`** — it is that for **all 29** IND_STOCK
  rows. `typeof === 'number'` is the only safe test; `h.invested_value ? ...` is truthy for
  `'unknown'` and `.toFixed` then throws. Unknown cost is NULL (FR-02), never 0.
- **`investment_code` is polymorphic**: a real ISIN for bonds (`INE148I07GL3`), a numeric
  fund code for MFs (`5536`), an internal id for stocks (`INDS01338`) and US stocks
  (`118186`), and a *company name* for EPF. So ISIN-matching to the seeded bonds works only
  if the code is ISIN-shaped — `/^[A-Z]{2}[A-Z0-9]{9}[0-9]$/`, else prefix `IND:`.
- **The same instrument arrives once per broker/folio.** ICICI Nifty 50 (`5536`) appears 3x
  and Parag Parikh (`3229`) appears 3x. They MUST be aggregated: unaggregated, the largest
  single ICICI row is ₹3.77L against a real ₹7.01L, understating a single-scheme
  concentration, and duplicate ids collide on (snapshot, instrument).
- **Rate limit: 15 calls/min per tool, `networth_holdings` costs 2** (~7 calls/min). A
  throttled call returns **successfully** with `{error: 'rate_limit_exceeded', message,
  retry_after_seconds, ...}` INSTEAD of holdings. Reading that as "no holdings" would wipe
  the portfolio, so it is fatal. The fixture keeps a captured copy as `_rateLimitedResponse`.
  `RemoteIndmoneySource` spaces calls by `spacingMs` (default 9s; tests pass 0).
- **`holding_error` / `position_error` / `is_cached_response` flags** ride on the IND_STOCK
  reply. `holding_error: true` means a partial book — refused, not synced. `mf_sips` refuses it too. `is_cached_response`
  is a staleness signal for Task 12.
- **Unmapped `asset_type` throws.** The old `?? 'EQUITY'` default would silently classify an
  unknown holding as equity and feed a wrong asset class into allocation drift and the IPS
  bands. Mapped: STOCK/IND_STOCK/US_STOCK→EQUITY, ETF→ETF, MF→MF, BOND→BOND, EPF→EPF, SA→CASH.
  FD/PPF/NPS are deliberately unmapped (owner holds none — verified 0 holdings each).
- **Money values are INR for every class, US holdings included.** US rows carry
  `currency: 'USD'` on the instrument (matching the seed's `US:` ids) but INR `market_value`.

**IND_STOCK also returns the trading book** — `derivative_positions`, `drv_intra_day_positions`,
`mtf_positions`, `strategy_positions`, `commodity_positions`, `open_orders`,
`open_derivative_orders`. All are null/empty for this owner today. The mapper reads **only**
`holdings` and must keep doing so: persisting an F&O/MTF/intraday structure would build the
first half of a trading path the PRD forbids outright.

**Real capture, 2026-08-22** (52 holdings): IND_STOCK 29, MF 10, US_STOCK 6, BOND 3, EPF 2,
SA 2; FD/PPF/NPS 0 each (confirmed after a rate-limit retry, not assumed).

---

## All three loans — owner-verified 2026-08-14 from lender portals

Every loan in `SEED_LOANS` now comes from a real statement, and every field reconciles
arithmetically. **These are facts, not estimates — do not "correct" them toward the PRD.**

| | outstanding | EMI | rate | natural end |
|---|---|---|---|---|
| car1 (HDFC …7670) | ₹2,22,006 | ₹13,821 | **7.65%** | Jan 2028 |
| car2 (BoB …8366) | ₹4,68,205 | ₹17,223 | 7.95% | Mar 2029 |
| home (SBI, 2 a/cs) | ₹29,63,143 | ₹24,482 | 7.95% | Dec 2046 |
| **total** | **₹36.53L** | **₹55,526** | | |

car1's rate was wrong in the seed (7.95% → **7.65%**) and its principal was ₹6.50L against
the real ₹8,96,761 (= ₹6,74,755 paid + ₹2,22,006 outstanding, an 84-month loan from Feb
2021). car2's outstanding was ₹4.95L against the real ₹4,68,205; ₹5.50L over 36 months at
7.95% gives exactly the ₹17,223 EMI, confirming a 3-year term ending Mar 2029.

The PRD's ₹36.7L loan total is stale by ₹0.17L. The verified figures win.

**Cascade output with real data** (`runCascade(SEED_LOANS, '2026-09-01')`, re-verified by
execution 2026-08-15): car1 `2028-02-01`, car2 `2028-09-01`, home **`2033-12-01`**, interest
saved **₹19,26,308** (natural ₹31,01,145 − cascade ₹11,74,837) — against the PRD's
independently stated ~Dec 2033 and ~₹19.3L. The model never saw either figure.

**These three dates are the only correct ones.** Two other closure sets appeared in earlier
drafts of this file (Jan 2034 / ₹19.07L, and car1 2028-01 · car2 2028-10 · home 2034-03);
both predate the seed corrections and are wrong. Never write any of them as a literal —
derive from `closures`.

## Home loan detail — RESOLVED 2026-08-14 from the owner's SBI portal

The loan is **two accounts**, same rate and origination, modelled as one line (amortization
at a shared rate is linear, so the sum behaves identically):

| a/c | sanctioned | outstanding | EMI |
|---|---|---|---|
| …7807 | ₹30,00,000 | ₹29,09,463 | ₹23,988 |
| …8245 | ₹56,924 | ₹53,680 | ₹494 |
| **total** | **₹30,56,924** | **₹29,63,143** | **₹24,482** |

The seeded EMI was already right; the **outstanding was ₹60,857 too high** and the
principal was wrong. Corrected, the natural payoff lands ~Dec 2046 — so the old
`naturalEndOn` of Feb 2047 was also roughly right, and the earlier "Mar 2048" reading was
an artifact of the bad balance alone.

**The portal's "Remaining Tenure" field is stale — do not trust it.** It reads 379 months
on …7807 and 246 on …8245; neither reconciles with that account's own balance, EMI and
rate (379 months at ₹23,988 would require a ₹33.24L balance). Balance + EMI + rate are the
hard facts; derive tenure, never read it.

Corroboration that the model is sound: with real figures the cascade closes the home loan
**Dec 2033** saving **₹19.26L** of interest, against the PRD's independently-stated
~Dec 2033 and ~₹19.3L. Both within 1%, and the model never saw either number.
(An earlier "Jan 2034 / ₹19.07L" reading here was stale — see the verified block above.)

## Task 6 — resolved by review

The brief's reference `runCascade` was **defective**: it amortized sequentially (a later
loan idle until the earlier closed), which fails its own flat-outflow criterion by
construction — month 1 yields ₹13,821, not ₹55,526 (= 13,821 + 17,223 + 24,482, i.e. all
three EMIs paying at once). The implementer's concurrent rewrite is correct and required.

Verified by executing the shipped code: `freedEmi` accumulates additively (the sum of
*all* freed EMIs, not just the latest), targets the earliest-`cascadeOrder` **open** loan,
and is recomputed each month; steady-state months total exactly ₹55,526.00; closure-month
stubs are capped at `min(scheduled, balance + interest)` so nothing overpays. `openLoan`
is fixed at the *start* of the month, so redirection correctly begins the month **after** a
closure — that is why the stub months dip below ₹55,526 (₹41,707 in 2028-02, ₹42,466 in
2028-09, ₹24,307 in the final month 2033-12). **Any consumer asserting flat outflow must
exempt `closures.values()`.** The closure dates written here in an earlier draft
(2028-01 / 2028-10 / 2034-03) were stale; the verified set is in the block above.

That makes four tasks in a row (2, 3, 5, 6) where the plan's reference code contained a
real defect. **Treat the plan's implementation snippets as a sketch, not as truth** —
brief the acceptance criteria and let the implementer derive the code.

## Task 7 — surplus curve

Derived, never hardcoded: **₹82,124/month** investable at Sep 2026
(₹2,15,000 − ₹55,526 loans − ₹77,350 fixed). The PRD's ₹76,000 is *inclusive of existing
SIPs*. **The ~₹6,124 gap is NOT electricity** — the owner confirmed 2026-09-13 that the
₹10,000 `misc` bucket already includes electricity, so no separate electricity figure is
expected and none may be invented. The gap's real cause is open: the PRD may mean the
surplus *after* existing SIP contributions, but the model has no SIP block, so do not
subtract an invented SIP number under the "incl. SIPs" reading. Record as an owner true-up
and surface it — never tune the model to hit ₹76,000.

- Take-home steps up each **April** at `ASSUMPTIONS.salaryStepUp`, not `sipStepUp`, counted
  from **`BASE_TAKE_HOME_AS_OF` = '2026-09-01'** — the epoch the PRD figure is quoted at,
  NOT the caller's `from`. Anchoring to `from` made the same calendar month pay differently
  depending on when the projection started, silently rebasing salary for a later caller.
- Loan release is a consequence of the cascade (home closes 2033-12), never a date literal.
- **`projectSurplus`'s coverage guard is derived from the outflow map's OWN key range**
  (every month at or before `max(keys)` must be present), plus an outright refusal of an
  empty map when `months > 0`. `closures` is kept as an ADDITIONAL tail signal and stays in
  the interface, but **nothing may depend on it being populated**: it is returned only by
  `runCascade` and persisted NOWHERE (`loan_schedule` has no closure column), so a Task 8+
  consumer reading a schedule back from Postgres passes an empty map. Keying the guard off
  `closures` alone made it a silent no-op there and inflated surplus by the full ₹55,526.
- **Never assert the release on annual investable totals.** Take-home compounds 10%/fiscal
  year, so by 2033 two years of growth swamps a ₹55,526 release: a projection where the
  release NEVER happens still shows y2035 > y2033. Assert `loanOutflowPaise` directly.
- **Open, tied to Task 10:** the child dent (₹10k/mo from Jan 2028) has **no end
  condition**. PRD §2.2 ends it at B4 activation; B4 does not exist yet, so a `TODO(Task 10)`
  sits on `childDentFor`. Over the 300-month annual view it runs 22 years and understates
  late-horizon surplus. **Gate it when B4 lands.**
- **`AnnualSurplus.flags` carries three caveats, plus `monthCount`.** `RENT_TO_EMI_FLAG` on
  every row (rent still modelled as rent, no Hyderabad purchase date — narrow it and move
  rent into the cascade when one exists); `CHILD_DENT_NO_END_FLAG` on every year carrying a
  dent (the open-ended dent above, up to ₹1.2L/yr understated); `PARTIAL_YEAR_FLAG` where
  `monthCount < 12`. The head and tail years of a window are partial — from 2026-09 the
  2026 row holds 4 months and the 2051 row holds 8, which unflagged reads as a 3.5x jump
  and a 27% collapse that are pure artifacts. **Any new caveat goes on `flags`**: a consumer
  seeing one flag reasonably concludes it is the only one.

## Task 8 — RSU vest projection

Derived, never hardcoded: **469.375 unvested units / ₹57,05,047.56** (`570_504_756` paise)
at `asOf` 2026-09-01, at $127.54 × 95.3. Working: G2021 and G2022 have fully vested by then;
G2023 2 tranches × 10.3125, G2024 6 × 11.875, G2025 10 × 12.8125, G2026 14 × 17.8125.
**The PRD's ₹53.25L is ~7% lower — that gap is an OWNER TRUE-UP, not a modelling error**
(see the true-up list below). Asserted exactly, so it fails loudly.

- **Tranches are allocated cumulatively**: tranche k gets `floor(T·k/16) − floor(T·(k−1)/16)`
  for units, gross and net alike, so 16 parts always sum back to the whole grant. Rounding
  each tranche independently (the plan's sketch) leaves a projection whose parts need not
  add to its whole. A per-grant reconciliation test asserts parts == whole for all **six**
  seed grants, with a `checked` counter tied to `SEED_RSU_GRANTS.length`.
- **USD prices go through `dollars()`**, never `Math.round(price*100)` — `127.54*100` is
  `12753.999999999998` and `127.545*100` is `12754.500000000002`. A sub-cent price is now
  *rejected* rather than silently rounded.
- **`withRefreshers` skips any year that already carries a real grant**, derived from the
  `grants` argument. Without it `fromYear: 2026` emitted `REFRESH-2026` beside the real
  285-unit G2026 and overstated the pipeline by a whole grant.
- **`confirmVest` recomputes `gross_paise`** from the confirmed units/price/FX (the sketch
  wrote only `net_paise`, leaving the row's implied withholding rate wrong), rejects a net
  above that gross, rejects a **negative** net, units or price (the one-sided `net > gross`
  test accepted `units: 0` with a −₹5L net), rejects an unknown id, and stamps
  `source = 'owner-confirmed'`. The row update and its `audit_log` insert run in ONE
  `withTransaction` — a confirmation with no audit row cannot be back-filled, since the
  table refuses UPDATE. `confirmed_on` is derived from the injectable `asOf`, never
  `current_date`.
- **`persistVests(db, vests, {asOf?})`** — `asOf` injectable so runs are reproducible. No
  `source` override: these rows are always PROJECTED / `'model'`.
- **FR-03 is enforced in the SQL, not in control flow.** `rsu_vests` carries
  `unique (grant_id, vest_on)` (added in `0001` during the T8 fix round — nothing was
  deployed, so there was no migration to preserve), and the write is a single
  `insert ... on conflict (grant_id, vest_on) do update ... where rsu_vests.status <>
  'ACTUAL'`. The original read-then-write was **check-then-act and defeatable**: a
  `confirmVest` landing between the SELECT and the UPDATE lost, and because that UPDATE
  never touched `status` the row was left reading `status = 'ACTUAL'` while carrying the
  model's units, money and `source = 'model'`. A `Db` proxy test drives a real confirmation
  into that window. **Any future check-then-act on an owner-confirmed row is the same bug.**
- **`unvestedValue` sums exactly what it is given.** A projection window that stops short of
  the last tranche understates the pipeline silently — project the full range.
- **Refresher grants have no `rsu_grants` row**, and `rsu_vests.grant_id` is a FK, so vests
  projected from `withRefreshers` output **cannot be persisted**. Scenario input only. The
  `rsu_grants.scenario` column ('ACTUAL'|'REFRESHER') exists for the day they are;
  `RsuGrantSeed` carries no `scenario` field yet.
- **A vest ON the `asOf` date is VESTED**, not unvested: `unvestedValue` filters `vestOn >
  asOf`, strictly. Pinned by a test whose `asOf` is an actual tranche date.

## Task 9 — net worth and allocation drift

Derived, never hardcoded. **Assets ₹47,68,999.61 (`476_899_961` paise)**; liabilities at
2026-09-01 **₹36,21,975.95 (`362_197_595`)** — the cascade's closing balances after one
month, *not* the ₹36,53,354 seed outstanding. Both asserted exactly.

- **The plan's claim that the seed breaches the *Sammaan* issuer cap is FALSE.** Sammaan is
  ₹3,79,999.61 / ₹47.69L = **7.9681%**, under the 10% cap. Nothing was tuned.
- **The seed does breach the issuer cap — as `ServiceNow`, at 10.4844%.** `US:NOW` carries
  `issuer: 'ServiceNow'`, so the employer and single-issuer caps fire on the same money.
  Any consumer counting breaches must expect that pair, not double-count it as two risks.
- **Full real breach set (4):** single-stock `NSE:SMALLCASE-RESIDUE` **13.7429%**,
  single-stock `US:NOW` **10.4844%**, employer `US:NOW` 10.4844%, issuer `ServiceNow`
  10.4844%. No MF-scheme breach (top scheme `MF:ICICI-NIFTY50-IDX` 14.59% vs a 35% cap), no
  sector breach (Technology 10.48% vs 25%).
- **Allocation:** EQUITY 53.95%, DEBT 41.31%, CASH 3.42% all inside band; **GOLD 1.32% is
  UNDER its 5% floor — ₹1,75,449.98 of gold to buy.** The only IPS drift the seed produces.
- **`instruments.kind` admits `'LOAN'`; the plan's `InstrumentKind` omitted it**, so a LOAN
  row fell through `classify` to EQUITY and would be summed into *assets*. `classify` now
  throws on LOAN. Keep the union in step with the schema check constraint.
- **`outstandingLiabilities` falls back to `loans.outstanding_paise`** via a lateral join.
  A plain `where period_month <= $1` returns no row for a month before the schedule starts
  and reported **zero** liabilities against a real ₹36.53L.
- **`allocationDrift(byAssetClass, total?)` derives `total` and rejects an inconsistent
  one.** Two arguments describing one portfolio is a silent-wrong-answer hazard.
- `driftPaise` goes through `mulP` integer micros. Never `Math.round(pct * Number(total))`.
- `concentration` aggregates by instrument/issuer/scheme/sector **before** comparing to a
  cap — the same stock in two accounts is one exposure.
- **`sectorCoveragePct` + `SECTOR_COVERAGE_CAVEAT`:** only `US:NOW` and `NSE:RPOWER` carry a
  sector, so the 25% sector cap sees **10.54%** of the portfolio. It is reported, not
  silently passed. `TODO(Task 11B)` — the sync supplies the rest.
- **`NSE:SMALLCASE-RESIDUE` and `US:INDMONEY-BASKET` are baskets modelled as one EQUITY
  line**, so the residue reports as a 13.74% *single-stock* breach it may not really be.
  That is faithful reporting of the data we have; the fix is decomposition in Task 11B, not
  an exemption list. Owner true-up below.

## Owner true-up items (need real statements — do not guess)

**Funds first (2026-10-26) — owner inputs and questions:**
- **Screener columns:** the export lacks Pledged %, Promoter holding, CFO 5Y, PAT 5Y (confirmed in the
  2026-09-16 prod upload), so pledge and management are UNKNOWN for every stock — no stock passes.
  Owner adds them (plus a 1-year promoter-change column if offered) and sends one export so the
  aliases are verified. The paste path would store "Pledged %" as 'Pledged' — alias needed then.
- **Stocks stay withheld** while US and Next 50 are below midpoint and no held fund there can take
  money, until the owner opens new US / Next 50 index funds. 2026-10-23/26: every INDmoney global
  index fund had `sip_allowed` false (US closed to SIPs); Next 50 open — top pick 2026-10-26
  Edelweiss Nifty Next 50 (0.20%).
- **Governance matcher judgment calls (Task 1; headline-only downgrade owner-approved 2026-10-26):**
  SEBI-only penalties; statutory auditor only; the never-match list is checked first (a pledge
  invocation inside a SAST filing is missed; no real pledge-invocation fixture); a party-to-CIRP
  filing flags (fails closed); the quarterly C1 default form never counts alone; rating downgrade
  from the headline only.
- **ISINs:** JUNIORBEES found (INF732E01045). Vanguard IND:VOO / IND:118951 and IND:INDS20619 carry no
  ISIN anywhere — typed by id (`FUND_TYPE_BY_ID`); a new ISIN-less held fund needs a row there.
- **Index chooser:** INDmoney carries no tracking error; AMFI Direct Growth matching by name is
  unverified against live AMFI — check the first live sync's not-proposed reasons.
- **Prod deploy:** apply migrations 0037 and 0038 first, else `/funds` 500s and the weekly report's
  advisor run fails (`sizing-input.ts` → `loadFundCandidates` reads `fund_mix_signed`).

**RSU quantity for the house card (2026-10-21):** read from the latest `US:NOW` holding row, a
manual seed. ~~A sale logged to B2/B3 double counts until that quantity is updated.~~ Closed by
log batch A (2026-10-22): a logged sale reduces a manual-seed quantity.

**Gold holding changed (owner, 2026-08-25): RESOLVED same day.** "GoldCase" IS the
`IND:INDS29570` line (~₹65k) INDmoney reports as "Zerodha Gold ETF" — owner-confirmed
identity, naming only. Seed `NSE:GOLDBEES` retirement through the canonical twin is
CORRECT; no structural change.

**Dup-lot cleanup (2026-08-25): DONE.** Owner chose full cleanup, majority-cost keeper.
60 of 89 owner-telegram lots closed via UPDATE closed_on (the only permitted mutation),
each with a CLEANUP_CLOSED audit row naming its survivor and reason; 29 open remain,
exactly one per (instrument, account), 0 anomalies. Conflicting-cost groups resolved by
recurring value (Kirloskar ₹273.38 outlier closed; Tata Motors PV kept ₹18,789.88,
Tata Motors Ltd kept ₹41,530.77). Owner will re-upload statements under the fixed bot to
re-record costs authoritatively — new lots supersede via the newest-open-lot rule.

**RESOLVED 2026-08-22 from the owner's INDmoney bonds screen.** The screenshot reconciles to
the rupee with the table below, so `SEED_HOLDINGS` bond cost stands unchanged. What the live
MCP payload gets wrong, and must never be allowed to overwrite:

1. **`invested_amount` is FACE VALUE, not cost — confirmed exactly.** **ENFORCED IN CODE
   2026-08-23:** `aggregate()` in `src/sources/indmoney.ts` returns `avgCostPaise = null`
   for every `kind === 'BOND'` row. The shipped mapper wrote the face value straight into
   cost; three tests in `tests/sources/indmoney-bond-cost.test.ts` now hold the line,
   derived from the real capture. API returns 300000 /
   100000 / 220000, which is precisely units x face (300x1,000, 1x1,00,000, 220x1,000). The
   portal's Investment column is 2,84,057.70 / 95,941.91 / 2,20,000 = **₹5,99,999.61**, its own
   stated Total Investment. The two Sammaan bonds were bought below par — which is exactly why
   their YTM (11.29%, 11.70%) exceeds their coupon (9%, 9.75%). Edelweiss matches face only
   because it was bought at par. **Never map `invested_amount` to `avgCostPaise`.**
2. **`total_pnl` / `pnl_per` are also computed against FACE, not cost.** API pnl sums to
   ₹35,797.84 (= market − face). True unrealised against cost is **₹55,798.23**. The API
   understates it by ₹20,000.43. **Never use the API's P&L fields for bonds.**
3. **The issuer question is settled, and the API is the unreliable side.** The portal shows
   INE148I07GL3 and INE148I07TX1 BOTH as **SAMMAAN CAPITAL LIMITED** (same name, same logo).
   The MCP payload returns the stale pre-rebrand name *Indiabulls Housing Finance Ltd* for
   INE148I07GL3 while calling INE148I07TX1 *Sammaan Capital Ltd*. So §3.5's single-issuer cap
   **cannot** be derived from the payload's `investment` name — name-matching would see two
   issuers and miss a ₹3.80L / 63%-of-bucket concentration. Needs an explicit ISIN→issuer map
   before the sync feeds `concentration`. **TODO — not yet implemented.**
4. **"Returns Till Date" ₹1,19,480 is confirmed as exactly 2 years of coupon on face**, per
   line: ₹54,000 + ₹19,500 + ₹45,980. Cash already received, not accrued value. Do not add it
   to holding values — that part of this file was right.
5. **The PRD's ₹6.33L is NOT the coupon double-count this file claimed.** Cost + all coupons =
   **₹7,19,479.61**, not ₹6.33L; market is ₹6,55,797.84; cost is ₹5,99,999.61. ₹6.33L
   reconciles with none of them and remains **unexplained**. The earlier "roughly what the
   PRD's ₹6.33L looks like" reading is withdrawn.

**OPEN (fix wave, item 27): `milestones` has no `raised_on` column.** `daysOutstanding`
used to be counted from a hard-coded `'2026-01-01'` that appears in no assumption, no seed
row and no PRD line — a fabricated figure shown to the owner as fact. It is now `null` for
an open milestone, and the digest omits the count. To restore it, add `raised_on` to
`milestones` and seed it from the date the owner actually set each protection goal.
`daysSinceCompleted` is separate and IS derivable.

**Still open from this:** the +₹55,798.23 of unrealised mark moves Task 9's assets figure,
asserted exactly at `476_899_961` paise. Bonds are seeded at cost; the first real sync marks
them to market and that assertion moves in the same commit.

**NEAR-TERM EVENT: INE148I07GL3 matures 26-Sep-2026** — about five weeks out. ₹3,00,000 face
plus a final ₹27,000 coupon redeems to cash, retiring half the bond bucket and pushing CASH
above its band. Nothing models a maturity yet; the surplus curve and IPS drift both need it.

**OPEN (2026-08-22): the entire Indian equity book has no cost basis.** All 29 IND_STOCK
rows return `invested_amount: 'unknown'` (they are Groww/Zerodha-linked). P&L, XIRR and any
cost-based reporting are unavailable for ~₹8L of holdings until the owner supplies cost, and
FR-02 keeps them NULL rather than 0.


**OPEN (Task 9 → fix wave item 30): two IPS bands have NO PRD source.** The earlier note
here said PRD §3.3 verbatim was "still outstanding" — **stale**. The PRD is in the repo and
§3.3 reads in full: *"Debt/EPF/cash: remainder; EPF counts as debt-like."* A remainder is an
identity, not a band. So `IPS_BANDS.DEBT.min = 0.25` is an **invented floor** (it makes a
zero-debt portfolio report an UNDER breach the PRD never asks for) and `CASH.max = 0.20` has
**no source at all**. `EQUITY.max ~60%` and `GOLD 5–10%` ARE verbatim and are not in doubt.
Neither number was tuned or removed — that is the owner's call. Both are now named in
`UNSOURCED_BANDS` and the digest prints `UNSOURCED_BAND_CAVEAT` under the allocation table.
**Owner decision needed: confirm both, or set them to the PRD's residual reading.**

**OPEN (Task 9): basket decomposition.** `NSE:SMALLCASE-RESIDUE` (₹6,55,400) and
`US:INDMONEY-BASKET` (₹1,37,000) are baskets held as single EQUITY lines. Until Task 11B
supplies constituents the single-stock cap has one likely false positive and one blind spot.


- ~~Home loan~~, ~~car loan 1~~, ~~car loan 2~~, ~~loans total~~ — **all resolved
  2026-08-14** from lender portals; see the verified table above.
- ~~Bonds~~ — **resolved 2026-08-14**, see below.

**OPEN (Task 8): the RSU per-grant unit split.** The PRD never published it; the six-grant
breakdown totalling 1,105 units was *reconstructed*. The model's unvested total is
₹57,05,047.56 against the PRD's ₹53.25L — a ~7% gap that is a **data** question, not a
modelling one. **Needs the owner's Fidelity statement** (per-grant units and grant dates).
Nothing was tuned toward ₹53.25L; when the real split arrives, `SEED_RSU_GRANTS` and the
exact assertion in `tests/domain/rsu.test.ts` move in the same commit. **Expect to rework
the test, not just its expected value:** `tests/domain/rsu.test.ts:80-82` uses
`BigInt(totalUnits)`, which throws the moment any grant carries fractional units, and its
per-grant net sum holds only because every `12754 x units` product happens to end in 0.
Both fail loudly rather than silently, which is why they were left as they are.

Otherwise no open data gaps: every figure in `SEED_HOLDINGS` and `SEED_LOANS` is either
owner-verified or explicitly marked as a PRD-stated value.

## Bonds — owner-verified 2026-08-14 from the INDmoney bonds screen

| ISIN | units | coupon | YTM | invested | matures | next coupon |
|---|---|---|---|---|---|---|
| INE148I07GL3 (Sammaan) | 300 | 9.00% | 11.29% | ₹2,84,057.70 | 26-Sep-2026 | 26-Sep-2026 |
| INE148I07TX1 (Sammaan) | 1 | 9.75% | 11.70% | ₹95,941.91 | 23-Jul-2029 | 23-Jul-2027 |
| INE532F07EK1 (Edelweiss) | 220 | 10.45% | 10.44% | ₹2,20,000.00 | 26-Oct-2033 | 26-Oct-2026 |
| **total** | | | **10.86%** | **₹5,99,999.61** | | |

Sums to the portal's own stated Total Investment to the paise, so **the PRD's ₹6.33L for
this bucket is superseded**. Two things to keep straight:

- These are **invested amounts, not marks.** The screen reports cost, so `valuePaise ==
  avgCostPaise` and unrealised P&L reads as zero until Task 11B supplies real marks.
- The portal's ₹1,19,480 "Returns Till Date" is **cash already received**, not accrued
  value — it is exactly 2 years of coupon on each of the three lines, and coupons here pay
  out annually rather than compounding into the bond. **Do not add it to the holding
  values.** That double-count is roughly what the PRD's ₹6.33L looks like.
- Concentration note for §3.5: **two of three bonds are the same issuer** (Sammaan
  Capital, ₹3.80L = 63% of the bond bucket). The single-issuer cap must see them as one.

`InstrumentSeed` now carries `isin`, and `seed.ts` writes it (the schema column existed but
went unwritten). Task 11B's mapper matches on ISIN, so this is load-bearing; two tests
cover it, both mutation-checked.
- **Holdings total is exact at ₹47.69L** — EPF 13.54L, MF 11.83L, stocks/ETFs 8.32L,
  bonds 6.00L, savings 1.63L, US basket 1.37L, Fidelity NOW 5.00L.

## FI corpus band — PRD-derived, settled 2026-08-23

PRD: *"At a 3.5% safe withdrawal rate (appropriate for Indian inflation; 4% carried as
optimistic sensitivity), this implies a corpus of ₹10.3 Cr (floor) to ₹17.1 Cr (stretch)
in today's money (₹9–15 Cr at 4% SWR)."*

So the **band varies the INCOME** (floor ₹3L/mo → stretch ₹5L/mo) at one SWR, and the SWR
is a **separate sensitivity axis**. `computeFICorpusBand(swr = swrFloor)` reproduces all
four PRD figures exactly:

| swr | floor | stretch |
|---|---|---|
| 3.5% | `10_285_714_285n` (₹10.2857 Cr) | `17_142_857_142n` (₹17.1428 Cr) |
| 4.0% | `9_000_000_000n` (₹9.00 Cr) | `15_000_000_000n` (₹15.00 Cr) |

The shipped code took **one** income and varied only the SWR, so `stretch` came back as
the floor income at 4% — ₹9.00 Cr, **₹1.29 Cr below the floor target**. `stretchRatio`
therefore exceeded `floorRatio` for every possible input: the owner read as *better funded
against the harder goal*. `computeFICorpusBand` and `fundedRatio` were also duplicated
verbatim in `buckets.ts`; `buckets.ts` now re-exports them, so there is exactly one model
and an import allowlist anchored on `funded-status.ts` cannot be sidestepped through
`buckets.fundedRatio`. A test asserts the two exports are the *same function object*.

Dropped as dead: `isInBand` (hard-coded all three arguments in its only test, no production
caller) and `fiCorpusTargetPaise` (a verbatim alias of `computeFICorpusBand`).

## C-A — seed/sync double count, and the full instrument reconciliation

**Reproduced 2026-08-23 exactly:** seed alone = `476_899_961n` (₹47,68,999.61); after ONE
INDmoney sync of the real capture = `910_277_209n` (₹91,02,772.09). Inflation ₹43,33,772.48
over 47 synced rows. Matches the review's independent measurement to the paise.

Two live causes (the third, `isin` missing from the instruments insert, is **fixed** in
`8346b24`):

1. **Id namespaces do not meet.** Only the **3 bonds** carry an ISIN. Everything else uses
   INDmoney's internal code — `INDS01338`, `3229`, `118186` — or free text for EPF/savings.
   An ISIN-only reconciliation covers 3 of 47 rows.
2. **No supersession rule.** `loadPositions` does `distinct on (s.source)`, merging the
   latest snapshot from *every* source. Nothing ever retires `manual-seed`.

**Owner decision (2026-08-23):** live source wins per `(canonicalInstrumentId, account)`;
the seed still supplies what no live source can see; a holding a live source stops
reporting **falls back to the seed row** rather than vanishing (safer against a partial API
reply; staleness already flags the source).

### The reconciliation, derived by value — every bucket ties out

| seed instrument | seed ₹ | live code(s) | live ₹ |
|---|---|---|---|
| `EPF:ANIRBAN` | 13,54,000 | 2 × EPF (ServiceNow) | 13,53,592 |
| `MF:ICICI-NIFTY50-IDX` (3 rows) | 6,96,000 | `5536` | 7,01,062 |
| `MF:PPFC` | 2,41,000 | `3229` (×2 brokers) | 2,47,987 |
| `MF:ICICI-LARGECAP` | 2,03,000 | `2995` | 2,01,410 |
| `MF:HDFC-MIDCAP` | 19,000 | `3097` | 22,386 |
| `MF:BANDHAN-SMALLCAP` | 18,000 | `1005544` | 20,077 |
| `MF:MOTILAL-MIDCAP` | 6,000 | `3113` | 6,225 |
| `NSE:NIFTYBEES` | 95,000 | `INDS19182` | 94,652 |
| `NSE:GOLDBEES` | 63,000 | `INDS29570` *(named "Zerodha Gold ETF")* | 65,426 |
| `NSE:LIQUIDBEES` | 16,000 | `INDS28892` *(named "Zerodha Nifty 1D Rate Liquid ETF")* | 16,183 |
| `NSE:RPOWER` | 2,600 | `INDS01338` | 2,650 |
| `NSE:SMALLCASE-RESIDUE` | 6,55,400 | **the other 24 IND_STOCK rows** | 6,45,905 |
| `CASH:SAVINGS` | 1,63,000 | 2 × SA (Federal ₹10, HDFC 1,63,336) | 1,63,346 |
| `US:INDMONEY-BASKET` | 1,37,000 | **the 6 US_STOCK rows** | 1,37,070 |
| `BOND:*` ×3 | 5,99,999.61 | the 3 ISINs | 6,55,797.84 |
| `US:NOW` | 5,00,000 | *(none — Fidelity, invisible to INDmoney)* | — |

Bucket totals tie to MEMORY's own stated figures: MF live 11,99,148 vs seeded 11,83,000;
IND_STOCK live 8,24,816 vs seeded 8,32,000. **This is a derivation, not a guess** — but it
is the owner's balance sheet, so it needs confirmation before being hard-coded.

**Two open items this CLOSES once implemented:**
- *Basket decomposition* — `NSE:SMALLCASE-RESIDUE` decomposes into 24 named live stock
  rows, so the 13.74% "single-stock" breach it reports today is a **false positive**, and
  the largest real single-stock line is Tata Motors at ~₹47,255 (~1%). Same for
  `US:INDMONEY-BASKET` → 6 named US holdings.
- *Sector coverage* — 10.54% today; the decomposed rows are what lift it.

**Expect the exact assertions to move.** `476_899_961n` in `networth.test.ts` and the breach
set in `allocation.test.ts` are pinned to the seed at cost. Marking to market moves both, in
the same commit, as MEMORY already anticipated for bonds (+₹55,798.23).

## Production reconciliation fix (2026-08-25)

First real sync exposed two defects that kept seed/live duplicates alive (~₹35L double-count):
1. **Prefix bug**: mapper looked up `INDMONEY_TO_CANONICAL[id]` with prefixed ids (`IND:5536`)
   while keys are bare (`5536`) → every non-bond live row had NULL canonical.
2. **Account-label mismatch**: live rows were hardcoded `account='indmoney'` while seed uses
   real custodies ('zerodha'/'bank'/'epf') → (canonical,account) never collided.

Fixes, all test-backed (408/408): `resolveCanonicalId()` matches bare/prefixed/ISIN-shaped ids
plus alphanumeric-skeleton statement codes (ServiceNow EPF, `3004965*` bank rows); live rows now
carry **broker-attributed accounts** (normalized `Zerodha `→`zerodha`, blanks fall back by asset
type EPF→epf / SA→bank); aggregation groups per (instrument, broker-folio); seed retirement adds
CANONICAL-ONLY matching (account label ignored for seed; live-live never merged) and retires the
two placeholder baskets (`SMALLCASE-RESIDUE`, `US:INDMONEY-BASKET`) once unmapped live EQUITY rows
exist; an owner-verified seed cost **carries over** to its live twin when the twin reports none
(bond face-value trap). Note: INDmoney DOES report numeric invested amounts for EPF — only
IND_STOCK is 'unknown'.

## Deferred minors (tracked, not blocking)

**Fix-on-touch**: if the task you are running edits one of these files, fix the minor in
the same commit and strike it from this list. Do not let these pile up for the single
end-of-branch fix wave. The "fixes at" column is the expected home, not a hard schedule.

| # | From | Minor | Fixes at |
|---|---|---|---|
| ~~1~~ | T6 | ~~`runCascade`'s month-step duplicates `amortize`'s math — extract `stepLoan()`~~ | **fixed in Task 7** (fix-on-touch) |
| 2 | T4 | No negative-amount tests for `formatInr` / `mulP` / `usdToInr`. Verified by trace only | Task 10 (first negative flows) |
| 3 | T1 | 2 `ASSUMPTIONS` keys still untested (`fiIncomeFloor/StretchMonthlyInr`); `childMonthlyDentInr` covered in T7 | Task 10 |
| 4 | T1 | Planning INR values are plain numbers; consumers must convert to bigint paise | same |
| 5 | T2 | postgres-js path has **no** automated test — no live Postgres here | Task 15, provisioning checklist item 2 |
| 6 | T5 | `tests/seed/seed-data.test.ts` MF subtotal test *title* says "1.83L", asserts 11.83L — cosmetic, value correct | final fix wave |
| 7 | T6 | `persistSchedules` does `delete` + N sequential inserts, unwrapped (`src/domain/loans.ts:144–171`) — matches existing `seed.ts` convention, so genuinely cross-cutting | final fix wave |
| 8 | T11A | `indmoney-login.ts` calls `db.close()` only on the success path, so a failed login never closes PGlite. Survived a real crash intact, so robustness not correctness | Task 15 |
| ~~9~~ | T11B | ~~`RemoteIndmoneySource` paces calls with a fixed 9s `spacingMs` rather than reading `retry_after_seconds` from a throttled reply~~ | **fixed in SIP Task 2** (fix-on-touch): one retry after `min(retry_after_seconds, 120) + 1` s (cap: SIP final fix wave), second throttle fatal |

**SIP tracking (2026-10-14/15) — still-deferred minors** (ledger workspace is deleted):
- T1: `trigger-integrity.test.ts` hard-coded list lacks the 4 sip triggers; no CHECK ties `step_up_kind` to `step_up_raw` nullness; no test that `sip_count>=0` / `amount_paise>0` CHECKs reject.
- T2: SIP start date validated by shape only (31-02 passes); `fundName` not required; second-throttle test lacks a call-count assert, old fatal-throttle test duplicates it.
- T3: `nextStepUp` trusts kind/raw agreement (hand-built percent+NaN throws); no rows for 7.5%, fractional-rupee step-up, NaN in `inferStepUp`.
- T5: no PGlite test wiring stale snapshot → sizing-input → BUYs withheld with dated reason.
- T6: `rails-gate.test.ts` comment appended on a seed line; no `checkRails` test for the envelope=0 reason.
- T7: `DEBT_CATEGORY` regex `debt` could match a hybrid "Equity & Debt"; a month-long hold escalates only via the `indmoney-sips` STALE_DATA incident, no dedicated notice.
- T8: `FORBIDDEN_NUMBERS` checks keys only — advisor free text can quote a stale "₹19,746 is free" (sizes unaffected).
- T9: `getSips` throwing 500s the whole of `/` and `/funds`.
- Final: `monthly-advice.test.ts` fetch-count 0 is not discriminating; Overview "Monthly" column header mislabels a non-MONTHLY SIP's instalment.

**SIP gaps (2026-10-15) — deferred minors:**
- T1: a SIP debited and stopped between two snapshots is invisible (bounded by daily sync); February instalment-day clamp untested.
- T2: IST month-boundary test has a negligible flake window.
- T3: `/api/log` purchase route assumes string fields from JSON callers; no route-level test (vitest lacks the `@/` alias); "Next step-up" kept as a 5th Overview tile.

**Funds first (2026-10-26) — deferred minors** (ledger workspace is gitignored):
- T1: `news.ts` word-boundary / quarterly-phrase matching is brittle; the whole SAST category is suppressed; `recordNews` governance-fallback rows; Sammaan fixture header.
- T2: a stale Screener upload has no age limit; ~4 queries per stock; promoter window anchored on the upload, not asOf; no 365/400/401-day edge tests; valuation built inline.
- T3: `v.trim()` on non-strings; redundant `kinds` query; `loadAll` run twice; `band()` duplicates `bandOf`; `CHECK_COLUMNS` duplicated.
- T4: floored type shares can sum below 10000; no `IND:118951` test; own-ISIN-not-in-map skips the sibling lookup (fails safe).
- T5: `/api/funds` returns 409 for every error; `funds-mix-shape` test uses the real clock.
- T7/T8: `product.ts` hard-codes 35%; missing-type label; no heldPaise tie-break test; ETF cap uses the pre-rounding tranche; REDIRECT SIP thesis assumes a SIP exists; `monthsBetween` duplicated in `sell-triggers.ts`.
- T9: SIP ISIN not limited to the latest snapshot; "₹X → ₹0 kept" wording; no non-MONTHLY test.
- T10: the first bad run of a day pins null scheme codes for that day; `backfill-navs.ts:42` re-export may be dead.
- FR-12: the hold matches a single instrument id, so a seed/live sibling (canonical id) escapes it (pre-existing).
- FR-12: no rails (`checkRails`) test for a stock labelled 'rebalance' (only `gateRecommendation` covers it).

---

## Phase 2 / 2.5 planning decision — 2026-09-17

- Phase 2 Task 1 is next. Its corrected plan is `docs/superpowers/plans/2026-09-16-sentinel-phase-2.md`.
  Phase 2 is PRD "Prove": paper state machine only, immutable intents + transition events,
  existing `web/app` extension, Telegram primary; statement `/confirm`/`/reject` stay intact.
  Market expiry EOD / SIP-MF 7 days; breaker = 3 consecutive approved falsifications,
  not 20% drawdown (that invokes §3.10 behavior). No Phase 2 Kite resurrection or cleanup execution.
- Phase 2.5 plan is `docs/superpowers/plans/2026-09-17-sentinel-phase-2.5.md`.
- The Phase 2.5 advisor is deliberately **LLM-led at the recommendation decision**: it may
  choose BUY, SELL, HOLD, or WAIT, choose timing, and weigh structured company/news/sentiment
  context against the deterministic engine's validated candidates, trends, portfolio state,
  sell triggers, and IPS fit.
- The LLM may not invent instruments, prices, scores, or quantities. General actionable sizing
  is an explicit Phase 2.5 prerequisite: existing drift paise is not a satellite/exit unit sizer.
  Candidate quantities are attached deterministically; unknown sizing budget/data withholds that
  action. FR-21 owner quantity edits remain separate, audited, revalidated revisions requiring
  fresh approval. Rails, staleness, paper mode and no autonomous execution remain mandatory.
- Phase 2.5 adds stamped news + versioned sentiment and ADVISE evidence snapshots. Fresh successful
  empty coverage is valid (with caveat); missing/failed/stale relevant coverage or unclassified
  events means system no-action, not neutral sentiment or an LLM HOLD. No exhaustive-data claim.
  Replay requires economic AND availability cutoffs plus historical state/config; unavailable
  versions are unreconstructable. New model runs on old news are retrospective, not point-in-time.

---

## Phase 1 Task 7 — signal engine (2026-09-13)

`src/domain/engine.ts` is the §6 engine: `scoreSatellite`, `sectorMedianPe`, `rankMfs`,
`persistSignalScores`, `loadEngineInputs`. Weights are PRD-fixed constants
(`SATELLITE_WEIGHTS`, `MF_WEIGHTS`, `BANDS`, `QUALITY`); the components they weight are what
the tests falsify.

- **Two different "no score" shapes, on purpose.** Blocked by a stale input (FR-31) →
  `scoreSatellite` returns **`null`**: no score exists and nothing is recorded. Quality gate
  failed → a row with `composite: null`, `components: null`, `qualityPassed: false` and the
  failure list, so the weekly report can say *why* a name was rejected. `signal_scores.composite`
  is NOT NULL, so a failed row persists `0` and `quality_passed` is what carries the meaning —
  never read a 0 composite as a score.
- **The quality gate fails closed.** A null ROCE / FCF flag / D-E / red-flag count is a
  *failure*, not a pass. Same posture as FR-02: an unreadable input is never inferred. Finance
  sectors (`FINANCE_SECTORS`) waive the D/E gate only, and the waiver is recorded in `evidence`.
- **What the engine cannot see, and says so** rather than faking: EV/EBITDA and a name's own
  5-year P/E range (the pinned screener.in export carries neither, and one upload is one point
  in time), so valuation rests on earnings yield vs the G-sec plus P/E vs the cohort median.
  Missing legs score 0 *and* push a line into `evidence`.
- **`gsecYieldPct` is a required caller input.** No ingestion source exists for the 10Y G-sec
  yield in Phase 1, and it is not a PRD §15.2 planning constant, so it does NOT go in
  `ASSUMPTIONS` — it is an owner true-up item (PENDING § Waiting on OWNER).
- **Money never becomes a float.** Returns, relative strength and the 200DMA come from `bigint`
  paise / nav micros through integer bps (`(to-from)*10_000n/from`). One MF test drives a NAV
  above 2^53 micros precisely so a float path would show up as a flat series.
- `persistSignalScores` uses `on conflict (instrument_id, score_date) do nothing` — `signal_scores`
  is append-only, so a re-run must not UPDATE. It returns how many rows actually landed.

### `screener` staleness was a stub, and the docs said otherwise (fixed 2026-09-13)

Tasks 5 and 6 recorded "staleness now checks fundamentals". It did not: `assessStaleness`
hard-coded `screener` to `unimplemented`, `getLatestFundamentalsAsOf` was computed and thrown
away, and so `blockedInstruments`'s `fundamentalsStale` branch was **unreachable** — a
fundamentals drought could never block a recommendation. The tests asserted the stub, and their
own comments contradicted their assertions ("screener NOW has ingestion so it's stale" directly
above `expect(state).toBe('unimplemented')`).

Task 6 built the ingestion path, so screener is now assessed like bhavcopy and amfi: an empty
table is a real drought, reads stale, and opens a BLOCK incident. Five test expectations moved
with it — a deliberate behaviour change, stated, not a band widened to make red go green.
**No source is in the `unimplemented` state any more.** Keep the state in the type: the next
source with no ingestion path needs it, and calling an unbuilt feature "stale" is what trains
the owner to ignore the loudest safety signal in the product.

Lesson worth keeping: a ledger entry is not evidence. Both Task 5's and Task 6's entries claimed
this check shipped; the dead local was the tell.

---

## Phase 1 Task 8 — allocation engine (2026-09-13)

`src/domain/alloc-engine.ts` — `rebalanceRec(state, monthYear)`, `sellCandidates`,
`isRebalanceTarget`, `TAX_POLICY_NOTE`.

- **`state.netWorth` is THE basis and `rebalanceRec` throws when the positions disagree with
  it.** The engine never re-derives the portfolio total: two independent numbers describing one
  portfolio is how a caller gets silently wrong percentages back (the same argument
  `allocationDrift` makes about a supplied `total`).
- **Tax awareness is one preference, deliberately not an engine.** New money before a sale
  (a load-free SIP redirection into another class dilutes an overweight one with no
  realisation); a trim only when no route can absorb the drift, ordered losses-first →
  smallest gain → **unknown cost basis last** (FR-02: its tax is unknowable from our data).
  `TAX_POLICY_NOTE` is carried in every rec's `taxNotes` and names what is NOT computed:
  holding periods, LTCG/STCG, §112A, indexation, set-off, surcharge. We hold **aggregated**
  positions, not per-lot acquisition dates — a tax figure here would be invented.
- **A trim is capped at the nearest band edge**, including the last slice, so no recommendation
  can force a sale beyond what §3.3 asks. Mutation-checked.
- Owner constraints are structural, not filters bolted on: `isRebalanceTarget` excludes **EPF**
  in both directions (mandatory payroll ballast, 68.7% of the debt bucket — a debt move that
  touched it would really be an EPF move), and the **Kolkata property is a liability line, never
  a position**, so it cannot reach the engine at all. There is nothing to exclude, which is the
  strongest form the constraint can take.
- `allocationDrift`'s `driftPaise` is the sizing for every action. Against the real seed that is
  the GOLD shortfall of ₹2,04,098.68 (1.18% against the 5% floor) — the tests derive it from the
  drift row so a seed correction or a band change moves both together.

---

## Phase 1 Task 9 — sell / exit triggers (2026-09-13)

`src/domain/sell-triggers.ts` — `evaluateExits(db, state, month)` over §6.5 triggers 1–5 and 7.
Everything it returns is a PAPER object: §6.5's "first-class" means sell candidates exist as
recommendations of kind `sell`, not that anything executes.

- **CONTRACT FOR TASK 10 — `recommendations.primary_rec` is JSON**
  `{ instrumentId, falsification: { metric, op, value } | null }`. The grammar is closed:
  `metric` ∈ `price_paise` | `roce_pct` | `de_ratio` | `red_flags`, `op` ∈ `lt` | `gt`, and
  `price_paise` carries its value as a decimal STRING (money never round-trips a float). Task 10
  must write this shape or trigger 1 goes silently inert. A condition naming a datum we do not
  hold is **untestable → `null` → no exit**; false and unknown are different answers and the
  test pins that.
- **IPS §3.7 is encoded.** The 12-month minimum hold is overridable "only by: thesis
  falsification, red-flag event, or hard-cap breach" — triggers 1, 2, 3. Triggers 4 (sustained
  underperformance) and 5 (better alternative) are NOT overrides: a candidate they raise inside
  the hold comes back with `blockedByMinimumHold: true` and `heldMonths`, not dropped. Holding
  period is the oldest OPEN lot's `acquired_on`; no lot → `null`, never an assumed date.
- **Month END is the data cutoff.** A monthly run reviews its whole month; cutting at the 1st
  judged August against July's data (this is how the first version of trigger 1 failed its own
  test). The maturity window is the month plus a fortnight from the 1st, so a monthly run cannot
  step over a mid-month redemption.
- Trigger 3 reuses Phase 0 `concentration`'s maps. The **sector cap is deliberately excluded**:
  it names a sector, not a holding, and an exit candidate must name something sellable. A sector
  breach is an allocation direction (Task 8), not a per-name exit.
- Trigger 5 is rationed to one per quarter, counted against existing `recommendations` rows of
  kind `sell` whose `engine_evidence` mentions `better-alternative` — so Task 10 must put the
  trigger name in `engine_evidence` when it persists one.
- Trigger 7 covers **maturities only**. Rating actions have no ingestion source, so IPS §3.8's
  standing reviews (Sammaan Jul-2029, Edelweiss Oct-2033) stay owner items — PENDING.

### The funded-status firewall caught a real violation (2026-09-13)

`tests/architecture/no-catch-up.test.ts` went red the moment `sell-triggers.ts` landed:
sell-triggers → `maturities.ts` → `buckets.ts` → `funded-status.ts`. A sizing/risk module was
one import away from learning how funded the owner is, which is exactly the catch-up behaviour
the PRD forbids — and nothing else in the suite would have noticed.

Fixed **structurally, not by widening the allowlist**: the redemption READER moved to
`src/domain/redemptions.ts` (instruments query, no bucket concept), `maturities.ts` keeps
`maturityRoutingRec` and re-exports `listRedemptionsUntil`/`Redemption` for the reporting
surfaces that legitimately reach buckets (digest). Rule for the next task: if the arch test goes
red, the import path is the bug. Adding a line to the allowlist is only correct for a genuine
*reporting* surface.

---

## Phase 1 Task 10 — FR-11/FR-12 recommendations + paper mode (2026-09-13)

`src/domain/recommendations.ts`. A recommendation is a PAPER object: logged and scored, surfaced
in the weekly report, never executed.

- **FR-11 shape, enforced in both directions.** Exactly 2 alternates. A1 shares the primary's
  intent and must name a *different* instrument; with no real challenger it becomes the **index
  route** (`INDEX_ROUTE_INSTRUMENT`) — buying the market is the honest expression of "we want
  this exposure but have no edge on which name carries it", and it beats manufacturing a second
  single-name idea to fill a slot. A2 must carry a *different* intent and defaults to
  **do-nothing**, which is a real option and is written as one.
- **Every `ips_clause_refs` entry is validated against `getIpsClauseIndex(IPS_V1_TEXT)`.** The
  PRD preamble binds every recommendation to cite the clause it serves; a citation the owner
  cannot look up is worse than no citation. `buildRecommendation` throws on an unknown clause.
- **FR-12 caps LOG, they do not drop.** ≤4 recommendations per calendar month, and no repeat BUY
  on a name inside 12 months of the prior one, overridable only by `ips-spec-change`,
  `material-adverse-falsification` or `owner-directive`. A capped action goes to
  `suppressed_actions` with its reason — what the engine wanted and policy refused is exactly
  what the owner needs to see. `suppressed_actions` is keyed `(logged_on, action)`, so the action
  string carries kind + action + instrument to keep same-day suppressions apart.
- **Paper mode defaults TRUE when `settings_rails.paper_mode` is absent.** Phase 1 has no
  execution path at all, so the safe reading of a missing switch is "do not act".
  `scanForExecutionPaths(dir)` walks the source for order-like calls; it skips the file carrying
  `ORDER_LIKE_PATTERNS = [` because the file defining the ban necessarily spells out the names.
- **`primary_rec` is written as the `RecLeg` object**, which already carries `instrumentId` and
  `falsification` — the exact shape `sell-triggers.evaluateExits` reads. A test persists a
  recommendation here and fires Task 9's trigger 1 on it, so the contract is proven live rather
  than merely written down.
- `announceMaturity` takes the routing decision as DATA instead of calling `maturityRoutingRec`,
  keeping this sizing module clear of `buckets.ts` → `funded-status.ts`. Same firewall lesson as
  Task 9, applied before the architecture test had to catch it.

---

## Phase 1 Task 11 — weekly deep report + narration + Sunday cadence (2026-09-13)

`src/notify/report.ts` (gather + pure compose, same split as `digest.ts`), `src/jobs/report.ts`
(`pnpm report [--as-of YYYY-MM-DD]`), `src/sources/llm-narration.ts`. **The Phase 1 DoD is met**
— see the ledger entry for the proof.

- **OWNER DECISION 2026-09-13: the weekly deep report moved Sat 08:00 IST → SUNDAY 10:00 IST**
  (`30 4 * * 0`, PRD §12.2). Signed off explicitly; do not re-litigate.
  `tests/jobs/workflow-schedule.test.ts` is re-derived from the YAML — it converts the cron to
  IST and reads back Sunday 10:00 — and now also pins the digest's `workflow_run` gating, which
  is the replacement for the assertion deleted back when the digest lost its fixed cron.
- **`src/jobs/weekly.ts` and `pnpm weekly` are RETIRED.** `pnpm report` is the only weekly
  entrypoint; it also writes `docs/dashboard.html` for the Pages step. Two entrypoints for one
  job is how they drift.
- **FR-31 covers yesterday's recommendations too.** An open recommendation whose instrument is
  blocked *today* moves to `pipeline.withheld` and is shown under staleness: you cannot act on a
  recommendation you cannot value. Withheld, never deleted.
- **Narration cannot corrupt a number.** `narrate` gets the finished engine output and returns
  prose; **nothing feeds back**. No key, non-200 or throw → `null` → the report ships its
  deterministic bullets. A missing narrative must never cost the owner the report.
- **`GSEC_YIELD_PCT` blank means NOT CONFIGURED, never 0.** `Number('')` is 0, and an unset
  GitHub Actions var interpolates to `''` — a 0% risk-free rate would score every name as cheap.
  `parseGsecYield` rejects blank/non-finite/≤0, and the report states the signal review did not
  run. Same class of bug as the blank `DATABASE_URL` that produced a confident ₹0 digest.
- **Firewall, third time:** `jobs/report.ts` took `jobs/weekly.ts`'s place on the funded-status
  allowlist (a reporting entrypoint; it reaches funded status only via maturity routing), and a
  new assertion keeps **`notify/report.ts` permanently OFF** that list — that module drives the
  signal, allocation and exit engines, and is where the firewall actually has to hold.

---

## Phase 1 Task 12 — scoring harness §13 (2026-09-13)

`src/domain/scoring.ts` + migration `0012_benchmark_evals.sql`.

- **The creation snapshot cannot be rewritten — enforced in SQL.** `sentinel_benchmarks_immutable()`
  allows UPDATE on `benchmarks` only when `recommendation_id`, `benchmark_as_of` and
  `benchmark_jsonb` are unchanged, so evals accrue while the point of comparison stays fixed.
  Blanket append-only (the 0008 default) made the eval columns unwritable; simply dropping the
  trigger would let a bad week be re-based after the fact, which is the one thing §13 exists to
  prevent. Same pattern as `sentinel_lots_immutable`.
- **Nothing is scored early**, and an **unscoreable call is never a miss**: a missing close at
  creation or at the eval date is recorded with its reason and excluded from the hit-rate.
- **`MIN_EVALS_FOR_CALIBRATION = 20` is a stake in the ground, not a derived number** — at the
  FR-12 cap of 4 recommendations/month it is roughly half a year of output per conviction
  bucket. Below it the table prints "insufficient data" rather than a percentage. OWNER TRUE-UP.
- Excess return is `instrument bps − benchmark bps`, integer throughout.
- No separate job: the weekly report runs `runDueEvals` and renders the calibration section.
  Evals fall due on their own clock and the weekly run is where they land.

---

## Phase 1 COMPLETE — Task 13 + the state of the pipeline (2026-09-13)

Tasks 1–13 shipped (11A superseded by `web/`). Suite **576 passed**, `tsc` clean.

- **`runSync` now takes `fetchPrices`/`fetchNavs`**, wired to NSE bhavcopy + index and AMFI in
  the entrypoint, ordered after the portfolio sources and before anything that reads a price.
  **A missing fetcher is an explicit stderr skip, never a step that reports success.**
- **Task 3 shipped two functions that did not work.** `downloadBhavcopy` always threw
  ('Zip parsing not implemented') and `downloadIndexSeries` never existed, yet both were
  recorded as delivered. The sync step that "ran" bhavcopy had its download commented out and
  reported success. **Second instance this phase of a ledger entry describing code that was not
  there** (the first: screener staleness, Task 5/6). Treat a ledger claim as a lead, never as
  evidence — grep for the symbol.
- **NSE `.csv.zip` is unpacked with stdlib `node:zlib`** (`unzipFirstEntry`, stored + deflate,
  scans for the central directory when the header carries no size). No dependency added to a
  two-dependency repo.
- **Unverified by design, now written down:** the `holidays` table is EMPTY so only weekends are
  skipped — don't guess; it is in PENDING as a provisioning item.
- **NSE bhavcopy URL verified live and found BROKEN for 2026 (2026-09-15).** The archive host
  (`archives.nseindia.com/content/historical/EQUITIES/<YYYY>/<MON>/cm…bhav.csv.zip`) still
  serves 2019–2024 (2024-03-05 → 200, 1790 rows) but returns **404 for every 2026 date** —
  equity prices had silently stopped landing in June. `downloadBhavcopy` is now archive-`first`
  (it is the only shape with an ISIN column) and on NOT_FOUND falls back to the whole-market
  `sec_bhavdata_full_<DDMMYYYY>.csv` (`nsearchives.nseindia.com/products/content`). **Month is
  NUMERIC** (`11092026`) — the archive's `11SEP2026`-style name 404s there; `formatNseDateNumeric`.
  Both sources 404 → `{rows: [], report}`, still reported honestly, no incident.
- **Full-market rows carry no ISIN — resolution by id.** The full-market schema is
  `SYMBOL,SERIES,DATE1,PREV_CLOSE,…,CLOSE_PRICE` (DATE1 is the trade date, feeds `as_of`);
  `ingestPrices` resolves its ISIN-less rows through the `NSE:<SYMBOL>` id that seeded
  instruments already carry (an ISIN row is matched by ISIN first). Unknown symbols are reported,
  never created. ETFs appear with SERIES=EQ.
- **Fetch posture:** NSE expects a browser-ish `Referer: https://www.nseindia.com/` + UA header,
  now sent by `downloadBhavcopy`; `fetchWithRetry` grew an optional `headers` arg.
- **ISIN backfill is fill-only, never clobber** (`backfillInstrumentIsins` from `EQUITY_L.csv`,
  2306 EQ symbols; `pnpm backfill:isin`). Only `NSE:%` ids with NULL/empty `isin` are filled.
  ETFs are absent from EQUITY_L (GOLDBEES/LIQUIDBEES verified missing); backfilling cannot create
  an instrument. **Caveat: re-seeding overwrites backfilled values** — `seed-data.ts` still
  carries the RPOWER placeholder ISIN (`seed.ts` upserts `isin = excluded.isin`). `IND:INDSxxxxx`
  cohort placeholders have no symbol derivable from their id and stay ISIN-less until screener
  cohort promotion.
- **Known timing gap:** today's `sec_bhavdata_full_<DDMMYYYY>.csv` appears only after ~18:00 IST,
  so a before-close run reports empty until the file lands — environmental, not a bug. Closed for
  the daily job by moving `sync.yml` to 19:00 IST (`30 13 * * *`), 2026-09-15.
- README carries the Phase 1 handoff: the data-flow diagram, how a recommendation is built, the
  two ways it is stopped (FR-31 staleness, IPS §3.7 policy), what the engine will not invent,
  and the §15.1 provisioning table with real statuses.

---

## NSE trading calendar — seeded, second-hand (2026-09-13)

`src/seed/seed-holidays.ts` + migration `0013`. `isTradingDay(db, date)` replaces the
weekend-only rule in `runSync`'s EOD steps.

- **The weekend rule was wrong in BOTH directions.** It asked NSE for a bhavcopy on ~15 holidays
  a year (a loud failed step), and it would have **skipped Sunday 2026-11-08 Muhurat trading**,
  when the exchange IS open — silently missing a day that does have data. Hence
  `holidays.is_special_session`: a weekend the calendar marks OPEN is a trading day.
- **PROVENANCE IS SECOND-HAND.** NSE's `/api/holiday-master` blocks non-browser clients
  (timeout), so the 2026 list was cross-checked against Groww and Upstox, which agreed **exactly**
  on all 15 forward dates. Groww carries one extra (2026-01-15 Maharashtra municipal election),
  which is the 15-vs-16 count discrepancy and is already past. **Owner true-up: confirm against
  NSE's own circular.**
- **The asymmetry that sets the bar for adding a date:** a MISSING holiday costs one loud failed
  sync step; a WRONG holiday silently skips a real trading day and starves every price-dependent
  engine. When in doubt, leave it out.
- 2026-09-14 (Ganesh Chaturthi) is a holiday, which is why the first live bhavcopy verification
  lands on Tuesday 2026-09-15.

## The starter watchlist has an LLM-origination problem (noted 2026-09-13)

All 40 rows in `src/seed/seed-watchlist.ts` are `source: 'advisor'`, but **nothing curates them
at runtime**. They are a static file whose names and one-line theses were written by an LLM in
the Task 6 coding session from training recall, with no market data. The engine scores only what
sits in that table, so the LLM originated the *universe* even though it never originates a score
— which is in tension with "the LLM never originates a number or rank" (PRD 6.7). Preferred fix:
regenerate the universe from a real screener.in cohort once the owner imports one, with his
pruning on top. Until then, treat the list as a placeholder, not as advice.

---

## Owner decisions 2026-09-13 — one model family, LLM shortlisting, verified calendar

**ONE MODEL FOR THE PROJECT (owner, explicit).** `inclusionai/ling-3.0-flash-fin:free` on the
existing OpenRouter key does every LLM job. Chosen ids live in ONE place, `src/config/models.ts`.

- **The finance model is TEXT-ONLY** — verified against OpenRouter's own catalogue
  (`input_modalities: ["text"]`, 262k ctx). It physically cannot read a statement screenshot;
  an earlier probe of the same model on opencode Zen returned `No endpoints found that support
  image input`. Its sibling **`inclusionai/ling-3.0-flash-vl:free`** takes `text,image,video`;
  it was **tried as the `VISION_MODEL_CHAIN` leader and retired the same day** (see the
  refinement below). Same family, split by capability. Do not put `-fin` in front of an image —
  it 400s on every upload.
- Tests assert the wiring by DERIVING from the constants (`LLM_MODEL_CHAIN[0]`), never by
  restating a model id — the two that hard-coded `gemma-4-31b` went red on this swap.

**REFINED THE SAME DAY (owner, explicit):** `-fin` stays for every TEXT job, but statement
extraction **reverted** to the previously-tuned vision chain. `VISION_MODEL_CHAIN` is again led
by `google/gemma-4-31b:free`; the `ling-3.0-flash-vl:free` trial as its leader was retired
(the free pool saturates and gemma was the proven extraction model). The text-only rule is
unchanged — `TEXT_MODEL` (-fin) is still kept out of `VISION_MODEL_CHAIN` and the test asserts
it.

**THE LLM SHORTLISTS THE WATCHLIST (owner, explicit — supersedes my §6.7 concern).**
`src/sources/llm-watchlist.ts` + `pnpm watchlist:propose`. The division that keeps §6.7 intact:
the model proposes **names and one sentence of reasoning**; the engine still decides everything
carrying a number. Enforced in code, not trusted to the prompt: a pick must already exist in
`instruments` (an invented ticker is dropped, never created), held names are excluded (§6.1),
and rows land as `source: 'llm-advisor'` PROPOSALS the weekly report shows as awaiting sign-off.
Pool quality is the limit — it can only choose from instruments we already know, so this gets
useful after a real screener import.

**NSE 2026 holiday calendar VERIFIED at source.** Read from nseindia.com in a real browser (the
API blocks non-browser clients). All 16 dates match, including 15-Jan, which two broker mirrors
disagreed on — so the cross-check was right and is now first-hand.

### The screener column spec is wrong (confirmed against the owner's live account 2026-09-13)

A real screen renders `S.No. | Company | CMP Rs. | P/E | Mar Cap Rs.Cr. | Div Yld % | NP Qtr
Rs.Cr. | Qtr Profit Var % | Sales Qtr Rs.Cr. | Qtr Sales Var % | ROCE % | Debt / Eq`.
`SCREENER_COLUMNS` overlaps on **`P/E` alone**, so a real export parses to zero usable rows.
EDIT COLUMNS can add ROE / P/B / EPS / 5y CAGRs / promoter holding, but **`Symbol`, `Industry`,
`FCF 5Y` and `Red Flags` have no native column** — and the §6 quality gate reads FCF and red
flags, while `importScreener` maps rows by TICKER, which screener does not export (it identifies
a row by company name). Deliberately NOT patched by guessing a second mapping: it needs one real
exported file plus an owner decision on the two missing gate inputs.

**Pattern worth naming: four artifacts in this project were written from imagination and
presented as spec** — the 40 watchlist names, `SCREENER_COLUMNS`, the "shipped" screener
staleness check, and the "shipped" bhavcopy downloader. Anything describing an EXTERNAL format
or universe is a hypothesis until it has touched the real thing.

### Live screener run (2026-09-14) — three real defects, now fixed

The first "live" run of `pnpm screener:import --screen` was **silently fake**: the package
script ran bare `tsx src/jobs/screener-import.ts` with no `--env-file=.env`, so `DATABASE_URL`
was unset and `openDb()` fell back to an empty in-memory PGlite — every "0 records" result
was meaningless. Fixed: `"screener:import": "tsx --env-file=.env ..."`. **Any job that must
touch the real DB needs `--env-file=.env`; verify against prod before trusting an import.**

Two real defects surfaced once against the real Supabase:
- **`/company/id/<n>/` rows (companies without a slug) parsed to slug `"ID"`**, and
  `slugToInstrumentId`'s last-resort `id LIKE '%slug%'` then substring-matched
  `NSE:LIQUIDBEES` (contains "ID"). Multiple such rows resolved to one instrument →
  mid-upload PK violation with no transaction → partial upload left in `screener_uploads`.
  Fixed: LIKE fallback guarded to `slug.length >= 3`, and `importScreenRows` dedupes
  same-instrument rows with a warning instead of crashing.
- The owner's sentinel screen renders **tooltip-less headers** (`Debt / Eq` visible text), so
  `COLUMN_MAP` (keyed on `data-tooltip`) never fired and `de_ratio` was silently null. Fixed:
  `TEXT_ALIAS` in `normalizeHeader` maps `Debt / Eq` → `D/E`.

Prod facts: the live `instruments` table uses **`BSE:`-prefixed ids** for most equities (74
equity/ETF total) plus `NSE:` for a few (LICI, TECHM, TMCV, LIQUIDBEES). Seed ids are `NSE:` —
both map fine, but never assume which prefix. The sentinel cohort (410 records) overlaps the
local universe by only 12 → only those 12 landed. Universe widening is now the screener cohort
promotion (next section).

### Screener cohort promotion (2026-09-15) — screen rows become instruments

Every `importScreenRows` now promotes rows whose company is NOT yet in `instruments`
(`ensureScreenInstrument`): id `NSE:<slug>`, kind `EQUITY`, currency INR, exchange NSE,
`metadata = {"source":"screener-cohort"}` (screen slug derived, not ticker — screener exports
no ticker). This is the "regenerate the universe from a real screener.in cohort" fix: it is not
a one-time backfill but happens on every import, so re-running the owner's sentinel screen
3963033 promotes its ~398 skipped companies and the next `watchlist:propose` draws from a real
pool. (Importer's old 10-page cap truncated the 17-page screen to ~230 — fixed 2026-09-16: the
default page budget is now a 100-page safety valve; screener serves 25 rows/page to the paged
URL, so the short page is the real terminator.)

- **Identity is an inference, not a fact.** `NSE:<slug>` is trusted only to be internally
  consistent with bhavcopy resolution; the human-readable `name` comes from the screen (the one
  column it renders that maps to a company). Nothing else is guessed — **ISIN is deliberately
  left NULL** and filled later by `pnpm backfill:isin` from `EQUITY_L.csv`; never invent one.
- **Known simplification (scope note):** screen rows for ETFs/funds would be mis-kinded as
  EQUITY. Asteroid-screen ETFs will land EQ with bogus fundamentals; the screener `kind`/exchange
  fields on the source row are dropped at promotion. Low severity, one screen type; noted rather
  than built around.
- **Degenerate `/company/id/<n>/` rows** (companies without a slug) still resolve to `"ID"` and
  are refused (len < 3) — the LIKE-guard fix stays. Unknown rows that can't be promoted still
  warn `Unknown instrument (not created)`.
- `importScreenRows` return shape is now `{ uploadedId, inserted, createdInstruments, warnings }`;
  the screen-job CLI prints `Promoted N new companies into the instruments universe`. The legacy
  `screenerImportCsv` path (unverified spec, `TICKER` mapping) only ever runs on the pinned CSV
  fixture and never promotes.
- **The IND cross-listing hole is untouched:** `IND:INDSxxxxx` ids resolve to NSE physical
  symbols only via the `bhavcopySymbols` map; the rest of the ~10k IND ids have no slug and are
  silently dropped by slugToInstrumentId — the 40 seeded `'advisor'` watchlist rows pointing at
  `IND:` names are the live example. Separate track from cohort promotion.
- 4 new tests (existence/kind/metadata mutation-checked, derived exact-set using synthetic
  COHORTD1/COHORTD2, re-import idempotence = created 0, degenerate refusal). 618→622 passed,
  tsc clean. Owner's earlier line "not yet run live + not pushed" is now stale for the *cohort*
  portion: it promotes on the next live import, no extra flag.

### Migration prefix collisions — kept, guarded, never renamed (2026-09-20)

Two prefixes carry two migrations each: `0008_bond_units` + `0008_phase1_intel`, and
`0009_amfi_scheme_code` + `0009_web_uploads`. (`0007` is *not* a collision — the other
quotes file is `0010_phase1_quotes`; an earlier note claiming a 0007 pair was wrong.)

`runMigrations` sorts on the whole filename (`src/db/migrate.ts:21`), so a duplicate prefix
hands ordering to whatever follows the underscore — `bond_units` before `phase1_intel`,
`amfi_scheme_code` before `web_uploads`. Deterministic, not racy: JS default sort is
UTF-16 code-unit order, no locale. **Not a live defect** — neither pair has an intra-pair
dependency; all four only need `instruments` from `0001`.

- **Never renumber an applied migration.** `schema_migrations` is keyed by filename
  (`name text primary key`) and `runMigrations` reads the applied set *before* the loop, so
  a renamed file reads as unapplied and re-runs — `0008_phase1_intel` re-running means
  `create table watchlist` against an existing table. A rename would require a permanent
  legacy-name alias map in the runner; rejected as cruft for a cosmetic renumber.
- Guarded instead by two tests in `tests/db/migrate.test.ts` (`migration numbering`): no new
  duplicate prefixes, and the `LEGACY_DUPLICATE_PREFIXES` exemption set must stay honest
  (each listed prefix must still have exactly 2 files, so the exemption can't rot into
  cover for a fresh collision). File list is read from the real `migrations/` dir, not
  hard-coded. Both mutation-checked red: adding `0011_dupe_probe.sql` fails the first,
  adding a single-file prefix to the exemption set fails the second. 697 tests, tsc clean.

### Vercel deploy — live, and why `web/package.json` deps were not enough (2026-09-20)

`sentinel-web` (`prj_PVOn1yWBG5DRfHOBzuhOWstpAVzk`, team `echodigi`) is READY in
production on `876641f`. A second project, `sentinel-web-app`
(`prj_olpCUXfRgv6au8mBcuNxOncNvJSq`), points at the same repo and branch, last built
`000a5ab`, and is a dead duplicate — delete it or it keeps producing red builds.

**The resolution gotcha, which the old PENDING note got backwards.** Listing `postgres`
and `@electric-sql/pglite` in `web/package.json` does *not* make them resolvable for the
web build. The importer is `../../src/db/client.ts`, outside `web/`. Node and webpack
resolve a bare specifier by walking up from the **importing file's** directory —
`src/db/`, `src/`, repo root — so `web/node_modules` is never consulted for a file that
lives outside `web/`. With Root Directory = `web` Vercel installs only under `web/`, the
repo root has no `node_modules`, and the build fails:
`Module not found: Can't resolve '@electric-sql/pglite'` and `'postgres'`.

- **Fix (Vercel setting, no code change):** Install Command
  `pnpm install && cd .. && pnpm install`. Root Directory `web` and
  `sourceFilesOutsideRootDirectory` are still both required — the first is what makes the
  build fail on `../../src/**` at all, the install command is what makes those imports
  resolve. Build went 24s-to-error → 51s-to-READY.
- **Reproduce any future variant the same way:** `git archive HEAD` into a scratch dir,
  `pnpm install` in `web/` only, `pnpm run build`. That is exactly Vercel's environment;
  a local build from the repo root always passes because the root `node_modules` is there
  and hides the bug.
- Env vars set Sensitive, production: `DATABASE_URL` (Supabase transaction pooler,
  `ap-south-1:6543`, unquoted) and `LLM_API_KEY`. `LLM_MODEL` left unset on purpose so
  extraction walks `VISION_MODEL_CHAIN`.
- Vercel Authentication (SSO) is enabled for all `.vercel.app` URLs — owner-login-only,
  which is the intended single-user posture.
- **Agent-side blind spot:** the Vercel connector 403s on `list_deployment_events`,
  `get_runtime_errors` and `get_runtime_logs` (`re-authenticate to this scope "echodigi"`)
  while ordinary reads and writes succeed. Deploy failures surface an `errorCode` but no
  log line until that scope is re-authed.

### The weekly report: idempotence, a dropped cron, and the dead trend leg (2026-09-20)

**Three empty Phase 1 pages had one cause.** `runSignalReview` (`src/notify/report.ts`
line ~177) returns early when `GSEC_YIELD_PCT` is unset — "the engine will not invent the
risk-free rate" — and `persistSignalScores` sits past that gate, with recommendations
built from `signalReview.scored`. The only two `weekly-report` runs ever (2026-09-05,
2026-09-12) both predated the `GSEC_YIELD_PCT` repo variable being created on 2026-09-13,
so the gate had never once been open. One manual dispatch with the variable set produced
73 signal scores, 2 recommendations and 2 benchmarks. Runs that skip the gate take ~40s;
a real one takes ~2m30s — that timing gap is a usable signal.

- `LLM_API_KEY` was never a **GitHub Actions** secret (only DATABASE_URL, TELEGRAM_*,
  TOKEN_ENCRYPTION_KEY). Setting it in Vercel does nothing for Actions — separate stores.
  Now set in both. The weekly.yml comment claiming a blank key also disables satellite
  scoring is **wrong**: scoring gates on the G-sec yield alone, the key only affects
  narration.

**The satellite recommender is mathematically unable to fire right now.** See PENDING —
trend is 30 of 100 and scores 0 for every name because `prices_eod` holds 4 days and
`index_prices_eod` is empty; best composite 39.8 against a MEDIUM threshold of 70. The
filter is correct; the inputs are thin. Do not touch `BANDS`.

**GitHub drops scheduled runs, it does not merely delay them.** The Sunday 04:30 UTC slot
on 2026-09-20 never fired while `sync` ran daily throughout, and the workflow was
`active`. On a weekly cron a dropped slot loses the week. weekly.yml now carries retries
at 07:30 and 11:30 UTC Sunday.

- A retry is only safe because `pnpm report` is now idempotent per business date:
  `alreadyReportedFor` / `recordReportRun` in `src/jobs/report.ts`, keyed on an
  `audit_log` row (`entity='weekly_report'`, `action='REPORT_SENT'`). No new table — and
  it closes a real gap, since the weekly report had been leaving **no audit trace at
  all**. A dry run is deliberately not recorded, so it cannot block the real run.
- `persistRecommendation` is a plain INSERT with no conflict clause into an append-only
  table, so a second run on one date would write duplicate advisory rows that nothing can
  delete. That is what the guard protects.
- **The early-exit path still regenerates `docs/dashboard.html`.** The file is untracked,
  so a no-op retry that skipped it would have the workflow's Pages step publish a `docs/`
  with no dashboard and take the published dashboard down.

**React error #31 on /recommendations.** `primary_rec` and `alternates` are `text`
columns holding `JSON.stringify(RecLeg)` / `RecLeg[]`, **not** display strings. The first
version of the page rendered them as React children and crashed in production. Verified
against the real rows: primary is an object, alternates a 2-element array, `amountPaise`
a decimal string (`BigInt()` it), `instrumentId` null for portfolio-level legs. Guarded
by `tests/web/recommendations-shape.test.ts`, mutation-checked.

### Owner deployment budget and the MF SIP true-up (owner input 2026-09-20)

Owner states a **₹50,000/month total deployment budget** (incl. SIPs) — now rail
`monthly_budget_paise`, editable on /cleanup. The SIP list is **no longer hand-copied**: it
lives in `sip_snapshots` / `sips` (synced daily), read via `loadSipCommitment` /
`loadFreeEnvelope` (`src/domain/sips.ts`). The 2026-09-20 hand table is superseded
(step-ups were since restarted at 10%; HDFC Mid Cap stopped — see 2026-10-13/14 below).

- No Indian stock SIPs and no US stock SIPs exist (both INDmoney endpoints return empty).
  Owner has stopped all smallcase SIPs. MF SIPs are the only recurring commitment.
- **Owner true-up still open:** this ₹50,000 is a *deployment* budget, not the modelled
  investable surplus. `surplus.ts` derives investable as take-home (`BASE_TAKE_HOME`
  ₹2,15,000) minus loan outflow, fixed outflows and the child dent — a materially larger
  number. Whatever the model says is investable but is not deployed accumulates as cash
  and runs at the 10% cash ceiling rail. The two figures need reconciling before the
  sizer treats either as authoritative.

### The smallcase is not sizeable yet — units are placeholders (2026-09-20)

Live holdings as of 2026-09-16, account `zerodha`:

| instrument | value | quantity | real? |
|---|---|---|---|
| `NSE:SMALLCASE-RESIDUE` | ₹6,55,400 | 1 | placeholder by construction |
| `NSE:NIFTYBEES` | ₹95,000 | 1 | **placeholder** — NIFTYBEES trades ~₹250-290 |
| `NSE:GOLDBEES` | ₹63,000 | 2,616 | plausible (~₹24/unit) |
| `NSE:LIQUIDBEES` | ₹16,000 | 1 | **placeholder** — LIQUIDBEES trades ~₹1,000 |

Three of four carry `quantity = 1` against five- and six-figure values, so the unit counts
are placeholders, not holdings. Phase 2.5 Task 4 sizes a SELL "by actually owned units" —
**that is impossible for these until real units are ingested.** The residue alone is
₹6,55,400, 79% of the ₹8,29,400 smallcase-related total, so this is not a rounding
concern. Fixing the units is a prerequisite to any smallcase exit advice, ahead of the
decompose-vs-single question.

### Owner decisions 2026-09-20 — advisor authority, and measuring real spend

**Sizing authority (resolves the Task 4 blocker, within the firewall).** Owner declined to
set a hard per-action rule and asked to "let the advisor decide". Taken as: **code sizes,
advisor selects.** Deterministic code computes each candidate's size from the ₹20,000
monthly envelope plus the rails; the LLM chooses *which* candidate and *whether* to act
(BUY/SELL/HOLD/WAIT, including none). This keeps PRD §6.7 and Phase 2.5's
"model-supplied numeric overrides fail" intact — confirmed with the owner, who agreed the
reading. Owner additionally authorises the advisor to propose **MF modifications**, which
unlocks `mf_switch`. Consequence: changing a SIP changes the ₹30,254 commitment and so the
free envelope, therefore the sizer must re-read live SIPs each run and never cache them.

**Why the modelled surplus is wrong, from the owner: credit cards.** `surplus.ts` subtracts
five fixed outflows totalling ₹77,350 and nothing else, so it cannot see card spend. The
owner wants surplus and expenses measured from real month-end data instead.

**The balance-delta identity makes billing dates irrelevant.** Cards bill on different days
(20th, 28th/29th, others), so no statement-aligned sum gives a calendar month. It does not
need to. For month M:

    total spend = take-home − Δ(savings) − Δ(invested cost) − loan payments + Δ(card outstanding)

Card *payments* cancel out of that derivation entirely — a payment moves money from the
savings term to the card term and nets to zero — so **the billing cycle never has to be
aligned, and no expense can be counted twice.** A swipe is counted once, when it raises the
card outstanding; paying the bill later is a transfer, not an expense.

INDmoney supplies every term as a **snapshot** (no transaction feed, and none needed):

- `networth_holdings(SA)` — savings balances per bank (HDFC + SBI, ₹2,46,348.75 today).
- `networth_snapshot.liabilities.credit_cards` — per-card dues across 6 cards
  (₹1,03,325.57 today; Regalia Gold ₹43,869, Yes Klick ₹43,242.57, BPCL SBI ₹9,001,
  ICICI Amazon Pay ₹7,213, two at zero).
- `networth_snapshot.investments[].invested_value` — **cumulative cost**, so its month-on-
  month delta is money actually deployed, immune to market movement. Do not use
  `current_value` for this.
- Loan payments come from the existing `loan_schedule`.

**Unverified and load-bearing:** whether `total_due` is the full outstanding *including
unbilled* spend or only the billed statement amount. If it is billed-only, the identity
lags by up to one cycle and under-reports a month in which spending accelerated. Only two
of the six cards even carry a `due_date`, which is weak evidence either way. Owner to check
one card's INDmoney figure against the issuer's current-outstanding. CRED is not obviously
better here — it is also statement-centric; the issuer app's "current outstanding" is the
figure that settles it.

**This cannot be backfilled.** INDmoney serves only today's snapshot, so the trend starts
the first month a snapshot job runs and needs 2-3 months before it says anything. The
`misc: ₹10,000` assumption is exactly what it will falsify or confirm.

### Cost basis exists; acquisition dates do not (2026-09-20)

`lots` holds 95 rows across 29 instruments and **every one carries a cost** — the owner's
Zerodha average-price upload landed. But `acquired_on` is `2026-08-25` on all 95 rows: the
upload date, not the purchase date. Cost basis is therefore usable for P&L and useless for
holding period, so **no LTCG/STCG split can be computed** and a tax-aware sell is blocked
on real acquisition dates, not on cost. Zerodha's tax P&L report carries them.

### The savings term sums every account — SBI is not idle (owner 2026-09-20)

Owner first said to derive surplus from HDFC alone, "because that's where the investments
happen from, and the bills paid", then added that **the housing-loan EMI debits from SBI**
and **₹1L moves HDFC→SBI once a year for an LIC premium**. The second fact overturns the
first: SBI is part of the operating flow, not a parked balance.

**Derive from the sum of all accounts, not from HDFC.** Watching HDFC alone reads every
HDFC→SBI transfer as spending — money gone from the only watched balance, reappearing
nowhere — and double counts the housing EMI, once as that phantom spend and again in the
loan term. Summing both banks makes a transfer net to zero, and the EMI then resolves
correctly on its own: the principal lands in the loan-repaid term and only the interest
survives as real cost. `OPERATING_SAVINGS_BANK` is kept only for diagnosis, because a
salary credit is a jump in *that* balance rather than in the total.

**The annual ~₹1L LIC premium (owner decision 2026-09-20).** INDmoney does not serve
`INSURANCE`, so the policy has no tracked value: the premium leaves savings and reappears
in no asset. Owner funds it from an August bonus (>₹1L) and moves it in September, and
those are two separate events — the bonus correctly raises August, the premium wrongly
depresses September, and they do NOT cancel. Over a year the series still understates by
the premium.

Owner asked to "not consider the 1L". Implemented as an **add-back in the month it
leaves**, not as an exclusion from both sides: both keep the monthly trend clean, but the
add-back also keeps the cumulative true, because the ₹1L really was saved — into the
policy. Excluding both sides would drop it from the running total forever.

- Must be an owner-supplied amount with its own `as_of`, never a pinned ₹1L — the premium
  can change, and a stale constant would silently mis-add every year after it does.
- The affected month carries `LIC_PREMIUM_FLAG` regardless, so the adjustment is visible
  rather than smuggled into the number.
- Net worth remains understated by the policy's actual value until the owner supplies a
  surrender or paid-up figure. Separate true-up from the premium flow.
- Same hole applies to any untracked class; `RD` is likewise unserved.

This is also why capture must always be wider than derivation. Balances cannot be
backfilled, so an account excluded at capture is lost, while an account excluded at
derivation is one query away from being reconsidered.

### Smallcase: the owner's order export is PARTIAL — do not read it as complete (2026-09-20)

`data/docs/Smallcase/smallcase_orders.xlsx` (gitignored). **An earlier entry here drew
wrong conclusions from this file and has been replaced.** The export does not contain the
full order history for every smallcase:

| smallcase | orders in file | span | batch types present |
|---|---|---|---|
| Equity & Gold Asset Allocation | 40 | 2021-11-04 → 2026-08-12 | Invest, Invest More, SIP, Rebalance |
| House of Mahindra Tracker | 73 | 2023-06-07 → 2025-12-24 | Invest, SIP, Rebalance |
| Timeless Asset Allocation | **4** | 2026-07-15 only | **Rebalance only** |
| Dividend Aristocrats Model | **13** | 2026-07-15 only | **Rebalance only** |

Two carry a single rebalance batch and **no original `Invest`**, so their opening
positions are absent.

**The wrong conclusion and why it was wrong.** Seven holdings showed negative net
quantity (INFY, HINDUNILVR, PERSISTENT, KEI, KIRLPNU, KWIL — all Dividend Aristocrats;
LIQUIDCASE — Timeless) and that was read as "the smallcase sold shares the owner bought
directly, so the books are commingled". **It is not true.** Every negative sits in a
smallcase whose export holds only a rebalance: the sells are present, the matching buys
predate the file. Owner corrected this directly. A rebalance sells some names and buys
others, and only half of it was visible.

**Ground truth is the app, not this file.** Owner's smallcase screen, 2026-09-20:
4 smallcases, **₹5,61,275** current value, +21.01% overall — Dividend Aristocrats
₹2,96,363 (+13.61%, 523 days since last investment), Equity & Gold ₹1,08,269 (+32.96%),
Timeless ₹88,915 (+38.37%), House of Mahindra ₹67,726 (+19.59%). Dividend Aristocrats is
the LARGEST of the four, and the export made it look fully exited.

- The earlier claim that `NSE:SMALLCASE-RESIDUE` is "wrong by 4.7x" is also withdrawn: it
  compared a DB market value against net *invested* from a partial file. Residue carries
  ₹6,55,400 against ₹5,61,275 actual — a ~₹94k gap worth reconciling, not a 4.7x error.
- Still usable from the export: `Repaired` orders did execute (they reconcile the Summary
  sheet to within ₹1.07, and MAHLOG is absent from holdings after a Repaired sell), and
  the two complete smallcases give real BUY dates for their own holdings.
- **Still needed for provenance:** a complete order history for Timeless and Dividend
  Aristocrats, or the Zerodha tradebook. Until then, which shares are smallcase-originated
  is UNKNOWN for those two, and must not be inferred from this file.

**Standing lesson: check an export's coverage before trusting its totals.** Date span and
batch types per group would have caught this immediately — a group with only `Rebalance`
rows has no opening position in it.

### The Kite tax P&L does NOT carry acquisition dates for current holdings

Six files, FY2020-21 to FY2025-26, in `data/docs/Kite/` (gitignored). They give **308
tradewise exits** with `Entry Date`, `Exit Date`, `Period of Holding` and per-trade
charges — but only for positions that were **sold**. The `Open Positions` sheets cover
F&O, Currency and Commodity only, and all three are empty (consistent with no trading
paths). **There is no equity open-position sheet**, so nothing here dates the shares still
held, and exits cannot be back-solved into open lots because only matched buys appear.

- What would supply it: Zerodha Console **Tradebook** (every trade including unmatched
  buys), or the Holdings report with its FIFO breakdown. Ask for the tradebook.
- Partial recovery is possible now: the smallcase Order Details carry `Placed On` per BUY,
  which dates the smallcase-originated portion of the five 100%-smallcase holdings and
  part of each mixed one.
- The 308 exits are separately valuable — they are realised P&L history with holding
  periods, which the scoring and tax work both want.

### Smallcase DECOMPOSED — authoritative, from the app (2026-09-20)

Owner supplied per-smallcase constituent screens. This **supersedes every inference from
`smallcase_orders.xlsx`**, which is partial. It reconciles to INDmoney to within ₹0.42:

    smallcase 5,61,275 + direct 2,27,617 + Reliance Power (Groww) 2,387.69
      = 7,91,279.69   vs INDmoney IND_STOCK 7,91,280.11

**The four smallcases** (all Windmill Capital, current value / total return / XIRR):

| smallcase | value | return | XIRR | next rebalance |
|---|---|---|---|---|
| Dividend Aristocrats Model | ₹2,96,363 | +13.61% | 4.17% | 8 Jul 2027 |
| Equity & Gold Asset Allocation | ₹1,08,269 | +32.96% | 12.59% | 5 Oct 2026 |
| Timeless Asset Allocation | ₹88,915 | +38.36% | 15.66% | 5 Oct 2026 |
| House of Mahindra Tracker | ₹67,726 | +19.59% | 7.96% | rebalanced 17 Sep 2026, **not yet applied** |

**Constituents, with the avg buy price the app reports** — this is cost basis for the
smallcase portion, which `lots` does not otherwise have per source:

- *Dividend Aristocrats* (10): Sundaram Finance 7 @3295.06, Schaeffler 7 @3292.91,
  KEI 6 @3808.39, Pidilite 19 @1324.21, Kirloskar Pneumatic 34 @655.62,
  ZF Commercial 14 @2349.94, Reliance 23 @1254.40, CRISIL 7 @5154.40,
  Berger Paints 63 @546.78, ITC 113 @319.74.
- *Equity & Gold*: Zerodha Gold ETF 1,453 @21.83, Nifty 50 BeES 275 @243.85.
- *Timeless*: Zerodha Gold ETF 1,163 @21.91, Junior BeES 34 @722.18,
  Nifty 1D Rate Liquid ETF 140 @111.96, Nifty 50 BeES 68 @275.85.
- *House of Mahindra*: M&M 5 @2467.95, M&M Financial 43 @287.05,
  Tech Mahindra 14 @1420.22, Mahindra Lifespace 43 @463.58.

**Provenance is cleaner than feared: almost every holding is wholly one or the other.**
Smallcase share counts match INDmoney totals exactly — GOLDBEES 1453+1163 = 2,616;
NIFTYBEES 275+68 = 343; JUNIORBEES 34; LIQUIDBEES 140 — so all four ETFs are **100%
smallcase, zero direct**, as are Sundaram Finance, Schaeffler, KEI, Kirloskar Pneumatic,
ZF, Reliance, CRISIL, Berger, ITC, M&M, M&M Financial, Tech Mahindra and Mahindra
Lifespace.

**Pidilite is the only split holding:** 19 smallcase + 2 direct = 21, and the 2 direct
shares are exactly the ₹3,144 direct line at ₹1,572.10.

**Direct-only (11 lines, ₹2,27,617, +12.71%):** Tata Steel ₹46,385, Tata Motors ₹44,290
(+135.71%), Tata Motors Passenger Vehicles ₹30,380 (−26.85%), Tata Power ₹28,110,
LIC ₹20,385, HDFC Bank ₹17,544, Asian Paints ₹14,707, HUL ₹11,592, Persistent ₹10,832,
Pidilite ₹3,144, Kwality Wall's ₹247 — plus Reliance Power ₹2,388 at **Groww**, the only
non-Zerodha equity line.

HUL and Persistent are direct, not smallcase: Dividend Aristocrats sold out of them in the
July 2026 rebalance, which is precisely what made the partial export look like the
smallcase was selling the owner's own shares.

**What this means for the DB.** `NSE:SMALLCASE-RESIDUE` (₹6,55,400) plus the three
placeholder ETF rows (₹1,74,000) total ₹8,29,400 against a real ₹7,91,280 — the whole
model is wrong, not merely stale. Replace it with four smallcase groupings carrying these
exact constituents and share counts, plus 12 direct lines. Terminating a smallcase is then
a clean, sizeable instruction, because the shares are known per smallcase.

### Smallcase model fixed; all smallcase transactions stopped (2026-09-20)

**`holdings` was already correct.** The live INDmoney sync writes 47 rows into the latest
snapshot (2026-09-19), all under `IND:INDS*` ids with real units, and **zero** `NSE:%`
seed rows. The `NSE:SMALLCASE-RESIDUE` ₹6,55,400 line only ever existed in
`SEED_HOLDINGS`; it is absent from every live snapshot and was never the problem it
appeared to be. Nothing about the holdings needed correcting.

What was genuinely missing is the **grouping**, now `migrations/0020_smallcase_positions.sql`
plus `src/config/smallcases.ts`. The relationship is many-to-many with quantities — GOLDBEES
is 1,453 in Equity & Gold and 1,163 in Timeless, NIFTYBEES 275 and 68 — so a flat
instrument-to-smallcase column could not express it, and "exit Timeless" would have no
defined share count. `avg_buy_price_paise` is cost basis BY SOURCE, which `lots` cannot
carry: a split holding has a different average per source.

- Tests derive live units **independently** of `SMALLCASES`; agreement is the evidence
  that a holding is wholly smallcase-owned, so the fixture must never be generated from
  the config.
- **₹2 discrepancy, documented not tuned:** the app's four line items sum to ₹5,61,273
  against its own ₹5,61,275 header — each line is rounded to the rupee. The line items
  are recorded and the gap is asserted explicitly.

**Owner has stopped all smallcase transactions** (no SIPs, no invest-more). The positions
are static, so this snapshot stays valid until a rebalance is applied. Two live items from
the app: House of Mahindra has an **unapplied rebalance** dated 17 Sep 2026, and Dividend
Aristocrats has had **no investment for 523 days** while being the largest at ₹2,96,363
with the weakest XIRR of the four (4.17%).

**Deferred, deliberately:** retiring `NSE:SMALLCASE-RESIDUE` from `SEED_HOLDINGS`.
`cleanup.ts` references that instrument id in `buildSmallcaseTerminationRec` and its
position scan, and that module is itself still unwired, so removing the row would change
cleanup behaviour blind. Do both in one piece of work, not separately.

### Cleanup wired; smallcase recs driven by real data (2026-09-20)

`src/jobs/cleanup.ts` had **no caller at all** — no npm script, no workflow — which left
eight written recommendation builders as dead code. Now `pnpm cleanup`, running daily on
the back of `schedule.yml` (it needs only `DATABASE_URL`), `continue-on-error` so a
cleanup fault never fails order expiry.

- **Per-day idempotence**, same guard and same `audit_log` mechanism as the weekly
  report: `alreadyCleanedUpFor` / `recordCleanupRun` on `entity='cleanup'`.
  `persistRecommendation` is a bare INSERT into an append-only table, so a second run on
  one date writes duplicates nothing can delete.
- **The smallcase recommendation no longer keys off the phantom.** It reads
  `smallcase_positions` and emits **one note per smallcase**, naming the exact shares.
  Action is `CLOSE_MANUALLY` (which already maps to `HOLD` downstream), not `SELL`: IPS
  §3.9 ends the *subscription*, not the position, the owner has already stopped
  transacting, and liquidating would realise tax for nothing — churn the long-term
  mandate forbids. `falsification` is null because a change of custodianship has no
  price at which it becomes wrong.
- **Ordering constraint:** the decomposition references `IND:*` instruments that only the
  live sync creates, so `seedSmallcases` is a no-op until a sync has run. It reports what
  it skipped rather than leaving a smallcase silently undecomposed.

### Retiring the seed rows is NOT a free deletion — attempted and reverted

Removing `NSE:SMALLCASE-RESIDUE` (₹6,55,400) and `CASH:SAVINGS` (₹1,63,000) from
`SEED_HOLDINGS` **broke nine tests** in `tests/domain/allocation.test.ts`: the seeded
portfolio's employer cap, its exact breach set and its IPS band positions are all
calibrated to those totals against a ±1% reconciliation. Reverted rather than rewriting
nine portfolio-shape assertions.

A second trap found the same way: the residue's id is an **exclusion guard** in the
micro-orphan and thesis-less scans. Removing the guards while the row still exists let
the ₹6,55,400 phantom fall into thesis-less and earn a **SELL recommendation** — strictly
worse than the blob. The guards and the seed row must move together, in one change.

**What retiring them actually requires:** re-derive the seeded portfolio so it still
reconciles to the owner's real net worth without those two lines, update the allocation
assertions to the new shape with the arithmetic shown, and drop the guards in the same
commit. Neither row causes harm in production today — both are absent from every live
snapshot — so this is hygiene, not urgency.

### CORRECTED: the double count was ₹1,63,000, not ₹8,18,400 (2026-09-20)

**The section below overstated the problem and named two innocent rows. Read this
first.** The figures there came from re-deriving `reconcileKey` in SQL, which omitted two
of the three branches `loadPositions` actually applies. Running all three:

| seed row | ₹ | real fate |
|---|---|---|
| `US:NOW` | 10,72,974 | survives — correct, no live source covers `fidelity` |
| `CASH:SAVINGS` | 1,63,000 | **survives — the only genuine double count** |
| `NSE:SMALLCASE-RESIDUE` | 6,55,400 | retired by the `BASKET_PLACEHOLDERS` branch |
| `US:INDMONEY-BASKET` | 1,37,000 | retired by the same branch |
| `MF:ICICI-NIFTY50-IDX` | 47,000 | retired by canonical match |

So net worth was overstated by **₹1,63,000**, and only cash was wrong. Retiring the
residue from `SEED_HOLDINGS` was still right — it was dead weight and let the exclusion
guards go — but not for the reason the commit gave.

**The lesson, twice in one session:** do not reimplement a rule to audit it. The same
mistake read a partial smallcase export as complete. Exercise the real code path.

### The seed was double counting, and reconciliation is why (2026-09-20)

`loadPositions` merges by `(canonical_id, account)`: live wins, seed fills gaps. A seed
row whose key matches **no** live row is therefore never superseded — it is **added**.
Five survived that test; only one deserved to.

| seed row | ₹ | verdict |
|---|---|---|
| `US:NOW` | 10,72,974 | correct — INDmoney never serves the Fidelity RSU |
| `NSE:SMALLCASE-RESIDUE` | 6,55,400 | double count — **retired** |
| `CASH:SAVINGS` | 1,63,000 | double count — **retired** |
| `US:INDMONEY-BASKET` | 1,37,000 | double count — still open |
| `MF:ICICI-NIFTY50-IDX` | 47,000 | suspect third row — still open |

Cash read ₹4,09,348.75 against a real ₹2,46,348.75, and that inflated figure was what the
owner's 10% cash ceiling was judged against. Net worth was overstated by ₹8,18,400 before
this change and is still overstated by ₹1,84,000 after it.

**The general rule, worth applying to any future seed row:** a seed row is only safe if a
live row shares its `(canonical_id, account)`. Lump placeholders — a residue, a basket —
can never match, because the live side reports constituents. They double count by
construction, not by accident.

**Two traps found the hard way, both now written into the tests:**

- Removing a row without its exclusion guards, or guards without the row, is worse than
  either. The residue's id guards the micro-orphan and thesis-less scans; with the row
  present and the guards gone, the ₹6,55,400 phantom earned a **SELL recommendation**.
- The seed is no longer a standalone portrait of the portfolio. `seed-data.test.ts` used
  to assert it equalled the PRD balance sheet; it now asserts the **gap-fill** total, and
  the PRD total is met by seed *plus* live. Anyone re-reading those tests needs that, or
  they will "fix" the seed back to 53.42L and restore the double count.

### Supersession is per ACCOUNT, and authority is declared (2026-09-20)

`loadPositions` now retires a seed row when an **account-authoritative** live source
reports that account at all — `ACCOUNT_AUTHORITATIVE_SOURCES = {'indmoney'}` in
`src/domain/networth.ts`. The identity branches (key, canonical) remain as a fallback for
every other source.

This replaces `BASKET_PLACEHOLDERS`, a hand-maintained list naming the smallcase residue
and the INDmoney basket. A lump placeholder can never match a constituent set, so that
list needed a new entry per invented placeholder; account coverage needs none. It also
catches `CASH:SAVINGS`, which no identity branch could: its canonical
`CASH:SAVINGS_HDFC_FEDERAL` matches neither live bank row, both of which carry a NULL
`canonical_id`.

**Authority is declared, never inferred from "this source emitted a row".** Inferring it
is unsafe and a real test caught it: a `composite` source emitting one `zerodha` row would
have retired the seed's NIFTYBEES, GOLDBEES and LIQUIDBEES with nothing replacing them.
`RemoteIndmoneySource` qualifies because it publishes a broker's full book and throws on
`holding_error` rather than writing a partial one — that guard is what makes the rule safe,
so do not weaken it.

A seed row dropped by account coverage with **no** identity match logs an error naming the
instrument and amount. That is the only path where money could vanish silently, so it is
made loud rather than trusted.


## Rails — the order gate, wired 2026-09-21

`checkRails` is called by `validateOrderGate` (`src/domain/orders.ts`), which every order
creation, revision and deferred-resurface routes through. Before this it had **zero**
callers and had never executed in any environment; four defects were found in sequence,
each hidden behind the one before it:

1. The forbidden-universe query selected `instrument_id` from `instruments`, whose key is
   `id`. Every call threw before reaching any later check.
2. The FR-12 hold used `count(*)` with `order by created_on` and no GROUP BY — invalid in
   Postgres. The count was redundant; the row fetch beside it answers the same question.
3. The hold matched `primary_rec like '%"instrumentId":"X"%'`, so a prior SELL or HOLD on
   a name blocked its first BUY, and `%`/`_` in an id acted as wildcards. Now reads
   `(primary_rec::jsonb)->>'instrumentId'` and `->>'action' = 'BUY'`.
4. The recommendation an order implements counted as its own prior, so the gate refused
   **every** order the moment it was wired (30 tests red). `checkRails` now takes
   `forRecommendationId` and excludes it.

**Concentration is judged at the margin.** `checkRails` used to push every standing
breach. The seeded portfolio carries three, all `US:NOW` (single-stock, employer,
single-issuer), so the gate would have refused everything — including the SELL that
clears the breach. `marginalConcentration` projects the post-order portfolio and reports
a breach only when the order creates it or worsens one of the bought instrument's own
buckets. A BUY of X strictly raises every bucket X sits in and strictly lowers all others
(the denominator grows), so no percentage arithmetic is needed to tell the two apart.
SELL and TRIM are never gated on concentration. Standing breaches still reach the owner
through `checkPortfolioRails`, which the digest and `/rails` both call.

**Order rails are read from `settings_rails`.** `max_order_paise` and
`tactical_monthly_paise` were literals inside `checkRails`, so editing either in
`settings_rails` changed nothing. Both now go through `railPaise()`, falling back to
`DEFAULT_OWNER_RAILS` — the same pattern `checkCashCeiling` already used.

**Not done:** `getTacticalUsedThisMonth` is still a `0n` stub (`order_intents` has no
amount column). Freeze, breaker and paper mode still have no caller in `orders.ts`.


## Index prices — three silent defects, fixed 2026-09-21

`index_prices_eod` was empty because `downloadIndexSeries` had never once returned a
row, not because nobody had backfilled. All three failures were silent:

1. **Wrong URL.** `buildIndexUrl` pointed at
   `archives.nseindia.com/content/historical/EQUITIES/<yyyy>/<MMM>/ind<DDMMMYYYY>.zip`.
   NSE does not serve that and never did. The real file is
   `nsearchives.nseindia.com/content/indices/ind_close_all_<DDMMYYYY>.csv` — a plain
   CSV, not a zip. `downloadIndexSeries` swallows a 404 as an empty day, so every sync
   since the first reported success.
2. **Wrong column.** The parser looked up `headers.indexOf('close')`. NSE's header is
   `Closing Index Value`, so `closeIdx` was -1 and the parser returned `[]` even when
   handed the right file.
3. **Wrong casing.** It stored the file's own `Nifty 500`, while `scoring.ts`,
   `engine.ts` and `sell-triggers.ts` all query `series_code = 'NIFTY 500'`. Rows would
   have matched nothing. `seriesCode` is now uppercased.

**The fixture had been written to match the parser, not the source.** `index_11SEP2026.csv`
carried a `Close` header and `NIFTY 50` names — neither of which NSE emits — so the
tests were green throughout. Replaced by `ind_close_all_18092026.csv`, a verbatim NSE
excerpt. Any future bhavcopy fixture must be a real excerpt for the same reason.

Verified live: equity and index both download for 2026-09-18, 2026-03-12 and
2025-11-14; 8 tracked index series per day, NIFTY 500 close 22840.55 on 2026-09-18.

**`pnpm backfill:prices`** (`src/jobs/backfill-prices.ts`) drives the existing
downloaders over past trading days — `--days=260` (a year, enough for the 200DMA),
`--end=YYYY-MM-DD`. Resumable: a date is skipped only when it has rows in **both**
tables, since equity-without-index is exactly the state the tables were found in.
`as_of` is stamped with the session, not the run, so a backfill alone cannot make FR-31
read a dead feed as fresh. **Not yet run against production.**


## Web uploads on a read-only filesystem, fixed 2026-09-21

`/import` → Fidelity RSU failed on Vercel with
`ENOENT: no such file or directory, mkdir '/var/task/data'`. The lambda filesystem is
read-only apart from `/tmp`, and `/tmp` does not outlive the invocation, so there is
nowhere to durably archive an upload. `archiveFiles` now degrades: it keeps the bytes
in memory (which is all the extractor ever used), sets `storedPath` to NULL, and
`stored_path` records the sentence `not archived — read-only filesystem` rather than a
path to a file that does not exist. Local CLI and Telegram paths are unchanged.

**Open:** an upload made through the deployed app leaves no image on disk at all. If the
archive matters, the bytes need a column or a bucket — neither exists today.


## Exit candidates are recorded, 2026-09-21

`exit_candidates` (migration 0021, append-only) holds what the §6.5 triggers found each
month. `persistExitCandidates` is called from the weekly report and is idempotent on
(month, instrument_id, trigger_code), so the four or five runs inside a month write the
first and nothing after. `loadExitCandidates(db, month?)` reads them back; no month
means the latest one.

**They are not recommendations, on purpose.** A candidate is a signal the engine raised.
Promoting one into an FR-11 recommendation spends the FR-12 monthly action budget and
the default answer is hold, so that stays a separate, deliberate step. `/cleanup` keeps
computing live — the page must be current between weekly runs — and the table is the
memory that lets the digest say "new this month" instead of re-sending a standing list
forever.

**`ExitCandidate.amountPaise`** — the whole position for SELL and REDEEM; for a hard-cap
TRIM, the excess that brings the bucket back inside the rail, never more than that one
position holds. NULL when no position sizes it, never 0. Caps are converted to basis
points so the arithmetic stays exact bigint: multiplying paise by a float cap is exactly
where float money would have crept back in. A bucket spanning several instruments (an
issuer, the employer) gives each the bucket's excess capped at its own value, so
clearing the breach may take more than one of them.

Also fixed in `/cleanup`: the trigger badge looked its tone up by the already-mapped
LABEL ('HARD CAP'), which is never a key of `statusMap`, so every badge rendered grey.

## OpenRouter model chain, 2026-09-21

The vision chain walked **only on 429** and threw on anything else, so when OpenRouter
retired `minimax/minimax-m3:free` (`"This model is unavailable for free", code 404`) the
404 killed extraction and the five healthy models behind it were never tried. Any
per-model failure now advances the chain; only exhaustion throws, and the error names
every model tried with its reason.

`minimax/minimax-m3:free` is removed. Checked against OpenRouter's catalogue on
2026-09-21 — the only one of the seven that has gone; the other six are live. **The paid
`minimax/minimax-m3` slug was deliberately not substituted**: the pool is free by owner
decision, and adding a billed model is the owner's call.


## MF advice is blocked on data, not code (2026-09-21)

`rankMfs` weights consistency 40 / expense 20 / tenure 15 / aum 15 / style 10. **Four of
the five have no column anywhere in the schema and no ingestion source** — expense
ratio, AUM, tenure and style drift. Building `mf_switch` on that would rank ~₹12L of
funds on consistency alone while silently scoring 60 points as 0. It is deliberately not
built. Owner input needed: a source for those four. INDmoney's `get_mf_funds_details`
may carry expense ratio and AUM; its MCP was down when checked.

`rankMfs` still has **zero production callers**.

### AMFI history — two defects, fixed

1. `parseNavHistory` split on COMMA and read columns 0, 1, 2 as code/NAV/date. AMFI
   serves the historical report SEMICOLON-delimited with eight columns, NAV at index 6
   and date at 7, so it returned nothing for every real file. Now header-driven, because
   the historical report and the daily NAVAll.txt order their columns differently
   (history puts the ISINs after Plan/Option) and a positional reader swaps them.
2. `downloadHistory(schemeCode, …)` sent `&sc=<code>`, which AMFI ignores — verified, the
   response is the full ~15MB report either way. Replaced by
   `downloadNavHistory(from, to)`; callers filter via `ingestNavs`, which already
   resolves ISIN and scheme code against `instruments`. Chunked by month for that reason,
   not by fund.

**Its fixture had been written to match the parser** (`Scheme Code,NAV,Date`), so the
test passed while the parser had never read a real AMFI report. That is the **third**
fabricated fixture found today, after the index bhavcopy one. Treat any remaining
hand-written source fixture as suspect until checked against the live feed.

`pnpm backfill:navs --months=30 --end=YYYY-MM`. Resumable: a month counts as held when
every tracked MF instrument has a NAV in it. Verified live — 126 rows for 2026-08
(21 sessions × 6 funds).

### NAV/holding identity break — latent, not yet biting

AMFI matches on ISIN and scheme code. Only the seed `MF:*` rows carry an ISIN; the live
`IND:*` MF rows have `isin = null`. Both sides share `canonical_id` (`MF:3229` etc.), and
per-account supersession retires the `MF:*` rows from `positions` — so NAVs accumulate
on instruments no position uses. Nothing reads NAVs per instrument yet (only
`staleness.ts`, and only for `max(as_of)`), so nothing is broken today. **Contract: MF
NAV lookups must resolve through `canonical_id`, never the raw instrument id.**

Confirmed while checking this: MF is NOT double counted. Live MF total is ₹11,96,695
across six `IND:*` rows; the six `MF:*` seed rows are correctly superseded.


## Weekly narrative is stored, /narrative is live (2026-09-21)

`recordReportRun` now takes the narration, the engine bullets and the delivered text and
writes them into the `audit_log` row it already created (`entity='weekly_report'`,
`action='REPORT_SENT'`). No new table: that row was already the run record, so this is it
gaining its content rather than a second place to look. `loadReportRuns(db, limit)` reads
them back, newest first.

The narration is stored **beside the bullets it rewrites**, because the reason to read
one back later is to check it did not drift from the engine; a narration alone cannot be
audited.

`narrative` is NULL when no key was configured, never an empty string — an empty string
renders as a blank panel and reads as "the model said nothing", a different fact. A dry
run is still not recorded at all, so it cannot mask a failed send.

**Moved `alreadyReportedFor` / `recordReportRun` / `loadReportRuns` from
`src/jobs/report.ts` to `src/domain/report-runs.ts`.** The web page reads them, and
importing the job module pulled in `runMigrations`, whose dynamic `../../migrations`
import Next cannot resolve — `next build` failed with
`Module not found: Can't resolve '../../migrations'`. `jobs/report.ts` re-exports them,
so existing importers are unaffected. **Rule: anything the web reads belongs in
`src/domain`, never in `src/jobs`.**

## Price and NAV backfill results (2026-09-21)

NAV backfill complete: 28 months fetched, 3,074 rows, 209–599 points per fund, oldest
2024-03-31. `MF:PPFC` is shallower (from 2025-10-30) than the rest.

**These are DAILY NAVs.** `rankMfs` defaults `rollingWindow` to 12 and its comment reads
"monthly NAV points over a year". Whatever eventually calls it must either downsample to
month-ends or pass a window in sessions (~250), or it will measure 12-DAY momentum and
call it consistency. Nothing calls it yet.

Price backfill still running at the time of writing (79 of 260 trading days, oldest
2025-09-08). Resumable — re-run `pnpm backfill:prices --days=260` to finish it.

**The "flaky test" was a misattribution, corrected 2026-09-21.** The line read as a
failure in `tests/jobs/sync.test.ts` was stderr noise printed beside a PASSING test; the
real failure that run was a guard test mid-edit. That file has no network call and no
clock dependency, and ran green three times consecutively plus every full suite since.
There is no known flaky test.


## Watchlist held duplicate live rows (fixed 2026-09-21)

Production carried **80 live watchlist rows for 73 instruments**. `watchlist`'s primary
key is `(instrument_id, added_on)`, so `applyWatchlistProposals`' `on conflict do
nothing` caught only a same-day re-add; on any later date `llm-advisor` inserted a
second live row for a name `advisor` was already watching. `loadEngineInputs` then
scored those seven twice — double weight in any ranking, and one instrument capable of
reaching the owner as two separate ideas.

Fixed at both ends, because the table is **append-only and the seven rows cannot be
removed**:
- the proposer guards on "already live" (`where not exists … removed_on is null or
  removed_on > $2`) rather than on the primary key. A name watched and since removed is
  a real decision and is still accepted.
- `loadEngineInputs` selects `distinct`, so it scores each instrument once whatever the
  table holds.

## Satellite scoring after the price backfill (2026-09-21)

Backfill complete: 256 trading days on `prices_eod` and `index_prices_eod`
(2025-09-08 → 2026-09-21), ~255 points per instrument, 8 index series, 99,001 equity and
1,968 index rows.

Trend now scores **19.6–28.8**, where every name scored 0 before. Best composite is
**58.65** (`NSE:SIEMENS`), up from 39.8. **MEDIUM is 70, so the satellite recommender
still cannot fire** — do not record item 2 as having unblocked recommendations.

The remaining gap is the **valuation leg, 30 of 100, scoring 0**: 39 of 73 watchlist
instruments have `sector = NULL`, and several existing sectors have a single member, so
their median P/E compares a name to itself. The screener export holds CMP, P/E, Mar Cap,
Div Yld, NP Qtr, Qtr Profit Var, Sales Qtr, Qtr Sales Var, ROCE, D/E — **no industry
column** — so sector cannot be backfilled from held data. Owner input needed: an export
carrying Industry, or a sector mapping, plus coarser buckets.

`fit` also scores 10 of 20 ("satellite bucket has no headroom"), which is a real
portfolio fact rather than a data gap.

**2025-10-02 (Gandhi Jayanti) is missing from the `holidays` table** — the backfill
reported it as "served nothing". Harmless for the backfill, which records an empty day,
but `lastCompletedTradingDay` will treat it as a session.


## Owner decisions, 2026-09-21

- **Bank statements: not wanted.** Surplus trend accumulates from now. `balance_snapshots`
  holds one day (2026-09-20); the capture is wired into `sync` and runs on cron. Do not
  ask for historical statements again.
- **No paid LLM model.** Six free vision models remain in the chain and work. Three more
  free ones exist unused (`nex-n2.5-pro`, `nex-n2.5-mini`, `qwen3.8-27b`); `ling-3.0-flash-vl`
  stays excluded by the earlier owner decision.
- **Still wanted from the owner:** a screener export carrying the **Industry** column.
  That is the only outstanding data ask.

## Satellite fit was two stubs, fixed 2026-09-21

`fit` is 20 of the composite's 100 points. `report.ts` passed
`headroomPaise: 0n` and `sectorWeightPct: {}` as literals, so the headroom half scored 0
for every candidate and the balance half scored a full 10 for every candidate, on every
run — one pinned to the floor, one to the ceiling, neither saying anything about the
name. `satelliteFit(positions)` in `allocation.ts` derives both.

Satellite = agent-recommended **direct stocks** (`kind === 'EQUITY'`), capped at 25% of
equity per IPS §3.4. The employer RSU counts toward equity but never toward the bucket:
it is neither agent-recommended nor sellable at will, and counting it would consume the
whole bucket on a position the advisor did not choose. A sectorless position is excluded
from the weights rather than pooled into an "unknown" bucket that would compete for the
sector cap.

Live result: headroom ₹75,032; best candidate 58.65 → **68.65, band NONE → WATCH**.
MEDIUM is 70, so **the satellite recommender still does not fire.**

### What it would take to reach 70 (measured, `GSEC_YIELD_PCT=7.0`)

| scenario | best | names ≥70 |
|---|---|---|
| before today | 39.8 | 0 |
| prices backfilled | 58.65 | 0 |
| + real fit | 68.65 | 0 |
| + sector leg at its theoretical max | — | 16 |

Valuation has **two** halves of 15. `vsGsec` needs only P/E and already works — 20 of
41 quality-passed names score above 0, max 19.39. A name scoring 0 there is usually
expensive against a 7% risk-free rate, which is a verdict and not a gap. Only the
`vsSector` half needs sector data. Sector weights currently see only `Technology`
(19.7%), so real sector data will LOWER some scores as well as raise others.

## MF metadata from INDmoney, 2026-09-21

`mf_metadata` (migration 0022, append-only, dated). `get_mf_funds_details` gives
`expense_ratio` (percent) and `aum` (**rupees crore** — verified against known fund
sizes, not inferred). Captured in `sync`; a failure there does not fail the portfolio
sync.

**Only expense changes the MF ranking.** `rankMfs` ramps AUM 100 → 2,000 crore and every
held fund is 17,254–148,429 crore, so all six score the full 15. Expense spreads 25bps
(ICICI index) to 102bps (ICICI large cap) and does separate them.

**Tenure and style drift stay NULL, deliberately.** MF scoring applies **no band** —
`bandOf` is satellite-only, `rankMfs` returns only `composite` and `rank`. A component
null for every fund scores 0 for every fund and cannot change the ordering. Proxying
tenure from the earliest AMFI NAV would date some funds and not others, which would
distort it. **Do not add a partial proxy for either.** Max achievable MF composite is
therefore 75, not 100 — label it wherever it is displayed.

`loadMfMetadata` keys results under both the instrument id and its `canonical_id`.

## /import: model replies are fenced unpredictably

`parseModelJson` takes the first fenced block wherever it sits, falling back to the
trimmed content. The old strip anchored on `^` + fence, so a reply with a leading space
produced `Unexpected token '`', " ```json { "... is not valid JSON` and the extraction
failed outright. Six free models, six habits — some lead with whitespace, some add prose
around the block, some omit the language tag.


## MF ranking is live (2026-09-21)

`rankHeldFunds` (`src/domain/mf-ranking.ts`) is the only production caller of `rankMfs`.
`/funds` shows it. Verified end to end against the live book after the identifier fix
and NAV re-backfill:

| # | fund | score /75 | consistency | cost | size | months |
|---|---|---|---|---|---|---|
| 1 | HDFC Mid Cap | 66.83 | 37.89 | 13.94 | 15 | 31 |
| 2 | Bandhan Small Cap | 64.44 | 33.68 | 15.76 | 15 | 31 |
| 3 | Parag Parikh Flexi Cap | 61.25 | 31.58 | 14.67 | 15 | 31 |
| 4 | ICICI Nifty 50 Index | 56.05 | 21.05 | 20 | 15 | 31 |
| 5 | ICICI Large Cap | 55.14 | 29.47 | 10.67 | 15 | 31 |
| 6 | Motilal Oswal Midcap | 47.81 | 21.05 | 11.76 | 15 | 31 |

All six now carry 31 month-end NAVs, so no uneven-history caveat fires. **Size scores 15
for every fund**, exactly as predicted — the AUM ramp tops out at 2,000 crore and the
smallest holding is 17,254 crore. Cost and consistency are the only separators.

**The one same-category pair is HDFC Mid Cap (1st) against Motilal Oswal Midcap (6th)**
— the only place a switch question can currently be asked at all, and the reason the
candidate-universe decision matters.

`mf_switch` is deliberately not emitted. See the owner ask in PENDING.md.


## Owner decisions and confirmations, 2026-09-21 (second batch)

- **Exits ARE promotable on demand.** Built: a Recommend button on `/cleanup`, a
  `POST /api/exits/promote` route and `promoteExitCandidate`. Never automatic — see the
  module note.
- **MF switch universe: INDmoney peers** (`get_mf_by_category`). Peer resolution is
  built and proven live; emitting the recommendation is the remaining step.
- **`MIN_EVALS_FOR_CALIBRATION = 20` — CONFIRMED by the owner.** No longer a stake in
  the ground; strike it from the owner-input list.
- **`GSEC_YIELD_PCT = 7.0` — CONFIRMED by the owner.**
- **₹82,124 vs PRD ₹76,000:** owner believes the PRD figure is after existing SIPs, and
  wants it settled from the surplus trend once that has months behind it. Not an open
  question for now; revisit when the trend exists.
- **Bank statements still not wanted.** Trend accumulates from now.

## Sector comes from NSE, free (2026-09-21)

The screener's Industry column needs a paid subscription. **Checked and ruled out:**
Kite's instrument master has no sector field at all (id, tradingsymbol, isin, name,
series, segment, prices), and INDmoney returns `market_cap: "LARGE CAP"` — a size
bucket — while `networth_snapshot`'s own documentation states the portfolio backend has
no sector analytics.

NSE publishes it free at
`nsearchives.nseindia.com/content/indices/ind_niftytotalmarket_list.csv`:
`Company Name,Industry,Symbol,Series,ISIN Code`, 755 stocks, 22 industries. Columns are
read from the END of the row because a company name can contain a comma.
`src/sources/nse-industry.ts`, refreshed on every `sync`.

Coverage: 67 of 73 watchlist instruments; the six misses are the mutual funds. An
instrument NSE does not list keeps the sector it had.

**The satellite recommender now fires.** With real cohorts, `NSE:BAJAJ-AUTO` scores
73.73 and `NSE:HAL` 71.82 against the MEDIUM threshold of 70 — the best score before
today's work was 39.8. Twelve sector medians are computable.

## MF peer resolution (2026-09-21)

`src/sources/mf-peers.ts`. INDmoney's `get_mf_by_category` gives name, expense ratio,
AUM (as the string `"108325 Cr"`, unlike `get_mf_funds_details` which gives a number),
NAV, nav_date and `purchase_allowed` — but **its fund id is not an AMFI scheme code and
it carries no ISIN**, so a peer cannot be joined to NAV history by identifier.

`resolvePeerToAmfi` uses the NAV as a **fingerprint**: a peer resolves only when an AMFI
row both contains its name and carries the same NAV to the paisa. HDFC Mid Cap has four
AMFI rows on one day at 231.413, 207.974, 81.906 and 52.178, so name alone picks a plan
at random — which is exactly how the four seeded funds ended up on their IDCW variants.

**The match is only valid on a shared session.** AMFI's daily file rolls forward while
INDmoney still reports the previous close; the first live run resolved zero peers for
that reason. Resolve against `downloadNavHistory(navDate, navDate)`, not the daily file.

Verified live: all four mid-cap peers resolved, HDFC Mid Cap to scheme 118989 /
INF179K01XQ0 — independently matching the value derived by hand for the identifier fix.

**Remaining for `mf_switch`:** create `instruments` rows for resolved peers, backfill
their NAVs (the existing monthly AMFI download already contains them), score held and
peer together per category, and emit the recommendation.


## mf_switch is live against the whole AMFI market (2026-09-22)

Owner decision: use the full universe, not a peer list. AMFI publishes all 14,138
schemes daily and files each under a SEBI category heading, so the whole Indian market
is classifiable for free. The advisor does not browse and the LLM never originates a
rank (PRD §6.7) — the engine scores real NAVs instead.

Pipeline: `pnpm mf:universe` builds it. 150 candidates across the four equity
categories the owner holds, month-end NAVs only (consistency reads 12-MONTH windows, so
daily rows for candidates would be ~90,000 inserts nothing reads). `enrichUniverse`
then pages `get_mf_by_category` and prices each candidate. 124 of 153 matched.

**Index funds are excluded.** AMFI's category says a fund IS an index fund, not WHICH
index it tracks, so a Nifty 50 tracker and a smallcap tracker would be ranked against
each other. Needs same-index matching on the scheme name first.

### First real verdicts, 2026-09-22

| fund | score | rank | verdict |
|---|---|---|---|
| Motilal Oswal Midcap | 46.76 | 23/28 | **SWITCH** to Invesco India Mid Cap (72.21) |
| Bandhan Small Cap | 63.26 | 3/28 | hold, best alt +2.30 |
| HDFC Mid Cap | 66.72 | 5/28 | hold, best alt +5.49 |
| ICICI Large Cap | 54.56 | 8/30 | hold, best alt +8.68 |
| Parag Parikh Flexi Cap | 60.78 | 14/39 | hold, best alt +9.82 |

The Motilal case decomposes as consistency 20.0 vs 40.0 and expense 11.76 (93bps) vs
17.21 (48bps); AUM ties at 15. **Corroborated independently**: INDmoney's own ranking
puts Invesco 2/25 rated 5 and Motilal 13/25 tagged "Lagging" — the engine reached the
same conclusion from AMFI NAVs without reading that rank.

**PPFC is 0.18 points from the bar** (+9.82 against a 10-point margin). Watch it; do not
move the margin to make it fire.

### Two traps this uncovered, both fixed

1. **A one-month history difference emptied every cohort.** Holdings carry a daily NAV
   series and candidates a month-end one, so 31 against 30 failed a `>=` test and all
   150 candidates were dropped. Candidates now need 90% of the holding's history and
   every series is trimmed to one common span — 31 rolling windows against 30 is not a
   comparison.
2. **Only holdings were priced, so the holding won by construction** by 20-28 points for
   having metadata. Both sides are priced now; verify symmetry before trusting any
   future verdict.

**`new Date('18 Sep 2026')` parses as LOCAL midnight**, so `toISOString()` returns the
previous day in IST. The NAV fingerprint then ran against the wrong session and matched
2 of 153. `isoFromIndmoneyDate` reads the components directly.

### Known gap in the MF model

`consistencyRatio` counts the SHARE of rolling windows that gained, with **no
return-magnitude term anywhere in the 100 points** (consistency 40 / expense 20 /
tenure 15 / aum 15 / style 10). A fund up 0.1% a month scores exactly as one up 2%. That
may be deliberate for a long-horizon quality metric, but it means the score cannot
separate a steady laggard from a steady compounder. Owner decision outstanding.


## `returns` added to MF scoring (owner request, 2026-09-22)

Nothing in the hundred points rewarded the SIZE of a return. `consistency` counts the
share of rolling windows that gained, so a fund up 0.1% a month scored exactly as one
up 2%. The model could not separate a steady laggard from a steady compounder.

`MF_WEIGHTS` is now consistency 40 / **returns 25** / expense 20 / aum 15 /
tenure 0 / style 0. **The 25 points came from `tenure` and `style`, not from
`consistency`.** Neither has an ingestion source, so both already scored 0 for every
fund; taking their weight diluted nothing that works. They are kept NAMED at zero so
the intent survives — restoring one means taking points back from `returns`.

`MAX_ACHIEVABLE_COMPOSITE` is therefore **100**, not 75.

**The metric is CAGR over the scored span, relative to the COHORT MEDIAN**, ramped over
±6 percentage points. Measured, not chosen: across the 122 candidates with enough
history the CAGR spread was min −7.3, p10 3.3, median 7.5, p90 13.1, max 20.4 percent,
putting p10 4.2 below the median and p90 5.6 above. Relative rather than absolute
because a small-cap median and a large-cap median are different numbers in the same
year, and an absolute bar would rank whole categories against each other by accident.

`cagrPct` is **NULL below a year**, never 0 — a six-month-old fund has no annual return,
and calling that zero would rank it beside one that genuinely went nowhere.

### `SWITCH_MARGIN` is now a SHARE of the scale

It was 10 points against a 75-point maximum. Adding `returns` moved the maximum to 100,
and leaving the margin at 10 would have quietly become a looser bar — drift that shows
up later as "the advisor started recommending more switches" with no decision behind it.
`SWITCH_MARGIN_SHARE = 10/75`, giving **13.33 points of 100**. Re-run the numbers if the
scale ever moves again; do not pin the margin to a point value.

### Verdicts after the change, 2026-09-22

| fund | score | rank | edge | verdict |
|---|---|---|---|---|
| Bandhan Small Cap | 84.55 | 3/28 | +3.63 | hold |
| HDFC Mid Cap | 79.42 | 8/28 | +17.79 | **switch** → Invesco India Mid Cap 97.21 |
| Parag Parikh Flexi Cap | 72.20 | 16/39 | +14.94 | **switch** → Helios Flexi Cap 87.14 |
| ICICI Large Cap | 65.85 | 9/30 | +17.58 | **switch** → Invesco India Large Cap 83.43 |
| Motilal Oswal Midcap | 58.89 | 22/28 | +38.32 | **switch** → Invesco India Mid Cap 97.21 |
| ICICI Nifty 50 Index | 68.55 | — | — | index funds not switch-checked |

**Four switches is a lot and the owner should be told so plainly.** FR-12 caps
recommendations at four a month, so promoting all of them would spend the entire budget
in one go, and the standing instruction is that the default answer is hold. The margin
was NOT raised to reduce the count — it was made scale-relative for its own reasons, and
the count is unchanged by that. The engine surfaces; promotion stays on demand.

`Invesco India Mid Cap` scores 97.21 = consistency 40 + returns 25 + expense 17.21
(48bps) + aum 15. It wins its category on every component that has a source, which is
why it is named for two different holdings.


## Phase 2 audit, 2026-09-24 — the ledger overstated Tasks 2, 4 and 5

The progress ledger marks Phase 2 Tasks 1-6 done. Checked against the code, much of it
was built but never wired — the same pattern as the rails bug:

- **No web authentication** although the app was deployed. FIXED (passkeys).
- **`createOrder` had zero production callers**, so recommendations never became
  approval requests and the DoD's "5 owner approvals" could not start. FIXED.
- **Breaker can never trip:** `recordFalsification` has no caller. OPEN.
- **`/freeze`, `/unfreeze`, `/reset_breaker` do not exist;** `setFreeze` has no caller;
  freeze does not cancel pending orders. OPEN.
- **Drawdown rails can never fire:** nothing writes `portfolio_drawdown`. OPEN.
- **48h rail cooling can never engage:** nothing writes `last_rail_change`. OPEN.

Do not trust a Phase 2 ledger line without checking for a production caller.

## Owner decisions, 2026-09-24

- **Web auth: passkeys.** Built.
- **Backup: not wanted** ("everything is in .env"). Recorded with the caveat raised once:
  `.env` holds credentials, the backup is of DATA (audit log, approvals, lots, vests).
  Owner's call. `backup.yml` still fails weekly on missing secrets; ask before disabling.
- **Market orders only.** No limit-order expiry decision needed.
- **Credit ratings (IPS 3.8): a data feed**, not a manual review. Not yet built.

## Web authentication (passkeys), 2026-09-24

`web/middleware.ts` gates EVERY page and API route except `/login`, `/api/auth/*` and
static assets. Routes do not re-check; a new route is protected the moment it exists.
`tests/web/auth.test.ts` walks the real route tree and fails if anything else is public.

- Passkeys via `@simplewebauthn/server` + `/browser` v14 (web dependencies only).
- Session: stateless HMAC-signed expiry, cookie `sentinel_session`, HttpOnly,
  SameSite=Strict, 7 days. Rotating `SESSION_SECRET` revokes every session.
- **Fails CLOSED**: no `SESSION_SECRET` (or one under 32 chars) means nothing is served.
- **Registration is gated**: an existing session, or `OWNER_SETUP_TOKEN` (constant-time
  compare, 16+ chars). A login challenge cannot be replayed into registration.
- Cross-origin mutations refused on the `Origin` header as well as by SameSite.
- `WEBAUTHN_ORIGIN` optionally pins the relying party; otherwise the request origin. A
  passkey is bound to its hostname, so a Vercel preview URL will not accept a passkey
  registered on the production host.
- Table `web_passkeys` (migration 0025) is NOT append-only, because the signature counter
  must update on every login. Logins go to `audit_log` (`entity='web_auth'`).
- **Env the deployment needs:** `SESSION_SECRET`, `OWNER_SETUP_TOKEN`. Both are in the
  local `.env`; they must be set in Vercel BEFORE the auth commit deploys, or the app
  serves nothing (by design).

## Approval requests are drafted (FR-20), 2026-09-24

`src/domain/order-drafting.ts`: `draftPendingOrders(db, now)` turns every actionable,
unsuppressed recommendation from the last `DRAFT_WINDOW_DAYS` (7) that has no order into
a PENDING_APPROVAL advisory order via `createOrder`, so every rail, freeze, breaker and
freshness check applies first. A refusal is an `audit_log` row
(`entity='order_draft'`, `DRAFT_REFUSED`), never an invalid draft row (FR-30).

- Runs in the daily `schedule` job, which also announces new requests on Telegram.
  `schedule.yml` runs `pnpm cleanup` FIRST so cleanup's recommendations are drafted the
  same day.
- Promoting an exit on `/cleanup` drafts immediately.
- HOLD is not drafted. A leg with no instrument is reported, not drafted.
- One approval per (kind, action, instrument): the weekly report once ran twice on
  2026-09-20 and production holds duplicate recommendations.

**Rebalance recommendations name no instrument** ("BUY equity" at asset-class level), so
they can never become orders. Production recs #2 and #4 are exactly this. OPEN.

**Market-order expiry was wrong**: `15:30 UTC` (21:00 IST) and blind to the trading
calendar, so a weekend draft expired before any session. Now the close (15:30 IST) of
the next NSE session that has not ended, via `isTradingDay`.

First real run (read-only preview): #1 Sammaan maturity routing REDEEM will draft;
#3 is a duplicate of #1; #2 and #4 are rebalance BUYs with no instrument, skipped.

`tests/domain/maturities.test.ts` read the real clock and went red on 2026-09-24 on its
own. Pinned to 2026-09-05. Watch for other tests that read `new Date()`.


## Sammaan 2026 redeemed, 2026-09-24

Owner reported the credit on 2026-09-24, two days before the 26-Sep maturity date on
record (26 Sep 2026 is a Saturday). INDmoney still listed the bond. Recorded as an
owner-confirmed event: `recordRedemption` in `src/domain/bond-redemptions.ts` writes
`audit_log` `entity='bond_redemption'`, keyed on canonical `ISIN:INE148I07GL3`.
Positions, `listRedemptionsUntil` and `draftPendingOrders` skip a redeemed bond.

- **Amount credited: ₹3,24,300** (owner, 2026-09-24; recorded as an `AMOUNT_STATED`
  event, since the log is append-only). The model expected ₹3,27,000 = face ₹3,00,000 +
  final 9% coupon ₹27,000. The ₹2,700 gap is exactly 10% TDS on the coupon — a tax
  credit, claimable against the owner's liability. **Not yet verified against Form
  26AS**; that is the owner true-up item, and the reconciliation matters for Phase 3's
  tax engine.
- **IPS §3.9 pre-approved routing: proceeds to B3 (emergency fund).** B3 target ₹6L,
  was unfunded. The owner moving it is recorded as a `bucket_flows` row once done.
- Consequence: tomorrow's first drafting run will find nothing to draft — #1/#3 are
  redeemed, #2/#4 name no instrument. The Phase 2 clock needs a genuinely actionable
  recommendation to start.


## Safety controls wired, 2026-09-24 (Phase 2 items 3-7)

All four were stored state that `/cleanup` rendered and `checkRails` read, with no
production writer. `src/domain/controls.ts` now holds them, transport-free, called by
BOTH the web app (`POST /api/controls`, panel on `/cleanup`) and the Telegram bot.

**The Telegram bot does not run in production.** `pnpm telegram:bot` is local long
polling; no workflow starts it. The web app is the always-on surface, so every control
exists there. Approval announcements now point at the web app first.

- **Freeze (FR-32):** `freeze(db, reason)` sets the state AND cancels every open order
  (DRAFT, PENDING_APPROVAL, MODIFIED, DEFERRED, APPROVED, ACKNOWLEDGED, AWAITING_SESSION,
  AWAITING_MANUAL_EXECUTION) in one transaction with its audit. `unfreeze` needs the
  typed phrase `UNFREEZE` and does not revive cancelled requests.
- **Breaker (FR-33):** `evaluateBreaker` DERIVES the streak rather than incrementing a
  counter, so replay cannot fabricate one. Counted: owner-approved recommendations
  (order reached APPROVED/ACKNOWLEDGED by actor `owner`) with a falsification condition.
  HIT = condition fired, recorded once and never un-recorded. NOT_HIT = 12 months passed
  without it. UNKNOWN neither extends nor breaks a run. Ordered by approval time; the
  streak is the run of HITs at the end. Only approvals after the last reset count.
  Runs in the daily schedule job BEFORE drafting, so a trip stops that day's drafts.
  Reset needs `RESET BREAKER`; the post-mortem is written from the record.
  `recordFalsification` (the old counter) remains only because tests use it.
- **Drawdown (FR-34/35):** `src/domain/drawdown.ts`, recorded by `sync` daily.
  FLOW-NEUTRAL unit index: each day's return uses YESTERDAY's quantities, so deposits,
  SIPs and redemptions are not gains; CASH and EPF (quantity 0 in INDmoney) are held at
  zero return. **Excludes the ServiceNow RSU** (no daily history) — ~23% of the book, so
  a fall in NOW is UNDER-reported. Evidence older than 7 days counts as no evidence.
  Production on 2026-09-24: 31 days, 1.72% below the 2026-08-26 peak.
- **Rail cooling (FR-34):** `proposeRailChange` writes `settings_rails.pending_value` /
  `pending_since` (columns that existed since Phase 0 and were never used);
  `applyDueRailChanges` activates after 48h in the schedule job. A loosening is refused
  above 15% drawdown AND when there is no recent drawdown evidence, at proposal and again
  at activation. Every current rail is looser when HIGHER; an unknown rail is refused.
  `COOLING_NOT_ELAPSED` and `DRAWDOWN_LOOSENING_BLOCKED` were REMOVED from the order
  gate: they refused every order for 48h after any rail edit. The edit waits, not the
  portfolio. `last_rail_change` is now dead.
- **20% protocol (FR-35):** `DRAWDOWN_JUSTIFICATION_REQUIRED` now applies to SELL and
  TRIM only. It applied to every order, which would have refused BUYs at exactly the
  point the owner's own policy calls a buying opportunity.
- **Backup (item 7):** owner said not needed. `backup.yml`'s weekly cron is commented
  out; `workflow_dispatch` kept so re-enabling is restoring one line.


## Advisor cadence: buy/sell proposals ONCE A MONTH (owner, 2026-09-24)

Owner: "the advisor will not tell me every day something to buy or sell right? that
will be bad. weekly once is fine but monthly once is better."

`src/domain/cadence.ts`: rebalance and satellite proposals (weekly report) and cleanup
items (daily schedule) are generated only in the FIRST RUN OF THE MONTH THAT SUCCEEDS,
recorded in `audit_log` (`entity='monthly_review'`, `recommendations:YYYY-MM` /
`cleanup:YYYY-MM`). Not "the first Sunday": GitHub drops scheduled runs, and a pinned
date would silently skip a month. Dated events do NOT wait: bond maturities, and exits
the owner promotes on /cleanup. FR-12's four-a-month cap still applies on top.

**Rebalance top-ups now name an instrument** (`addTarget` in alloc-engine.ts): the
largest existing holding in the class; an EQUITY top-up goes to the core index (IPS §3.4)
never a satellite stock; EPF, bonds, cash and the RSU are never topped up; fallback is
the plain index ETF (NIFTYBEES / GOLDBEES / LIQUIDBEES).

**A top-up is ONE MONTHLY TRANCHE**, capped at min(tactical budget, single-order rail) =
₹50,000 today. The gold gap was ₹2.17L, over both rails, so a full-gap BUY could only
ever be refused. The thesis states the whole gap and that the rest follows later.

## ServiceNow daily closes (2026-09-24)

`src/sources/now-history.ts` stores `US:NOW` closes in `prices_eod` (source `yahoo`,
migration 0026 widened the CHECK), converted at that day's Frankfurter USD/INR, latest
earlier rate carried across an ECB holiday. 252 closes backfilled. `sync` fetches a
month each run. **The bhavcopy staleness check now counts only `nse-bhavcopy` rows** —
otherwise a fresh NOW close would mask a dead NSE feed.

Drawdown now includes the RSU as a constant-units leg priced from its own close. With it:
**2.46%** below the 2026-08-31 peak (1.72% without), worst in window 3.51%.

## Credit-rating feed (IPS §3.8), 2026-09-25

Source: **BSE Reg 30 "Credit Rating" announcements** (SEBI LODR obliges disclosure within
24h). `src/sources/credit-ratings.ts`, table `credit_rating_filings` (migration 0027,
append-only), fetched by `sync` two months back each run. Shown on /cleanup with a link
to each filing's PDF.

Checked and ruled out: INDmoney's bond payload has no rating; NSDL India Bond Info has no
public rating endpoint and its portal was down (503); CRISIL/ICRA/CARE/Acuité sites are
JavaScript-rendered with nothing machine-readable.

- **It detects THAT a rating action happened, not which way.** The direction is in the
  PDF. Deterministic parsing failed (`unpdf` breaks on these files under Node 22).
  Next step if wanted: classify via the LLM extraction chain as an owner-confirmed
  proposal, like statements.
- BSE returned NOTHING for a ~20-month range but data month by month, so fetches are
  monthly windows.
- `ISSUER_BSE_SCRIP` maps ISIN issuer prefix to BSE scrip, each verified live:
  INE148I → 535789 Sammaan Capital, INE532F → 532922 Edelweiss. An unmapped held issuer
  is reported loudly, never skipped.
- Production: 7 filings in 12 months (Sammaan 6, Edelweiss 1). The latest: Sammaan
  2026-08-26, Edelweiss 2026-08-27 — **not yet read.** Sammaan also filed a Reg 57(1)
  principal-payment certificate on 2026-09-25, independent confirmation of the redemption.

## Rating filings read + B3 bank decision (owner, 2026-09-25)

- **Sammaan 2026-08-26:** Brickwork UPGRADED long-term rating to BWR AAA/Stable (first
  AAA); CRISIL, ICRA, S&P and CARE had already upgraded after IHC's 2026-03-31 investment.
  No bearing now — the Sammaan bond is redeemed.
- **Edelweiss 2026-08-27:** Brickwork ASSIGNED BWR A+/Positive to a *proposed* ₹1,000 cr
  NCD programme. A new-issue rating, not an action on the held Edelweiss 2033 bond; its
  own rating is not in this filing. Positive outlook, no action.
- **B3 lives in ONE IDFC First savings account** (not yet opened). Owner declined the
  AU SFB + split plan in PRD §3 table. Consequence: at the full ₹6L target, ₹1L sits above
  DICGC's ₹5L per-bank cover. Mandate text updated in code and in production `buckets`.

## INCIDENT 2026-09-25: the test suite ran against PRODUCTION

A shell that had sourced `.env` then ran `npx vitest run`. Every `openDb()` with no
argument read DATABASE_URL and hit Supabase between 13:36 and 13:39 UTC, writing test
fixtures into production (this is also what the "300 failures" were). Seen so far:
- recommendations 5–45 are fixtures; `{}` legs crash /recommendations.
- settings_rails: paper_mode set to false; breaker_state tripped (5 fake falsifications);
  max_order_paise and cash_ceiling_pct rewritten.
- Fake rows in bucket_flows (B3 "funded" ₹6L), snapshots, holdings, order_intents
  (BUY NSE:A), holidays (2026-09-18), watchlist, and audit_log (~339 rows, including
  REVIEWED, CONFIRMED and AMOUNT_STATED).
- Stray tables `t` and `multi_a`, plus a schema_migrations row `0001_multi.sql`.
The 18:15 UTC digest and the evening sync ran on this data.
**Guard:** `tests/setup.ts` deletes DATABASE_URL before every test file. CI never set it.
**Cleaned 2026-09-26 (owner-approved)** in one transaction with triggers disabled only
inside it, by xid range 152000..217500 (13:35:54-13:40:25 UTC). Audit row
`incident/TEST_POLLUTION_CLEANED` holds the counts. Verified: 0 disabled triggers, recs
1-4 only, 95 lots / 28 open, 21 Fidelity tranches = 400 units, paper_mode true, breaker
off, cash 10%, max order ₹50k, M1 not completed (owner confirmed).
- Real lots are exactly those with a pre-incident audit row (ingest / supersededLots /
  CLEANUP_CLOSED); the 7 fixture lots had none. Old ingest payloads are jsonb STRINGS.
- `breaker_state` is stored as a jsonb string; `getBreakerState` parses either form.
- **Never pass `JSON.stringify(x)` to a `::jsonb` param** — postgres-js stores it on Supabase as a
  jsonb STRING (PGlite parses it, so tests miss it); pass the object. Legacy string rows stay: all 146
  `MFU:*` `instruments.metadata` and 8 watchlist rows (found 2026-10-29 — `/log` Move-a-SIP showed no
  funds). Read through `instrumentMeta(alias)` / `auditPayload(alias)` (`owner-sales.ts`); merge as
  `coalesce(instrumentMeta('instruments'), '{}') || excluded.metadata` — `string || object` is an array.
  A test reproduces prod with `to_jsonb(x::text)`.
- Remaining owner step: `pnpm indmoney:login` (the test run overwrote the token).
- The price history the tests overwrote (RPOWER, NIFTYBEES, NIFTY 500) is re-downloaded
  by a one-off refill, because backfill-prices skips any day that already has some rows.

## RSU phantom tranches: sync no longer projects statement grants (2026-09-26, f90a4df)

`persistVests` refused to overwrite a statement row, but `sync.ts` still projected EVERY
grant over uniform quarters. On dates the statement does not list (2026-11-15 for the
semi-annual 21RUIN4A1/4A3 and the annual 25RUST), model rows were ADDED beside the real
tranches: 15 phantom rows, 111.56 units, 24.7 of them on 15 Nov. That was the "~Rs 4L
vesting 15 Nov" reappearing after every sync. sync now projects only grants with no
`fidelity-awards-details` row (test in tests/jobs/sync.test.ts).

## FR-12 cap excludes maturity routings; duplicate proposals refused (owner, 2026-09-26)

- **Maturity routings neither count toward the 4-per-month cap nor are refused by it.**
  A maturity is a dated event whose routing IPS §3.9 pre-approves, not a new idea;
  counting it let the Sammaan routings fill September. This amends FR-12 as written.
- `persistRecommendation` returns the existing row (`duplicate: true`) for the same kind,
  action, instrument and intent in the same month; the report does not re-benchmark it.
  The 2026-09-20 report ran twice: #3/#4 were exact copies of #1/#2.
- #2 (gold BUY with no instrument) retired by the owner — suppressed with a reason, not
  deleted.

## Phase 2.5 owner inputs (2026-09-27) — Phase 2.5 was NOT started before this date

- **Satellite BUY size:** one tactical tranche = min(tactical_monthly_paise, max_order_paise),
  ₹50k today. ~~Satellite stays inside IPS §3.4's 25% of equity flows.~~ Superseded 2026-10-23:
  §3.4 amended to core ≥ 70% (see Owner decisions → Funds first).
- **News sources:** free only: NSE/BSE corporate announcements + business RSS (ET Markets,
  Livemint, Moneycontrol). No paid feed.
- **News role (owner accepted the suggestion):** long-term investor, so ONLY material corporate
  events count (results/guidance, rating actions, governance red flags — auditor exit,
  promoter pledge, SEBI order, fraud/default — M&A, management change, buyback/dividend).
  Headlines and price-move stories are ignored. News may DEFER a BUY (WAIT) or FLAG a thesis
  for review; it never initiates a BUY and never sells on a headline alone.
- **News coverage SLA: 7 days** before a monthly decision (not 48h). Fetch still runs daily
  so a governance red flag surfaces promptly.
- **Watchlist revision:** first weekday on/after the 20th of Feb/May/Aug/Nov — after the
  45-day results-filing deadline, so fundamentals include the latest quarter. Not Sunday.
- **Model:** keep TEXT_MODEL (free finance model); owner may switch to Opus later.
- **Deferred rebalance fixes (after 2.5, only if still needed):** 2pp sell tolerance; count
  the monthly surplus as a funding route (report passes `routes: []` today); sales must name
  where proceeds go; TRIM alternates must not be "BUY NIFTYBEES" (indexRouteLeg misapplied);
  sell selection by quality before tax; MF legs say "redeem at NAV", not "market order".

## Rebalance fixes shipped (2026-10-01)

- `SELL_TOLERANCE = 0.02`: an OVER breach under 2 points never sells; DIRECT_FLOW to the
  class that needs it (`destinationFor`: under-floor first, else furthest below band middle).
- Report now passes the monthly surplus as `fresh-surplus` routes (capacity = one tactical
  tranche). The engine pools fresh-surplus (max, not sum) and adds SIPs.
- Beyond tolerance, sell only if `driftPaise > capacity × FLOW_HORIZON_MONTHS (12)`.
- TRIM carries `proceedsTo`; `sellCandidates(…, quality)` = weakest signal score first,
  unscored after scored, tax as tie-break.
- `buildRecommendation`: a non-BUY primary's default A1 is "new money, no sale" (REDIRECT),
  never the NIFTYBEES index route. This also made NIFTYBEES itself exitable (the old
  exit-promotion test pinned the refusal; it was updated).

## Ponytail audit cuts (2026-10-01)

Removed: the local preview (src/ui, `pnpm ui`), the public GitHub Pages dashboard
(notify/dashboard.ts + Pages steps — they published the whole docs/ folder, plans included),
the backup jobs and workflow (owner declined backup 2026-09-24; git history keeps them),
src/domain/surplus.ts (no production caller), dead helpers (getOrderByStableTag,
withRefreshers, unvestedValue, bucketSummary, RAIL_CONSTRAINTS, SMALLCASE_CONSTITUENTS,
INDEX_CATEGORIES_EXCLUDED), the dotenv dependency, and `export` from 153 symbols used only
in their own file. The Vercel app (passkey) is the only dashboard. Kept on purpose:
loadBalanceDays, interestPaid (tests observe real behaviour through them),
scanForExecutionPaths, telegram-bot.ts.

## Owner decisions 2026-10-13/14 — SIPs, goals, funds-first

Full context: `docs/superpowers/specs/2026-10-14-sips-goals-advisor-design.md` §0.

- **SIPs (live INDmoney, 2026-10-14):** ICICI Nifty 50 Index ₹14,001, Parag Parikh ₹11,001,
  Bandhan Small Cap ₹2,251, all **10%/yr step-up** (restarted 12-11-2026, so next step-up
  Nov 2027), plus **Invesco India Midcap ₹3,001** from Nov 2026 (not in the feed until
  mandated). HDFC Mid Cap SIP stopped after the Oct instalment. ICICI Large Cap and Motilal
  Midcap SIPs stopped earlier; their units are still held, which is why `/funds` offers a
  switch for them. **October real:** SIPs ₹30,254 (HDFC ₹3,001 debited 12 Oct) → free
  ₹19,746; owner bought Zerodha Gold ETF ₹19,722 outside Sentinel → October fully deployed
  (₹24 left). **November on:** ₹27,253 + Invesco ₹3,001 = ₹30,254 → free ₹19,746. Live sync
  2026-10-14 (snapshot id 1) holds the three active SIPs; the departed HDFC now counts, so
  the system reads ₹19,746 free (it read ₹22,747 before the gaps fix).
- **Envelope gaps — fixed 2026-10-15** (departed SIPs + `owner_purchases`; contract under
  § Free envelope). Owner must log the ₹19,722 gold ETF (2026-10-14) on /log.
- **Purchase form scope (owner, 2026-10-15):** /log purchases are buys from *this month's
  budget only*. Buys funded by maturity/vest/redemption proceeds are NOT logged there; they
  wait for the "lump sum received" log use (keeps FR-12 redeployment separate).
- **Meaningful /log, batched (owner, 2026-10-15):** nine new log uses — A (2,5,6,13) → B
  (3,4,8) → C (9,10); each batch designed for owner approval, then SDD. Next after SIP-gaps
  push. Numbering/scope in PENDING.md.
- **Unknown SIPs hold, never consume the month (owner, 2026-10-15):** an unknown envelope
  holds the whole rebalance and the advisor; retry is the **next weekly report** (weekly.yml,
  Sundays) — not "next daily run" as first told. Known ₹0 still consumes the month.
- **Budget:** ₹50,000/month, raised yearly by the owner; aim ₹1L/month by ~2031.
- **PRD AMENDMENT (decided, NOT yet in code):** the advisor may read goal gaps, but only in a
  separate goal-plan module; the goal-blind normal plan is always shown beside it, owner
  picks. The goal plan may raise amount AND risk (above IPS bands), with mandatory per-month
  risk disclosure. **Until piece 2 ships, the old firewall and CLAUDE.md wording stand** —
  do not loosen the architecture test ahead of the goal-plan module.
- **Funds first:** no individual stocks unless exceptional (spec §3).
- **₹2.5L of the Sammaan ₹3,24,300 is a family trip** (exact after 2026-12-31); not modelled.

## Piece 2 owner inputs (2026-10-21, owner accepted the suggested defaults)
1. Expected nominal returns: equity 12% ±3 (existing), **debt 7% ±2, gold 8% ±2**; inflation 6%.
2. Crash depth for risk disclosure: **equity −50%, debt 0%, gold 0%** (back-solved from IPS §3.1's
   60% equity ≈ −25…−30% portfolio).
3. Goal attribution: all investable assets (EPF, MF, ETF, stocks, bonds, RSU) count toward **B1 FI**;
   B2/B3/B4 count only `bucket_flows` (house ₹0, emergency ₹0 until logged, education ₹0 until 2028).
   Batch A's "earmark" log use will move money between goals.
4. Target dates: **FI 2050** (age 55), **house 2033** (₹65L down payment + costs, today's money),
   **education 2046**, **emergency Dec 2026**.
5. Emergency fund: **₹0 in B3** until the owner logs an IDFC deposit.
- **House funding (owner, 2026-10-21):** house (B2) is funded mainly from RSU vests (+ bonuses, logged
  as they come); the ₹50k monthly budget and its yearly raises go to FI. The goal tracker counts
  **projected future RSU vests (after withholding) toward the house**; house money sits in
  debt/arbitrage (IPS: no equity within 7 years of purchase). Not a firm commitment by the owner.

## Payday cash flow — contract (open list #10/#29, 2026-11-12)

- INDmoney refreshes bank balances only when the owner opens its app (prod: HDFC changed 3 times in 53 days; card
  `total_due` is the billed statement only). No refresh API; AA needs a licensed FIU. So the owner enters a payday on
  /log (salary + HDFC balance right after it); only HDFC counts (owner). Nothing is modelled or compared to the PRD.
- Cycle = consecutive live paydays (A, B]: left HDFC = A.balance + other in − (B.balance − B.salary); spend = left −
  invested − set aside − loan principal; surplus = A.salary + other in − spend. Other in = lump sums with `origin` NULL +
  sales with no pot + bond redemptions. Invested = B's frozen SIP commitment + owner purchases + BUY orders first
  FILLED/VERIFIED in the window. Set aside = owner goal flows of kind `sip`. Loan principal = fall in INDmoney loan balances.
- `paydays.sips_paise` freezes the month's `loadSipCommitment` at entry (feed must be fresh vs now, entry ≤ 10 days after
  the payday); otherwise NULL and the cycle's spend/surplus are unknown. Two paydays < 10 days apart are refused.
- HDFC staleness = days since the amount last changed (`bankBalanceAge`), stale at 7.

## Lump sums — accounting contract (batch B, 2026-10-31)

- A lump sum (`lump_sums`, /log "Money received") is money outside the month: purchases (`owner_purchases.lump_sum_id`)
  and orders from recommendations with `recommendations.lump_sum_id` count against the lump, never `loadMonthSpend`.
  Reversing the lump returns that spend to its month.
- `lump_sums.origin` (0045, 2026-11-12): `owner_sale:<owner_sales.id>` or `bond_redemption:<canonical id>` when the
  owner ticked "Invest this money"; NULL when logged by hand. At most one live lump per origin (checked in `logLumpSum`;
  reversing the lump frees it). Reversing the sale also reverses its lump (`reverseEntry`). A bond redemption cannot be
  reversed (audit_log), so a wrong amount is fixed by reversing the lump and logging again.
- `loadSizingInput.reservedPaise` includes every open lump's remaining, so the monthly plan never spends it.
- `checkRails` checks a lump-sum order against the lump's remaining (`LUMP_SUM_EXCEEDED`), not the month envelope.
- Lump-sum recommendations neither count toward nor are blocked by FR-12's monthly recommendation cap (owner-approved
  2026-10-31); the repeat-buy hold still applies.
- Weekly job re-advises a lump: none / DISMISSED / UNAVAILABLE → now; HOLD/WAIT/NO_ACTION/SIGNED BUY → after 28 days;
  OPEN BUY blocks.
- SIP card cap = `monthly_budget_paise − goal_setaside_monthly_paise` (a rail, not goal status). SIP news/advice is
  monthly (owner): first weekly report of the IST month, `monthly_review` kind `sip`.

## SIP full-budget + logged-SIP accounting (2026-11-03)
- suggestSips accepts 	argetPaise (defaults to typed SIP total); Part A plans toward investable = budget - set-aside. No-receiver types (no top-uppable SIP/held fund/chooser/switch pick) get weight 0 and their share spreads.
- ActiveSip.logged?: boolean; sip_starts table (migration 0043) + reversal entity sip_start. loadSipCommitment drops a move's from-SIP from its first month and adds logged stand-ins (sip_starts + move to) from their first month while the feed doesn't list the fund (alias + ISIN match); feed wins. logSipStart refuses non-MF, active feed SIP, active logged start/move-to, first month before previous IST month.


## SBI is not free cash; IND:* holdings priced via NSE ticker (owner 2026-11-06, committed 2026-11-09)

- `NOT_FREE_CASH` in `src/domain/bucket-balances.ts` (today only `IND:STATE-BANK-OF-INDIA`). The SBI
  balance stays in net worth but is skipped by `idleBankCash` (sizing, earmarks) and the cash ceiling
  (`rails.ts` uses `isFreeCash`). Only-SBI cash reads ₹0 free (known), not unknown.
- `loadSizingInput` fills a missing quote for an INDmoney-keyed holding from its curated
  `statement-tickers.ts` ticker (`NSE:<ticker>` close). No ticker → no quote; never a guess.

## Deferred orders and advisory reminders, fixed 2026-11-11 (open list #3)

- `order_intents` is append-only, so `deferOrder` stores the defer date in its DEFERRED transition's
  payload. `getOrderWithStatus` sets `deferUntil` from that payload when the status is DEFERRED; the
  `order_intents.defer_until` column stays whatever `createOrder` wrote (normally null).
- `deferUntil` is a calendar date: an order is due from that IST day (`istDate(now) >= deferUntil`).
- A fallen score (composite < 40) resurfaces to PENDING_APPROVAL with `withdrawalRecommended: true`;
  the owner then rejects it. Never write a DEFERRED-to-DEFERRED row: `from_status <> to_status`.
- The scheduler used `getPendingApprovals`, which returns PENDING_APPROVAL only, so it never saw
  DEFERRED or AWAITING_MANUAL_EXECUTION orders: resurfacing AND the T+2/T+7 reminders were dead.
  Both now use `getOrdersByStatus` (latest transition by at, then id).
- "Latest transition" always orders by `at desc, id desc`.

## STALE_DATA incidents: what can and cannot clear (2026-11-11, open list #6)

- `raiseIncidents` now resolves every open STALE_DATA incident whose subject is not among the
  assessed rows. It must always be passed the FULL `assessStaleness` result (sync does);
  passing a subset would close the others.
- FX rows with `source = 'seed'` are a bootstrap value, not a feed, and are not assessed.
- `manual-seed` stays assessed on purpose: it gap-fills EPF, US:NOW, the bonds and some MF/ETF
  rows, and only `pnpm seed` refreshes it, so its incident is a true FR-31 signal (US:NOW blocked).

## Concentration caps are owner rails (2026-11-12, open list #4)

- The caps in force are the `settings_rails` rows `single_stock_cap_pct`, `issuer_cap_pct`,
  `mf_scheme_cap_pct`, `sector_cap_pct`, `employer_cap_pct` (percent; may be fractional).
  Read them with `loadCaps(db)` and pass them to `concentration(positions, caps)`.
  `CAPS` / `DEFAULT_CAPS` are only the fallback where no db is at hand; a test pins the
  defaults to the IPS §3.5 text.
- Until 2026-11-12 the seed wrote employer 25 / scheme 10 / sector 20 / issuer 15 while every
  check used hard-coded PRD values, so the rows on /rails were edits that did nothing.
  Migration 0044 corrects those four rows (only where still at the wrong seeded value).
  It must be applied BEFORE code that reads the rows deploys, or a 10% MF-scheme cap fires.

## Minimum order and surplus beside the budget (2026-11-19, open list #28)

- **`min_order_paise` = ₹1,000 (owner).** An owner rail in `settings_rails` (migration 0047; editable on
  /rails with the 48h cooling-off; raising it is the tightening, so it sits in `TIGHTER_WHEN_HIGHER`).
  `sizeCandidates` withholds any BUY whose final amount (after whole-unit rounding) is below it, and the
  tranche stays for the next candidate; `sizeLumpSum` does the same; `allocateLumpSum` drops a part below
  `limits.minOrderPaise`. Reason text is `belowMinimum()` in sizing.ts, matched by `isBelowMinimum()`.
  Sells are not affected. The leftover is not carried to next month: it stays in HDFC and /cashflow
  counts it as surplus.
- `runAdvisor` returns `reason`; a NO_ACTION caused by the minimum reads "Nothing to invest this month:
  ₹X is below the ₹1,000 minimum order. The money stays in the bank." and the weekly report prints
  `NO_ACTION — <reason>.` instead of "Review and sign".
- /advisor "Budget and your real surplus": `surplusVsBudget(cycles, budget, sips)` in web/lib/cashflow.ts,
  the newest 3 cycles' average surplus (null until all 3 known). Facts only; it never proposes a budget.

## INDmoney data age (2026-11-20, open list #29)

- INDmoney's holdings rows carry no refresh time (checked 2026-11-20: EPF, MF). Staleness is inferred:
  a savings balance or the EPF total dated by when its value last changed (`seriesAge`), stale after
  `BANK_STALE_DAYS` 2 / `EPF_STALE_DAYS` 45 (owner). EPF is summed per INDmoney snapshot because INDmoney
  gave the same EPF four different instrument ids (Aug–Nov).
- SIP units: for each MONTHLY SIP in the latest SIP snapshot, the latest instalment at least
  `SIP_UNITS_GRACE_DAYS` (5) old (day of `start_date`, clamped to month end) is checked: units summed
  across accounts in the latest INDmoney snapshot must exceed those in the last snapshot before that IST
  day. An instalment before the SIP's earliest feed `start_date` is skipped (INDmoney's `start_date` is
  the current cycle's date, not the original start).
- Warn only. MF values move daily with NAV and bonds are flat by nature, so neither is checked by value.
