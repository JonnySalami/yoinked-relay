import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { serve, type ServerType } from "@hono/node-server";
import { afterEach, describe, expect, it } from "vitest";
import {
  closeNodeServer,
  runCli,
  startDemoServer,
  type RunningDemoHandle,
} from "../src/cli.js";
import { parseConfig } from "../src/config/schema.js";
import {
  DEMO_FEED_ID,
  getDemoMockArrivals,
  openVerifiedDemoDatabase,
} from "../src/demo/demo-db.js";
import {
  startHealthyMockUpstream,
  type MockUpstreamHandle,
} from "../src/demo/mock-upstream.js";
import { RelayEngine, type RelayStatus } from "../src/engine/relay.js";
import type { TimerAdapter, TimerHandle } from "../src/engine/scheduler.js";
import { BudgetLedger } from "../src/ledger/budget-ledger.js";
import {
  DatabaseOwnershipError,
  getSqliteDatabaseCtor,
  openDatabase,
  readPragmaSingleValue,
  type SqliteDatabase,
} from "../src/ledger/db.js";
import { createApp } from "../src/server/app.js";
import { InMemorySnapshotStore } from "../src/storage/snapshots.js";

interface ScheduledTask {
  id: number;
  runAtMs: number;
  intervalMs: number | null;
  fn: () => void;
  cancelled: boolean;
}

class DeterministicTimerAdapter implements TimerAdapter {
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

  async settleIo(): Promise<void> {
    for (let i = 0; i < 4; i++) {
      await Promise.resolve();
    }
    await new Promise((r) => setTimeout(r, 10));
    for (let i = 0; i < 4; i++) {
      await Promise.resolve();
    }
  }

  async advanceTo(targetMs: number): Promise<void> {
    if (targetMs < this.currentMs) {
      throw new Error("Cannot move clock backwards");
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
        for (let i = 0; i < 4; i++) {
          await Promise.resolve();
        }
      }
    }

    this.currentMs = targetMs;
    for (let i = 0; i < 4; i++) {
      await Promise.resolve();
    }
  }
}

async function waitForCondition(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 3_000,
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) {
      return;
    }
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Condition did not become true within ${timeoutMs}ms`);
}

const demoHandles: RunningDemoHandle[] = [];
const mockHandles: MockUpstreamHandle[] = [];
const servers: ServerType[] = [];
const engines: RelayEngine[] = [];
const dbs: SqliteDatabase[] = [];
const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "yoink-demo-e2e-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (demoHandles.length > 0) {
    const h = demoHandles.pop();
    if (h) {
      await h.close();
    }
  }
  while (engines.length > 0) {
    const e = engines.pop();
    if (e) {
      await e.shutdown({ abortInFlight: true });
    }
  }
  while (servers.length > 0) {
    const s = servers.pop();
    if (s) {
      try {
        await closeNodeServer(s);
      } catch {
        // Ignore already-closed server
      }
    }
  }
  while (mockHandles.length > 0) {
    const m = mockHandles.pop();
    if (m) {
      await m.close();
    }
  }
  while (dbs.length > 0) {
    const db = dbs.pop();
    try {
      db?.close();
    } catch {
      // Ignore already-closed db
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Bundled 3-credit demo — 5-step walkthrough (§8.3)", () => {
  it("completes all 5 steps: 10-way coalescing, quarantine, SLEEPING transition, restart persistence, and wake recovery", async () => {
    const dir = createTempDir();
    const dbPath = join(dir, "demo-yoink.db");
    const T0 = 2_000_000;
    const timers = new DeterministicTimerAdapter(T0);

    const handle1 = await startDemoServer({
      port: 0,
      dbPath,
      reset: false,
      timers,
    });
    demoHandles.push(handle1);
    const base1 = `http://${handle1.host}:${handle1.port}`;

    // Verify static HTML views (/demo/feed and /demo/status) without external CDNs
    const feedHtmlRes = await fetch(`${base1}/demo/feed`);
    expect(feedHtmlRes.status).toBe(200);
    expect(feedHtmlRes.headers.get("content-type")).toBe(
      "text/html; charset=utf-8",
    );
    const feedHtml = await feedHtmlRes.text();
    expect(feedHtml).toContain("/feeds/demo_alerts");
    expect(feedHtml).not.toMatch(/https?:\/\/cdn/i);

    const statusHtmlRes = await fetch(`${base1}/demo/status`);
    expect(statusHtmlRes.status).toBe(200);
    const statusHtml = await statusHtmlRes.text();
    expect(statusHtml).toContain("Demo Pacing Override");
    expect(statusHtml).toContain("mock_arrivals");
    expect(statusHtml).not.toMatch(/https?:\/\/cdn/i);

    // Step 1: 10 concurrent cold reads coalesce into Arrival #1 -> v1, remaining_credits: 2
    const coldResponses = await Promise.all(
      Array.from({ length: 10 }, () => fetch(`${base1}/feeds/demo_alerts`)),
    );
    for (const res of coldResponses) {
      expect(res.status).toBe(200);
      expect(res.headers.get("x-yoink-state")).toBe("fresh");
      expect(res.headers.get("x-yoink-budget-remaining")).toBe("2");
      const items = (await res.json()) as Array<{ event: string }>;
      expect(items.map((x) => x.event)).toEqual([
        "Flood Watch",
        "Wind Advisory",
      ]);
    }

    const status1 = (await (
      await fetch(`${base1}/_yoink/status`)
    ).json()) as RelayStatus;
    expect(status1.budgets.demo_budget?.remaining_credits).toBe(2);
    expect(status1.feeds.demo_alerts).toMatchObject({
      activity_state: "ACTIVE",
      freshness_state: "fresh",
      client_reads: 10,
      upstream_calls: 1,
      quarantined_count: 0,
    });
    expect(status1.demo).toEqual({ mock_arrivals: 1 });

    // Step 2: Keep feed active, advance to +10s -> Arrival #2 returns severity: 42 -> quarantined!
    await timers.advanceTo(T0 + 5_000);
    expect((await fetch(`${base1}/feeds/demo_alerts`)).status).toBe(200);

    await timers.advanceTo(T0 + 10_000);
    await waitForCondition(
      () =>
        handle1.engine.getStatus().feeds.demo_alerts?.quarantined_count === 1,
    );

    const status2 = (await (
      await fetch(`${base1}/_yoink/status`)
    ).json()) as RelayStatus;
    expect(status2.budgets.demo_budget?.remaining_credits).toBe(1);
    expect(status2.demo).toEqual({ mock_arrivals: 2 });
    expect(status2.feeds.demo_alerts).toMatchObject({
      activity_state: "ACTIVE",
      freshness_state: "degraded",
      upstream_calls: 2,
      quarantined_count: 1,
      last_attempt_status: "quarantined",
    });
    expect(
      status2.feeds.demo_alerts?.quarantine_backoff_remaining_ms,
    ).toBeGreaterThan(0);

    // Feed tabs stay alive showing preserved v1 as degraded with climbing age
    await timers.advanceTo(T0 + 12_000);
    const degradedRead = await fetch(`${base1}/feeds/demo_alerts`);
    expect(degradedRead.status).toBe(200);
    expect(degradedRead.headers.get("x-yoink-state")).toBe("degraded");
    expect(Number(degradedRead.headers.get("x-yoink-age-sec"))).toBe(12);
    const degradedItems = (await degradedRead.json()) as Array<{
      event: string;
    }>;
    expect(degradedItems.map((x) => x.event)).toEqual([
      "Flood Watch",
      "Wind Advisory",
    ]);

    // Step 3: Close all feed tabs (last read was at T0 + 12s); poll ONLY /_yoink/status for 16s
    for (let sec = 13; sec <= 28; sec++) {
      await timers.advanceTo(T0 + sec * 1_000);
      const st = (await (
        await fetch(`${base1}/_yoink/status`)
      ).json()) as RelayStatus;
      if (sec < 27) {
        expect(st.feeds.demo_alerts?.activity_state).toBe("ACTIVE");
      } else {
        expect(st.feeds.demo_alerts?.activity_state).toBe("SLEEPING");
      }
    }

    const status3 = (await (
      await fetch(`${base1}/_yoink/status`)
    ).json()) as RelayStatus;
    expect(status3.feeds.demo_alerts?.activity_state).toBe("SLEEPING");
    expect(status3.budgets.demo_budget?.remaining_credits).toBe(1);
    expect(status3.demo).toEqual({ mock_arrivals: 2 });

    // Step 4: Shutdown cleanly and restart WITHOUT --reset inside the 10-minute window
    await handle1.close();
    demoHandles.pop();

    const timers2 = new DeterministicTimerAdapter(T0 + 30_000);
    const handle2 = await startDemoServer({
      port: 0,
      dbPath,
      reset: false,
      timers: timers2,
    });
    demoHandles.push(handle2);
    const base2 = `http://${handle2.host}:${handle2.port}`;

    const status4 = (await (
      await fetch(`${base2}/_yoink/status`)
    ).json()) as RelayStatus;
    expect(status4.budgets.demo_budget?.remaining_credits).toBe(1);
    expect(status4.demo).toEqual({ mock_arrivals: 2 });
    expect(status4.feeds.demo_alerts).toMatchObject({
      activity_state: "SLEEPING",
      freshness_state: "degraded",
      quarantine_backoff_remaining_ms: 0, // In-memory backoff cleared on restart
      last_attempt_status: "quarantined",
    });

    // Step 5: Open feed tab -> immediately serves v1 as degraded AND triggers wake-up Call #3 -> v2 fresh
    const wakeRead = await fetch(`${base2}/feeds/demo_alerts`);
    expect(wakeRead.status).toBe(200);
    expect(wakeRead.headers.get("x-yoink-state")).toBe("degraded");
    const wakeItems = (await wakeRead.json()) as Array<{ event: string }>;
    expect(wakeItems.map((x) => x.event)).toEqual([
      "Flood Watch",
      "Wind Advisory",
    ]);

    await waitForCondition(
      () => handle2.mock.getArrivals() === 3 &&
        handle2.engine.getStatus().feeds.demo_alerts?.freshness_state === "fresh",
    );

    const recoveredRead = await fetch(`${base2}/feeds/demo_alerts`);
    expect(recoveredRead.status).toBe(200);
    expect(recoveredRead.headers.get("x-yoink-state")).toBe("fresh");
    expect(recoveredRead.headers.get("x-yoink-budget-remaining")).toBe("0");
    const recoveredItems = (await recoveredRead.json()) as Array<{
      event: string;
      severity: string;
    }>;
    expect(recoveredItems).toHaveLength(1);
    expect(recoveredItems[0]).toMatchObject({
      event: "Severe Thunderstorm Warning",
      severity: "Extreme",
    });

    const finalStatus = (await (
      await fetch(`${base2}/_yoink/status`)
    ).json()) as RelayStatus;
    expect(finalStatus.budgets.demo_budget?.remaining_credits).toBe(0);
    expect(finalStatus.demo).toEqual({ mock_arrivals: 3 });
  });
});

describe("Independent healthy-feed idle-pause acceptance test (§8.4)", () => {
  it("proves active polling works, idleness stops requests across 3 intervals, and wake-up resumes cleanly", async () => {
    const healthyMock = await startHealthyMockUpstream();
    mockHandles.push(healthyMock);

    const T0 = 5_000_000;
    const timers = new DeterministicTimerAdapter(T0);

    const config = parseConfig({
      server: {
        host: "127.0.0.1",
        port: 0,
        db_path: ":memory:",
        snapshot_dir: "./data/snapshots",
      },
      budgets: {
        idle_test_budget: {
          max_credits: 10,
          window: "10m",
          target_utilization: 1.0,
        },
      },
      feeds: {
        healthy_feed: {
          upstream: healthyMock.url,
          budget: "idle_test_budget",
          cost: 1,
          timeout_ms: 8000,
          pacing_override: "10s",
          idle_pause_after: "3s",
          quarantine_backoff: "60s",
          retention: { allow_snapshot: true },
          yoink: {
            root: "features",
            root_type: "array",
            fields: {
              id: { path: "properties.id", type: "string" },
              event: { path: "properties.event", type: "string" },
              severity: { path: "properties.severity", type: "string" },
            },
          },
          contract: { min_items: 0 },
        },
      },
    });

    const db = openDatabase(":memory:");
    dbs.push(db);
    const ledger = new BudgetLedger(db, { now: () => timers.now() });
    const snapshots = new InMemorySnapshotStore();
    const engine = new RelayEngine({
      config,
      ledger,
      snapshotStore: snapshots,
      mode: "live",
      timers,
    });
    engines.push(engine);
    engine.start();

    const app = createApp(engine);
    const server = await new Promise<ServerType>((resolve, reject) => {
      const srv = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 }, () =>
        resolve(srv),
      );
      srv.on("error", reject);
    });
    servers.push(server);
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    // Clock 0s: cold-read once -> 1 arrival, 1 committed credit, 9 remaining, valid payload
    const r0 = await fetch(`${baseUrl}/feeds/healthy_feed`);
    expect(r0.status).toBe(200);
    expect(r0.headers.get("x-yoink-state")).toBe("fresh");
    expect(r0.headers.get("x-yoink-budget-remaining")).toBe("9");
    expect(await r0.json()).toEqual([
      {
        id: "healthy-arrival-1",
        event: "Coastal Advisory",
        severity: "Minor",
      },
    ]);
    expect(healthyMock.getArrivals()).toBe(1);

    // Clock 1-10s: read every second including at 10s, drain scheduled refresh -> 2 arrivals, 8 remaining, ACTIVE & fresh
    for (let sec = 1; sec <= 10; sec++) {
      await timers.advanceTo(T0 + sec * 1_000);
      const res = await fetch(`${baseUrl}/feeds/healthy_feed`);
      expect(res.status).toBe(200);
    }

    await waitForCondition(
      () =>
        healthyMock.getArrivals() === 2 &&
        engine.getStatus().budgets.idle_test_budget?.remaining_credits === 8,
    );
    await timers.settleIo();

    const statusAt10 = (await (
      await fetch(`${baseUrl}/_yoink/status`)
    ).json()) as RelayStatus;
    expect(healthyMock.getArrivals()).toBe(2);
    expect(statusAt10.budgets.idle_test_budget?.remaining_credits).toBe(8);
    expect(statusAt10.feeds.healthy_feed).toMatchObject({
      activity_state: "ACTIVE",
      freshness_state: "fresh",
    });

    // After 10s through 45s: stop ALL feed reads; poll ONLY /_yoink/status and /health every second
    for (let sec = 11; sec <= 45; sec++) {
      await timers.advanceTo(T0 + sec * 1_000);
      await timers.settleIo();
      const health = await fetch(`${baseUrl}/health`);
      expect(health.status).toBe(200);
      const st = (await (
        await fetch(`${baseUrl}/_yoink/status`)
      ).json()) as RelayStatus;
      if (sec === 13) {
        expect(st.feeds.healthy_feed?.activity_state).toBe("SLEEPING");
      }
      if (sec >= 13) {
        expect(st.feeds.healthy_feed?.activity_state).toBe("SLEEPING");
      }
    }

    // At 45s (crossed 20s, 30s, 40s would-be refreshes): strictly 2 arrivals, 8 credits, last_read_at = 10s, 0 backoffs
    const statusAt45 = (await (
      await fetch(`${baseUrl}/_yoink/status`)
    ).json()) as RelayStatus;
    expect(healthyMock.getArrivals()).toBe(2);
    expect(statusAt45.budgets.idle_test_budget).toMatchObject({
      remaining_credits: 8,
      backoff_remaining_ms: 0,
    });
    expect(statusAt45.feeds.healthy_feed).toMatchObject({
      activity_state: "SLEEPING",
      quarantine_backoff_remaining_ms: 0,
    });
    expect(engine.scheduler.getLastReadAtMs("healthy_feed")).toBe(T0 + 10_000);
    expect(ledger.getFeedState("healthy_feed")?.last_read_at_ms).toBe(
      T0 + 10_000,
    );

    // At 45s after idle assertions: read the feed -> wakes, serves cached payload with age=35s & stale state, triggers 1 new arrival
    const wakeRes = await fetch(`${baseUrl}/feeds/healthy_feed`);
    expect(wakeRes.status).toBe(200);
    expect(wakeRes.headers.get("x-yoink-state")).toBe("stale");
    expect(wakeRes.headers.get("x-yoink-age-sec")).toBe("35");
    expect(await wakeRes.json()).toEqual([
      {
        id: "healthy-arrival-2",
        event: "Coastal Advisory",
        severity: "Minor",
      },
    ]);

    await waitForCondition(
      () =>
        healthyMock.getArrivals() === 3 &&
        engine.getStatus().feeds.healthy_feed?.freshness_state === "fresh",
    );

    // Next read returns fresh v3 with 7 credits remaining
    const afterWakeRes = await fetch(`${baseUrl}/feeds/healthy_feed`);
    expect(afterWakeRes.status).toBe(200);
    expect(afterWakeRes.headers.get("x-yoink-state")).toBe("fresh");
    expect(afterWakeRes.headers.get("x-yoink-budget-remaining")).toBe("7");
    expect(await afterWakeRes.json()).toEqual([
      {
        id: "healthy-arrival-3",
        event: "Coastal Advisory",
        severity: "Minor",
      },
    ]);
  });
});

describe("Demo DB ownership, locks, reset safety, symlinks, and arrival isolation (§8.1, §8.2)", () => {
  it("refuses existing live and unmarked DBs with and without --reset, leaving DB and sentinel snapshot untouched", async () => {
    const dir = createTempDir();
    const liveDbPath = join(dir, "live-prod.db");
    const sentinelSnapPath = join(dir, "snapshots", "weather_alerts.json");
    mkdirSync(dirname(sentinelSnapPath), { recursive: true });
    writeFileSync(sentinelSnapPath, '{"sentinel":true}', "utf8");

    // Create a real live DB with committed reservation & feed state
    const liveDb = openDatabase(liveDbPath);
    try {
      const ledger = new BudgetLedger(liveDb, { now: () => 1_000 });
      expect(
        ledger.tryReserveCredit({
          budgetName: "prod_budget",
          feedId: "weather_alerts",
          cost: 2,
          maxCredits: 100,
          windowMs: 86_400_000,
          effectiveIntervalMs: 10_000,
          nowMs: 1_000,
        }).granted,
      ).toBe(true);
    } finally {
      liveDb.close();
    }

    const errors1: string[] = [];
    const code1 = await runCli(
      ["start", "--demo", "--port", "0", "--db", liveDbPath],
      { stderr: (m) => errors1.push(m) },
    );
    expect(code1).toBe(1);
    expect(errors1.join("\n")).toMatch(/application_id|demo/i);

    const errors2: string[] = [];
    const code2 = await runCli(
      ["start", "--demo", "--port", "0", "--db", liveDbPath, "--reset"],
      { stderr: (m) => errors2.push(m) },
    );
    expect(code2).toBe(1);

    // Live DB ledger, schema, application_id (0), and sentinel snapshot must be completely untouched
    expect(readFileSync(sentinelSnapPath, "utf8")).toBe('{"sentinel":true}');
    const verifyLive = openDatabase(liveDbPath);
    dbs.push(verifyLive);
    expect(Number(readPragmaSingleValue(verifyLive, "application_id"))).toBe(0);
    const verifyLedger = new BudgetLedger(verifyLive, { now: () => 2_000 });
    expect(
      verifyLedger.getBudgetStats("prod_budget", 100, 86_400_000, 2_000)
        .usedCredits,
    ).toBe(2);

    // Unmarked foreign SQLite DB is also refused with and without --reset
    const foreignDbPath = join(dir, "foreign.db");
    const Ctor = getSqliteDatabaseCtor();
    const foreign = new Ctor(foreignDbPath);
    try {
      foreign.exec("CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT)");
      foreign.exec("INSERT INTO users VALUES (1, 'keep@example.com')");
    } finally {
      foreign.close();
    }

    expect(
      await runCli(["start", "--demo", "--port", "0", "--db", foreignDbPath], {
        stderr: () => {},
      }),
    ).toBe(1);
    expect(
      await runCli(
        ["start", "--demo", "--port", "0", "--db", foreignDbPath, "--reset"],
        { stderr: () => {} },
      ),
    ).toBe(1);

    const checkForeign = new Ctor(foreignDbPath, { readOnly: true });
    dbs.push(checkForeign);
    expect(checkForeign.prepare("SELECT email FROM users").get()).toEqual({
      email: "keep@example.com",
    });
  });

  it("supports custom demo path, refuses demo DB in live mode, reconciles interrupted reset, and resets back to arrival 1 without touching adjacent fixtures", async () => {
    const dir = createTempDir();
    const customDbPath = join(dir, "custom", "my-demo.db");
    const adjacentFixturePath = join(dir, "custom", "live-fixture.json");
    mkdirSync(dirname(adjacentFixturePath), { recursive: true });
    writeFileSync(adjacentFixturePath, '{"keep":true}', "utf8");

    // 1. Fresh custom path with --reset simply initializes a fresh marked demo
    const h1 = await startDemoServer({
      port: 0,
      dbPath: customDbPath,
      reset: true,
    });
    demoHandles.push(h1);

    const res1 = await fetch(`http://${h1.host}:${h1.port}/feeds/demo_alerts`);
    expect(res1.status).toBe(200);
    expect(h1.mock.getArrivals()).toBe(1);
    expect(h1.verifiedDemo.snapshotStore.read(DEMO_FEED_ID)).not.toBeNull();
    await h1.close();
    demoHandles.pop();

    // 2. Live mode refuses opening the demo-marked database
    expect(() => openDatabase(customDbPath)).toThrow(DatabaseOwnershipError);

    // 3. Normal restart preserves mock_arrivals=1
    const h2 = await startDemoServer({
      port: 0,
      dbPath: customDbPath,
      reset: false,
    });
    demoHandles.push(h2);
    expect(h2.mock.getArrivals()).toBe(1);
    await h2.close();
    demoHandles.pop();

    // 4. Verified --reset clears ledger, mock_arrivals, and dedicated demo snapshot -> returns to arrival 1
    const h3 = await startDemoServer({
      port: 0,
      dbPath: customDbPath,
      reset: true,
    });
    demoHandles.push(h3);
    expect(h3.mock.getArrivals()).toBe(0);
    expect(h3.verifiedDemo.snapshotStore.read(DEMO_FEED_ID)).toBeNull();
    expect(readFileSync(adjacentFixturePath, "utf8")).toBe('{"keep":true}');

    const freshAfterReset = await fetch(
      `http://${h3.host}:${h3.port}/feeds/demo_alerts`,
    );
    expect(freshAfterReset.status).toBe(200);
    expect(h3.mock.getArrivals()).toBe(1);
    const items = (await freshAfterReset.json()) as Array<{ event: string }>;
    expect(items.map((x) => x.event)).toEqual(["Flood Watch", "Wind Advisory"]);

    // 5. Simulate interrupted reset (reset_in_progress = 1) -> reconciled on next startup before serving
    h3.db.prepare("UPDATE demo_meta SET reset_in_progress = 1 WHERE id = 1").run();
    await h3.close();
    demoHandles.pop();

    const h4 = await startDemoServer({
      port: 0,
      dbPath: customDbPath,
      reset: false,
    });
    demoHandles.push(h4);
    expect(h4.mock.getArrivals()).toBe(0);
    expect(h4.verifiedDemo.snapshotStore.read(DEMO_FEED_ID)).toBeNull();
    expect(
      h4.engine.getStatus().budgets.demo_budget?.remaining_credits,
    ).toBe(3);
  });

  it("enforces PID-checked single-owner demo lock and reclaims stale ESRCH locks", () => {
    const dir = createTempDir();
    const dbPath = join(dir, "locked-demo.db");

    const owner1 = openVerifiedDemoDatabase(dbPath);
    try {
      // Second concurrent owner must be refused while owner1 holds the lock
      expect(() => openVerifiedDemoDatabase(dbPath)).toThrow(
        DatabaseOwnershipError,
      );
    } finally {
      owner1.close();
    }

    // Lock file must be released after clean close
    expect(existsSync(`${dbPath}.lock`)).toBe(false);

    // Plant a stale lock pointing to a non-existent PID (ESRCH)
    writeFileSync(
      `${dbPath}.lock`,
      JSON.stringify({ pid: 999_999_999, started_at_ms: 1 }),
      "utf8",
    );

    const owner2 = openVerifiedDemoDatabase(dbPath);
    try {
      expect(getDemoMockArrivals(owner2.db)).toBe(0);
    } finally {
      owner2.close();
    }
  });

  it("does not advance mock_arrivals when a committed reservation goes unsent", async () => {
    const dir = createTempDir();
    const dbPath = join(dir, "unsent-demo.db");

    // Initialize verified demo DB and commit a reservation without sending any HTTP request
    const verified = openVerifiedDemoDatabase(dbPath);
    try {
      const ledger = new BudgetLedger(verified.db, { now: () => 10_000 });
      const reserved = ledger.tryReserveCredit({
        budgetName: "demo_budget",
        feedId: DEMO_FEED_ID,
        cost: 1,
        maxCredits: 3,
        windowMs: 600_000,
        effectiveIntervalMs: 10_000,
        nowMs: 10_000,
      });
      expect(reserved.granted).toBe(true);
      expect(getDemoMockArrivals(verified.db)).toBe(0);
    } finally {
      verified.close();
    }

    // Reopen demo after the 10s pacing interval: 2 credits left, mock_arrivals STILL 0
    const timers = new DeterministicTimerAdapter(30_000);
    const handle = await startDemoServer({
      port: 0,
      dbPath,
      reset: false,
      timers,
    });
    demoHandles.push(handle);

    const beforeStatus = handle.engine.getStatus();
    expect(beforeStatus.budgets.demo_budget?.remaining_credits).toBe(2);
    expect(beforeStatus.demo).toEqual({ mock_arrivals: 0 });

    // First real HTTP call still hits Arrival #1 (v1 Flood Watch + Wind Advisory)
    const res = await fetch(`http://${handle.host}:${handle.port}/feeds/demo_alerts`);
    expect(res.status).toBe(200);
    expect(handle.mock.getArrivals()).toBe(1);
    const items = (await res.json()) as Array<{ event: string }>;
    expect(items.map((x) => x.event)).toEqual(["Flood Watch", "Wind Advisory"]);
    expect(handle.engine.getStatus().budgets.demo_budget?.remaining_credits).toBe(1);
  });

  it("refuses symlinked demo DB paths (skipped gracefully if OS restricts unprivileged symlinks)", () => {
    const dir = createTempDir();
    const realDbPath = join(dir, "real-demo.db");
    const linkPath = join(dir, "symlink-demo.db");

    const init = openVerifiedDemoDatabase(realDbPath);
    init.close();

    try {
      symlinkSync(realDbPath, linkPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EPERM" || code === "EACCES") {
        // Gracefully skip on Windows environments without Developer Mode / symlink privilege
        return;
      }
      throw err;
    }

    expect(() => openVerifiedDemoDatabase(linkPath)).toThrow(
      DatabaseOwnershipError,
    );
    expect(() =>
      openVerifiedDemoDatabase(linkPath, { reset: true }),
    ).toThrow(DatabaseOwnershipError);
  });
});
