# yoinked-relay (`yoink`)

[![CI](https://github.com/JonnySalami/yoinked-relay/actions/workflows/ci.yml/badge.svg)](https://github.com/JonnySalami/yoinked-relay/actions/workflows/ci.yml)

> **"I have 500 calls a day. Ten people can open my dashboard, and I want fresh data while they're watching."**

`yoinked-relay` is a zero-infrastructure, budget-aware outbound HTTP `GET` relay for read-heavy third-party APIs (geospatial feeds, weather alerts, telemetry, market data, public civic datasets). It keeps shared upstream quotas within a persistent rolling credit cap, pauses polling when nobody is reading, shapes and validates upstream JSON before caching, and supports single-flag deterministic `--replay` for CI and demos.

## Core Guarantee

**YOINK reserves the configured cost of every outbound attempt before sending it.** For a named budget, the sum of reservations in the rolling window `(now - window, now]` cannot exceed `max_credits` under a stable budget configuration, an intact SQLite ledger, and an accurate system clock. All feeds sharing the same provider quota must use the same named budget. Calls made outside YOINK and differences between configured feed costs and upstream provider billing are outside this accounting boundary. An unused reservation left behind by a crash still counts until its rolling window expires.

---

## Quickstart: Zero-API-Key 3-Credit Demo (`npm run demo`)

Run the bundled verification demo without any external API keys:

```bash
npm install
npm run demo -- --reset
```

The demo launches a local scripted mock upstream alongside the relay on `http://127.0.0.1:8787` with a **3-credit / 10-minute** budget (`demo_budget`), a **10s Demo Pacing Override** on `demo_alerts` (explicitly labeled as a demo override — production feeds use weighted round-robin pacing), `idle_pause_after: 15s`, `quarantine_backoff: 10m`, and `retention.allow_snapshot: true`.

### 5-Step Verification Walkthrough

1. **Fan-out coalescing:** Open `http://127.0.0.1:8787/demo/status` in 1 tab and `http://127.0.0.1:8787/demo/feed` in 5–10 tabs. Cold start coalesces into a single upstream request (`remaining_credits: 2`, `demo.mock_arrivals: 1`, `X-Yoink-State: fresh`, v1 *Flood Watch* + *Wind Advisory* displayed across all tabs while `client_reads` climbs).
2. **Whole-feed quarantine without crashing (~10s later):** Arrival #2 returns malformed GeoJSON (`"severity": 42`). YOINK quarantines the response (`remaining_credits: 1`, `demo.mock_arrivals: 2`, `quarantined_count: 1`, `freshness_state: degraded`) and keeps all feed tabs alive serving v1 with climbing `X-Yoink-Age-Sec`.
3. **Sleep transition:** Close every `/demo/feed` tab while keeping `/demo/status` open. Status and health routes never create feed demand; after 15 seconds without feed reads, `activity_state` transitions to `SLEEPING` with 1 credit remaining.
4. **Restart persistence:** Press `Ctrl+C` and restart without `--reset` (`npm run demo`) before the 10-minute rolling window expires. `/demo/status` still shows `remaining_credits: 1`, `demo.mock_arrivals: 2`, and `SLEEPING`, while the in-memory quarantine backoff has cleared and persisted pacing/ledger state remains in force.
5. **Wake and recover:** Open a `/demo/feed` tab. It immediately serves preserved v1 as `degraded` and triggers an eligible background refresh (the 15s idle period already exceeded the 10s pacing interval). Arrival #3 returns valid v2 (*Severe Thunderstorm Warning*), and subsequent reads show `fresh` with `remaining_credits: 0`.

### Independent Healthy-Feed Idle-Pause Proof

Because Step 3 of the walkthrough overlaps with quarantine backoff, [test/demo-e2e.test.ts](./test/demo-e2e.test.ts) also runs an independent healthy-feed acceptance test (spec §8.4) against a separate always-healthy local mock (`10` credits / `10m`, `pacing_override: 10s`, `idle_pause_after: 3s`, `0` backoff). It proves active polling runs while watched (`0s–10s`), stops sending across three refresh intervals while idle (`13s–45s`, even as `/_yoink/status` and `/health` are polled every second), and resumes on wake at `45s`.

### Accounting Counters Explained

- **Reserved credits (`used_credits` / `remaining_credits`):** Durable SQLite rows in `budget_reservations` committed *before* `fetch()`. They persist across restarts and crashes until their rolling window expires.
- **`upstream_calls`:** In-memory count of transport `fetch()` invocations executed by the current relay process.
- **`demo.mock_arrivals`:** Independent persisted counter incremented once at the demo mock's HTTP handler entry before generating a response. A reserved credit that never reached the mock (for example due to a crash before send) consumes a credit without advancing `demo.mock_arrivals`.

---

## Real-World Example: NOAA Weather Alerts & Deterministic `--replay`

[examples/noaa-weather.yoink.yaml](./examples/noaa-weather.yoink.yaml) shapes the National Weather Service GeoJSON alerts feed (`https://api.weather.gov/alerts/active?area=CA`), keeping `properties.id`, `properties.event`, `properties.severity`, `properties.headline`, `properties.expires`, and sibling `geometry` (`type: "json"`) while stripping unrequested fields.

```bash
# Build the CLI
npm run build

# Validate YAML, ${ENV_VAR} interpolation, writability, and pacing plans (never reserves credits)
node dist/cli.js doctor --config examples/noaa-weather.yoink.yaml

# Start live relay (writes atomic snapshots to ./data/snapshots/weather_alerts.json when allow_snapshot: true)
node dist/cli.js start --config examples/noaa-weather.yoink.yaml

# Deterministic offline CI / demo replay (0 upstream HTTP calls, X-Yoink-State: snapshot)
node dist/cli.js start --replay --config examples/noaa-weather.yoink.yaml
```

For deterministic CI suites, commit a captured `{ feed_id, captured_at_ms, payload }` snapshot JSON into your test fixture directory and point `--replay` at it. `--replay` makes zero outbound `fetch()` calls, bypasses demand tracking, enforces retention and `reuse_blocked` guards, and verifies top-level `root_type` compatibility before serving `200 OK` with `X-Yoink-State: snapshot`.

---

## Architecture Highlights

- **Shared Named Weighted Budgets & Pacing Formula:** Feeds sharing a provider quota attach to one named budget. Active feeds split into fixed-interval overrides and weighted automatic feeds:
  ```text
  target_credits              = max_credits * target_utilization
  override_projected_credits  = sum(ceil(window_ms / override_ms) * cost)
  auto_target_credits         = max(0, target_credits - override_projected_credits)
  active_round_cost           = sum(cost for each active auto feed)
  computed_round_interval_ms  = ceil(window_ms * active_round_cost / auto_target_credits)
  ```
  `target_utilization` defaults to `0.9` to preserve headroom. If active overrides consume `target_credits`, automatic feeds suspend cleanly (`no_auto_capacity`) rather than overspending; the SQLite rolling ledger remains the hard cap for all attempts.
- **Honest Idle-Pause Semantics:** On a single feed, idle pause prevents off-hours quota waste without accelerating its active interval. On a shared budget, an idle feed drops out of `active_round_cost`, allowing remaining active sibling feeds to refresh more frequently. Dynamic pacing that spends banked idle credits faster on a single feed is deferred to v0.2.
- **Typed Contract Firewall & Storage Compliance:** Every reusable `2xx` response is size-bounded (`max_body_bytes` via `Content-Length` and streaming byte counts), parsed as JSON, and checked against an explicit `yoink.root` + `yoink.root_type` (`array` or `object`) and typed fields (`string`, finite `number`, `boolean`, `json`, `optional`, `nullable`). Missing root keys quarantine even when `contract.min_items: 0`, whereas an explicit empty array (`[]`) passes. Any upstream response carrying `Cache-Control: no-store` is discarded unread, sets durable `reuse_blocked = 1`, wipes cached copies and owned snapshots, and returns `503 storage_restricted` until a later cacheable, contract-valid response recovers the feed.
- **Honest Diagnostic Headers & Demand Isolation:** Every `200 OK` response from `GET /feeds/:feedId` sets:
  - `Content-Type: application/json; charset=utf-8`
  - `X-Yoink-State: fresh | stale | degraded | snapshot`
  - `X-Yoink-Age-Sec: <non-negative integer>`
  - `X-Yoink-Budget-Remaining: <non-negative integer>`
  - `Cache-Control: no-store`
  
  `GET /_yoink/status` and `GET /health` never update `last_read_at` or wake a `SLEEPING` feed.
  `/health` is a readiness signal, not a liveness probe: it returns `503` while the most recent ledger write failed, so do not use it to decide whether to restart the process.
- **Secret Safety:** `${ENV_VAR}` placeholders in `upstream` and `headers` fail fast at boot when unset or empty; `yoink doctor` redacts all query parameter values (`[REDACTED]`) and prints header key names only.

---

## Why Not Nginx, KrakenD, or WireMock?

- **Nginx / Caddy / Varnish:** Battle-tested HTTP caches with `stale-if-error`, but no persistent shared weighted credit ledgers, demand-driven idle pause across sibling feeds, or typed JSON payload firewalls.
- **Kong / KrakenD:** Full API gateways designed primarily around inbound routing or multi-component deployments; KrakenD's OSS cache is in-memory and resets on process restart.
- **WireMock / Hoverfly:** Record/replay test harnesses, not production outbound quota pacers.
- **yoinked-relay:** Combines persistent SQLite credit reservations, demand-aware weighted pacing, typed schema quarantine, and single-flag `--replay` in one self-contained TypeScript runtime.

---

## Explicit Non-Goals (v0.1)

- **Read-only `GET` feeds only:** Not built for mutating `POST`/`PUT`/`PATCH`/`DELETE` workflows.
- **Single-instance local persistence:** Backed by local SQLite (WAL + `synchronous=FULL`, 250 ms busy timeout, fail-closed on lock/ledger errors). Multi-replica distributed quota sharing is out of scope for v0.1.
- **Cacheable feeds only:** Upstream `Cache-Control: no-store` responses are never cached or served from prior snapshots; disk snapshots also require explicit `retention.allow_snapshot: true`.
- **Zero automatic in-flight retries:** Each credit grant issues one `GET` with `redirect: "manual"`. Failed attempts preserve authorized prior payloads as `degraded` and retry only after pacing intervals and applicable `429`/`503` or quarantine backoffs elapse.

---

## Runtime Requirements & `node:sqlite` Status

- **Node.js `>=24.0.0`** (CI tests both Node `24` LTS and Node `26.15.0` LTS).
- Uses Node's built-in **`node:sqlite`** exclusively (no native addons such as `better-sqlite3` or `sqlite3`). Note that `node:sqlite` is **Stability 1.2 (Release Candidate)** in Node 26; `yoinked-relay` resolves `sqlite.Database ?? sqlite.DatabaseSync` so it runs cleanly across both Node 24 LTS and Node 26 LTS.

## Development Commands

```bash
npm run typecheck   # Strict TypeScript check across src/ and test/
npm run build       # Compile src/ to dist/
npm test            # Run all Vitest suites
npm run demo        # Launch bundled 3-credit demo (add `-- --reset` for a fresh run)
```
