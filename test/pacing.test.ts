import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { parseConfig, type NormalizedConfig } from "../src/config/schema.js";
import {
  RelayEngine,
  STALE_GRACE_MS,
  hasNoStoreDirective,
  type FetchLike,
} from "../src/engine/relay.js";
import {
  planBudget,
  type TimerAdapter,
  type TimerHandle,
} from "../src/engine/scheduler.js";
import { BudgetLedger } from "../src/ledger/budget-ledger.js";
import { openDatabase, type SqliteDatabase } from "../src/ledger/db.js";
import { createApp } from "../src/server/app.js";
import { InMemorySnapshotStore, type SnapshotStore } from "../src/storage/snapshots.js";

interface ScheduledTask {
  id: number;
  runAtMs: number;
  intervalMs: number | null;
  fn: () => void;
  cancelled: boolean;
}

class FakeTimerAdapter implements TimerAdapter {
  private currentMs: number;
  private nextId = 1;
  private tasks = new Map<number, ScheduledTask>();

  constructor(startMs = 1_000_000) {
    this.currentMs = startMs;
  }

  now(): number {
    return this.currentMs;
  }

  setTimeout(fn: () => void, delayMs: number): TimerHandle {
    const id = this.nextId++;
    this.tasks.set(id, {
      id,
      runAtMs: this.currentMs + Math.max(0, delayMs),
      intervalMs: null,
      fn,
      cancelled: false,
    });
    return id;
  }

  clearTimeout(handle: TimerHandle): void {
    const task = this.tasks.get(handle as number);
    if (task) {
      task.cancelled = true;
      this.tasks.delete(task.id);
    }
  }

  setInterval(fn: () => void, intervalMs: number): TimerHandle {
    const id = this.nextId++;
    this.tasks.set(id, {
      id,
      runAtMs: this.currentMs + Math.max(1, intervalMs),
      intervalMs: Math.max(1, intervalMs),
      fn,
      cancelled: false,
    });
    return id;
  }

  clearInterval(handle: TimerHandle): void {
    this.clearTimeout(handle);
  }

  async flushMicrotasks(rounds = 8): Promise<void> {
    for (let i = 0; i < rounds; i++) {
      await Promise.resolve();
    }
  }

  async advanceBy(deltaMs: number): Promise<void> {
    const targetMs = this.currentMs + deltaMs;
    await this.advanceTo(targetMs);
  }

  async advanceTo(targetMs: number): Promise<void> {
    if (targetMs < this.currentMs) {
      throw new Error("Cannot move FakeTimerAdapter backwards");
    }

    for (;;) {
      let earliest: ScheduledTask | null = null;
      for (const task of this.tasks.values()) {
        if (task.cancelled || task.runAtMs > targetMs) {
          continue;
        }
        if (
          earliest === null ||
          task.runAtMs < earliest.runAtMs ||
          (task.runAtMs === earliest.runAtMs && task.id < earliest.id)
        ) {
          earliest = task;
        }
      }

      if (earliest === null) {
        break;
      }

      this.currentMs = earliest.runAtMs;
      if (earliest.intervalMs !== null) {
        earliest.runAtMs = this.currentMs + earliest.intervalMs;
      } else {
        this.tasks.delete(earliest.id);
      }

      if (!earliest.cancelled) {
        earliest.fn();
        await this.flushMicrotasks();
      }
    }

    this.currentMs = targetMs;
    await this.flushMicrotasks();
  }
}

const openDbs: SqliteDatabase[] = [];
const openEngines: RelayEngine[] = [];
const openServers: Server[] = [];

function trackDb(db: SqliteDatabase): SqliteDatabase {
  openDbs.push(db);
  return db;
}

function trackEngine(engine: RelayEngine): RelayEngine {
  openEngines.push(engine);
  return engine;
}

afterEach(async () => {
  while (openEngines.length > 0) {
    const engine = openEngines.pop();
    if (engine) {
      await engine.stop();
    }
  }
  while (openServers.length > 0) {
    const server = openServers.pop();
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
  while (openDbs.length > 0) {
    const db = openDbs.pop();
    try {
      db?.close();
    } catch {
      // Ignore already-closed db
    }
  }
});

function jsonResponse(
  body: unknown,
  init: { status?: number; headers?: Record<string, string> } = {},
): Response {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: {
      "content-type": "application/json",
      ...(init.headers ?? {}),
    },
  });
}

function makeSimpleFeedSpec(overrides: Record<string, unknown> = {}) {
  return {
    upstream: "https://upstream.test/feed",
    budget: "main",
    cost: 1,
    timeout_ms: 8000,
    idle_pause_after: "5m",
    quarantine_backoff: "60s",
    retention: { allow_snapshot: true },
    yoink: {
      root: "items",
      root_type: "array",
      fields: {
        id: { path: "id", type: "string" },
        severity: { path: "severity", type: "string" },
      },
    },
    contract: { min_items: 0 },
    ...overrides,
  };
}

describe("weighted pacing and shared override capacity (§6.2)", () => {
  it("computes 1-credit + 5-credit shared budget intervals and replans immediately when heavy feed idles", async () => {
    const config: NormalizedConfig = parseConfig({
      budgets: {
        shared: {
          max_credits: 500,
          window: "24h",
          target_utilization: 0.9,
        },
      },
      feeds: {
        light: makeSimpleFeedSpec({
          budget: "shared",
          cost: 1,
          idle_pause_after: "30s",
        }),
        heavy: makeSimpleFeedSpec({
          budget: "shared",
          cost: 5,
          idle_pause_after: "10s",
        }),
      },
    });

    const timers = new FakeTimerAdapter(100_000);
    const db = trackDb(openDatabase(":memory:"));
    const ledger = new BudgetLedger(db, { now: () => timers.now() });
    const snapshots = new InMemorySnapshotStore();

    const fetchImpl: FetchLike = async () =>
      jsonResponse({ items: [{ id: "1", severity: "Low" }] });

    const engine = trackEngine(
      new RelayEngine({ config, ledger, snapshotStore: snapshots, timers, fetchImpl }),
    );
    engine.start();

    // Wake both feeds at t=100_000
    expect((await engine.readFeed("light")).kind).toBe("ok");
    expect((await engine.readFeed("heavy")).kind).toBe("ok");

    const bothActiveStatus = engine.getStatus();
    expect(bothActiveStatus.budgets.shared).toMatchObject({
      active_round_cost: 6,
      override_projected_credits: 0,
      auto_target_credits: 450,
      projected_hard_cap_headroom: 500,
      computed_round_interval_ms: 1_152_000, // 19m 12s
      used_credits: 6,
      remaining_credits: 494,
    });
    expect(bothActiveStatus.feeds.light?.effective_interval_ms).toBe(1_152_000);
    expect(bothActiveStatus.feeds.heavy?.effective_interval_ms).toBe(1_152_000);

    // Keep light active while heavy idles past 10s
    await timers.advanceBy(5_000);
    expect((await engine.readFeed("light")).kind).toBe("ok");
    await timers.advanceBy(6_000); // heavy last_read_at was 11s ago (>= 10s), light was 6s ago (< 30s)

    const lightOnlyStatus = engine.getStatus();
    expect(lightOnlyStatus.feeds.heavy?.activity_state).toBe("SLEEPING");
    expect(lightOnlyStatus.feeds.light?.activity_state).toBe("ACTIVE");
    expect(lightOnlyStatus.budgets.shared).toMatchObject({
      active_round_cost: 1,
      computed_round_interval_ms: 192_000, // 3m 12s
    });
    expect(lightOnlyStatus.feeds.light?.effective_interval_ms).toBe(192_000);
  });

  it("deducts combined override projections, suspends auto feeds on no_auto_capacity, and matches pure planBudget()", async () => {
    const config: NormalizedConfig = parseConfig({
      budgets: {
        hourly: {
          max_credits: 100,
          window: "1h",
          target_utilization: 0.9,
        },
      },
      feeds: {
        ov_a: makeSimpleFeedSpec({
          budget: "hourly",
          cost: 1,
          pacing_override: "60s",
          idle_pause_after: "5s",
        }),
        ov_b: makeSimpleFeedSpec({
          budget: "hourly",
          cost: 1,
          pacing_override: "60s",
          idle_pause_after: "30s",
        }),
        auto_feed: makeSimpleFeedSpec({
          budget: "hourly",
          cost: 1,
          idle_pause_after: "30s",
        }),
      },
    });

    const timers = new FakeTimerAdapter(10_000);
    const db = trackDb(openDatabase(":memory:"));
    const ledger = new BudgetLedger(db, { now: () => timers.now() });
    const snapshots = new InMemorySnapshotStore();

    let autoFetches = 0;
    const fetchImpl: FetchLike = async (url) => {
      if (String(url).includes("auto")) {
        autoFetches += 1;
      }
      return jsonResponse({ items: [{ id: "1", severity: "Info" }] });
    };
    config.feeds.auto_feed!.upstream = "https://upstream.test/auto";

    const engine = trackEngine(
      new RelayEngine({ config, ledger, snapshotStore: snapshots, timers, fetchImpl }),
    );
    engine.start();

    // Activate both overrides (60 + 60 = 120 projected > 90 target & > 100 hard cap)
    expect((await engine.readFeed("ov_a")).kind).toBe("ok");
    expect((await engine.readFeed("ov_b")).kind).toBe("ok");

    // Cold read on auto_feed must fail with 503 no_auto_capacity and spend 0 credits
    const autoDenied = await engine.readFeed("auto_feed");
    expect(autoDenied).toMatchObject({
      kind: "unavailable",
      status: 503,
      reason: "no_auto_capacity",
    });
    expect(autoFetches).toBe(0);

    const statusBoth = engine.getStatus();
    const expectedPlanBoth = planBudget(config.budgets.hourly!, [
      config.feeds.ov_a!,
      config.feeds.ov_b!,
      config.feeds.auto_feed!,
    ]);
    expect(expectedPlanBoth).toMatchObject({
      override_projected_credits: 120,
      auto_target_credits: 0,
      projected_hard_cap_headroom: 0,
      computed_round_interval_ms: null,
      no_auto_capacity: true,
    });
    expect(statusBoth.budgets.hourly).toMatchObject({
      override_projected_credits: expectedPlanBoth.override_projected_credits,
      auto_target_credits: expectedPlanBoth.auto_target_credits,
      projected_hard_cap_headroom: expectedPlanBoth.projected_hard_cap_headroom,
      computed_round_interval_ms: expectedPlanBoth.computed_round_interval_ms,
      used_credits: 2,
    });

    // Let ov_a idle after 5s -> only ov_b (60) + auto_feed active => auto_target = 30, interval = 120_000 ms
    await timers.advanceBy(6_000);
    const statusOne = engine.getStatus();
    const expectedPlanOne = planBudget(config.budgets.hourly!, [
      config.feeds.ov_b!,
      config.feeds.auto_feed!,
    ]);
    expect(expectedPlanOne).toMatchObject({
      override_projected_credits: 60,
      auto_target_credits: 30,
      projected_hard_cap_headroom: 40,
      computed_round_interval_ms: 120_000,
      no_auto_capacity: false,
    });
    expect(statusOne.budgets.hourly).toMatchObject({
      override_projected_credits: 60,
      auto_target_credits: 30,
      projected_hard_cap_headroom: 40,
      computed_round_interval_ms: 120_000,
    });
    // Auto feed automatically resumed eligibility upon replanning!
    expect(autoFetches).toBe(1);
    expect(statusOne.feeds.auto_feed?.freshness_state).toBe("fresh");
  });
});

describe("unified refresh gate, coalescing, RAM-only restart, and manual redirects (§6.3)", () => {
  it("coalesces 10 concurrent cold reads into 1 fetch and 1 credit", async () => {
    const config = parseConfig({
      budgets: { main: { max_credits: 10, window: "10m", target_utilization: 1.0 } },
      feeds: {
        alerts: makeSimpleFeedSpec({ pacing_override: "10s" }),
      },
    });

    const timers = new FakeTimerAdapter(50_000);
    const db = trackDb(openDatabase(":memory:"));
    const ledger = new BudgetLedger(db, { now: () => timers.now() });
    const snapshots = new InMemorySnapshotStore();

    let arrivals = 0;
    let releaseFetch!: () => void;
    const gate = new Promise<void>((r) => {
      releaseFetch = r;
    });

    const fetchImpl: FetchLike = async () => {
      arrivals += 1;
      await gate;
      return jsonResponse({ items: [{ id: "a1", severity: "High" }] });
    };

    const engine = trackEngine(
      new RelayEngine({ config, ledger, snapshotStore: snapshots, timers, fetchImpl }),
    );
    engine.start();

    const pending = Array.from({ length: 10 }, () => engine.readFeed("alerts"));
    await timers.flushMicrotasks();
    releaseFetch();
    const results = await Promise.all(pending);

    expect(arrivals).toBe(1);
    expect(ledger.getBudgetStats("main", 10, 600_000, timers.now()).usedCredits).toBe(1);
    for (const res of results) {
      expect(res).toMatchObject({
        kind: "ok",
        state: "fresh",
        budgetRemaining: 9,
        payload: [{ id: "a1", severity: "High" }],
      });
    }
  });

  it("enforces single upstream arrival across 10 sequential cold 500 reads, exact expiry coalescing, and RAM-only restart pacing", async () => {
    const config = parseConfig({
      budgets: { main: { max_credits: 10, window: "10m", target_utilization: 1.0 } },
      feeds: {
        ram_feed: makeSimpleFeedSpec({
          pacing_override: "10s",
          retention: { allow_snapshot: false },
        }),
      },
    });

    const timers = new FakeTimerAdapter(100_000);
    const db = trackDb(openDatabase(":memory:"));
    const ledger = new BudgetLedger(db, { now: () => timers.now() });
    const snapshots = new InMemorySnapshotStore();

    let arrivals = 0;
    let returnStatus = 500;
    const fetchImpl: FetchLike = async () => {
      arrivals += 1;
      if (returnStatus !== 200) {
        return new Response("upstream error", { status: returnStatus });
      }
      return jsonResponse({ items: [{ id: "ok1", severity: "Low" }] });
    };

    const engine1 = trackEngine(
      new RelayEngine({ config, ledger, snapshotStore: snapshots, timers, fetchImpl }),
    );
    engine1.start();

    // 10 sequential cold reads inside the 10s interval after a fast 500 -> exactly 1 arrival
    const first = await engine1.readFeed("ram_feed");
    expect(first).toMatchObject({
      kind: "unavailable",
      status: 503,
      reason: "upstream_failed",
      retryAfterSec: 10,
    });

    for (let i = 1; i < 10; i++) {
      await timers.advanceBy(500); // moves up to t=104_500 (< 110_000)
      const next = await engine1.readFeed("ram_feed");
      expect(next).toMatchObject({
        kind: "unavailable",
        status: 503,
        reason: "pacing_wait",
      });
      expect(next.kind === "unavailable" && next.retryAfterSec).toBeGreaterThan(0);
    }

    expect(arrivals).toBe(1);
    // Denied attempts must NEVER shift last_attempt_at_ms
    expect(ledger.getFeedState("ram_feed")?.last_attempt_at_ms).toBe(100_000);

    // Simulate process restart on the SAME DB for RAM-only feed at t=106_000 (still inside 10s interval)
    await engine1.stop();
    await timers.advanceTo(106_000);

    const engine2 = trackEngine(
      new RelayEngine({ config, ledger, snapshotStore: snapshots, timers, fetchImpl }),
    );
    engine2.start();

    // Persisted attempt time from RAM-only feed still enforces pacing_wait after restart
    const afterRestartDenied = await engine2.readFeed("ram_feed");
    expect(afterRestartDenied).toMatchObject({
      kind: "unavailable",
      status: 503,
      reason: "pacing_wait",
      retryAfterSec: 4,
    });
    expect(arrivals).toBe(1);

    // Advance to 1ms before expiry, then fire simultaneous timer tick + read at exact boundary (t=110_000) -> 1 more arrival
    await timers.advanceTo(109_999);
    returnStatus = 200;
    const tickPromise = timers.advanceTo(110_000);
    const readPromise = engine2.readFeed("ram_feed");
    const [, readRes] = await Promise.all([tickPromise, readPromise]);

    expect(arrivals).toBe(2);
    expect(readRes).toMatchObject({
      kind: "ok",
      state: "fresh",
      payload: [{ id: "ok1", severity: "Low" }],
    });
    // RAM-only feed must never persist payload to SQLite or snapshotStore
    expect(ledger.getFeedState("ram_feed")?.last_valid_payload).toBeNull();
    expect(snapshots.hasRecord("ram_feed")).toBe(false);
  });

  it("never follows 302 redirects (redirect: manual) and records http_error 302 with zero target arrivals", async () => {
    let sourceArrivals = 0;
    let targetArrivals = 0;

    const server = createServer((req, res) => {
      if (req.url === "/source") {
        sourceArrivals += 1;
        res.writeHead(302, { Location: "/target" });
        res.end("redirecting");
        return;
      }
      if (req.url === "/target") {
        targetArrivals += 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ items: [{ id: "bad", severity: "High" }] }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    openServers.push(server);

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;

    const config = parseConfig({
      budgets: { main: { max_credits: 10, window: "10m", target_utilization: 1.0 } },
      feeds: {
        redir: makeSimpleFeedSpec({
          upstream: `http://127.0.0.1:${port}/source`,
          pacing_override: "10s",
          retention: { allow_snapshot: false },
        }),
      },
    });

    const timers = new FakeTimerAdapter(10_000);
    const db = trackDb(openDatabase(":memory:"));
    const ledger = new BudgetLedger(db, { now: () => timers.now() });
    const snapshots = new InMemorySnapshotStore();

    const engine = trackEngine(
      new RelayEngine({ config, ledger, snapshotStore: snapshots, timers }),
    );
    engine.start();

    const r1 = await engine.readFeed("redir");
    expect(r1).toMatchObject({
      kind: "unavailable",
      status: 503,
      reason: "upstream_failed",
    });
    expect(sourceArrivals).toBe(1);
    expect(targetArrivals).toBe(0);
    expect(ledger.getBudgetStats("main", 10, 600_000, timers.now()).usedCredits).toBe(1);

    const row1 = db
      .prepare("SELECT status, http_status FROM budget_reservations WHERE id = 1")
      .get() as { status: string; http_status: number };
    expect(row1).toEqual({ status: "http_error", http_status: 302 });

    // Next eligible tick at +10s follows the same manual redirect rule
    await timers.advanceBy(10_000);
    // Allow real localhost HTTP request to settle
    await new Promise((r) => setTimeout(r, 40));
    await timers.flushMicrotasks();

    expect(sourceArrivals).toBe(2);
    expect(targetArrivals).toBe(0);
    expect(ledger.getBudgetStats("main", 10, 600_000, timers.now()).usedCredits).toBe(2);
  });
});

describe("upstream Cache-Control: no-store, retention reconciliation, and recovery (§5.6)", () => {
  it("detects mixed-case no-store across directives and multiple headers without false positives", () => {
    expect(hasNoStoreDirective(new Headers({ "cache-control": "No-Store" }))).toBe(true);
    expect(
      hasNoStoreDirective(new Headers({ "cache-control": "public, NO-STORE, max-age=60" })),
    ).toBe(true);
    const multiHeaders = new Headers();
    multiHeaders.append("Cache-Control", "public, max-age=60");
    multiHeaders.append("Cache-Control", "No-Store");
    expect(hasNoStoreDirective(multiHeaders)).toBe(true);

    expect(
      hasNoStoreDirective(new Headers({ "cache-control": 'private="no-store", max-age=60' })),
    ).toBe(false);
    expect(
      hasNoStoreDirective(new Headers({ "cache-control": "x-no-store, no-store-extra" })),
    ).toBe(false);
    expect(hasNoStoreDirective(new Headers({ "cache-control": "max-age=60" }))).toBe(false);
  });

  it("cancels no-store body unread, clears cache/snapshots, enforces 429 backoff, and writes snapshot BEFORE clearing reuse_blocked on recovery", async () => {
    const config = parseConfig({
      budgets: { main: { max_credits: 10, window: "10m", target_utilization: 1.0 } },
      feeds: {
        alerts: makeSimpleFeedSpec({ pacing_override: "10s" }),
      },
    });

    const timers = new FakeTimerAdapter(1_000);
    const db = trackDb(openDatabase(":memory:"));
    const ledger = new BudgetLedger(db, { now: () => timers.now() });
    const snapshots = new InMemorySnapshotStore();

    let call = 0;
    let restrictedBodyRead = false;
    let restrictedBodyCancelled = false;

    const fetchImpl: FetchLike = async () => {
      call += 1;
      if (call === 1) {
        return jsonResponse({ items: [{ id: "v1", severity: "Low" }] });
      }
      if (call === 2) {
        const restrictedStream = new ReadableStream<Uint8Array>(
          {
            pull() {
              restrictedBodyRead = true;
            },
            cancel() {
              restrictedBodyCancelled = true;
            },
          },
          { highWaterMark: 0 },
        );
        return new Response(restrictedStream, {
          status: 429,
          headers: {
            "Cache-Control": "private, No-Store, max-age=0",
            "Retry-After": "90",
          },
        });
      }
      return jsonResponse({ items: [{ id: "v2", severity: "High" }] });
    };

    const engine = trackEngine(
      new RelayEngine({ config, ledger, snapshotStore: snapshots, timers, fetchImpl }),
    );
    engine.start();

    // Call 1: valid v1 stored in RAM, SQLite, and snapshotStore
    expect(await engine.readFeed("alerts")).toMatchObject({
      kind: "ok",
      state: "fresh",
      payload: [{ id: "v1", severity: "Low" }],
    });
    expect(snapshots.hasRecord("alerts")).toBe(true);
    expect(ledger.getFeedState("alerts")?.last_valid_payload).not.toBeNull();

    // Call 2 at t=11_000: 429 + mixed-case No-Store
    await timers.advanceTo(11_000);
    expect(restrictedBodyRead).toBe(false);
    expect(restrictedBodyCancelled).toBe(true);
    expect(snapshots.hasRecord("alerts")).toBe(false);
    expect(ledger.getFeedState("alerts")).toMatchObject({
      last_valid_payload: null,
      last_valid_at_ms: null,
      last_attempt_status: "storage_restricted",
      reuse_blocked: true,
    });
    // Shared 429 backoff (90s -> until 101_000) is active
    expect(ledger.getBackoff("main", 11_000)?.retryAfterMs).toBe(101_000);

    // Reads while blocked must return 503 storage_restricted and NEVER fall back to old payload
    const blockedRead = await engine.readFeed("alerts");
    expect(blockedRead).toMatchObject({
      kind: "unavailable",
      status: 503,
      reason: "storage_restricted",
      retryAfterSec: 90,
    });

    // Verify recovery ordering (§5.6 #5): snapshotStore.write MUST execute BEFORE reuse_blocked clears in SQLite
    let reuseBlockedDuringSnapshotWrite: boolean | null = null;
    let statusDuringSnapshotWrite: string | null = null;
    snapshots.setHooks({
      onWrite: () => {
        reuseBlockedDuringSnapshotWrite =
          ledger.getFeedState("alerts")?.reuse_blocked ?? null;
        statusDuringSnapshotWrite =
          engine.getStatus().feeds.alerts?.freshness_state ?? null;
      },
    });

    // Advance past 90s backoff (t=101_000) -> scheduled tick recovers cleanly with cacheable v2
    await timers.advanceTo(101_000);
    expect(call).toBe(3);
    expect(reuseBlockedDuringSnapshotWrite).toBe(true);
    expect(statusDuringSnapshotWrite).toBe("unavailable");
    expect(ledger.getFeedState("alerts")?.reuse_blocked).toBe(false);
    expect(snapshots.read("alerts")?.payload).toEqual([
      { id: "v2", severity: "High" },
    ]);

    expect(await engine.readFeed("alerts")).toMatchObject({
      kind: "ok",
      state: "fresh",
      payload: [{ id: "v2", severity: "High" }],
    });
  });

  it("reconciles allow_snapshot=false at boot and fails closed if snapshot removal throws", () => {
    const db = trackDb(openDatabase(":memory:"));
    const ledger = new BudgetLedger(db, { now: () => 5_000 });
    const snapshots = new InMemorySnapshotStore();

    // Seed prior SQLite payload + snapshot + temp file + reservation
    ledger.tryReserveCredit({
      budgetName: "main",
      feedId: "alerts",
      cost: 1,
      maxCredits: 10,
      windowMs: 600_000,
      effectiveIntervalMs: 10_000,
      nowMs: 5_000,
    });
    ledger.upsertFeedState({
      feedId: "alerts",
      allowSnapshot: true,
      lastValidPayload: '[{"id":"old","severity":"Low"}]',
      lastValidAtMs: 5_000,
      lastAttemptAtMs: 5_000,
      lastAttemptStatus: "ok",
    });
    snapshots.seedRaw("alerts", {
      feed_id: "alerts",
      captured_at_ms: 5_000,
      payload: [{ id: "old", severity: "Low" }],
    });
    snapshots.addTempFile("alerts", "alerts.tmp.1");

    const disabledConfig = parseConfig({
      budgets: { main: { max_credits: 10, window: "10m", target_utilization: 1.0 } },
      feeds: {
        alerts: makeSimpleFeedSpec({
          pacing_override: "10s",
          retention: { allow_snapshot: false },
        }),
      },
    });

    // Startup with allow_snapshot: false must clear SQLite payload & snapshot+temps while preserving attempt time & credits
    const engine = trackEngine(
      new RelayEngine({
        config: disabledConfig,
        ledger,
        snapshotStore: snapshots,
        timers: new FakeTimerAdapter(6_000),
      }),
    );

    expect(ledger.getFeedState("alerts")).toMatchObject({
      last_valid_payload: null,
      last_valid_at_ms: null,
      last_attempt_at_ms: 5_000,
    });
    expect(ledger.getBudgetStats("main", 10, 600_000, 6_000).usedCredits).toBe(1);
    expect(snapshots.hasRecord("alerts")).toBe(false);
    expect(snapshots.getTempFiles("alerts")).toEqual([]);
    expect(engine.getStatus().feeds.alerts?.freshness_state).toBe("unavailable");
  });

  it("fails closed when startup reuse-block cleanup throws and never falls back to a leftover snapshot", async () => {
    const db = trackDb(openDatabase(":memory:"));
    const ledger = new BudgetLedger(db, { now: () => 5_000 });
    const snapshots = new InMemorySnapshotStore();

    // Simulate interrupted cleanup: durable reuse_blocked=1 plus leftover snapshot file
    ledger.markReuseBlocked("alerts", "Cache-Control: no-store");
    snapshots.seedRaw("alerts", {
      feed_id: "alerts",
      captured_at_ms: 4_000,
      payload: [{ id: "stale-restricted", severity: "Low" }],
    });
    snapshots.setHooks({
      onRemove: () => {
        throw new Error("EACCES: unlink failed");
      },
    });

    const config = parseConfig({
      budgets: { main: { max_credits: 10, window: "10m", target_utilization: 1.0 } },
      feeds: {
        alerts: makeSimpleFeedSpec({
          pacing_override: "10s",
          retention: { allow_snapshot: true },
        }),
      },
    });

    const replayEngine = trackEngine(
      new RelayEngine({
        config,
        ledger,
        snapshotStore: snapshots,
        mode: "replay",
        timers: new FakeTimerAdapter(6_000),
      }),
    );

    const replayRes = await replayEngine.readFeed("alerts");
    expect(replayRes).toMatchObject({
      kind: "unavailable",
      status: 503,
      reason: "storage_restricted",
    });
    expect(replayEngine.getStatus().feeds.alerts?.freshness_state).toBe("unavailable");
  });
});

describe("freshness threshold, status demand isolation, 429/503 backoff, and quarantine recovery", () => {
  it("applies flicker-safe stale threshold (effectiveIntervalMs + timeout_ms + 2000) and keeps getStatus() demand-isolated", async () => {
    const config = parseConfig({
      budgets: { main: { max_credits: 10, window: "10m", target_utilization: 1.0 } },
      feeds: {
        alerts: makeSimpleFeedSpec({
          pacing_override: "10s",
          timeout_ms: 8_000,
          idle_pause_after: "5s",
        }),
      },
    });

    const timers = new FakeTimerAdapter(1_000);
    const db = trackDb(openDatabase(":memory:"));
    const ledger = new BudgetLedger(db, { now: () => timers.now() });
    const snapshots = new InMemorySnapshotStore();

    const engine = trackEngine(
      new RelayEngine({
        config,
        ledger,
        snapshotStore: snapshots,
        timers,
        fetchImpl: async () => jsonResponse({ items: [{ id: "1", severity: "Low" }] }),
      }),
    );
    // Do NOT start background scheduler timers so we can inspect exact age threshold cleanly
    expect(await engine.readFeed("alerts")).toMatchObject({
      kind: "ok",
      state: "fresh",
    });

    // Status polls must never wake or update last_read_at_ms
    const thresholdMs = 10_000 + 8_000 + STALE_GRACE_MS; // 20_000 ms
    await timers.advanceTo(1_000 + thresholdMs); // age === 20_000 -> still fresh!
    expect(engine.getStatus().feeds.alerts?.freshness_state).toBe("fresh");
    expect(engine.scheduler.getLastReadAtMs("alerts")).toBe(1_000);
    expect(engine.scheduler.getClientReads("alerts")).toBe(1);

    await timers.advanceBy(1); // age === 20_001 -> stale!
    expect(engine.getStatus().feeds.alerts?.freshness_state).toBe("stale");

    // Idle sweep puts feed to SLEEPING; subsequent getStatus() polls never wake it
    engine.scheduler.sweepIdle(timers.now());
    expect(engine.getStatus().feeds.alerts?.activity_state).toBe("SLEEPING");
    expect(engine.getStatus().feeds.alerts?.activity_state).toBe("SLEEPING");
    expect(engine.scheduler.getClientReads("alerts")).toBe(1);
  });

  it("sets shared budget_backoff on both 429 and 503 Retry-After responses", async () => {
    const config = parseConfig({
      budgets: { shared: { max_credits: 20, window: "10m", target_utilization: 1.0 } },
      feeds: {
        f1: makeSimpleFeedSpec({ budget: "shared", pacing_override: "5s" }),
        f2: makeSimpleFeedSpec({ budget: "shared", pacing_override: "5s" }),
      },
    });

    const timers = new FakeTimerAdapter(10_000);
    const db = trackDb(openDatabase(":memory:"));
    const ledger = new BudgetLedger(db, { now: () => timers.now() });
    const snapshots = new InMemorySnapshotStore();

    let mode: "429" | "503" = "429";
    const fetchImpl: FetchLike = async () =>
      new Response("busy", {
        status: mode === "429" ? 429 : 503,
        headers: { "Retry-After": mode === "429" ? "30" : "45" },
      });

    const engine = trackEngine(
      new RelayEngine({ config, ledger, snapshotStore: snapshots, timers, fetchImpl }),
    );
    engine.start();

    // f1 gets 429 with Retry-After: 30 -> blocks sibling f2 on shared budget!
    await engine.readFeed("f1");
    const f2Blocked = await engine.readFeed("f2");
    expect(f2Blocked).toMatchObject({
      kind: "unavailable",
      status: 503,
      reason: "backoff_active",
      retryAfterSec: 30,
    });

    // Advance past 30s backoff; f2 gets 503 with Retry-After: 45 -> sets shared 45s backoff
    mode = "503";
    await timers.advanceTo(40_000);
    await engine.readFeed("f2");
    expect(ledger.getBackoff("shared", 40_000)?.retryAfterMs).toBe(85_000);
  });

  it("preserves prior payload on quarantine, enforces quarantine_backoff, and triggers single-flight wake recovery after restart", async () => {
    const config = parseConfig({
      budgets: { main: { max_credits: 10, window: "10m", target_utilization: 1.0 } },
      feeds: {
        alerts: makeSimpleFeedSpec({
          pacing_override: "10s",
          idle_pause_after: "15s",
          quarantine_backoff: "10m",
        }),
      },
    });

    const timers = new FakeTimerAdapter(1_000);
    const db = trackDb(openDatabase(":memory:"));
    const ledger = new BudgetLedger(db, { now: () => timers.now() });
    const snapshots = new InMemorySnapshotStore();

    let call = 0;
    const fetchImpl: FetchLike = async () => {
      call += 1;
      if (call === 1) {
        return jsonResponse({ items: [{ id: "v1", severity: "Moderate" }] });
      }
      if (call === 2) {
        // Malformed severity: 42 -> quarantine
        return jsonResponse({ items: [{ id: "v2-bad", severity: 42 }] });
      }
      return jsonResponse({ items: [{ id: "v2-good", severity: "Severe" }] });
    };

    const engine1 = trackEngine(
      new RelayEngine({ config, ledger, snapshotStore: snapshots, timers, fetchImpl }),
    );
    engine1.start();

    // Call 1: valid v1
    expect(await engine1.readFeed("alerts")).toMatchObject({
      kind: "ok",
      state: "fresh",
      payload: [{ id: "v1", severity: "Moderate" }],
    });

    // Keep reading so feed stays active at t=11_000 when Call 2 runs and quarantines
    await timers.advanceTo(6_000);
    await engine1.readFeed("alerts");
    await timers.advanceTo(11_000);

    expect(call).toBe(2);
    expect(engine1.getStatus().feeds.alerts).toMatchObject({
      freshness_state: "degraded",
      quarantined_count: 1,
      last_attempt_status: "quarantined",
    });
    expect(
      engine1.getStatus().feeds.alerts?.quarantine_backoff_remaining_ms,
    ).toBe(600_000);

    // Even after age exceeds stale threshold, degraded outranks stale & quarantine_backoff stops fetches
    await timers.advanceTo(40_000);
    expect(call).toBe(2); // Did not spend credit during quarantine_backoff

    // Simulate restart on the same DB at t=40_000 (clears in-memory quarantine backoff, retains SQLite degraded state)
    await engine1.stop();
    const engine2 = trackEngine(
      new RelayEngine({ config, ledger, snapshotStore: snapshots, timers, fetchImpl }),
    );
    engine2.start();

    expect(engine2.getStatus().feeds.alerts).toMatchObject({
      activity_state: "SLEEPING",
      freshness_state: "degraded",
      quarantine_backoff_remaining_ms: 0,
    });

    // Waking read immediately returns preserved v1 as degraded AND triggers background single-flight refresh (Call 3)
    const wakeRead = await engine2.readFeed("alerts");
    expect(wakeRead).toMatchObject({
      kind: "ok",
      state: "degraded",
      payload: [{ id: "v1", severity: "Moderate" }],
    });

    await timers.flushMicrotasks();
    expect(call).toBe(3);

    // Subsequent read serves recovered v2 as fresh
    expect(await engine2.readFeed("alerts")).toMatchObject({
      kind: "ok",
      state: "fresh",
      payload: [{ id: "v2-good", severity: "Severe" }],
    });
  });

  it("distinguishes --replay 503 reasons (retention_disabled, storage_restricted, no_snapshot) and reports unavailable/null age in status", async () => {
    const config = parseConfig({
      budgets: { main: { max_credits: 10, window: "10m", target_utilization: 1.0 } },
      feeds: {
        disabled_feed: makeSimpleFeedSpec({ retention: { allow_snapshot: false } }),
        blocked_feed: makeSimpleFeedSpec({ retention: { allow_snapshot: true } }),
        missing_feed: makeSimpleFeedSpec({ retention: { allow_snapshot: true } }),
        ready_feed: makeSimpleFeedSpec({ retention: { allow_snapshot: true } }),
      },
    });

    const timers = new FakeTimerAdapter(50_000);
    const db = trackDb(openDatabase(":memory:"));
    const ledger = new BudgetLedger(db, { now: () => timers.now() });
    const snapshots = new InMemorySnapshotStore();

    ledger.markReuseBlocked("blocked_feed", "no-store");
    snapshots.seedRaw("ready_feed", {
      feed_id: "ready_feed",
      captured_at_ms: 40_000,
      payload: [{ id: "snap1", severity: "Low" }],
    });

    let fetchCalls = 0;
    const replayEngine = trackEngine(
      new RelayEngine({
        config,
        ledger,
        snapshotStore: snapshots,
        mode: "replay",
        timers,
        fetchImpl: async () => {
          fetchCalls += 1;
          return jsonResponse({ items: [] });
        },
      }),
    );

    expect(await replayEngine.readFeed("disabled_feed")).toMatchObject({
      kind: "unavailable",
      status: 503,
      reason: "retention_disabled",
    });
    expect(await replayEngine.readFeed("blocked_feed")).toMatchObject({
      kind: "unavailable",
      status: 503,
      reason: "storage_restricted",
    });
    expect(await replayEngine.readFeed("missing_feed")).toMatchObject({
      kind: "unavailable",
      status: 503,
      reason: "no_snapshot",
    });
    expect(await replayEngine.readFeed("ready_feed")).toMatchObject({
      kind: "ok",
      state: "snapshot",
      ageSec: 10,
      payload: [{ id: "snap1", severity: "Low" }],
    });
    expect(fetchCalls).toBe(0);

    const status = replayEngine.getStatus();
    expect(status.feeds.disabled_feed).toMatchObject({
      freshness_state: "unavailable",
      payload_age_sec: null,
    });
    expect(status.feeds.blocked_feed).toMatchObject({
      freshness_state: "unavailable",
      payload_age_sec: null,
    });
    expect(status.feeds.missing_feed).toMatchObject({
      freshness_state: "unavailable",
      payload_age_sec: null,
    });
    expect(status.feeds.ready_feed).toMatchObject({
      freshness_state: "snapshot",
      payload_age_sec: 10,
    });
  });

  it("drains in-flight refreshes on shutdown() so SQLite finalizes and closes cleanly", async () => {
    const config = parseConfig({
      budgets: { main: { max_credits: 10, window: "10m", target_utilization: 1.0 } },
      feeds: {
        alerts: makeSimpleFeedSpec({ pacing_override: "10s" }),
      },
    });

    const timers = new FakeTimerAdapter(10_000);
    const db = openDatabase(":memory:");
    const ledger = new BudgetLedger(db, { now: () => timers.now() });
    const snapshots = new InMemorySnapshotStore();

    let releaseFetch!: () => void;
    const gate = new Promise<void>((r) => {
      releaseFetch = r;
    });

    const engine = new RelayEngine({
      config,
      ledger,
      snapshotStore: snapshots,
      timers,
      fetchImpl: async () => {
        await gate;
        return jsonResponse({ items: [{ id: "final", severity: "Low" }] });
      },
    });
    engine.start();

    const readPromise = engine.readFeed("alerts");
    await timers.flushMicrotasks();

    let shutdownResolved = false;
    const shutdownPromise = engine.shutdown().then(() => {
      shutdownResolved = true;
    });
    await timers.flushMicrotasks();
    expect(shutdownResolved).toBe(false);

    releaseFetch();
    await shutdownPromise;
    expect(shutdownResolved).toBe(true);
    expect(await readPromise).toMatchObject({ kind: "ok", state: "fresh" });
    expect(ledger.getFeedState("alerts")?.last_attempt_status).toBe("ok");

    // SQLite closes cleanly with zero dangling writes
    expect(() => db.close()).not.toThrow();
  });
});

describe("ledger and snapshot write failure recovery", () => {
  it("resumes fetching after one finalize failure and reflects it in /health and status", async () => {
    const config = parseConfig({
      budgets: { main: { max_credits: 10, window: "10m", target_utilization: 1.0 } },
      feeds: { alerts: makeSimpleFeedSpec({ pacing_override: "10s" }) },
    });
    const timers = new FakeTimerAdapter(100_000);
    const db = trackDb(openDatabase(":memory:"));
    const ledger = new BudgetLedger(db, { now: () => timers.now() });
    let arrivals = 0;
    const engine = trackEngine(
      new RelayEngine({
        config,
        ledger,
        snapshotStore: new InMemorySnapshotStore(),
        timers,
        fetchImpl: async () => {
          arrivals += 1;
          return jsonResponse({ items: [{ id: `a${arrivals}`, severity: "High" }] });
        },
      }),
    );
    const app = createApp(engine);

    const original = ledger.finalizeReservation.bind(ledger);
    let failuresLeft = 1;
    ledger.finalizeReservation = (params) => {
      if (failuresLeft > 0) {
        failuresLeft -= 1;
        throw new Error("disk I/O error");
      }
      return original(params);
    };

    engine.start();
    await engine.readFeed("alerts");
    expect(arrivals).toBe(1);

    const failed = engine.getStatus();
    expect(failed.ledger_ok).toBe(false);
    expect(failed.feeds.alerts?.last_attempt_status).toBe("ledger_error");
    expect(failed.feeds.alerts?.last_error_detail).toBe("disk I/O error");
    const unhealthy = await app.request("/health");
    expect(unhealthy.status).toBe(503);

    await timers.advanceBy(10_000);
    expect(arrivals).toBe(2);
    expect(engine.getStatus().ledger_ok).toBe(true);
    expect(engine.getStatus().feeds.alerts?.last_attempt_status).toBe("ok");
    const healthy = await app.request("/health");
    expect(healthy.status).toBe(200);
    expect(await healthy.json()).toMatchObject({ status: "ok" });
  });

  it("finalizes ok, publishes to memory, and avoids cleanupFailed when snapshot write throws once", async () => {
    const config = parseConfig({
      budgets: { main: { max_credits: 10, window: "10m", target_utilization: 1.0 } },
      feeds: { alerts: makeSimpleFeedSpec({ pacing_override: "10s" }) },
    });
    const timers = new FakeTimerAdapter(100_000);
    const db = trackDb(openDatabase(":memory:"));
    const ledger = new BudgetLedger(db, { now: () => timers.now() });
    const inner = new InMemorySnapshotStore();
    let failuresLeft = 1;
    const snapshots: SnapshotStore = {
      read: (id) => inner.read(id),
      write: (rec) => {
        if (failuresLeft > 0) {
          failuresLeft -= 1;
          throw new Error("ENOSPC");
        }
        inner.write(rec);
      },
      removeFeedAndTemps: (id) => inner.removeFeedAndTemps(id),
    };
    const engine = trackEngine(
      new RelayEngine({
        config,
        ledger,
        snapshotStore: snapshots,
        timers,
        fetchImpl: async () => jsonResponse({ items: [{ id: "new", severity: "High" }] }),
      }),
    );
    engine.start();

    const res = await engine.readFeed("alerts");
    expect(res).toMatchObject({ kind: "ok", payload: [{ id: "new", severity: "High" }] });
    const row = db
      .prepare("SELECT status FROM budget_reservations WHERE feed_id = ?")
      .get("alerts") as { status: string };
    expect(row.status).toBe("ok");
    const feed = engine.getStatus().feeds.alerts;
    expect(feed?.last_attempt_status).toBe("ok");
    expect(feed?.last_error_detail).toContain("ENOSPC");
    expect(engine.getStatus().ledger_ok).toBe(true);

    const again = await engine.readFeed("alerts");
    expect(again).toMatchObject({ kind: "ok", payload: [{ id: "new", severity: "High" }] });
  });

  it("keeps reuse_blocked when the recovery snapshot write throws and reports a disk failure, not no-store", async () => {
    const config = parseConfig({
      budgets: { main: { max_credits: 10, window: "10m", target_utilization: 1.0 } },
      feeds: { alerts: makeSimpleFeedSpec({ pacing_override: "10s" }) },
    });
    const timers = new FakeTimerAdapter(100_000);
    const db = trackDb(openDatabase(":memory:"));
    const ledger = new BudgetLedger(db, { now: () => timers.now() });
    const inner = new InMemorySnapshotStore();
    let writeFailuresLeft = 1;
    const snapshots: SnapshotStore = {
      read: (id) => inner.read(id),
      write: (rec) => {
        if (writeFailuresLeft > 0) {
          writeFailuresLeft -= 1;
          throw new Error("EIO");
        }
        inner.write(rec);
      },
      removeFeedAndTemps: (id) => inner.removeFeedAndTemps(id),
    };
    let arrivals = 0;
    const engine = trackEngine(
      new RelayEngine({
        config,
        ledger,
        snapshotStore: snapshots,
        timers,
        fetchImpl: async () => {
          arrivals += 1;
          return jsonResponse(
            { items: [{ id: `a${arrivals}`, severity: "High" }] },
            arrivals === 1 ? { headers: { "cache-control": "no-store" } } : {},
          );
        },
      }),
    );
    engine.start();

    const blocked = await engine.readFeed("alerts");
    expect(blocked).toMatchObject({ kind: "unavailable", reason: "storage_restricted" });
    expect(ledger.getFeedState("alerts")?.reuse_blocked).toBe(true);

    await timers.advanceBy(10_000);
    const res = await engine.readFeed("alerts");
    expect(arrivals).toBe(2);
    expect(res).toMatchObject({
      kind: "unavailable",
      status: 503,
      reason: "snapshot_write_failed",
    });
    if (res.kind === "unavailable") {
      expect(res.error).toContain("Snapshot write failed");
      expect(res.error).not.toContain("no-store");
    }

    const rows = db
      .prepare("SELECT status FROM budget_reservations ORDER BY id")
      .all() as Array<{ status: string }>;
    expect(rows.map((r) => r.status)).toEqual(["storage_restricted", "ok"]);
    const persisted = ledger.getFeedState("alerts");
    expect(persisted?.reuse_blocked).toBe(true);
    expect(persisted?.last_valid_payload).toBeNull();
    expect(inner.read("alerts")).toBeNull();
    expect(engine.getStatus().feeds.alerts?.freshness_state).toBe("unavailable");
  });

  it("reflects reservation-side ledger failures in ledger_ok and clears on the next granted reservation", async () => {
    const config = parseConfig({
      budgets: { main: { max_credits: 10, window: "10m", target_utilization: 1.0 } },
      feeds: { alerts: makeSimpleFeedSpec({ pacing_override: "10s" }) },
    });
    const timers = new FakeTimerAdapter(100_000);
    const db = trackDb(openDatabase(":memory:"));
    const ledger = new BudgetLedger(db, { now: () => timers.now() });
    let arrivals = 0;
    const engine = trackEngine(
      new RelayEngine({
        config,
        ledger,
        snapshotStore: new InMemorySnapshotStore(),
        timers,
        fetchImpl: async () => {
          arrivals += 1;
          return jsonResponse({ items: [{ id: "a", severity: "High" }] });
        },
      }),
    );
    const app = createApp(engine);

    const original = ledger.tryReserveCredit.bind(ledger);
    let failuresLeft = 1;
    ledger.tryReserveCredit = (params) => {
      if (failuresLeft > 0) {
        failuresLeft -= 1;
        return {
          granted: false,
          reason: "ledger_error",
          usedCredits: 0,
          remainingCredits: 0,
          errorDetail: "database is locked",
        };
      }
      return original(params);
    };

    engine.start();
    await engine.readFeed("alerts");
    expect(arrivals).toBe(0);
    const status = engine.getStatus();
    expect(status.ledger_ok).toBe(false);
    expect(status.last_ledger_error).toBe("database is locked");
    expect(status.feeds.alerts?.last_attempt_status).toBe("ledger_error");
    expect((await app.request("/health")).status).toBe(503);

    await timers.advanceBy(10_000);
    expect(arrivals).toBe(1);
    expect(engine.getStatus().ledger_ok).toBe(true);
    expect((await app.request("/health")).status).toBe(200);
  });

  it("keeps /health 503 after a granted reservation until a finalize succeeds", async () => {
    const config = parseConfig({
      budgets: { main: { max_credits: 10, window: "10m", target_utilization: 1.0 } },
      feeds: { alerts: makeSimpleFeedSpec({ pacing_override: "10s" }) },
    });
    const timers = new FakeTimerAdapter(100_000);
    const db = trackDb(openDatabase(":memory:"));
    const ledger = new BudgetLedger(db, { now: () => timers.now() });
    const engine = trackEngine(
      new RelayEngine({
        config,
        ledger,
        snapshotStore: new InMemorySnapshotStore(),
        timers,
        fetchImpl: async () => jsonResponse({ items: [{ id: "a", severity: "High" }] }),
      }),
    );
    const app = createApp(engine);

    const original = ledger.finalizeReservation.bind(ledger);
    let failuresLeft = 2;
    let granted = 0;
    const originalReserve = ledger.tryReserveCredit.bind(ledger);
    ledger.tryReserveCredit = (params) => {
      const res = originalReserve(params);
      if (res.granted) {
        granted += 1;
      }
      return res;
    };
    ledger.finalizeReservation = (params) => {
      if (failuresLeft > 0) {
        failuresLeft -= 1;
        throw new Error("finalize boom");
      }
      return original(params);
    };

    engine.start();
    await engine.readFeed("alerts");
    expect((await app.request("/health")).status).toBe(503);

    // Second reservation is granted, but its finalize also fails: still unhealthy.
    await timers.advanceBy(10_000);
    expect(granted).toBe(2);
    expect(engine.getStatus().ledger_ok).toBe(false);
    expect((await app.request("/health")).status).toBe(503);

    // Third reservation is granted and its finalize succeeds: healthy again.
    await timers.advanceBy(10_000);
    expect(granted).toBe(3);
    expect(engine.getStatus().ledger_ok).toBe(true);
    expect((await app.request("/health")).status).toBe(200);
  });

  it("retries a reservation-side ledger error within 30s even with a long pacing interval", async () => {
    const config = parseConfig({
      budgets: { main: { max_credits: 10, window: "10m", target_utilization: 1.0 } },
      feeds: { alerts: makeSimpleFeedSpec({ pacing_override: "5m" }) },
    });
    const timers = new FakeTimerAdapter(100_000);
    const db = trackDb(openDatabase(":memory:"));
    const ledger = new BudgetLedger(db, { now: () => timers.now() });
    let arrivals = 0;
    const engine = trackEngine(
      new RelayEngine({
        config,
        ledger,
        snapshotStore: new InMemorySnapshotStore(),
        timers,
        fetchImpl: async () => {
          arrivals += 1;
          return jsonResponse({ items: [{ id: "a", severity: "High" }] });
        },
      }),
    );
    const original = ledger.tryReserveCredit.bind(ledger);
    let failuresLeft = 1;
    ledger.tryReserveCredit = (params) => {
      if (failuresLeft > 0) {
        failuresLeft -= 1;
        return {
          granted: false,
          reason: "ledger_error",
          usedCredits: 0,
          remainingCredits: 0,
          errorDetail: "busy",
        };
      }
      return original(params);
    };

    engine.start();
    await engine.readFeed("alerts");
    expect(arrivals).toBe(0);
    await timers.advanceBy(29_000);
    expect(arrivals).toBe(0);
    await timers.advanceBy(1_000);
    expect(arrivals).toBe(1);
    expect(engine.getStatus().ledger_ok).toBe(true);
  });
});
