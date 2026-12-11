# YOINK — Dual-Agent Handoff & Execution Tracker (Blueprint v0.3)

> **Single Source of Truth:** Read `FRAMEWORK.md` (Blueprint v0.3, targeting YOINK v0.1) before writing code. Never duplicate spec prose into this file—keep `HANDOFF.md` strictly limited to live state, completed phases, implementation decisions, and the next concrete slice.

---

## 1. Current State

- **Repository:** `yoinked-relay` (public OSS repo; CLI binary: `yoink`)
- **Branch:** `main`
- **Active Milestone:** Milestone 1 — YOINK v0.1 (Phases 0–7)
- **Last Verified State:** Phase 6 committed locally (`b7f6f21`, live browser walkthrough passed); Phase 7 complete and verified locally (`typecheck`, `build`, all 8 test suites `81/81` passing (incl. ledger/snapshot failure-recovery regressions), live NOAA NWS check + `doctor`/`start`/`--replay` smoke check passed, launch `README.md` written); awaiting final manual review & commit before pushing `main` (requires GitHub `workflow` scope for `.github/workflows/ci.yml`) to verify the Node 24/26 CI matrix
- **Last Agent:** Antigravity
- **Next Immediate Action:** Final manual review & commit of Phase 7, then push `main` with `workflow` scope and confirm the GitHub Actions CI matrix (Node `24` & `26.15.0`) is green across `typecheck`, `build`, and all 8 test suites.

---

## 2. Dual-Agent Operating Protocol (Claude Code <-> Antigravity)

1. **Read first, zero duplication:** At session start, read `HANDOFF.md` and the active phase in `FRAMEWORK.md`. Never re-summarize `FRAMEWORK.md` into chat or this file.
2. **One vertical phase per pass:** Complete one phase with passing `npm run typecheck` and `npm test` before moving to the next.
3. **Human hand-test gate:** Do **not** commit or push until `npm run typecheck`, `npm test`, and manual verification pass.
4. **Update before handoff:** Before ending a session or switching tools, update Section 1, Section 3 checkboxes, any new findings in Section 4, and add one row to Section 5.

---

## 3. Milestone 1 Task Board (Blueprint v0.3)

### Phase 0: Repo Bootstrap, Toolchain & CI
- [x] Initialize `package.json` (`"type": "module"`, `"engines": { "node": ">=24.0.0" }`, `bin` for `yoink`, scripts `dev`, `demo`, `build`, `typecheck`, `test`)
- [x] Install deps (`hono`, `@hono/node-server`, `zod`, `yaml`) and devDeps (`typescript`, `@types/node`, `tsx`, `vitest`); committed `package-lock.json` (`080a65f`)
- [x] Configure strict `tsconfig.json` (`nodenext`, `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`) and `tsconfig.build.json`
- [x] Add required `src/types/node-sqlite.d.ts` (augments `node:sqlite` with `Database` and `Statement`)
- [x] Add `.gitignore`, thin `CLAUDE.md` / `GEMINI.md`, and `.github/workflows/ci.yml` (matrix: Node `24` and `26.15.0`)
- [x] Add `test/sqlite-smoke.test.ts` verifying Vitest resolves `node:sqlite` (`sqlite.Database ?? sqlite.DatabaseSync`)

### Phase 1: Config Schema, Env Interpolation & Boot Invariants (`src/config/`)
- [x] Implement `duration.ts` (`parseDurationMs`, safe integer ms bounds)
- [x] Implement `env.ts` (`interpolateEnvVars` fail-fast on missing `${ENV_VAR}`, `redactUrl` masking query values)
- [x] Implement `schema.ts` + `loader.ts` (`target_utilization`, `max_body_bytes`, `type: "json"`, required `yoink.root_type: "array" | "object"`, array-only `min_items`, all §3.4 boot invariants)
- [x] Add initial `examples/noaa-weather.yoink.yaml` (copied from §3.1)
- [x] Add `test/config.test.ts` (including loading literal NOAA YAML, rejecting Markdown URLs, missing `root_type`, and object-root `min_items`)

### Phase 2: SQLite Credit Ledger & Atomic Reservations (`src/ledger/`)
- [x] Implement `db.ts`: Node 24/26 adapter, `{ timeout: 250 }`, `PRAGMA journal_mode = WAL`, `synchronous = FULL`, `foreign_keys = ON`, read-back verification (`wal` + `2`) on file-backed DBs, `PRAGMA user_version = 1` schema versioning/migration guard, §4.2 DDL (including `storage_restricted` & `reuse_blocked`), and compile-time + runtime sync `runImmediateTransaction()`
- [x] Implement `budget-ledger.ts`: atomic `tryReserveCredit()` (checks `budget_backoff`, rolling window `used`, persisted `feed_state.last_attempt_at_ms` -> `pacing_wait`, inserts reservation + updates `last_attempt_at_ms` in same transaction), `finalizeReservation()`, `getBudgetStats()`, per-budget `pruneExpiredReservations()`, and §5.6 payload invalidation + `reuse_blocked` helpers
- [x] Add `test/ledger.test.ts` (weighted cap, WAL/FULL read-back, child-process crash persistence, rollback atomicity between reservation & timestamp, per-budget pruning across 10m + 24h windows, `allowSnapshot: false` NULL payload)

### Phase 3: Bounded Body Reader, Edge Shaper & Contract Firewall (`src/shaper/`)
- [x] Implement `body.ts`: `readBoundedBody()` enforcing `max_body_bytes` via `Content-Length` + streaming chunks
- [x] Implement `projector.ts` and `contract.ts`: strict `resolvePath()`, root existence + explicit `root_type` enforcement (`array` vs `object`, rejecting scalars/mismatches), `type: "string" | "number" | "boolean" | "json"`, `optional`/`nullable`, whole-feed quarantine
- [x] Add `test/shaper.test.ts` (GeoJSON `properties.*` + sibling `geometry` json passthrough, `features: []` passes vs. missing `features` quarantines, array/object root mismatches, `"severity": 42`, `max_body_bytes`)

### Phase 4: Demand Tracker, Shared Override Pacing & Unified Refresh Gate (`src/engine/`)
- [x] Define `SnapshotStore` interface (read, write, remove feed snapshot + temp files) + in-memory test double in `src/storage/snapshots.ts`
- [x] Implement `scheduler.ts`: single planner shared by scheduler/status/doctor (§6.2 `override_projected_credits`, `auto_target_credits`, `projected_hard_cap_headroom`, `no_auto_capacity`), `ACTIVE`/`SLEEPING` 1s sweep, immediate replanning, multi-feed staggering
- [x] Implement `relay.ts`: unified `refreshFeed()` gate (§6.3 single-flight registered before work starts, `redirect: "manual"`, `Cache-Control: no-store` handling & `reuse_blocked` cleanup/recovery per §5.6, `429` & `503` `Retry-After`, flicker-safe stale threshold, state precedence, cold-start wait + `Retry-After` on `503`, boot retention reconciliation, per-budget hourly pruning)
- [x] Add `test/pacing.test.ts` (1+5 weighted shared budget, combined override capacity deduction, sequential cold-read 500 gate, RAM-only restart attempt persistence, manual `302` redirect test, mixed-case `no-store` invalidation + recovery, stale threshold, status demand isolation, 10-way cold coalescing)

### Phase 5: Hono Server & CLI (`src/server/`, `src/cli.ts`)
- [x] Implement `src/server/app.ts` (`/feeds/:feedId` + `X-Yoink-*` headers + `503` reasons/`Retry-After`, `/_yoink/status` using `remaining_credits` + §7.2 budget projections + optional `demo.mock_arrivals`, `/health`)
- [x] Implement `src/cli.ts` (`start --config`, `start --replay`, `start --demo [--port] [--db] [--reset]`, `doctor` with redacted URLs, header keys only, and aggregate override capacity warnings, graceful `SIGINT`/`SIGTERM` drain + close)
- [x] Add `test/server.test.ts` (headers, `404`, `503` reasons + `Retry-After`, `doctor` combined-override warning)

### Phase 6: Bundled 3-Credit Demo, Ownership Guards & Independent Idle Test (`src/demo/`, `src/server/demo-routes.ts`)
- [x] Implement demo DB ownership check & reset (`PRAGMA application_id = 0x594F444D`, `demo_meta` table, read-only pre-check, refuse live/unmarked/symlink paths, PID-checked single-owner demo lock, live mode refuses marked demo DB)
- [x] Implement `mock-upstream.ts` with independent handler-entry `mock_arrivals` counter in `demo_meta` (arrivals 1/2/3 -> v1 / `"severity": 42` / v2) + separate always-healthy fixture for §8.4
- [x] Implement `demo-config.ts` (`max_credits: 3`, `window: "10m"`, `pacing_override: "10s"`, `idle_pause_after: "15s"`, `quarantine_backoff: "10m"`, `root_type: "array"`, `allow_snapshot: true`)
- [x] Implement `/demo/feed` and `/demo/status` static HTML views (labels Demo Pacing Override, displays `remaining_credits` and `demo.mock_arrivals`)
- [x] Add `test/demo-e2e.test.ts` (5-step walkthrough, §8.4 independent healthy-feed idle-pause test, ownership/reset safety tests, unsent-reservation arrival isolation) + manual browser walkthrough of `npm run demo` verified

### Phase 7: Disk Snapshots, `--replay`, Live NOAA Verification & Launch README
- [x] Implement atomic `DiskSnapshotStore` in `src/storage/snapshots.ts` (including temp-copy cleanup and §5.6 fail-closed unlink handling) + `test/replay.test.ts` (retention toggle off cleanup, `no-store` + interrupted cleanup recovery, zero-fetch `--replay`, fresh-DB fixture fallback)
- [x] Verify live `https://api.weather.gov/alerts/active?area=CA` against NWS schema and finalize `examples/noaa-weather.yoink.yaml`; test `doctor`, `start`, and `--replay`
- [x] Write `README.md` (500-call hook, core guarantee, `--demo` walkthrough + §8.4 idle proof note, NOAA + `--replay` fixtures, architecture + honest idle-pause framing, brief Nginx/KrakenD/WireMock comparison below demo, Node 24/26 & `node:sqlite` RC note)
- [ ] Confirm GitHub Actions CI matrix (Node 24 LTS & Node `26.15.0` LTS) green across `typecheck`, `build`, and all 8 test suites *(pending commit & push of `main` with `workflow` scope)*

---

## 4. Non-Negotiable Guardrails & Implementation Conventions

- **Built-in `node:sqlite` only:** `sqlite.Database ?? sqlite.DatabaseSync` + required `src/types/node-sqlite.d.ts`. Never install `better-sqlite3` or `sqlite3`.
- **SQLite durability & locking:** `{ timeout: 250 }` ms, WAL + `synchronous = FULL` (read-back verified on file DBs), `PRAGMA user_version = 1`, fail closed on error, never `await` inside `runImmediateTransaction()`.
- **HTTP transport:** Always pass `redirect: "manual"`. Never follow redirects or issue automatic in-flight retries.
- **Canonical naming:** `remaining_credits`, `retry_after_ms`, `demo_meta` (storing `schema_version` & `mock_arrivals`), and `demo: { mock_arrivals }` in `/_yoink/status` during `--demo`.
- **Demand isolation:** `/_yoink/status`, `/health`, and `/demo/status` never touch `last_read_at` or wake a feed.
- **Cross-platform test hygiene:** Close SQLite handles before deleting temp files/dirs in tests; use PID-checked stale-lock recovery for the demo owner lock; skip symlink creation tests gracefully when the OS restricts unprivileged symlinks.
- **No unmeasured claims:** Never write unverified latency, savings percentages, or time guarantees in code or docs.

---

## 5. Session Log

| Date | Agent | Completed | Verification | Next Step |
|---|---|---|---|---|
| 2026-12-10 | Setup | Froze `FRAMEWORK.md` (Blueprint v0.3) and aligned `HANDOFF.md` to Phases 0–7 | Blueprint v0.3 reviewed & locked | Execute Phase 0 |
| 2026-12-10 | Antigravity | Committed & pushed docs baseline (`a457d01`); completed Phase 0 bootstrap (`yoinked-relay`, `yoink` CLI bin, strict TS configs, `node-sqlite.d.ts`, CI matrix, `sqlite-smoke.test.ts`) | `typecheck`, `build`, and `vitest run` (`1/1` passed) on Node `v26.15.0` | Manual review & commit Phase 0, then Phase 1 |
| 2026-12-10 | Antigravity | Committed Phase 0 locally (`080a65f`; push blocked on GitHub OAuth `workflow` scope); implemented Phase 1 (`src/config/duration.ts`, `env.ts`, `schema.ts`, `loader.ts`, `examples/noaa-weather.yoink.yaml`, `test/config.test.ts`) | `typecheck`, `build`, and `vitest run` (`17/17` passed) on Node `v26.15.0` | Manual review & commit Phase 1, push with `workflow` scope, then Phase 2 |
| 2026-12-10 | Antigravity | Committed Phase 1 locally (`d973bde`); implemented Phase 2 (`src/ledger/db.ts`, `src/ledger/budget-ledger.ts`, `test/ledger.test.ts`) | `typecheck`, `build`, and `vitest run` (`29/29` passed) on Node `v26.15.0` | Manual review & commit Phase 2, then Phase 3 |
| 2026-12-10 | Antigravity | Verified Phase 2 §4.4/§5.6 checks, added regression assertions, committed Phase 2 (`4cdd7ef`); implemented Phase 3 (`src/shaper/body.ts`, `projector.ts`, `contract.ts`, `test/shaper.test.ts`) | `typecheck`, `build`, and `vitest run` (`39/39` passed) on Node `v26.15.0` | Manual review & commit Phase 3, then Phase 4 |
| 2026-12-10 | Antigravity | Verified Phase 3 checks, added regression tests, committed Phase 3 (`4d734bf`); implemented Phase 4 (`src/storage/snapshots.ts`, `src/engine/scheduler.ts`, `src/engine/relay.ts`, `test/pacing.test.ts`) | `typecheck`, `build`, and `vitest run` (`52/52` passed) on Node `v26.15.0` | Manual review & commit Phase 4, then Phase 5 |
| 2026-12-10 | Antigravity | Verified Phase 4 checks, added shutdown/replay/no-store tests, committed Phase 4 (`0d82828`); implemented Phase 5 (`src/server/app.ts`, `src/cli.ts`, `test/server.test.ts`) | `typecheck`, `build`, `vitest run` (`61/61` passed), and `dist/cli.js doctor` on Node `v26.15.0` | Manual review & commit Phase 5, then Phase 6 |
| 2026-12-10 | Antigravity | Verified Phase 5 checks, committed Phase 5 (`3f3b04d`); implemented Phase 6 (`src/demo/demo-db.ts`, `demo-config.ts`, `mock-upstream.ts`, `src/server/demo-routes.ts`, `--demo` CLI wiring, `test/demo-e2e.test.ts`) | `typecheck`, `build`, and `vitest run` (`69/69` passed) on Node `v26.15.0` | Manual review & live browser walkthrough of `npm run demo`, then commit Phase 6 and start Phase 7 |
| 2026-12-10 | Antigravity | Committed Phase 6 (`b7f6f21`, live browser walkthrough passed); implemented Phase 7 (`DiskSnapshotStore`, CLI/demo unification, `test/replay.test.ts`, live NOAA NWS verification of 14 CA alerts + `doctor`/`start`/`--replay` smoke check, launch `README.md`) | `typecheck`, `build`, `vitest run` (`8` suites, `75/75` passed), and live NOAA check on Node `v26.15.0` | Final manual review & commit Phase 7, push `main` with `workflow` scope, verify Node 24/26 CI matrix |
| 2026-12-11 | Claude Code | Fixed `relay.ts` bugs: removed permanent `ledgerBroken` latch (finalize failure now sets `last_attempt_status = "ledger_error"`, reschedules, exposes `ledger_ok`/`last_ledger_error` in `/_yoink/status`, `/health` returns 503 until the next successful finalize); snapshot write failure after a valid 2xx now finalizes `ok`, publishes to memory, reports the disk error in `last_error_detail` without `cleanupFailed` (an existing `reuse_blocked` is preserved via new `preserveReuseBlock` finalize option). Added 2 regression tests in `test/pacing.test.ts` | `typecheck` and `vitest run` (8 suites, `77/77` passed) on Node `v26.15.0` | Final manual review & commit, then Phase 7 push/CI check |
| 2026-12-11 | Claude Code | Follow-ups: added test for failed snapshot write while `reuse_blocked` (stays blocked, nothing published, 503 now `reason: "snapshot_write_failed"` with disk-failure text; genuine no-store keeps `storage_restricted`); reservation-side `ledger_error` now calls `recordLedgerFailure()` and clears on next granted reservation or finalize, with test; README `/health` readiness note | `typecheck` and `vitest run` (8 suites, `79/79` passed) | Final manual review & commit |
| 2026-12-11 | Claude Code | Split ledger failure tracking into `reserveError`/`finalizeError` (granted reservation clears only the former, successful finalize only the latter; `ledger_ok` = neither set, `last_ledger_error` = most recent; `/health` 503 while either is set); reservation-side `ledger_error` retries at `now + min(effective_interval_ms, 30_000)` (`RESERVE_ERROR_RETRY_CAP_MS`). Added 2 tests | `typecheck` and `vitest run` (8 suites, `81/81` passed) | Final manual review & commit |
