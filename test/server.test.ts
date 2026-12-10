import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CliUsageError,
  parseCliArgs,
  runCli,
  runDoctor,
  startRelayServer,
  type RunningRelayHandle,
  type StartDemoCommand,
} from "../src/cli.js";
import { parseConfig } from "../src/config/schema.js";
import { RelayEngine, type FetchLike } from "../src/engine/relay.js";
import type { TimerAdapter, TimerHandle } from "../src/engine/scheduler.js";
import { BudgetLedger } from "../src/ledger/budget-ledger.js";
import { openDatabase, type SqliteDatabase } from "../src/ledger/db.js";
import { createApp } from "../src/server/app.js";
import { InMemorySnapshotStore } from "../src/storage/snapshots.js";

class ManualClock implements TimerAdapter {
  private currentMs: number;
  private nextId = 1;

  constructor(startMs = 1_000_000) {
    this.currentMs = startMs;
  }

  now(): number {
    return this.currentMs;
  }

  advance(deltaMs: number): void {
    this.currentMs += deltaMs;
  }

  setTimeout(_fn: () => void, _delayMs: number): TimerHandle {
    return this.nextId++;
  }

  clearTimeout(_handle: TimerHandle): void {}

  setInterval(_fn: () => void, _intervalMs: number): TimerHandle {
    return this.nextId++;
  }

  clearInterval(_handle: TimerHandle): void {}
}

const openDbs: SqliteDatabase[] = [];
const openEngines: RelayEngine[] = [];
const openHandles: RunningRelayHandle[] = [];
const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "yoink-server-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (openHandles.length > 0) {
    const h = openHandles.pop();
    if (h) {
      await h.close();
    }
  }
  while (openEngines.length > 0) {
    const e = openEngines.pop();
    if (e) {
      await e.stop();
    }
  }
  while (openDbs.length > 0) {
    const db = openDbs.pop();
    try {
      db?.close();
    } catch {
      // Ignore already closed db
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function makeConfig(overrides: Record<string, unknown> = {}) {
  return parseConfig({
    server: {
      host: "127.0.0.1",
      port: 0,
      db_path: ":memory:",
      snapshot_dir: "./data/snapshots",
    },
    budgets: {
      primary: {
        max_credits: 10,
        window: "10m",
        target_utilization: 0.9,
      },
    },
    feeds: {
      alerts: {
        upstream: "https://upstream.test/alerts",
        budget: "primary",
        cost: 1,
        timeout_ms: 8000,
        idle_pause_after: "5m",
        quarantine_backoff: "60s",
        pacing_override: "10s",
        retention: { allow_snapshot: false },
        yoink: {
          root: "items",
          root_type: "array",
          fields: {
            id: { path: "id", type: "string" },
            title: { path: "title", type: "string" },
          },
        },
        contract: { min_items: 0 },
      },
    },
    ...overrides,
  });
}

describe("Hono HTTP app (/feeds/:feedId, /_yoink/status, /health)", () => {
  it("serves 200 with required X-Yoink-* headers, 404 for unknown feed, and 503 with pacing_wait + rounded-up Retry-After", async () => {
    const clock = new ManualClock(100_000);
    const db = openDatabase(":memory:");
    openDbs.push(db);
    const ledger = new BudgetLedger(db, { now: () => clock.now() });
    const snapshots = new InMemorySnapshotStore();

    let upstreamStatus = 500;
    const fetchImpl: FetchLike = async () => {
      if (upstreamStatus !== 200) {
        return new Response("upstream down", { status: upstreamStatus });
      }
      return new Response(
        JSON.stringify({ items: [{ id: "1", title: "Flood Watch" }] }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      );
    };

    const config = makeConfig();
    const engine = new RelayEngine({
      config,
      ledger,
      snapshotStore: snapshots,
      timers: clock,
      fetchImpl,
    });
    openEngines.push(engine);
    const app = createApp(engine);

    // 404 on unknown feed
    const notFound = await app.request("/feeds/does_not_exist");
    expect(notFound.status).toBe(404);
    expect(notFound.headers.get("content-type")).toBe(
      "application/json; charset=utf-8",
    );
    expect(await notFound.json()).toEqual({
      error: "Unknown feed",
      feed: "does_not_exist",
    });

    // Cold miss -> 503 upstream_failed with Retry-After: 10 (10_000 ms pacing)
    const coldFail = await app.request("/feeds/alerts");
    expect(coldFail.status).toBe(503);
    expect(coldFail.headers.get("retry-after")).toBe("10");
    expect(coldFail.headers.get("cache-control")).toBe("no-store");
    expect(await coldFail.json()).toMatchObject({
      reason: "upstream_failed",
      feed: "alerts",
    });

    // Second read 1500ms later -> 503 pacing_wait with rounded-up Retry-After: 9 (8500ms -> ceil = 9s)
    clock.advance(1_500);
    const pacingMiss = await app.request("/feeds/alerts");
    expect(pacingMiss.status).toBe(503);
    expect(pacingMiss.headers.get("retry-after")).toBe("9");
    expect(await pacingMiss.json()).toMatchObject({
      reason: "pacing_wait",
      feed: "alerts",
    });

    // Advance past 10s interval and recover -> 200 OK with exact §6.5 headers
    clock.advance(8_500); // now = 110_000
    upstreamStatus = 200;
    const okRes = await app.request("/feeds/alerts");
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get("content-type")).toBe(
      "application/json; charset=utf-8",
    );
    expect(okRes.headers.get("x-yoink-state")).toBe("fresh");
    expect(okRes.headers.get("x-yoink-age-sec")).toBe("0");
    expect(okRes.headers.get("x-yoink-budget-remaining")).toBe("8");
    expect(okRes.headers.get("cache-control")).toBe("no-store");
    expect(await okRes.json()).toEqual([{ id: "1", title: "Flood Watch" }]);

    // Advance 5.4s -> warm read reports ageSec: 5
    clock.advance(5_400);
    const warmRes = await app.request("/feeds/alerts");
    expect(warmRes.status).toBe(200);
    expect(warmRes.headers.get("x-yoink-state")).toBe("fresh");
    expect(warmRes.headers.get("x-yoink-age-sec")).toBe("5");
  });

  it("keeps /_yoink/status and /health demand-isolated, uses canonical remaining_credits, and supports demoStatusProvider", async () => {
    const clock = new ManualClock(50_000);
    const db = openDatabase(":memory:");
    openDbs.push(db);
    const ledger = new BudgetLedger(db, { now: () => clock.now() });
    const snapshots = new InMemorySnapshotStore();

    const engine = new RelayEngine({
      config: makeConfig(),
      ledger,
      snapshotStore: snapshots,
      mode: "demo",
      timers: clock,
    });
    openEngines.push(engine);

    const app = createApp(engine, {
      demoStatusProvider: () => ({ mock_arrivals: 2 }),
    });

    clock.advance(12_000);

    // Poll /health and /_yoink/status multiple times
    const healthRes = await app.request("/health");
    expect(healthRes.status).toBe(200);
    expect(await healthRes.json()).toEqual({
      status: "ok",
      mode: "demo",
      uptime_sec: 12,
    });

    const statusRes1 = await app.request("/_yoink/status");
    const statusRes2 = await app.request("/_yoink/status");
    expect(statusRes1.status).toBe(200);
    expect(statusRes2.status).toBe(200);

    const body = (await statusRes2.json()) as Record<string, unknown>;
    expect(body.mode).toBe("demo");
    expect(body.now_ms).toBe(62_000);
    expect(body.uptime_sec).toBe(12);
    expect(body.demo).toEqual({ mock_arrivals: 2 });

    const budgets = body.budgets as Record<string, Record<string, unknown>>;
    expect(budgets.primary).toMatchObject({
      max_credits: 10,
      window_ms: 600_000,
      target_utilization: 0.9,
      used_credits: 0,
      remaining_credits: 10,
      active_round_cost: 0,
      override_projected_credits: 0,
      auto_target_credits: 9,
      projected_hard_cap_headroom: 10,
      computed_round_interval_ms: null,
      backoff_remaining_ms: 0,
    });
    // Canonical field name check: remaining_credits only, never credits_remaining
    expect("credits_remaining" in (budgets.primary ?? {})).toBe(false);

    // Feed must remain SLEEPING with 0 client_reads and null last_read_at_ms
    const feeds = body.feeds as Record<string, Record<string, unknown>>;
    expect(feeds.alerts).toMatchObject({
      activity_state: "SLEEPING",
      freshness_state: "unavailable",
      payload_age_sec: null,
      client_reads: 0,
      upstream_calls: 0,
    });
    expect(engine.scheduler.getLastReadAtMs("alerts")).toBeNull();
  });
});

describe("CLI parsing, yoink doctor diagnostics, and server lifecycle", () => {
  it("parses start (--config, --replay, --demo), doctor, and rejects conflicting flags", () => {
    expect(parseCliArgs(["start", "--config", "./yoink.yaml"])).toEqual({
      kind: "start",
      mode: "live",
      configPath: "./yoink.yaml",
    });

    expect(
      parseCliArgs(["start", "--replay", "--config", "./yoink.yaml"]),
    ).toEqual({
      kind: "start",
      mode: "replay",
      configPath: "./yoink.yaml",
    });

    expect(
      parseCliArgs([
        "start",
        "--demo",
        "--port",
        "9090",
        "--db",
        "./tmp/demo.db",
        "--reset",
      ]),
    ).toEqual({
      kind: "start",
      mode: "demo",
      port: 9090,
      dbPath: "./tmp/demo.db",
      reset: true,
    });

    expect(parseCliArgs(["doctor", "--config", "./yoink.yaml"])).toEqual({
      kind: "doctor",
      configPath: "./yoink.yaml",
    });

    expect(() => parseCliArgs(["start", "--demo", "--replay"])).toThrow(
      CliUsageError,
    );
    expect(() =>
      parseCliArgs(["start", "--config", "./yoink.yaml", "--reset"]),
    ).toThrow(CliUsageError);
    expect(() =>
      parseCliArgs(["start", "--demo", "--port", "99999"]),
    ).toThrow(CliUsageError);
  });

  it("invokes the Phase 6 demoRunner hook cleanly from runCli()", async () => {
    let received: StartDemoCommand | null = null;
    const code = await runCli(
      ["start", "--demo", "--port", "8888", "--reset"],
      {
        demoRunner: async (cmd) => {
          received = cmd;
          return 0;
        },
      },
    );
    expect(code).toBe(0);
    expect(received).toEqual({
      kind: "start",
      mode: "demo",
      port: 8888,
      dbPath: "./data/demo-yoink.db",
      reset: true,
    });
  });

  it("yoink doctor warns on two separately affordable overrides exceeding hard cap, redacts secrets, and never reserves credits", () => {
    const dir = createTempDir();
    const dbPath = join(dir, "never-created.db");
    const snapDir = join(dir, "snapshots");
    const configPath = join(dir, "combined-overrides.yaml");

    writeFileSync(
      configPath,
      `
server:
  host: "127.0.0.1"
  port: 8787
  db_path: ${JSON.stringify(dbPath)}
  snapshot_dir: ${JSON.stringify(snapDir)}

budgets:
  hourly:
    max_credits: 100
    window: "1h"
    target_utilization: 0.9

feeds:
  ov_a:
    upstream: "https://api.example.com/a?api_key=\${SECRET_QUERY_VAL}&region=us"
    budget: "hourly"
    cost: 1
    idle_pause_after: "5m"
    pacing_override: "60s"
    headers:
      Authorization: "Bearer \${SECRET_BEARER_TOKEN}"
      X-Client: "yoink-test"
    yoink:
      root: "items"
      root_type: "array"
      fields:
        id: { path: "id", type: "string" }
  ov_b:
    upstream: "https://api.example.com/b?token=\${SECRET_QUERY_VAL}"
    budget: "hourly"
    cost: 1
    idle_pause_after: "5m"
    pacing_override: "60s"
    yoink:
      root: "items"
      root_type: "array"
      fields:
        id: { path: "id", type: "string" }
  auto_feed:
    upstream: "https://api.example.com/auto"
    budget: "hourly"
    cost: 1
    idle_pause_after: "5m"
    yoink:
      root: "items"
      root_type: "array"
      fields:
        id: { path: "id", type: "string" }
`,
      "utf8",
    );

    const report = runDoctor(configPath, {
      env: {
        SECRET_QUERY_VAL: "super-secret-query-999",
        SECRET_BEARER_TOKEN: "ultra-secret-bearer-888",
      },
    });

    expect(report.ok).toBe(true);
    expect(report.exitCode).toBe(0);

    // Doctor must NEVER create or mutate the SQLite database or reserve credits
    expect(existsSync(dbPath)).toBe(false);

    // Combined override math: each override is 60 (individually <= 100), combined is 120 (> 100 hard cap, auto capacity 0)
    const hourlyReport = report.budgets?.hourly;
    expect(hourlyReport?.single_feed.ov_a?.override_projected_credits).toBe(60);
    expect(hourlyReport?.single_feed.ov_b?.override_projected_credits).toBe(60);
    expect(hourlyReport?.all_active).toMatchObject({
      override_projected_credits: 120,
      target_credits: 90,
      auto_target_credits: 0,
      projected_hard_cap_headroom: 0,
      computed_round_interval_ms: null,
      no_auto_capacity: true,
    });

    // Warnings for both hard-cap overrun and zero auto capacity
    expect(report.warnings.some((w) => /exceed hard cap max_credits/i.test(w))).toBe(true);
    expect(report.warnings.some((w) => /zero target capacity.*no_auto_capacity/i.test(w))).toBe(true);
    expect(report.output).toContain("override_projected_credits=120");
    expect(report.output).toContain("auto_target_credits=0");
    expect(report.output).toContain("WARNING");

    // Secret redaction: redacted query params & header keys ONLY; resolved secrets NEVER appear
    expect(report.output).toContain(
      "https://api.example.com/a?api_key=[REDACTED]&region=[REDACTED]",
    );
    expect(report.output).toContain("Authorization, X-Client");
    expect(report.output).not.toContain("super-secret-query-999");
    expect(report.output).not.toContain("ultra-secret-bearer-888");
    expect(report.output).not.toContain("yoink-test");

    // Missing env var fails doctor with exitCode 1
    const missingEnv = runDoctor(configPath, { env: {} });
    expect(missingEnv.ok).toBe(false);
    expect(missingEnv.exitCode).toBe(1);
    expect(missingEnv.output).toContain("SECRET_QUERY_VAL");
  });

  it("yoink doctor exits 1 if snapshot_dir collides with a regular file", () => {
    const dir = createTempDir();
    const notADir = join(dir, "file-not-dir");
    writeFileSync(notADir, "occupied", "utf8");
    const configPath = join(dir, "bad-path.yaml");

    writeFileSync(
      configPath,
      `
server:
  db_path: ${JSON.stringify(join(dir, "ok.db"))}
  snapshot_dir: ${JSON.stringify(notADir)}
budgets:
  b1: { max_credits: 10, window: "10m" }
feeds:
  f1:
    upstream: "https://api.example.com/feed"
    budget: "b1"
    cost: 1
    idle_pause_after: "5m"
    yoink:
      root: "items"
      root_type: "array"
      fields:
        id: { path: "id", type: "string" }
`,
      "utf8",
    );

    const result = runDoctor(configPath);
    expect(result.ok).toBe(false);
    expect(result.exitCode).toBe(1);
    expect(result.errors.some((e) => /not a directory/i.test(e))).toBe(true);
  });

  it("starts and gracefully closes an HTTP server via startRelayServer()", async () => {
    const dir = createTempDir();
    const config = makeConfig({
      server: {
        host: "127.0.0.1",
        port: 0,
        db_path: join(dir, "live.db"),
        snapshot_dir: join(dir, "snapshots"),
      },
    });

    const handle = await startRelayServer(config, {
      mode: "live",
      fetchImpl: async () =>
        new Response(
          JSON.stringify({ items: [{ id: "live-1", title: "OK" }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    });
    openHandles.push(handle);

    const baseUrl = `http://${handle.host}:${handle.port}`;
    const health = await fetch(`${baseUrl}/health`);
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ status: "ok", mode: "live" });

    const feedRes = await fetch(`${baseUrl}/feeds/alerts`);
    expect(feedRes.status).toBe(200);
    expect(feedRes.headers.get("x-yoink-state")).toBe("fresh");
    expect(await feedRes.json()).toEqual([{ id: "live-1", title: "OK" }]);

    // Graceful close stops timers, closes HTTP server, drains in-flight, and closes SQLite cleanly
    await handle.close();
    openHandles.pop();
  });

  it("clamps 503 Retry-After headers to >= 1 second and reconciles allow_snapshot=false before serving in --replay mode", async () => {
    // 1. Defensive Retry-After >= 1 clamp in app.ts
    const fakeEngine = {
      readFeed: async () => ({
        kind: "unavailable" as const,
        feedId: "alerts",
        status: 503 as const,
        reason: "pacing_wait" as const,
        error: "pacing",
        retryAfterSec: 0,
      }),
      getStatus: () => ({
        mode: "live" as const,
        now_ms: 0,
        uptime_sec: 0,
        budgets: {},
        feeds: {},
      }),
    } as unknown as RelayEngine;

    const app = createApp(fakeEngine);
    const res503 = await app.request("/feeds/alerts");
    expect(res503.status).toBe(503);
    expect(res503.headers.get("retry-after")).toBe("1");

    // 2. startRelayServer in --replay mode reconciles retention before serving
    const dir = createTempDir();
    const dbPath = join(dir, "replay-reconcile.db");

    // Seed prior SQLite payload & snapshot when retention was previously enabled
    const seedDb = openDatabase(dbPath);
    try {
      const seedLedger = new BudgetLedger(seedDb, { now: () => 1_000 });
      seedLedger.upsertFeedState({
        feedId: "alerts",
        allowSnapshot: true,
        lastValidPayload: '[{"id":"old","title":"Stale"}]',
        lastValidAtMs: 1_000,
        lastAttemptAtMs: 1_000,
        lastAttemptStatus: "ok",
      });
    } finally {
      seedDb.close();
    }

    const snapshots = new InMemorySnapshotStore();
    snapshots.seedRaw("alerts", {
      feed_id: "alerts",
      captured_at_ms: 1_000,
      payload: [{ id: "old", title: "Stale" }],
    });

    const replayConfig = makeConfig({
      server: {
        host: "127.0.0.1",
        port: 0,
        db_path: dbPath,
        snapshot_dir: join(dir, "snapshots"),
      },
    });

    const handle = await startRelayServer(replayConfig, {
      mode: "replay",
      snapshotStore: snapshots,
    });
    openHandles.push(handle);

    // Snapshot & SQLite payload must ALREADY be cleared BEFORE the first HTTP request
    expect(snapshots.hasRecord("alerts")).toBe(false);
    const checkLedger = new BudgetLedger(handle.db);
    expect(checkLedger.getFeedState("alerts")?.last_valid_payload).toBeNull();

    const replayRes = await fetch(
      `http://${handle.host}:${handle.port}/feeds/alerts`,
    );
    expect(replayRes.status).toBe(503);
    expect(await replayRes.json()).toMatchObject({
      reason: "retention_disabled",
      feed: "alerts",
    });

    await handle.close();
    openHandles.pop();
  });
});
