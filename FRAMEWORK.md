# YOINK — Master Engineering Framework & Step-by-Step Build Blueprint (blueprint v0.3)

> **"I have 500 calls a day. Ten people can open my dashboard, and I want fresh data while they're watching."**

This document is the **single source of truth** for building **YOINK** v0.1. Blueprint revision v0.3 targets the v0.1 software release. It defines the problem, core guarantees, data models, algorithms, state machines, HTTP/CLI interfaces, module boundaries, and phased build order. Any AI coding agent or contributor working on this repository must follow the invariants and contracts specified here.

---

## 1. Purpose, Guarantee & Scope Boundaries

### 1.1 The Problem YOINK Solves

Applications consuming metered third-party `GET` APIs (geospatial feeds, weather alerts, aviation/maritime telemetry, market data, public civic datasets) consistently fail in four ways:

1. **Client fan-out quota burn:** Ten open dashboard tabs or a local development reload loop can exhaust a 24-hour API quota in minutes.
2. **Idle quota waste:** Naive background cron jobs stop fan-out spikes, but waste quota polling overnight when zero clients are reading.
3. **Payload bloat and silent schema drift:** Upstream APIs routinely return megabytes of nested JSON, rename keys, drop root properties, or serve error JSON/HTML with HTTP `200 OK`—poisoning naive caches and crashing frontends.
4. **Fragile demos and non-deterministic CI:** Upstream `429`/`5xx` failures break live demonstrations and automated test suites unless teams maintain a separate mock server stack.

### 1.2 Core Guarantee

**YOINK reserves the configured cost of every outbound attempt before sending it.** For a named budget, the sum of reservations in the rolling window `(now − window, now]` cannot exceed `max_credits` under a stable budget configuration, an intact ledger, and an accurate system clock. All feeds using the same provider quota must use the same named budget. Calls made elsewhere and differences between configured costs and provider billing are outside this accounting boundary. An unused reservation after a crash still counts until expiry.

### 1.3 Explicit Non-Goals (v0.1)

- **Read-only `GET` feeds only:** Not built for mutating `POST`/`PUT`/`PATCH`/`DELETE` workflows (payments, CRM writes, transactional webhooks).
- **Single-instance local persistence:** Backed by local SQLite. Multi-replica fleets sharing one outbound quota require a distributed store (out of scope for v0.1).
- **Cacheable feeds only.** An upstream `Cache-Control: no-store` response makes the feed unavailable for reuse. Discard its body, invalidate prior cached copies for that feed, and report `storage_restricted`. A later eligible, cacheable, contract-valid response may restore service. Disk retention also requires explicit per-feed permission. See §5.6.
- **Idle pause framing:** On a single feed, idle pause prevents off-hours quota waste without accelerating the fixed active interval; on a shared budget, an idle feed frees round capacity so remaining active sibling feeds refresh faster. Dynamic pacing that spends banked credits faster is deferred to v0.2.

### 1.4 Architectural Positioning (Why Not Nginx, KrakenD, or WireMock?)

- **Nginx / Caddy / Varnish:** Fast HTTP caches with `stale-if-error`, but no shared weighted credit ledgers, demand-driven idle pause, or typed JSON payload firewalls.
- **Kong / KrakenD:** Full API gateways geared primarily toward inbound traffic or multi-component deployments; KrakenD's OSS cache is in-memory and resets on process restart.
- **WireMock / Hoverfly:** Test harnesses for record/replay, not production outbound quota pacers.
- **YOINK:** Consolidates shared persistent credit budgeting, demand-aware weighted scheduling, typed schema quarantine, and single-flag deterministic replay into one zero-infrastructure TypeScript runtime.

---

## 2. Verified Runtime, Toolchain & Hard Invariants

### 2.1 Target Toolchain

| Layer | Package / Version | Purpose & Notes |
|---|---|---|
| Runtime | Node.js `>=24.0.0` (CI matrix: Node 24 LTS & Node `26.15.0` LTS) | Built-in `node:sqlite` (Stability 1.2 — Release Candidate in Node 26). State RC status explicitly in `README.md`. |
| Language | TypeScript `^7.0.2` | Strict mode, ESM (`"type": "module"`, `moduleResolution: "nodenext"`). |
| HTTP Framework | `hono` `^5.0.1` + `@hono/node-server` `^2.1.11` | Lightweight routing, headers, static demo pages. |
| Validation | `zod` `^4.6.7` | Config parsing, boot invariants, duration checks. |
| Config Format | `yaml` `^2.9.1` | Parses `yoink.yaml`. |
| Dev & Test | `tsx` `^4.23.15`, `vitest` `^5.1.2`, `@types/node` `^26.0.0` | Fast local runs and deterministic test suites. |

> **Required Phase 0 `node:sqlite` Compatibility Layer:** Node 26.11 renamed `DatabaseSync` to `Database` (keeping `DatabaseSync` as deprecated alias `DEP0210`), while Node 24 LTS and `@types/node` `26.6.x` expose `DatabaseSync` only.
> 1. `src/types/node-sqlite.d.ts` is a **required** Phase 0 file augmenting `node:sqlite` with `Database` and `Statement`.
> 2. `src/ledger/db.ts` must instantiate the constructor via `const SqliteDatabase = sqlite.Database ?? sqlite.DatabaseSync` so YOINK runs warning-free on Node 26.11+ and seamlessly on Node 24 LTS without third-party SQLite packages.

### 2.2 Non-Negotiable Engineering Invariants

Every agent and contributor must enforce these ten rules without exception:

1. **No native SQLite addons:** Use built-in `node:sqlite` only. Never install `better-sqlite3` or `sqlite3`.
2. **Pre-send atomic credit reservation:** Every upstream request reserves its `cost` in SQLite inside a synchronous `BEGIN IMMEDIATE ... COMMIT` transaction *before* calling `fetch()`. The same transaction sets the feed’s attempt time. Use WAL with `synchronous=FULL` and one GET with `redirect: "manual"` per grant.
3. **Never `await` inside a SQLite transaction:** Because `node:sqlite` runs synchronously on a single connection, enforce compile-time and runtime async rejection on `runImmediateTransaction()`. Reserve and `COMMIT` first, execute `await fetch()` outside the transaction, then run a separate short write to record the outcome.
4. **Short busy timeout & fail closed:** Open SQLite with `{ timeout: 250 }` (never 5000 ms) to bound the synchronous wait for a database lock. If SQLite throws a lock timeout or transaction error during reservation, abort the upstream fetch rather than making an unrecorded call.
5. **Zero automatic in-flight retries (v0.1):** Ticks, cold reads, and wake-ups share one eligibility check and one in-flight operation per feed. Each grant permits one upstream request. On ordinary failure, serve an authorized last known good payload as `degraded` when available. Apply storage blocks first. Retry only when both the pacing interval and applicable backoffs have elapsed.
6. **Status and health routes never create feed demand:** Requests to `/_yoink/status`, `/health`, and `/demo/status` must never update `last_read_at`, mark a feed `ACTIVE`, or wake a `SLEEPING` feed.
7. **Strict retention boundary:** When `retention.allow_snapshot` is `false`, payload bytes live in memory only (`feed_state.last_valid_payload` stays `NULL` in SQLite and no disk snapshot is written). When `true`, only reusable, contract-valid shaped payloads may persist to SQLite and atomic disk snapshots. Reconcile retention changes before hydration or replay. An upstream `no-store` directive takes precedence over either setting (§5.6).
8. **Missing root key !== empty array:** Under `contract.min_items: 0`, an explicit empty array (`{"features": []}`) is valid, whereas a missing root key (`{"error": "maintenance"}`) must fail validation and quarantine.
9. **No plaintext secrets in logs or doctor output:** Support `${ENV_VAR}` interpolation in `upstream` and `headers`, fail fast if a referenced env var is missing, and redact all query-string parameter values in `yoink doctor` and logs.
10. **No unmeasured performance claims:** Never hardcode unmeasured latencies, savings percentages, or time guarantees in code, demo UI, or documentation.

---

## 3. Declarative Configuration Contract (`yoink.yaml`)

### 3.1 Full Schema Example

```yaml
server:
  host: "127.0.0.1"
  port: 8787
  db_path: "./data/yoink.db"
  snapshot_dir: "./data/snapshots"

budgets:
  noaa_public:
    max_credits: 500
    window: "24h"                 # Duration string: <positive integer><s|m|h|d>
    target_utilization: 0.9       # Float in (0, 1.0]; default 0.9 reserves 10% headroom

feeds:
  weather_alerts:
    upstream: "https://api.weather.gov/alerts/active?area=CA"
    budget: "noaa_public"
    cost: 1                       # Integer >= 1; must be <= budget.max_credits
    timeout_ms: 8000              # Integer >= 100 (default: 8000)
    max_body_bytes: 10485760      # Integer >= 1024 (default: 10 MiB)
    idle_pause_after: "5m"        # Duration string
    quarantine_backoff: "60s"     # Optional duration string (default: "60s")
    pacing_override: null         # Optional fixed interval; consumes shared pacing capacity
    headers:
      User-Agent: "yoink-relay/0.1"
      Accept: "application/geo+json"
      # Authorization: "Bearer ${API_TOKEN}"   # Supports ${ENV_VAR} interpolation
    retention:
      allow_snapshot: true        # Explicit operator opt-in (default: false)
    yoink:
      root: "features"            # Required dot-path to root value; must exist in JSON
      root_type: "array"          # Required: "array" or "object"; fixes the output shape
      # item_path: "properties"   # Optional; omit when projecting sibling keys like geometry
      fields:
        id:
          path: "properties.id"
          type: "string"
        event:
          path: "properties.event"
          type: "string"
        severity:
          path: "properties.severity"
          type: "string"
        headline:
          path: "properties.headline"
          type: "string"
          optional: true          # Key may be omitted/undefined (default: false)
          nullable: true          # Value may be explicit null (default: false)
        expires:
          path: "properties.expires"
          type: "string"
          nullable: true
        geometry:
          path: "geometry"
          type: "json"            # Raw JSON passthrough; still enforces optional/nullable
          nullable: true
    contract:
      min_items: 0                # Integer >= 0 (default: 0); applies when root is an array
```

### 3.2 Environment Variable Interpolation & URL Redaction

- **Interpolation:** During config loading (`src/config/loader.ts`), scan `feed.upstream` and every value in `feed.headers` for `${VAR_NAME}` matching `/\$\{([A-Z0-9_]+)\}/g`.
  - If `process.env[VAR_NAME]` is `undefined` or `""`, throw a clear boot error naming the missing variable and feed (never log resolved secret values).
  - Perform URL validation *after* interpolation so `${BASE_URL}` or `${API_KEY}` query parameters validate properly.
- **Redaction (`redactUrl`):** Before logging any upstream URL or printing config summaries in `yoink doctor`, parse with `new URL(url)` and replace every query parameter value with `[REDACTED]` (keeping parameter keys visible for debugging). Never print header values in `yoink doctor` (print header keys only).

### 3.3 Duration Grammar (`parseDurationMs`)

- Accepted format: `/^([1-9]\d*)(s|m|h|d)$/`
- Multipliers: `s = 1_000`, `m = 60_000`, `h = 3_600_000`, `d = 86_400_000`.
- Reject `0s`, negative numbers, floats, whitespace, or unknown units.

### 3.4 Boot-Time Validation Rules (Fail Fast)

YOINK validates the parsed YAML via Zod at startup and exits with code `1` plus a formatted error report if any rule fails:
1. `budgets` must contain at least one budget; `feeds` must contain at least one feed.
2. Every `budget.target_utilization` must satisfy `0 < target_utilization <= 1.0` (default `0.9`).
3. Every `feed.budget` must reference an existing key in `budgets`.
4. Every `feed.cost` must be an integer with `1 <= feed.cost <= budgets[feed.budget].max_credits`.
5. Every `feed.upstream` (post-interpolation) must parse as a valid `http:` or `https:` URL.
6. Every `feed.max_body_bytes` must be an integer `>= 1024` (default `10_485_760`).
7. Every `yoink.fields` map must contain at least one field, and every field's `type` must be within the supported set: `"string" | "number" | "boolean" | "json"`. Reject any type outside this set.
8. All duration fields (`window`, `idle_pause_after`, `quarantine_backoff`, optional `pacing_override`) must parse to a positive integer millisecond value.
9. Require `yoink.root_type` to be `array` or `object`. For an array, `contract.min_items` defaults to zero and must be a nonnegative integer. Reject explicit `min_items` for an object root.
10. Require positive safe integers for `max_credits` and `cost`, and safe millisecond values after duration conversion. Check the literal NOAA example with the same config loader in CI.

---

## 4. Persistence Layer — SQLite Credit Ledger & State

### 4.1 Connection Initialization (`src/ledger/db.ts`)

1. Ensure parent directory of `db_path` exists (`fs.mkdirSync(dirname, { recursive: true })`).
2. Resolve constructor safely for Node 24 LTS & Node 26 LTS:
   ```ts
   import * as sqlite from "node:sqlite";
   export type SqliteDatabase = sqlite.DatabaseSync;
   const DatabaseCtor = sqlite.Database ?? sqlite.DatabaseSync;
   ```
3. Open with short busy timeout: `new DatabaseCtor(dbPath, { timeout: 250 })`.
4. Execute startup PRAGMAs immediately:
   ```sql
   PRAGMA journal_mode = WAL;
   PRAGMA synchronous = FULL;
   PRAGMA foreign_keys = ON;
   ```
5. Read back the effective journal and synchronous settings on file-backed connections (`wal` and numeric `2`). If either cannot be established, fail startup before any fetch. Every connection writing reservations uses these settings. In-memory unit fixtures may use their native journal mode. In demo mode verify ownership (§8.1) before changing settings, running DDL, pruning, or resetting.
6. Initialize the schema and record its version. When opening a supported older schema, migrate transactionally and preserve reservation rows, feed timestamps, and backoff. An unsupported schema must fail closed without reset. `CREATE TABLE IF NOT EXISTS` alone does not extend an existing table or its status check. WAL/FULL covers a committed reservation across process failure and power loss on storage that honors sync requests.

### 4.2 Exact DDL Schema

```sql
CREATE TABLE IF NOT EXISTS budget_reservations (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  budget_name       TEXT    NOT NULL,
  feed_id           TEXT    NOT NULL,
  cost              INTEGER NOT NULL CHECK (cost > 0),
  reserved_at_ms    INTEGER NOT NULL,
  status            TEXT    NOT NULL CHECK (
                      status IN (
                        'reserved',
                        'ok',
                        'quarantined',
                        'rate_limited',
                        'http_error',
                        'network_error',
                        'storage_restricted'
                      )
                    ),
  http_status       INTEGER,
  error_detail      TEXT,
  completed_at_ms   INTEGER
);

CREATE INDEX IF NOT EXISTS idx_budget_window
  ON budget_reservations (budget_name, reserved_at_ms);

CREATE TABLE IF NOT EXISTS budget_backoff (
  budget_name       TEXT    PRIMARY KEY,
  retry_after_ms    INTEGER NOT NULL,
  updated_at_ms     INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS feed_state (
  feed_id               TEXT    PRIMARY KEY,
  last_valid_payload    TEXT,
  last_valid_at_ms      INTEGER,
  last_attempt_at_ms    INTEGER,
  last_attempt_status   TEXT,
  last_error_detail     TEXT,
  last_read_at_ms       INTEGER,
  reuse_blocked          INTEGER NOT NULL DEFAULT 0 CHECK (reuse_blocked IN (0, 1))
);
```

### 4.3 Compile-Time & Runtime Synchronous Transaction Helper

```ts
export function runImmediateTransaction<T>(
  db: SqliteDatabase,
  fn: () => T extends PromiseLike<unknown> ? never : T,
): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    if (
      result !== null &&
      (typeof result === "object" || typeof result === "function") &&
      "then" in (result as object)
    ) {
      throw new Error("Async callbacks are forbidden inside SQLite transactions");
    }
    db.exec("COMMIT");
    return result;
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // Ignore rollback errors if SQLite already aborted the transaction
    }
    throw err;
  }
}
```

### 4.4 Atomic Reservation Algorithm (`tryReserveCredit`)

Inputs: `budgetName`, `feedId`, `cost`, `maxCredits`, `windowMs`, `nowMs`, and `effectiveIntervalMs` from §6.2. Reject a feed without pacing capacity before reserving.

Inside `runImmediateTransaction(db, ...)`:
1. **Check budget backoff:**
   ```sql
   SELECT retry_after_ms FROM budget_backoff WHERE budget_name = ?
   ```
   Read the deadline and compute used credits in step 2 before returning a denial. If `retry_after_ms > nowMs`, deny with `backoff_active`, the deadline, and the actual remaining credits.
2. **Compute used credits in rolling window:**
   `const cutoffMs = nowMs - windowMs;`
   ```sql
   SELECT COALESCE(SUM(cost), 0) AS used
   FROM budget_reservations
   WHERE budget_name = ? AND reserved_at_ms > ?
   ```
   *(All statuses count toward `used`, including `'reserved'` left behind by a prior crash.)*
3. **Verify feed pacing and cap:** Recheck the persisted `feed_state.last_attempt_at_ms` for this feed. If the interval has not elapsed, return `pacing_wait` with the next eligible timestamp and the unchanged credit balance.
   If `used + cost > maxCredits`, return `{ granted: false, reason: "budget_exhausted", remainingCredits: Math.max(0, maxCredits - used) }`.
4. **Insert reservation:**
   ```sql
   INSERT INTO budget_reservations (budget_name, feed_id, cost, reserved_at_ms, status)
   VALUES (?, ?, ?, ?, 'reserved')
   ```
   Capture `reservationId = Number(result.lastInsertRowid)`.
5. In this **same transaction**, upsert `feed_state.last_attempt_at_ms = nowMs` without changing the last completed outcome or last valid payload. If either write fails, roll back both.
6. Commit and return `{ granted: true, reservationId, remainingCredits: maxCredits - (used + cost) }`.

**Error Handling (Fail Closed):** Wrap `runImmediateTransaction` in `try/catch`. If SQLite throws (e.g., `SQLITE_BUSY` after 250 ms timeout or disk error), log the error and return `{ granted: false, reason: "ledger_error", remainingCredits: 0 }`.

### 4.5 Post-Fetch Finalization & Ledger Pruning

- **`finalizeReservation` (outside reservation transaction):**
  1. In one short transaction, record the terminal outcome and feed attempt metadata. For `429`, set budget-wide backoff using a valid `Retry-After` or a 60-second default. For `503`, apply budget-wide backoff only for a valid header. Accept delta-seconds and HTTP dates, store absolute epoch milliseconds, and keep the later of two deadlines.
  2. A failed finalization never refunds a reservation. Report the ledger error and stop further sends if the ledger cannot reliably record state. A redirect is `http_error` with the original 3xx status unless the response also sets `no-store` (§5.6).
- **Pruning.** Once at boot and hourly, delete expired rows **only for each configured budget name**, using its own rolling window: `DELETE FROM budget_reservations WHERE budget_name = ? AND reserved_at_ms <= ?`. Leave unknown budgets untouched. Never apply the demo’s ten-minute window to a different budget. Protect demo files separately under §8.1.

---

## 5. Edge Shaper & Typed Contract Firewall (`src/shaper/`)

Every reusable upstream `2xx` response is bounded by `max_body_bytes`, parsed as JSON, and validated **before** touching the cache or disk snapshots.

### 5.1 Response Size Enforcement (`readBoundedBody`)

1. If `Content-Length` header is present and parses to `> feed.max_body_bytes`, cancel/abort the response stream immediately and quarantine (`"Response Content-Length exceeded max_body_bytes"`).
2. Read the body stream chunk by chunk, summing `chunk.byteLength`. If total bytes exceed `feed.max_body_bytes`, cancel the reader and quarantine (`"Response body exceeded max_body_bytes"`).
3. Decode UTF-8 and `JSON.parse()`. On invalid JSON, quarantine (`"Invalid JSON response body"`).

### 5.2 Dot-Path Resolution (`resolvePath`)

- Split `dotPath` on `"."`. Walk step by step verifying each intermediate node is a non-null plain object and `Object.prototype.hasOwnProperty.call(curr, segment)` is `true`.
- Return `{ found: true, value }` or `{ found: false, value: undefined }`.
- **Root existence rule:** Resolve `yoink.root` against parsed JSON:
  - `found === false` -> **Quarantine** (`"Missing root path '<root>'"`).
  - `value === null || value === undefined` -> **Quarantine** (`"Root path '<root>' is null or undefined"`).

### 5.3 Projection & Whole-Feed Quarantine Rules

- After path resolution, enforce the **declared** `yoink.root_type` before inspecting item fields. For `array` use `Array.isArray`. For `object` require a non-null plain object. Any mismatch or scalar root quarantines the entire response, even when its fields would otherwise validate. The output always has the declared top-level shape.
- **Array root (e.g., GeoJSON `features`):**
  1. Check `rootValue.length >= contract.min_items`. If fewer -> **Quarantine**.
  2. If `rootValue.length === 0` and `contract.min_items === 0` -> **Valid** (returns `[]`).
  3. For each element `el` at index `i`:
     - If `yoink.item_path` is set, resolve `item_path` on `el` and require a plain object; otherwise require `el` itself to be a plain object.
     - Extract and validate every declared field. If *any* item fails validation -> **Quarantine** the entire response (v0.1 enforces fail-safe whole-feed quarantine; partial drop modes are deferred to v0.2).
- **Object root:** Apply optional `item_path` and validate all declared fields as a single object.

### 5.4 Field Type Validation Matrix

For each field `(outputKey, { path, type, optional = false, nullable = false })`:
1. Resolve `path`.
2. If `!found || value === undefined`:
   - `optional === true` -> omit key and continue.
   - Else -> **Quarantine** (`"Missing required field '<outputKey>' at path '<path>'"`).
3. If `value === null`:
   - `nullable === true` -> assign `null` and continue.
   - Else -> **Quarantine** (`"Field '<outputKey>' is null but nullable is false"`).
4. Type check:
   - `"string"`: `typeof value === "string"`
   - `"number"`: `typeof value === "number" && Number.isFinite(value)` (reject `NaN`, `Infinity`, numeric strings)
   - `"boolean"`: `typeof value === "boolean"`
   - `"json"`: any valid JSON value (object, array, string, number, boolean — already checked for `undefined`/`null` above)
   - On mismatch -> **Quarantine** (`"Field '<outputKey>' expected <type>, got <actualType>"`).

### 5.5 Quarantine Behavior & Feed-Scoped Backoff

When validation, JSON parsing, or body-size check fails:
- Preserve existing `last_valid_payload` and disk snapshots untouched.
- Finalize the ledger row with `status = 'quarantined'` and `error_detail = reason`.
- Increment in-memory `quarantined_count`.
- Set in-memory `quarantineBackoffUntilMs = nowMs + feed.quarantine_backoff_ms`.
- While `nowMs < quarantineBackoffUntilMs`, scheduled ticks and wake-ups skip fetching without spending credits.
- Process restart clears in-memory `quarantineBackoffUntilMs` while SQLite retains `last_attempt_status = 'quarantined'` and the credit ledger.

### 5.6 Upstream storage directives and retention changes

1. Inspect upstream headers before reading or logging body bytes. Match `no-store` as a case-insensitive Cache-Control directive across all field values. Apply it on any response carrying the directive. A `429` or `503` also retains its applicable shared backoff. The downstream response header in §6.5 is a separate rule.
2. On `no-store`, immediately block reuse in memory, cancel the body and discard the memory payload. In a short SQLite transaction record `storage_restricted`, set `reuse_blocked = 1`, and clear the stored payload and its timestamp. Remove the owned disk snapshot. Complete waiting cold reads with `503 storage_restricted`. Subsequent requests cannot serve the old payload or fall back to a snapshot while blocked. Never log response bodies.
3. On startup, in **live, demo and replay modes**, apply current feed retention before loading payloads, mounting routes, or starting the scheduler. For `allow_snapshot: false` clear any previous SQLite payload and remove any owned snapshot for that feed, including leftover temporary copies. Skip disk hydration, fixture fallback, and snapshot writes. Keep the reservation ledger, attempt times, shared backoff, and any `reuse_blocked` flag. A cacheable live result may still be held in RAM.
4. Perform the same cleanup for a persisted reuse block even if snapshot retention is enabled. Reconcile interrupted cleanup before serving. A failed cleanup must fail closed for that feed (or abort startup). An unlink or persistence failure must never re-enable a stale fixture. This is logical removal of usable cache entries.
5. Release an upstream reuse block only after a **new cacheable, contract-valid** result. For a retention-enabled feed, replace the snapshot before clearing the durable block. Persist validation success and clear the block together, then publish the new memory entry. Clear the durable block and update any permitted SQLite payload in the same commit. Replay cannot clear a block. In replay, a locally disabled feed returns `503 retention_disabled` and a blocked feed with retention enabled returns `503 storage_restricted`.

---

## 6. Core Engine — Demand Tracker, Pacing & Relay State Machine (`src/engine/`)

### 6.1 Demand Tracking & Activity States

Each feed has an activity state: `ACTIVE` or `SLEEPING` (initial state at boot: `SLEEPING`).
- On every live or demo `GET /feeds/:feedId` for a known feed:
  - Increment `client_reads`, update `last_read_at_ms = nowMs`.
  - If `SLEEPING`, transition to `ACTIVE`, record `wokeFromSleep = true`, and notify the scheduler immediately.
- Periodic 1-second sweep checks all `ACTIVE` feeds:
  - If `nowMs - last_read_at_ms >= feed.idle_pause_after_ms`: transition to `SLEEPING` and notify the scheduler immediately.
- Replay bypasses demand tracking. `/_yoink/status`, `/health`, and `/demo/status` **never** update `last_read_at_ms` or wake a feed.

### 6.2 Weighted pacing and shared override capacity

Use the active feeds attached to budget `B`. Split them into `autoFeeds` and `overrideFeeds` according to whether `pacing_override` is set. Use one planner for the scheduler, telemetry, and `doctor`.

```text
target_credits = max_credits * target_utilization
override_projected_credits = sum(ceil(window_ms / override_ms) * cost for each override feed)
auto_target_credits = max(0, target_credits - override_projected_credits)
active_round_cost = sum(cost for each auto feed)
computed_round_interval_ms = ceil(window_ms * active_round_cost / auto_target_credits)
```

- Evaluate the last line only when there is at least one active auto feed and `auto_target_credits > 0`. Otherwise report `null`. Overrides use their fixed intervals. The projection is a planning bound for continuously active feeds. The persisted rolling ledger enforces the hard cap for **all** attempts.
- If overrides consume the target, suspend automatic refreshes for that budget, report `no_auto_capacity`, and resume eligibility when capacity returns. A cold read cannot bypass this rule. Report projected hard-cap headroom separately as `max(0, max_credits − override_projected_credits)`. Overrides above the hard cap remain subject to ledger denials.
- Replan when feeds wake or sleep. Cancel obsolete budget timers and stagger auto feeds across the computed round by `floor(index * interval / autoFeeds.length)`. Replanning preserves the last actual attempt time. A timer that fires must recheck activity and current eligibility. Cancel a sleeping feed’s pending work. A request already sent may finish.
- Example: in a 500-credit day at 90% utilization, two active automatic feeds costing 1 and 5 have a 1,152,000 ms round. With the 5-credit feed asleep the interval is 192,000 ms. If active overrides instead project 250 credits, 200 target credits remain for automatic feeds and 250 hard-cap credits remain before accounting for auto traffic. These projections are distinct from the ledger’s actual remaining balance.

### 6.3 One refresh gate for reads, wake-ups, and timers

All paths call `refreshFeed(feedId)`. They use the same injected clock and the same map of in-flight operations. Only this function owns the transport.

1. Return the existing promise if present. Otherwise create a promise whose work starts in a microtask, store it **before** its work begins, and remove that exact promise in `finally`. Simultaneous reads and timers join it.
2. Recheck mode, feed activity, pacing capacity, quarantine backoff, budget backoff, and the interval since the last **granted** attempt. Replay and sleeping feeds never send. The first active request with no attempt history is immediately eligible. A denial must preserve the prior attempt time and outcome. When a deadline is known, reschedule for that deadline. Never spin on a denial.
3. Reserve and record the attempt timestamp atomically (§4.4). A successful commit starts the interval even if the request fails immediately or the process exits before sending. Hydrate this timestamp after restart, including for RAM-only feeds. Different active feeds may still share a budget.
4. Send one GET with `redirect: "manual"` and `AbortSignal.timeout(feed.timeout_ms)`. Never follow `Location`, resend, or refund. Inspect upstream storage directives first (§5.6). Otherwise handle 3xx as `http_error` with its original status. On non-success responses release the body. Map timeout/network failure to `network_error`, `429` to `rate_limited` and other HTTP failures to `http_error`. Apply §4.5 shared backoff.
5. On a reusable 2xx, bound and parse the body once, then shape and validate. Quarantine failures without replacing the last good payload. On success record `ok`, publish the shaped payload and capture time, and persist only as authorized under §5.6. A prior storage block overrides any stale-on-error fallback.

**Acceptance example.** Ten concurrent cold reads join one attempt. Ten sequential reads immediately after a cold `500` receive `503` responses and collectively cause one upstream arrival during that interval. At the eligibility boundary, the next burst may cause exactly one additional attempt.

### 6.4 Read Path, Cold Start & State Precedence

When `GET /feeds/:feedId` arrives:

1. **Replay Mode (`--replay`):**
   - Zero upstream calls, zero demand tracking.
   - Apply §5.6 retention/block checks first. If allowed, load the pinned disk snapshot for this feed and verify the configured top-level shape. Usable -> `200 snapshot`. Missing or unusable -> `503 no_snapshot`.

2. **Normal Mode — Cold Start (no valid payload in memory or SQLite `feed_state`):**
   - Mark feed `ACTIVE`, update `last_read_at_ms`.
   - **Synchronous single-flight wait:** `await refreshFeed(feedId)`. The upstream transport uses `feed.timeout_ms`. All concurrent cold-start callers share this single promise and consume at most one reservation at the feed’s configured cost.
   - After wait:
     - Valid payload now exists -> `200` (`X-Yoink-State: fresh`).
     - Else if this feed is storage-blocked -> `503 storage_restricted`. Else if `retention.allow_snapshot === true` and an eligible, shape-compatible pinned disk snapshot exists -> `200` (`X-Yoink-State: snapshot`).
     - Else -> `503` JSON `{ error, reason, feed }`. Use `budget_exhausted`, `backoff_active`, `quarantine_backoff`, `pacing_wait`, `no_auto_capacity`, `upstream_failed`, `quarantined`, `storage_restricted`, or `ledger_error` as applicable. Include `Retry-After` in whole seconds (round up) when the retry deadline is known. A read observing a stored reuse block may trigger an eligible recovery attempt but cannot return an old copy.

3. **Normal Mode — Warm Read (valid payload exists):**
   - Mark feed `ACTIVE`, update `last_read_at_ms`.
   - Compute `ageMs = Math.max(0, nowMs - last_valid_at_ms)` and `ageSec = Math.floor(ageMs / 1000)`.
   - Compute flicker-safe stale threshold:
     ```ts
     const STALE_GRACE_MS = 2000;
     const staleThresholdMs = effectiveIntervalMs === null
       ? null
       : effectiveIntervalMs + feed.timeout_ms + STALE_GRACE_MS;
     ```
   - Resolve `X-Yoink-State` by strict precedence (highest to lowest):
     1. **`snapshot`** — Only in `--replay` mode or cold-start disk fallback.
     2. **`degraded`** — `last_attempt_status` is not `'ok'` (`'quarantined'`, `'rate_limited'`, `'http_error'`, `'network_error'`). Failure outranks staleness because `X-Yoink-Age-Sec` already exposes exact age.
     3. **`stale`** — `last_attempt_status === 'ok'` AND (`staleThresholdMs === null` or `ageMs > staleThresholdMs`).
     4. **`fresh`** — `last_attempt_status === 'ok'` AND `staleThresholdMs !== null` AND `ageMs <= staleThresholdMs`.
   - **Non-blocking wake-up refresh:** If `wokeFromSleep && (state === "stale" || state === "degraded")`, fire `void refreshFeed(feedId)` in the background (single-flight) while immediately returning the cached payload with its honest state and age.

### 6.5 Response Headers (`GET /feeds/:feedId`)

Every `200 OK` response from `GET /feeds/:feedId` MUST include:
- `Content-Type: application/json; charset=utf-8`
- `X-Yoink-State: fresh | stale | degraded | snapshot`
- `X-Yoink-Age-Sec: <non-negative integer>`
- `X-Yoink-Budget-Remaining: <non-negative integer>`
- `Cache-Control: no-store`

---

## 7. HTTP API Surface & CLI Specification

### 7.1 HTTP Endpoints (`src/server/app.ts`)

| Method & Path | Demand Impact | Behavior |
|---|---|---|
| `GET /feeds/:feedId` | **Counts in live/demo** | Returns shaped JSON + `X-Yoink-*` headers, `404` (unknown feed), or `503` (cold miss). |
| `GET /_yoink/status` | **Never counts** | Returns live JSON telemetry (Section 7.2). |
| `GET /health` | **Never counts** | Mode is live, demo, or replay. Returns `200 OK` `{ "status": "ok", "mode": "<mode>", "uptime_sec": <n> }`. |
| `GET /demo/feed` | **Page polls `/feeds/demo_alerts`** | Served only in `--demo` mode. Lightweight HTML viewer displaying alerts, state badge, age, and tab read count. |
| `GET /demo/status` | **Never counts** | Served only in `--demo` mode. Lightweight HTML dashboard polling `/_yoink/status` every 1s. |

### 7.2 `/_yoink/status` JSON Schema

*(Canonical field name is `remaining_credits` everywhere—never `credits_remaining`.)*

```json
{
  "mode": "live",
  "now_ms": 1765387560000,
  "uptime_sec": 42,
  "budgets": {
    "noaa_public": {
      "max_credits": 500,
      "window_ms": 86400000,
      "target_utilization": 0.9,
      "used_credits": 12,
      "remaining_credits": 488,
      "active_round_cost": 1,
      "override_projected_credits": 0,
      "auto_target_credits": 450,
      "projected_hard_cap_headroom": 500,
      "computed_round_interval_ms": 192000,
      "backoff_remaining_ms": 0
    }
  },
  "feeds": {
    "weather_alerts": {
      "budget": "noaa_public",
      "cost": 1,
      "activity_state": "ACTIVE",
      "freshness_state": "fresh",
      "pacing_mode": "weighted_round_robin",
      "effective_interval_ms": 192000,
      "client_reads": 148,
      "upstream_calls": 2,
      "quarantined_count": 0,
      "quarantine_backoff_remaining_ms": 0,
      "payload_age_sec": 19,
      "last_attempt_status": "ok",
      "last_error_detail": null,
      "retention_allow_snapshot": true
    }
  }
}
```

Budget projections use the currently active set in status. Actual `used_credits` and `remaining_credits` come from SQLite. A feed with no reusable payload reports `freshness_state: "unavailable"` and `payload_age_sec: null`. `upstream_calls` counts transport invocations during this process. It is separate from durable credit charges and the demo mock’s observed request count.

### 7.3 CLI Commands (`src/cli.ts`)

- `yoink start --config <path>` — Validate config, initialize SQLite ledger, prune expired rows, start live relay.
- `yoink start --replay --config <path>` — Validate config, disable upstream fetching, serve pinned disk snapshots.
- `yoink start --demo [--port 8787] [--db ./data/demo-yoink.db] [--reset]` — Start bundled mock upstream + demo relay + `/demo/feed` and `/demo/status` pages. The ownership check in §8.1 runs before all writes. `--reset` clears only a verified demo’s state and owned fixture.
- `yoink doctor --config <path>`:
  - Validates YAML, `${ENV_VAR}` interpolation, SQLite path writability, and snapshot directory.
  - Prints redacted upstream URLs (query values masked as `[REDACTED]`) and header key names only.
  - Prints single-feed and all-active plans using §6.2. For every budget list each override’s projection, their sum, the target, residual auto capacity, and hard-cap headroom. Warn when the sum exceeds the hard cap or leaves no target capacity for configured auto feeds, including when every override individually fits. `doctor` is diagnostic and does not reserve credits.
  - Exits `0` if valid, `1` on config/environment errors.
- **Graceful shutdown:** Trap `SIGINT` and `SIGTERM` -> stop scheduler & prune timers -> close HTTP server (and mock upstream in `--demo`) -> drain or cancel and finalize in-flight work -> close SQLite cleanly -> exit `0`.

---

## 8. Bundled 3-Credit Verification Demo (`yoink start --demo`)

The zero-key walkthrough demonstrates fan-out protection, quarantine, the sleep transition, restart persistence, and recovery. The independent healthy-feed test in §8.4 proves that idleness stops upstream requests.

### 8.1 Demo Configuration Parameters

- **Budget `demo_budget`:** `max_credits: 3`, `window: "10m"` (`600_000` ms), `target_utilization: 1.0`.
- **Feed `demo_alerts`:**
  - `cost: 1` (unit cost for human legibility; weighted `1` vs `5` budgets are proven in `test/pacing.test.ts`).
  - `pacing_override: "10s"` — explicitly labeled as a **Demo Pacing Override** in `/demo/status` and `README.md`.
  - `idle_pause_after: "15s"`
  - `quarantine_backoff: "10m"` — prevents Call #3 from firing while the viewer closes tabs at their own pace after Call #2. (Step 4's restart clears the in-memory quarantine backoff. The idle wait ensures the persisted interval has elapsed before Step 5.)
  - `retention.allow_snapshot: true` — persists valid v1 across the Step 4 restart.
  - Declare `yoink.root_type: array`. Default DB path: `./data/demo-yoink.db`.

**Demo database ownership.** A custom `--db` is supported. For a new path, claim it with exclusive creation, initialize a dedicated demo database, and stamp it with `PRAGMA application_id = 0x594F444D` and a versioned demo metadata row. For an existing path, open read-only first and require both markers. Refuse live, foreign, unmarked, or ambiguous existing files with or without `--reset`. On a new path, `--reset` simply starts a fresh marked demo. Live mode must also refuse a marked demo database. Verify the same identity on the write connection before any PRAGMA that writes, schema setup, pruning, mock startup, or reset. Refuse symlinks for the demo DB and cleanup targets. Use a single-owner demo lock to exclude concurrent starts/resets. Reset the verified demo tables and mock counter transactionally and clear only its dedicated snapshot. Never unlink an arbitrary DB path, sidecar, directory, or adjacent live fixture. Reconcile an interrupted reset before exposing routes.

### 8.2 Bundled Mock Upstream Sequence (`src/demo/mock-upstream.ts`)

The mock increments a dedicated persisted `mock_arrivals` counter **once at HTTP handler entry** before generating the response. It may keep this counter in the marked demo DB, in its own table independent of reservations. The relay never increments it. Read it through a test accessor or by selecting the demo counter. Retain the counter across normal restarts and zero it only on a verified demo reset. A reserved credit can exist without an arrival. Never derive the script position or upstream traffic assertions from a reservation row count.

| Observed arrival | Response from the scripted mock |
|---|---|
| 1 | Cacheable 200, valid v1 GeoJSON with Flood Watch and Wind Advisory. |
| 2 | Cacheable 200, malformed GeoJSON with numeric `severity: 42`. |
| 3 and later | Cacheable 200, valid updated v2 GeoJSON with Severe Thunderstorm Warning. |

The §8.4 test uses a separate always-healthy mock with its own handler counter.

### 8.3 The 5-Step Verification Sequence

1. **Start & Open Tabs:** Run `npm run demo` (add `-- --reset` for a fresh run). Open `/demo/status` in 1 tab and `/demo/feed` in 5–10 tabs. Cold start coalesces into **Call #1** (`upstream_calls: 1`, `remaining_credits: 2`, `fresh`, v1 displayed on all tabs while `client_reads` climbs).
2. **Quarantine Without Crashing (~10s later):** **Call #2** returns `"severity": 42`. YOINK quarantines it (`upstream_calls: 2`, `remaining_credits: 1`, `quarantined_count: 1`, `freshness_state: degraded`). All feed tabs stay alive showing v1 with climbing `X-Yoink-Age-Sec`, and `/demo/status` displays the active `quarantine_backoff` countdown.
3. **Observe the sleep transition.** Close every `/demo/feed` tab and leave `/demo/status` open. After 15 seconds without feed reads, status shows `SLEEPING`. During the walkthrough, within the ten-minute budget window, one credit remains. Quarantine is also active in this step.
4. **Restart persistence.** Press Ctrl+C and restart without `--reset` before the ten-minute rolling window expires. Status still shows one credit, two persisted mock arrivals, and a sleeping feed. The in-memory quarantine timer cleared. The persisted attempt time and credit ledger remain in force.
5. **Wake and recover.** Open a feed tab. It immediately serves v1 as `degraded` and requests an eligible background refresh. The 15-second idle wait already exceeded the ten-second pacing interval. The mock records arrival 3. Subsequent reads display v2 as `fresh` with zero credits remaining.

### 8.4 Independent idle-pause acceptance test

Use an injected clock and scheduler with a real request-receiving local mock. Its handler increments an independent arrival counter and always returns a cacheable, contract-valid 200. Configure one cost-1 feed, budget `10 / 10m`, utilization `1.0`, override `10s`, and `idle_pause_after: 3s`. Start at a fixed clock origin. Advance time in chronological steps and drain pending HTTP handlers and scheduler work before each assertion.

| Clock | Stimulus | Required observation |
|---|---|---|
| 0 s | Cold-read the feed once. | One actual mock arrival, one committed credit, nine credits remaining, valid payload. |
| 1–10 s | Read the feed every second, including at 10 s. Let the scheduled refresh complete. | Exactly two arrivals and eight credits remaining. Feed is `ACTIVE` and healthy. This establishes that polling works while watched. |
| After 10 s through 45 s | Stop all feed reads. Poll only status/health every second. | At 13 s the idle sweep sets `SLEEPING`. Continue through 20, 30 and 40 s, crossing three would-be refreshes. At 45 s the mock still has exactly two arrivals, the ledger still has eight credits, the last read time is 10 s, and both backoffs are zero. |
| 45 s, after the idle assertions | Read the feed, then drain the background refresh. | The feed wakes, returns the cached payload with its observed age and stale state, and produces exactly one new mock arrival. Next read is fresh, with seven credits remaining. |

Keep `timeout_ms = 8000` so the cached payload is stale at wake. The healthy mock, spare credits, zero backoff, positive active control and successful wake isolate idleness as the reason requests stopped. A broken scheduler that keeps sending, or one that never starts, must fail this test.

---

## 9. Repository Layout & Module Contracts

```text
yoink/
├── FRAMEWORK.md
├── HANDOFF.md
├── CLAUDE.md
├── GEMINI.md
├── README.md
├── package-lock.json
├── package.json
├── tsconfig.json
├── .gitignore
├── .github/
│   └── workflows/
│       └── ci.yml
├── examples/
│   └── noaa-weather.yoink.yaml
├── src/
│   ├── types/
│   │   └── node-sqlite.d.ts        # Required: augments node:sqlite with Database/Statement
│   ├── cli.ts                      # Entrypoint: start [--config|--demo|--replay|--reset], doctor
│   ├── config/
│   │   ├── duration.ts             # parseDurationMs()
│   │   ├── env.ts                  # interpolateEnvVars(), redactUrl()
│   │   ├── schema.ts               # Zod config schema + boot invariants + NormalizedConfig
│   │   └── loader.ts               # YAML reader + formatted validation error output
│   ├── ledger/
│   │   ├── db.ts                   # openDatabase() (Node 24/26 adapter, timeout: 250), DDL, runImmediateTransaction()
│   │   └── budget-ledger.ts        # BudgetLedger: tryReserveCredit, finalize, backoff, feed_state, prune
│   ├── shaper/
│   │   ├── body.ts                 # readBoundedBody() enforcing max_body_bytes
│   │   ├── projector.ts            # resolvePath(), projectPayload()
│   │   └── contract.ts             # shapeAndValidate() -> { ok: true, data } | { ok: false, reason }
│   ├── storage/
│   │   └── snapshots.ts            # SnapshotStore interface + DiskSnapshotStore (atomic write/read)
│   ├── engine/
│   │   ├── scheduler.ts            # Demand tracker, ACTIVE/SLEEPING sweep, weighted pacing, double-fetch guard
│   │   └── relay.ts                # RelayEngine: single-flight refresh, cold start, state resolution, status()
│   ├── server/
│   │   ├── app.ts                  # createApp(engine, options): /feeds/:id, /_yoink/status, /health
│   │   └── demo-routes.ts          # mountDemoRoutes(app): /demo/feed, /demo/status static HTML
│   └── demo/
│       ├── demo-config.ts          # Builds NormalizedConfig for --demo mode
│       └── mock-upstream.ts        # Local HTTP server counting its own HTTP arrivals in dedicated demo state
└── test/
    ├── sqlite-smoke.test.ts        # Phase 0: verifies Vitest resolves node:sqlite cleanly
    ├── config.test.ts
    ├── ledger.test.ts
    ├── shaper.test.ts
    ├── pacing.test.ts
    ├── server.test.ts
    ├── demo-e2e.test.ts
    └── replay.test.ts
```

---

## 10. Step-by-Step Phased Build Plan

Execute phases strictly in order. Do **not** start Phase `N + 1` until Phase `N` passes `npm run typecheck`, `npm test`, and its exit criteria.

### Phase 0: Repository Bootstrap, Toolchain & CI

- **Goal:** Establish a verified TypeScript ESM workspace and prove Vitest resolves `node:sqlite` on Node 24/26 before writing application code.
- **Files:** `package.json`, `package-lock.json`, `tsconfig.json`, `.gitignore`, `.github/workflows/ci.yml`, `CLAUDE.md`, `GEMINI.md`, `src/types/node-sqlite.d.ts`, `test/sqlite-smoke.test.ts`.
- **Steps:**
  1. Initialize `package.json` (`"type": "module"`, `"engines": { "node": ">=24.0.0" }`).
  2. Commit the generated lockfile after installing dependencies (`hono`, `@hono/node-server`, `zod`, `yaml`) and devDependencies (`typescript`, `@types/node`, `tsx`, `vitest`).
  3. Create required `src/types/node-sqlite.d.ts` re-exporting `DatabaseSync as Database` and `StatementSync as Statement`.
  4. Configure `.github/workflows/ci.yml` with a strategy matrix running `node-version: ["24", "26.15.0"]` executing `npm ci`, `npm run typecheck`, `npm run build`, and `npm test`.
  5. Add `test/sqlite-smoke.test.ts` that opens an in-memory `node:sqlite` database using `sqlite.Database ?? sqlite.DatabaseSync`, runs `SELECT 1 AS ok`, and closes cleanly.
- **Exit Criteria:** `npm run typecheck && npm test` pass cleanly.

### Phase 1: Config Schema, Env Interpolation & Boot Invariants

- **Goal:** Parse, interpolate, and validate `yoink.yaml` into a normalized, millisecond-resolved config object with an explicit array/object root contract.
- **Files:** `src/config/duration.ts`, `src/config/env.ts`, `src/config/schema.ts`, `src/config/loader.ts`, `test/config.test.ts`, and the initial `examples/noaa-weather.yoink.yaml` copied from §3.1.
- **Steps:**
  1. Implement `parseDurationMs()` (`s`, `m`, `h`, `d`).
  2. Implement `interpolateEnvVars()` (fail fast on missing `${ENV_VAR}`) and `redactUrl()` (masks all query-string values as `[REDACTED]`).
  3. Implement Zod schemas matching Section 3.1 and boot invariants matching Section 3.4 (including `target_utilization`, `max_body_bytes`, `type: "json"`, required `root_type`, array-only `min_items`, and post-interpolation URL checks).
  4. Implement `loadConfigFile()` using `yaml.parse()`.
- **Required Tests (`test/config.test.ts`):**
  - Valid config parses and normalizes durations and defaults (`target_utilization: 0.9`, `max_body_bytes: 10_485_760`).
  - `${ENV_VAR}` interpolates in `upstream` and `headers`; missing env var throws clear error; `redactUrl()` masks query values.
  - Unknown budget ref, `cost > max_credits`, `cost < 1`, invalid `target_utilization` (`0`, `1.2`), unsupported field type (`"date"`, `"nullable_string"`), and invalid durations fail fast.
  - Load the exact NOAA YAML example. Reject a Markdown-formatted upstream URL, a missing or unknown `root_type`, or explicit `min_items` with an object root.
- **Exit Criteria:** `npm run typecheck && npm test` green.

### Phase 2: SQLite Credit Ledger & Atomic Reservation Engine

- **Goal:** Prove fail-closed, restart-persistent weighted credit accounting and pruning before any HTTP code.
- **Files:** `src/ledger/db.ts`, `src/ledger/budget-ledger.ts`, `test/ledger.test.ts`.
- **Steps:**
  1. Implement `openDatabase()` with Node 24/26 constructor adapter, `{ timeout: 250 }`, verified WAL/FULL/foreign_keys PRAGMAs, and DDL from Section 4.2.
  2. Implement `runImmediateTransaction()` with both compile-time (`T extends PromiseLike<unknown> ? never : T`) and runtime async rejection.
  3. Implement `BudgetLedger` with injectable `now` clock: `tryReserveCredit()`, `finalizeReservation()`, `getBudgetStats()`, `setBackoff()` / `getBackoff()`, `upsertFeedState()` / `getFeedState()`, per-budget pruning, and the atomic feed-attempt timestamp update. Support the payload invalidation and durable reuse block specified in §5.6.
- **Required Tests (`test/ledger.test.ts`):**
  - Enforces hard cap across sequential and weighted (`cost: 1` + `cost: 5`) reservations.
  - File-backed smoke test reads back `journal_mode=wal` and `synchronous=2`. Reopening retains the charge and its feed attempt timestamp. In a separate process test, commit a reservation, terminate the child before sending, then reopen. The orphaned charge still counts and pacing still applies. This exercises process failure. Power-loss durability follows the WAL/FULL storage contract.
  - Unfinalized `'reserved'` rows still count against cap until window expiry.
  - Check each rolling window’s expiry boundary. Prune a ten-minute budget alongside a 24-hour budget in the same fixture. An hour-old daily reservation must survive. Unknown budgets remain untouched.
  - Active `budget_backoff` and `pacing_wait` block reservations without spending credits. Inject failure between inserting the reservation and upserting its timestamp. Neither write may survive rollback.
  - `upsertFeedState` stores `NULL` payload when `allowSnapshot === false`.
- **Exit Criteria:** `npm run typecheck && npm test` green.

### Phase 3: Bounded Body Reader, Edge Shaper & Typed Contract Firewall

- **Goal:** Guarantee oversized or malformed `200 OK` payloads quarantine cleanly while valid empty arrays and `type: "json"` geometry pass.
- **Files:** `src/shaper/body.ts`, `src/shaper/projector.ts`, `src/shaper/contract.ts`, `test/shaper.test.ts`.
- **Steps:**
  1. Implement `readBoundedBody(response, maxBodyBytes)` checking `Content-Length` and streaming chunk byte counts.
  2. Implement strict `resolvePath()` and `shapeAndValidate()` supporting array roots (with optional `item_path`), object roots, `min_items`, and field types `string`, finite `number`, `boolean`, `json`, plus the `optional` and `nullable` flags.
- **Required Tests (`test/shaper.test.ts`):**
  - GeoJSON `features` projects both `properties.*` and sibling `geometry` (`type: "json"`) while stripping unrequested bloat.
  - Explicit `{"features": []}` with `min_items: 0` passes (`[]`).
  - Missing root key `{"error": "maintenance"}` with `min_items: 0` quarantines.
  - An object with valid item fields at an array root quarantines. Test the reverse mismatch, a scalar root, and a valid object root. In each mismatch the old valid data survives.
  - Type mismatch (`"severity": 42`, `NaN`, numeric string `"42"`) quarantines whole feed.
  - `optional` vs `nullable` matrix behaves accurately; `readBoundedBody` rejects bodies exceeding `max_body_bytes` (with and without `Content-Length`).
- **Exit Criteria:** `npm run typecheck && npm test` green.

### Phase 4: Demand Tracker, Weighted Pacing & Single-Flight Relay Engine

- **Goal:** Connect ledger, shaper, demand tracking, weighted round-robin scheduling, double-fetch guard, and freshness resolution into one testable engine.
- **Files:** `src/storage/snapshots.ts` (interface + in-memory test double until Phase 7), `src/engine/scheduler.ts`, `src/engine/relay.ts`, `test/pacing.test.ts`.
- **Steps:**
  1. Define `SnapshotStore` operations for read, write, and removal of a feed’s snapshot and temporary copies. Exercise cleanup through a test double.
  2. Implement `Scheduler`: `ACTIVE`/`SLEEPING` sweep, shared override projections and residual auto capacity from §6.2, immediate replanning on transitions, multi-feed staggering, and deadline-based scheduling. Route all timer callbacks and reads through the single gate in §6.3.
  3. Implement `RelayEngine`: the shared eligibility gate, single-flight registration before work starts, manual redirects, storage restrictions, `429` & `503` `Retry-After` handling, flicker-safe stale threshold (`effectiveIntervalMs + timeout_ms + 2000`), state precedence (`snapshot -> degraded -> stale -> fresh`), wake-up refresh for `stale` and `degraded`, SQLite state hydration on boot, and periodic reservation pruning.
- **Required Tests (`test/pacing.test.ts`):**
  - **1-credit + 5-credit shared budget test:** Budget `500 / 24h`, `target_utilization: 0.9`. Both active -> `active_round_cost = 6`, `computed_round_interval_ms = 1_152_000` (19m 12s). When 5-credit feed idles -> `active_round_cost = 1`, overview drops to `192_000` ms (3m 12s).
  - Run the gate against cold reads, wake-ups, timer ticks, replanning, and process restart. Ten sequential cold reads after a fast 500 cause one arrival inside the interval. At exact expiry, simultaneous reads/tick cause one more. A RAM-only feed preserves its attempt time after restart. A denied attempt never shifts the deadline.
  - Give a 100-credit/hour, 90%-target budget two cost-1 overrides of 60 s each. Each projects 60, combined 120, auto capacity zero. With only one active override, auto capacity is 30. A cost-1 auto feed then receives a 120,000 ms interval. Cross-check engine status against the planner. Phase 5 applies the same assertions to doctor.
  - For a local 302 with a separate target handler, assert one original arrival, zero target arrivals, one charge, and an `http_error` with status 302. A later eligible tick follows the same rule.
  - For mixed-case `no-store` among multiple response directives, start from valid cached data. Assert no restricted bytes are parsed or retained, clear the former payload and snapshots, and deny fallback. A cacheable, valid subsequent result recovers. A 429 with `no-store` also applies the shared backoff.
  - Flicker-safe stale threshold stays `fresh` during in-flight refresh window (`<= interval + timeout_ms + 2000`) and becomes `stale` past it.
  - Status reads (`getStatus()`) never update `last_read_at` or wake a `SLEEPING` feed.
  - 10 concurrent cold-start reads trigger exactly **1** upstream fetch and spend **1** credit.
  - `429` and `503` `Retry-After` headers both set `budget_backoff`.
  - Quarantine preserves prior payload, marks `degraded`, sets `quarantine_backoff`, and waking from `SLEEPING` in `degraded` state after restart triggers a single-flight refresh.
- **Exit Criteria:** `npm run typecheck && npm test` green.

### Phase 5: Hono HTTP Server & CLI

- **Goal:** Expose the engine over HTTP and wire up CLI commands (`start`, `--replay`, `--demo`, `doctor`) with graceful shutdown.
- **Files:** `src/server/app.ts`, `src/cli.ts`, `test/server.test.ts`.
- **Steps:**
  1. Implement `createApp()` routes: `GET /feeds/:feedId` (`X-Yoink-State`, `X-Yoink-Age-Sec`, `X-Yoink-Budget-Remaining`, `Cache-Control: no-store`), `GET /_yoink/status`, `GET /health`.
  2. Implement `src/cli.ts` (`#!/usr/bin/env node`) including `yoink doctor` (redacted URLs, header keys only, pacing summary, and aggregate override warnings) and `SIGINT`/`SIGTERM` cleanup.
- **Required Tests (`test/server.test.ts`):**
  - Verifies headers, `404`, `503` cold-miss reasons (including `pacing_wait`), retry deadlines, `remaining_credits` field consistency, and status demand isolation. Invoke doctor with two separately affordable overrides whose combined projection exceeds the hard cap. Assert the total, zero auto capacity, and the warning.
- **Exit Criteria:** `npm run typecheck && npm run build && npm test` green.

### Phase 6: Bundled 3-Credit Demo & Automated E2E Verification

- **Goal:** Ship the zero-API-key Milestone 1 verification demo and automate all five steps plus the independent healthy-feed idle test in CI.
- **Files:** `src/demo/mock-upstream.ts`, `src/demo/demo-config.ts`, `src/server/demo-routes.ts`, `test/demo-e2e.test.ts`.
- **Steps:**
  1. Implement the mock’s independent handler-entry counter (§8.2). Script observed arrivals 1/2/3 as valid v1, invalid severity, and valid v2 respectively. Separately support the always-healthy fixture in §8.4.
  2. Implement `demo-config.ts` (`max_credits: 3`, `window: "10m"`, `cost: 1`, `pacing_override: "10s"`, `idle_pause_after: "15s"`, `quarantine_backoff: "10m"`, `retention.allow_snapshot: true`).
  3. Implement `/demo/feed` and `/demo/status` static HTML views (zero external CDNs, explicit **Demo Pacing Override** badge, displays `remaining_credits`, `client_reads`, `upstream_calls`, `activity_state`, `freshness_state`, `quarantined_count`, `quarantine_backoff_remaining_ms`, `payload_age_sec`).
  4. Wire `yoink start --demo [--db <path>] [--reset]` using the ownership checks in §8.1. Expose observed mock arrivals in demo status independently of ledger and relay counters.
- **Required Tests (`test/demo-e2e.test.ts`):**
  - Automates the complete 5-step sequence: 10 concurrent reads (Call #1 -> v1, `remaining_credits: 2`) -> Call #2 malformed (`degraded`, `remaining_credits: 1`, quarantine backoff active) -> feed reads stop while `/_yoink/status` polls (`SLEEPING`, `remaining_credits: 1`) -> shutdown + reopen same DB (`remaining_credits: 1`) -> new read serves v1 (`degraded`), wakes feed, spends Call #3 -> v2 (`fresh`, `remaining_credits: 0`).
  - Run §8.4 in a separate clean fixture. Assert actual HTTP arrivals at the mock, the active control, an idle period across three refresh intervals, and one wake-up refresh.
  - Start demo with an existing live or unmarked DB, first normally and then with reset. Both exits are nonzero and leave the ledger, schema, markers, and sentinel snapshot intact. Test a new custom demo path, an ordinary restart preserving arrivals, and a verified reset returning the script to arrival 1. In a separate fixture, leave a committed reservation unsent and assert that it does not advance the mock’s counter.
- **Exit Criteria:** Both demo tests, the ownership/reset cases and the manual browser walkthrough pass.

### Phase 7: Portable Disk Snapshots, `--replay` Mode, Live NOAA Check & Launch README

- **Goal:** Complete deterministic `--replay` fixtures, verify the NOAA example against a real NWS response, and ship a credible launch README.
- **Files:** `src/storage/snapshots.ts`, `test/replay.test.ts`, `examples/noaa-weather.yoink.yaml`, `README.md`.
- **Steps:**
  1. Implement `DiskSnapshotStore` (`{ feed_id, captured_at_ms, payload }`, atomic `write temp -> renameSync`, writes allowed only for reusable payloads with retention enabled; removal still runs when required by §5.6).
  2. Wire the disk store into replay and authorized cold-start fallback. Reconcile retention changes and durable reuse blocks **before** any hydration or fixture serving. Return a cached item only if its feed identity, timestamp, and top-level shape match the configured contract.
  3. Check `headline`, `expires`, and `geometry` against the NWS published schema and a nonempty live alerts response. Finalize the Phase 1 NOAA example. Exercise `yoink doctor`, `yoink start`, and `yoink start --replay`. Keep CI deterministic with committed fixtures.
  4. Write `README.md`:
     - Opening 500-call hook and precise core guarantee.
     - Zero-API-key `npm run demo` walkthrough, a separate description of the healthy idle-pause test, and the difference between reserved credits and observed mock arrivals.
     - NOAA GeoJSON example + committed snapshot fixtures for CI (`--replay`).
     - Architecture highlights (named weighted budgets, `target_utilization` formula, idle-pause behavior on single vs. shared budgets, typed contracts, honest headers).
     - Concise **Why Not Nginx, KrakenD, or WireMock?** section below the demo + Explicit Non-Goals + Node 24/26 LTS & `node:sqlite` Stability 1.2 RC note.
- **Required Tests (`test/replay.test.ts`):**
  - With retention enabled a reusable result writes an atomic snapshot. With retention disabled, reusable payloads are RAM-only. Seed a prior SQLite payload and snapshot while retention is enabled, switch it off, and restart independently in live and replay modes. Before the first read, the old payload and snapshot must be gone and the quota usage unchanged. Replay returns 503.
  - Persist a reusable response, then return `no-store`. Test live reads, reopen, replay, and cold fallback. The prior fixture and the restricted body must both be unavailable. Simulate interrupted cleanup with a durable reuse block plus a leftover disk file. A deletion failure must keep the feed closed. Verify recovery with a later cacheable valid response.
  - `--replay` serves identical bytes with `X-Yoink-State: snapshot` and makes **0** upstream `fetch` calls.
  - Fresh DB + committed disk snapshot + failing upstream falls back to `200` (`snapshot`); missing snapshot returns `503`.
- **Exit Criteria:** Full GitHub Actions CI matrix (Node 24 LTS & Node `26.15.0` LTS) green across `typecheck`, `build`, and all 8 test suites.

---

## 11. Deferred to v0.2+ (Do Not Implement in v0.1)

- `FeatureCollection` wrapper reconstruction for geospatial outputs
- `contract.on_invalid_item: drop` with configurable max drop ratio
- Dynamic pacing that spends banked idle credits faster on a single feed
- Multi-feed production admin dashboard UI (beyond `--demo`'s two HTML routes)
- Prometheus `/metrics` exporter
- Multi-frame rolling ring-buffer playback
- JSONPath / JMESPath expression engine
- Distributed Redis/PostgreSQL ledger backend
