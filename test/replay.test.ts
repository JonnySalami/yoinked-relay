import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseConfig, type NormalizedConfig } from "../src/config/schema.js";
import { RelayEngine, type FetchLike } from "../src/engine/relay.js";
import type { TimerAdapter, TimerHandle } from "../src/engine/scheduler.js";
import { BudgetLedger } from "../src/ledger/budget-ledger.js";
import { openDatabase, type SqliteDatabase } from "../src/ledger/db.js";
import { createApp } from "../src/server/app.js";
import { DiskSnapshotStore } from "../src/storage/snapshots.js";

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
const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "yoink-replay-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (openEngines.length > 0) {
    const e = openEngines.pop();
    if (e) {
      await e.shutdown({ abortInFlight: true });
    }
  }
  while (openDbs.length > 0) {
    const db = openDbs.pop();
    try {
      db?.close();
    } catch {
      // Already closed
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function makeConfig(
  dir: string,
  options: { allowSnapshot: boolean; rootType?: "array" | "object" },
): NormalizedConfig {
  const rootType = options.rootType ?? "array";
  return parseConfig({
    server: {
      host: "127.0.0.1",
      port: 0,
      db_path: join(dir, "yoink.db"),
      snapshot_dir: join(dir, "snapshots"),
    },
    budgets: {
      main: {
        max_credits: 10,
        window: "10m",
        target_utilization: 1.0,
      },
    },
    feeds: {
      alerts: {
        upstream: "https://upstream.test/alerts",
        budget: "main",
        cost: 1,
        timeout_ms: 8000,
        pacing_override: "10s",
        idle_pause_after: "5m",
        quarantine_backoff: "60s",
        retention: { allow_snapshot: options.allowSnapshot },
        yoink: {
          root: "features",
          root_type: rootType,
          fields: {
            id: { path: "properties.id", type: "string" },
            event: { path: "properties.event", type: "string" },
            severity: { path: "properties.severity", type: "string" },
          },
        },
        ...(rootType === "array" ? { contract: { min_items: 0 } } : {}),
      },
    },
  });
}

function geoJsonResponse(
  id: string,
  event: string,
  headers: Record<string, string> = {},
): Response {
  return new Response(
    JSON.stringify({
      features: [
        {
          properties: {
            id,
            event,
            severity: "Severe",
          },
        },
      ],
    }),
    {
      status: 200,
      headers: {
        "content-type": "application/json",
        ...headers,
      },
    },
  );
}

describe("DiskSnapshotStore, retention transitions, no-store fail-closed cleanup, and --replay", () => {
  it("writes atomic snapshots when retention is enabled and stays RAM-only when retention is disabled", async () => {
    const dirOn = createTempDir();
    const cfgOn = makeConfig(dirOn, { allowSnapshot: true });
    const clock = new ManualClock(50_000);
    const dbOn = openDatabase(cfgOn.server.db_path);
    openDbs.push(dbOn);
    const storeOn = new DiskSnapshotStore(cfgOn.server.snapshot_dir);
    const engineOn = new RelayEngine({
      config: cfgOn,
      ledger: new BudgetLedger(dbOn, { now: () => clock.now() }),
      snapshotStore: storeOn,
      timers: clock,
      fetchImpl: async () => geoJsonResponse("id-1", "Flood Watch"),
    });
    openEngines.push(engineOn);

    const rOn = await engineOn.readFeed("alerts");
    expect(rOn).toMatchObject({ kind: "ok", state: "fresh" });

    // Atomic file exists with exact schema and zero leftover temp files
    const snapPath = storeOn.getSnapshotPath("alerts");
    expect(existsSync(snapPath)).toBe(true);
    const dirEntries = readdirSync(cfgOn.server.snapshot_dir);
    expect(dirEntries).toEqual(["alerts.json"]);

    const parsedFile = JSON.parse(readFileSync(snapPath, "utf8")) as Record<
      string,
      unknown
    >;
    expect(parsedFile).toEqual({
      feed_id: "alerts",
      captured_at_ms: 50_000,
      payload: [{ id: "id-1", event: "Flood Watch", severity: "Severe" }],
    });
    expect(storeOn.read("alerts", "array")?.payload).toEqual([
      { id: "id-1", event: "Flood Watch", severity: "Severe" },
    ]);
    // Shape mismatch on read returns null
    expect(storeOn.read("alerts", "object")).toBeNull();

    // Retention disabled -> RAM-only (no SQLite payload, no disk file)
    const dirOff = createTempDir();
    const cfgOff = makeConfig(dirOff, { allowSnapshot: false });
    const dbOff = openDatabase(cfgOff.server.db_path);
    openDbs.push(dbOff);
    const ledgerOff = new BudgetLedger(dbOff, { now: () => clock.now() });
    const storeOff = new DiskSnapshotStore(cfgOff.server.snapshot_dir);
    const engineOff = new RelayEngine({
      config: cfgOff,
      ledger: ledgerOff,
      snapshotStore: storeOff,
      timers: clock,
      fetchImpl: async () => geoJsonResponse("id-ram", "Wind Advisory"),
    });
    openEngines.push(engineOff);

    const rOff = await engineOff.readFeed("alerts");
    expect(rOff).toMatchObject({
      kind: "ok",
      state: "fresh",
      payload: [{ id: "id-ram", event: "Wind Advisory", severity: "Severe" }],
    });
    expect(ledgerOff.getFeedState("alerts")?.last_valid_payload).toBeNull();
    expect(existsSync(cfgOff.server.snapshot_dir)).toBe(false);
  });

  it("clears prior SQLite payload and disk snapshot+temps BEFORE first read when retention switches off (tested independently in live and --replay)", async () => {
    for (const restartMode of ["live", "replay"] as const) {
      const dir = createTempDir();
      const clock = new ManualClock(10_000);

      // 1. Seed with allow_snapshot: true
      const cfgEnabled = makeConfig(dir, { allowSnapshot: true });
      const db1 = openDatabase(cfgEnabled.server.db_path);
      const ledger1 = new BudgetLedger(db1, { now: () => clock.now() });
      const store1 = new DiskSnapshotStore(cfgEnabled.server.snapshot_dir);
      const engine1 = new RelayEngine({
        config: cfgEnabled,
        ledger: ledger1,
        snapshotStore: store1,
        timers: clock,
        fetchImpl: async () => geoJsonResponse("v1", "Flood Watch"),
      });

      expect((await engine1.readFeed("alerts")).kind).toBe("ok");
      expect(existsSync(store1.getSnapshotPath("alerts"))).toBe(true);
      expect(ledger1.getFeedState("alerts")?.last_valid_payload).not.toBeNull();
      expect(ledger1.getBudgetStats("main", 10, 600_000).usedCredits).toBe(1);

      // Plant a leftover temp file too
      const leftoverTmp = join(
        cfgEnabled.server.snapshot_dir,
        "alerts.json.tmp.99999.1",
      );
      writeFileSync(leftoverTmp, '{"partial":true}', "utf8");

      await engine1.shutdown();
      db1.close();

      // 2. Switch allow_snapshot -> false and restart independently in live or replay mode
      clock.advance(5_000);
      const cfgDisabled = makeConfig(dir, { allowSnapshot: false });
      const db2 = openDatabase(cfgDisabled.server.db_path);
      openDbs.push(db2);
      const ledger2 = new BudgetLedger(db2, { now: () => clock.now() });
      const store2 = new DiskSnapshotStore(cfgDisabled.server.snapshot_dir);

      const engine2 = new RelayEngine({
        config: cfgDisabled,
        ledger: ledger2,
        snapshotStore: store2,
        mode: restartMode,
        timers: clock,
      });
      openEngines.push(engine2);

      // BEFORE the first read: old SQLite payload, disk snapshot, and leftover temp file are GONE; quota unchanged
      expect(ledger2.getFeedState("alerts")?.last_valid_payload).toBeNull();
      expect(ledger2.getFeedState("alerts")?.last_valid_at_ms).toBeNull();
      expect(ledger2.getFeedState("alerts")?.last_attempt_at_ms).toBe(10_000);
      expect(ledger2.getBudgetStats("main", 10, 600_000).usedCredits).toBe(1);
      expect(existsSync(store2.getSnapshotPath("alerts"))).toBe(false);
      expect(existsSync(leftoverTmp)).toBe(false);

      if (restartMode === "replay") {
        const app = createApp(engine2);
        const res = await app.request("/feeds/alerts");
        expect(res.status).toBe(503);
        expect(await res.json()).toMatchObject({
          reason: "retention_disabled",
          feed: "alerts",
        });
      }
    }
  });

  it("enforces no-store invalidation across live, reopen, --replay, cold fallback, failed cleanup unlink, and later recovery", async () => {
    const dir = createTempDir();
    const clock = new ManualClock(100_000);
    const cfg = makeConfig(dir, { allowSnapshot: true });

    let phase: "v1" | "no_store" | "fail" | "v2" = "v1";
    const fetchImpl: FetchLike = async () => {
      if (phase === "v1") {
        return geoJsonResponse("v1", "Initial Alert");
      }
      if (phase === "no_store") {
        return geoJsonResponse("secret-restricted", "Restricted", {
          "Cache-Control": "public, No-Store",
        });
      }
      if (phase === "fail") {
        return new Response("upstream down", { status: 500 });
      }
      return geoJsonResponse("v2", "Recovered Alert");
    };

    // 1. Persist valid reusable v1
    const db1 = openDatabase(cfg.server.db_path);
    const store1 = new DiskSnapshotStore(cfg.server.snapshot_dir);
    const engine1 = new RelayEngine({
      config: cfg,
      ledger: new BudgetLedger(db1, { now: () => clock.now() }),
      snapshotStore: store1,
      timers: clock,
      fetchImpl,
    });
    expect(await engine1.readFeed("alerts")).toMatchObject({
      kind: "ok",
      state: "fresh",
    });
    expect(existsSync(store1.getSnapshotPath("alerts"))).toBe(true);

    // 2. Receive no-store -> wipes memory, SQLite payload, and disk snapshot; sets reuse_blocked = 1
    clock.advance(10_000);
    phase = "no_store";
    await engine1.refreshFeed("alerts");
    expect(existsSync(store1.getSnapshotPath("alerts"))).toBe(false);
    expect(await engine1.readFeed("alerts")).toMatchObject({
      kind: "unavailable",
      status: 503,
      reason: "storage_restricted",
    });
    await engine1.shutdown();
    db1.close();

    // 3. Simulate interrupted cleanup: durable reuse_blocked=1 in SQLite + leftover disk snapshot + forced unlink EACCES
    writeFileSync(
      store1.getSnapshotPath("alerts"),
      JSON.stringify({
        feed_id: "alerts",
        captured_at_ms: 100_000,
        payload: [{ id: "v1", event: "Initial Alert", severity: "Severe" }],
      }),
      "utf8",
    );

    const failingUnlink = (): void => {
      const err = new Error("EACCES: permission denied") as NodeJS.ErrnoException;
      err.code = "EACCES";
      throw err;
    };

    // Reopen in --replay with forced unlink failure -> stays strictly closed (503 storage_restricted)
    const dbReplay = openDatabase(cfg.server.db_path);
    const failingStoreReplay = new DiskSnapshotStore(cfg.server.snapshot_dir, {
      unlinkImpl: failingUnlink,
    });
    const replayEngine = new RelayEngine({
      config: cfg,
      ledger: new BudgetLedger(dbReplay, { now: () => clock.now() }),
      snapshotStore: failingStoreReplay,
      mode: "replay",
      timers: clock,
    });
    expect(await replayEngine.readFeed("alerts")).toMatchObject({
      kind: "unavailable",
      status: 503,
      reason: "storage_restricted",
    });
    await replayEngine.shutdown();
    dbReplay.close();

    // Reopen in live mode with failing upstream + forced unlink failure -> cold fallback DENIED (503 storage_restricted)
    clock.advance(10_000);
    phase = "fail";
    const dbLiveBlocked = openDatabase(cfg.server.db_path);
    const failingStoreLive = new DiskSnapshotStore(cfg.server.snapshot_dir, {
      unlinkImpl: failingUnlink,
    });
    const liveBlockedEngine = new RelayEngine({
      config: cfg,
      ledger: new BudgetLedger(dbLiveBlocked, { now: () => clock.now() }),
      snapshotStore: failingStoreLive,
      mode: "live",
      timers: clock,
      fetchImpl,
    });
    expect(await liveBlockedEngine.readFeed("alerts")).toMatchObject({
      kind: "unavailable",
      status: 503,
      reason: "storage_restricted",
    });
    await liveBlockedEngine.shutdown();
    dbLiveBlocked.close();

    // 4. Reopen with working filesystem and deliver a later cacheable valid response -> recovers cleanly!
    clock.advance(10_000);
    phase = "v2";
    const dbRecover = openDatabase(cfg.server.db_path);
    openDbs.push(dbRecover);
    const workingStore = new DiskSnapshotStore(cfg.server.snapshot_dir);
    const recoverEngine = new RelayEngine({
      config: cfg,
      ledger: new BudgetLedger(dbRecover, { now: () => clock.now() }),
      snapshotStore: workingStore,
      mode: "live",
      timers: clock,
      fetchImpl,
    });
    openEngines.push(recoverEngine);

    // Boot reconciliation cleaned up the leftover file before serving
    expect(existsSync(workingStore.getSnapshotPath("alerts"))).toBe(false);

    const recovered = await recoverEngine.readFeed("alerts");
    expect(recovered).toMatchObject({
      kind: "ok",
      state: "fresh",
      payload: [{ id: "v2", event: "Recovered Alert", severity: "Severe" }],
    });
    expect(workingStore.read("alerts", "array")?.payload).toEqual([
      { id: "v2", event: "Recovered Alert", severity: "Severe" },
    ]);
  });

  it("--replay serves identical bytes with X-Yoink-State: snapshot and makes 0 upstream fetch calls", async () => {
    const dir = createTempDir();
    const clock = new ManualClock(200_000);
    const cfg = makeConfig(dir, { allowSnapshot: true });

    const store = new DiskSnapshotStore(cfg.server.snapshot_dir);
    const expectedPayload = [
      { id: "pinned-1", event: "Tsunami Watch", severity: "Extreme" },
    ];
    store.write({
      feed_id: "alerts",
      captured_at_ms: 170_000,
      payload: expectedPayload,
    });

    const db = openDatabase(cfg.server.db_path);
    openDbs.push(db);
    let fetchCalls = 0;
    const replayEngine = new RelayEngine({
      config: cfg,
      ledger: new BudgetLedger(db, { now: () => clock.now() }),
      snapshotStore: store,
      mode: "replay",
      timers: clock,
      fetchImpl: async () => {
        fetchCalls += 1;
        return geoJsonResponse("never", "Never Called");
      },
    });
    openEngines.push(replayEngine);

    const app = createApp(replayEngine);
    const res1 = await app.request("/feeds/alerts");
    const res2 = await app.request("/feeds/alerts");

    expect(res1.status).toBe(200);
    expect(res1.headers.get("x-yoink-state")).toBe("snapshot");
    expect(res1.headers.get("x-yoink-age-sec")).toBe("30");
    expect(res1.headers.get("x-yoink-budget-remaining")).toBe("10");
    expect(res1.headers.get("cache-control")).toBe("no-store");

    const text1 = await res1.text();
    const text2 = await res2.text();
    expect(text1).toBe(JSON.stringify(expectedPayload));
    expect(text2).toBe(text1);
    expect(fetchCalls).toBe(0);
  });

  it("fresh DB + committed disk snapshot + failing upstream falls back to 200 snapshot; missing snapshot returns 503", async () => {
    const dirWithSnap = createTempDir();
    const clock = new ManualClock(300_000);
    const cfgWithSnap = makeConfig(dirWithSnap, { allowSnapshot: true });

    const store = new DiskSnapshotStore(cfgWithSnap.server.snapshot_dir);
    store.write({
      feed_id: "alerts",
      captured_at_ms: 290_000,
      payload: [{ id: "fallback-1", event: "Heat Advisory", severity: "Moderate" }],
    });

    const db1 = openDatabase(cfgWithSnap.server.db_path);
    openDbs.push(db1);
    const engine1 = new RelayEngine({
      config: cfgWithSnap,
      ledger: new BudgetLedger(db1, { now: () => clock.now() }),
      snapshotStore: store,
      mode: "live",
      timers: clock,
      fetchImpl: async () => new Response("503 down", { status: 503 }),
    });
    openEngines.push(engine1);

    const app1 = createApp(engine1);
    const fallbackRes = await app1.request("/feeds/alerts");
    expect(fallbackRes.status).toBe(200);
    expect(fallbackRes.headers.get("x-yoink-state")).toBe("snapshot");
    expect(fallbackRes.headers.get("x-yoink-age-sec")).toBe("10");
    expect(await fallbackRes.json()).toEqual([
      { id: "fallback-1", event: "Heat Advisory", severity: "Moderate" },
    ]);

    // Fresh DB + missing snapshot + failing upstream -> 503
    const dirNoSnap = createTempDir();
    const cfgNoSnap = makeConfig(dirNoSnap, { allowSnapshot: true });
    const db2 = openDatabase(cfgNoSnap.server.db_path);
    openDbs.push(db2);
    const engine2 = new RelayEngine({
      config: cfgNoSnap,
      ledger: new BudgetLedger(db2, { now: () => clock.now() }),
      snapshotStore: new DiskSnapshotStore(cfgNoSnap.server.snapshot_dir),
      mode: "live",
      timers: clock,
      fetchImpl: async () => new Response("500 error", { status: 500 }),
    });
    openEngines.push(engine2);

    const app2 = createApp(engine2);
    const missRes = await app2.request("/feeds/alerts");
    expect(missRes.status).toBe(503);
    expect(await missRes.json()).toMatchObject({
      reason: "upstream_failed",
      feed: "alerts",
    });
  });

  it("refuses symlinked snapshot files (skipped gracefully if OS restricts unprivileged symlinks)", () => {
    const dir = createTempDir();
    const store = new DiskSnapshotStore(join(dir, "snapshots"));
    const targetFile = join(dir, "outside.json");
    writeFileSync(
      targetFile,
      JSON.stringify({ feed_id: "alerts", captured_at_ms: 1, payload: [] }),
      "utf8",
    );

    const snapPath = store.getSnapshotPath("alerts");
    store.write({ feed_id: "alerts", captured_at_ms: 1, payload: [] });
    store.removeFeedAndTemps("alerts");

    try {
      symlinkSync(targetFile, snapPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EPERM" || code === "EACCES") {
        return;
      }
      throw err;
    }

    expect(store.read("alerts", "array")).toBeNull();
    expect(() =>
      store.write({ feed_id: "alerts", captured_at_ms: 2, payload: [] }),
    ).toThrow(/symlink/i);
    expect(() => store.removeFeedAndTemps("alerts")).toThrow(/symlink/i);
  });
});
