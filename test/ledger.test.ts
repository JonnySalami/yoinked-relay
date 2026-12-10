import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  BudgetLedger,
  parseRetryAfterMs,
} from "../src/ledger/budget-ledger.js";
import {
  DatabaseOwnershipError,
  DEMO_APPLICATION_ID,
  getSqliteDatabaseCtor,
  LEDGER_SCHEMA_VERSION,
  openDatabase,
  readPragmaSingleValue,
  runImmediateTransaction,
  UnsupportedSchemaError,
  type SqliteDatabase,
} from "../src/ledger/db.js";

const tempDirs: string[] = [];
const openHandles: SqliteDatabase[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "yoink-ledger-test-"));
  tempDirs.push(dir);
  return dir;
}

function trackDb(db: SqliteDatabase): SqliteDatabase {
  openHandles.push(db);
  return db;
}

afterEach(() => {
  while (openHandles.length > 0) {
    const db = openHandles.pop();
    try {
      db?.close();
    } catch {
      // Already closed in test
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("SQLite database initialization, pragmas, migrations, and transactions", () => {
  it("verifies WAL, synchronous=2, foreign_keys=1, and user_version=1 on file-backed DB and retains state across reopen", () => {
    const dir = createTempDir();
    const dbPath = join(dir, "nested", "ledger.db");

    const db1 = openDatabase(dbPath);
    try {
      expect(
        String(readPragmaSingleValue(db1, "journal_mode")).toLowerCase(),
      ).toBe("wal");
      expect(Number(readPragmaSingleValue(db1, "synchronous"))).toBe(2);
      expect(Number(readPragmaSingleValue(db1, "foreign_keys"))).toBe(1);
      expect(Number(readPragmaSingleValue(db1, "user_version"))).toBe(
        LEDGER_SCHEMA_VERSION,
      );

      const ledger1 = new BudgetLedger(db1, { now: () => 10_000 });
      const res = ledger1.tryReserveCredit({
        budgetName: "api_quota",
        feedId: "feed_a",
        cost: 2,
        maxCredits: 5,
        windowMs: 60_000,
        effectiveIntervalMs: 5_000,
      });
      expect(res.granted).toBe(true);
    } finally {
      db1.close();
    }

    const db2 = trackDb(openDatabase(dbPath));
    const ledger2 = new BudgetLedger(db2, { now: () => 12_000 });
    const stats = ledger2.getBudgetStats("api_quota", 5, 60_000);
    expect(stats.usedCredits).toBe(2);
    expect(stats.remainingCredits).toBe(3);

    const feedState = ledger2.getFeedState("feed_a");
    expect(feedState?.last_attempt_at_ms).toBe(10_000);
  });

  it("persists an orphaned reservation and attempt timestamp when a child process terminates before sending", () => {
    const dir = createTempDir();
    const dbPath = join(dir, "crash-ledger.db");

    const dbModuleUrl = pathToFileURL(resolve("src/ledger/db.ts")).href;
    const ledgerModuleUrl = pathToFileURL(
      resolve("src/ledger/budget-ledger.ts"),
    ).href;

    const childScript = `
      import { openDatabase } from ${JSON.stringify(dbModuleUrl)};
      import { BudgetLedger } from ${JSON.stringify(ledgerModuleUrl)};

      const db = openDatabase(${JSON.stringify(dbPath)});
      const ledger = new BudgetLedger(db, { now: () => 50_000 });
      const result = ledger.tryReserveCredit({
        budgetName: "crash_budget",
        feedId: "crash_feed",
        cost: 3,
        maxCredits: 5,
        windowMs: 600_000,
        effectiveIntervalMs: 10_000,
      });
      if (!result.granted) {
        process.exit(2);
      }
      // Abrupt termination immediately after commit, before any HTTP send or finalization
      process.kill(process.pid, "SIGKILL");
    `;

    const child = spawnSync(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "-e", childScript],
      { encoding: "utf8" },
    );

    // Child should not exit cleanly with code 0
    expect(child.status === 0 && child.signal === null).toBe(false);

    const reopened = trackDb(openDatabase(dbPath));
    const ledger = new BudgetLedger(reopened, { now: () => 55_000 });

    const stats = ledger.getBudgetStats("crash_budget", 5, 600_000);
    expect(stats.usedCredits).toBe(3);
    expect(stats.remainingCredits).toBe(2);

    const state = ledger.getFeedState("crash_feed");
    expect(state?.last_attempt_at_ms).toBe(50_000);

    // Pacing still applies immediately after crash recovery
    const denied = ledger.tryReserveCredit({
      budgetName: "crash_budget",
      feedId: "crash_feed",
      cost: 1,
      maxCredits: 5,
      windowMs: 600_000,
      effectiveIntervalMs: 10_000,
    });
    expect(denied).toMatchObject({
      granted: false,
      reason: "pacing_wait",
      remainingCredits: 2,
      retryAfterMs: 60_000,
    });
  });

  it("rejects async callbacks in runImmediateTransaction at runtime and rolls back partial writes", () => {
    const db = trackDb(openDatabase(":memory:"));

    expect(() =>
      runImmediateTransaction(
        db,
        // @ts-expect-error compile-time rejection of Promise-returning callbacks
        async () => {
          db.prepare(
            "INSERT INTO budget_backoff (budget_name, retry_after_ms, updated_at_ms) VALUES (?, ?, ?)",
          ).run("b1", 99_999, 1_000);
          return 123;
        },
      ),
    ).toThrow(/Async callbacks are forbidden/i);

    const row = db
      .prepare("SELECT * FROM budget_backoff WHERE budget_name = 'b1'")
      .get();
    expect(row).toBeUndefined();
  });

  it("migrates a supported legacy v0 schema transactionally while preserving rows", () => {
    const dir = createTempDir();
    const dbPath = join(dir, "legacy.db");
    const Ctor = getSqliteDatabaseCtor();
    const raw = new Ctor(dbPath);
    try {
      raw.exec(`
        CREATE TABLE budget_reservations (
          id                INTEGER PRIMARY KEY AUTOINCREMENT,
          budget_name       TEXT    NOT NULL,
          feed_id           TEXT    NOT NULL,
          cost              INTEGER NOT NULL CHECK (cost > 0),
          reserved_at_ms    INTEGER NOT NULL,
          status            TEXT    NOT NULL CHECK (
                              status IN ('reserved', 'ok', 'quarantined', 'rate_limited', 'http_error', 'network_error')
                            ),
          http_status       INTEGER,
          error_detail      TEXT,
          completed_at_ms   INTEGER
        );
        CREATE TABLE budget_backoff (
          budget_name       TEXT    PRIMARY KEY,
          retry_after_ms    INTEGER NOT NULL,
          updated_at_ms     INTEGER NOT NULL
        );
        CREATE TABLE feed_state (
          feed_id               TEXT    PRIMARY KEY,
          last_valid_payload    TEXT,
          last_valid_at_ms      INTEGER,
          last_attempt_at_ms    INTEGER,
          last_attempt_status   TEXT,
          last_error_detail     TEXT,
          last_read_at_ms       INTEGER
        );
        INSERT INTO budget_reservations (budget_name, feed_id, cost, reserved_at_ms, status)
        VALUES ('b1', 'f1', 2, 1000, 'ok');
        INSERT INTO budget_backoff (budget_name, retry_after_ms, updated_at_ms)
        VALUES ('b1', 50000, 1000);
        INSERT INTO feed_state (feed_id, last_valid_payload, last_valid_at_ms, last_attempt_at_ms, last_attempt_status)
        VALUES ('f1', '[]', 1000, 1000, 'ok');
      `);
    } finally {
      raw.close();
    }

    const migrated = trackDb(openDatabase(dbPath));
    expect(Number(readPragmaSingleValue(migrated, "user_version"))).toBe(1);

    const ledger = new BudgetLedger(migrated, { now: () => 2_000 });
    expect(ledger.getBudgetStats("b1", 10, 60_000).usedCredits).toBe(2);
    expect(ledger.getBackoff("b1")?.retryAfterMs).toBe(50_000);
    expect(ledger.getFeedState("f1")).toMatchObject({
      feed_id: "f1",
      last_valid_payload: "[]",
      last_attempt_at_ms: 1_000,
      reuse_blocked: false,
    });

    // Verify new 'storage_restricted' status is now accepted by CHECK constraint
    const res = ledger.tryReserveCredit({
      budgetName: "b1",
      feedId: "f2",
      cost: 1,
      maxCredits: 10,
      windowMs: 60_000,
      effectiveIntervalMs: 1_000,
      nowMs: 60_000,
    });
    expect(res.granted).toBe(true);
    if (res.granted) {
      ledger.finalizeReservation({
        reservationId: res.reservationId,
        budgetName: "b1",
        feedId: "f2",
        status: "storage_restricted",
        httpStatus: 200,
        errorDetail: "no-store",
        completedAtMs: 60_100,
      });
      expect(ledger.getFeedState("f2")?.reuse_blocked).toBe(true);
    }
  });

  it("fails closed on unsupported future schema version or foreign database without resetting", () => {
    const dir = createTempDir();

    const futurePath = join(dir, "future.db");
    const Ctor = getSqliteDatabaseCtor();
    const futureRaw = new Ctor(futurePath);
    try {
      futureRaw.exec("PRAGMA user_version = 99");
      futureRaw.exec("CREATE TABLE sentinel (id INTEGER PRIMARY KEY)");
      futureRaw.exec("INSERT INTO sentinel VALUES (42)");
    } finally {
      futureRaw.close();
    }

    expect(() => openDatabase(futurePath)).toThrow(UnsupportedSchemaError);

    // Ensure database was not reset or altered
    const checkFuture = trackDb(new Ctor(futurePath, { readOnly: true }));
    expect(checkFuture.prepare("SELECT id FROM sentinel").get()).toEqual({
      id: 42,
    });

    const foreignPath = join(dir, "foreign.db");
    const foreignRaw = new Ctor(foreignPath);
    try {
      foreignRaw.exec("CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT)");
    } finally {
      foreignRaw.close();
    }

    expect(() => openDatabase(foreignPath)).toThrow(UnsupportedSchemaError);
  });

  it("refuses demo-marked databases in live mode before modifying PRAGMAs or schema", () => {
    const dir = createTempDir();
    const demoPath = join(dir, "demo.db");
    const Ctor = getSqliteDatabaseCtor();
    const demoRaw = new Ctor(demoPath);
    try {
      demoRaw.exec(`PRAGMA application_id = ${DEMO_APPLICATION_ID}`);
      demoRaw.exec("CREATE TABLE demo_meta (id INTEGER PRIMARY KEY)");
    } finally {
      demoRaw.close();
    }

    expect(() => openDatabase(demoPath)).toThrow(DatabaseOwnershipError);
  });
});

describe("BudgetLedger atomic reservation, pacing, pruning, and retention", () => {
  it("enforces hard cap across sequential and weighted (cost 1 + cost 5) reservations", () => {
    const db = trackDb(openDatabase(":memory:"));
    let now = 100_000;
    const ledger = new BudgetLedger(db, { now: () => now });

    const r1 = ledger.tryReserveCredit({
      budgetName: "shared",
      feedId: "cheap",
      cost: 1,
      maxCredits: 7,
      windowMs: 60_000,
      effectiveIntervalMs: 1_000,
    });
    expect(r1).toMatchObject({
      granted: true,
      usedCredits: 1,
      remainingCredits: 6,
    });

    now += 1_000;
    const r2 = ledger.tryReserveCredit({
      budgetName: "shared",
      feedId: "heavy",
      cost: 5,
      maxCredits: 7,
      windowMs: 60_000,
      effectiveIntervalMs: 1_000,
    });
    expect(r2).toMatchObject({
      granted: true,
      usedCredits: 6,
      remainingCredits: 1,
    });

    // Only 1 credit left: heavy (cost 5) must be denied, cheap (cost 1) still fits
    now += 2_000;
    const r3 = ledger.tryReserveCredit({
      budgetName: "shared",
      feedId: "heavy",
      cost: 5,
      maxCredits: 7,
      windowMs: 60_000,
      effectiveIntervalMs: 1_000,
    });
    expect(r3).toMatchObject({
      granted: false,
      reason: "budget_exhausted",
      usedCredits: 6,
      remainingCredits: 1,
      retryAfterMs: 101_000 + 60_000,
    });

    const r4 = ledger.tryReserveCredit({
      budgetName: "shared",
      feedId: "cheap",
      cost: 1,
      maxCredits: 7,
      windowMs: 60_000,
      effectiveIntervalMs: 1_000,
    });
    expect(r4).toMatchObject({
      granted: true,
      usedCredits: 7,
      remainingCredits: 0,
    });

    // Unfinalized 'reserved' rows still count until exact rolling window expiry
    now = 100_000 + 59_999;
    expect(ledger.getBudgetStats("shared", 7, 60_000).remainingCredits).toBe(0);

    // At exact expiry boundary (reserved_at_ms + windowMs), first cost-1 reservation expires
    now = 100_000 + 60_000;
    expect(ledger.getBudgetStats("shared", 7, 60_000)).toMatchObject({
      usedCredits: 6,
      remainingCredits: 1,
    });
  });

  it("blocks on active budget_backoff, pacing_wait, and no_auto_capacity without spending credits", () => {
    const db = trackDb(openDatabase(":memory:"));
    let now = 10_000;
    const ledger = new BudgetLedger(db, { now: () => now });

    // No auto capacity
    const noCap = ledger.tryReserveCredit({
      budgetName: "b1",
      feedId: "f1",
      cost: 1,
      maxCredits: 10,
      windowMs: 60_000,
      effectiveIntervalMs: null,
    });
    expect(noCap).toMatchObject({
      granted: false,
      reason: "no_auto_capacity",
      remainingCredits: 10,
    });

    // Grant initial reservation at t=10_000
    const first = ledger.tryReserveCredit({
      budgetName: "b1",
      feedId: "f1",
      cost: 1,
      maxCredits: 10,
      windowMs: 60_000,
      effectiveIntervalMs: 5_000,
    });
    expect(first.granted).toBe(true);

    // Within pacing interval (t=14_999) -> pacing_wait, no credits spent
    now = 14_999;
    const pacingDenied = ledger.tryReserveCredit({
      budgetName: "b1",
      feedId: "f1",
      cost: 1,
      maxCredits: 10,
      windowMs: 60_000,
      effectiveIntervalMs: 5_000,
    });
    expect(pacingDenied).toMatchObject({
      granted: false,
      reason: "pacing_wait",
      remainingCredits: 9,
      retryAfterMs: 15_000,
    });
    expect(ledger.getFeedState("f1")?.last_attempt_at_ms).toBe(10_000);

    // Active budget backoff blocks even after pacing interval elapsed,
    // returning the actual live rolling-window remainingCredits.
    ledger.setBackoff("b1", 25_000, now);
    // Earlier backoff must never shorten an existing later deadline
    ledger.setBackoff("b1", 20_000, now);
    expect(ledger.getBackoff("b1", now)?.retryAfterMs).toBe(25_000);

    now = 20_000;
    const backoffDenied = ledger.tryReserveCredit({
      budgetName: "b1",
      feedId: "f1",
      cost: 1,
      maxCredits: 10,
      windowMs: 60_000,
      effectiveIntervalMs: 5_000,
    });
    expect(backoffDenied).toMatchObject({
      granted: false,
      reason: "backoff_active",
      usedCredits: 1,
      remainingCredits: 9,
      retryAfterMs: 25_000,
    });
    expect(ledger.getBudgetStats("b1", 10, 60_000).usedCredits).toBe(1);

    // Seed valid payload + completed status, then make a new reservation after backoff expires:
    // tryReserveCredit must update last_attempt_at_ms while preserving last_valid_payload and last_attempt_status.
    ledger.upsertFeedState({
      feedId: "f1",
      allowSnapshot: true,
      lastValidPayload: '[{"id":"preserved"}]',
      lastValidAtMs: 10_500,
      lastAttemptStatus: "ok",
    });

    now = 25_000;
    const second = ledger.tryReserveCredit({
      budgetName: "b1",
      feedId: "f1",
      cost: 1,
      maxCredits: 10,
      windowMs: 60_000,
      effectiveIntervalMs: 5_000,
    });
    expect(second.granted).toBe(true);
    expect(ledger.getFeedState("f1")).toMatchObject({
      last_attempt_at_ms: 25_000,
      last_valid_payload: '[{"id":"preserved"}]',
      last_valid_at_ms: 10_500,
      last_attempt_status: "ok",
    });
  });

  it("rolls back both reservation insert and feed_state upsert atomically on mid-transaction failure", () => {
    const db = trackDb(openDatabase(":memory:"));
    const ledger = new BudgetLedger(db, { now: () => 5_000 });

    // Inject failure right after budget_reservations INSERT when feed_state upsert runs
    db.exec(`
      CREATE TRIGGER fail_feed_state_insert
      BEFORE INSERT ON feed_state
      BEGIN
        SELECT RAISE(ABORT, 'injected_mid_tx_failure');
      END;
    `);

    const res = ledger.tryReserveCredit({
      budgetName: "atomic_budget",
      feedId: "atomic_feed",
      cost: 2,
      maxCredits: 10,
      windowMs: 60_000,
      effectiveIntervalMs: 1_000,
    });

    expect(res).toMatchObject({
      granted: false,
      reason: "ledger_error",
      remainingCredits: 0,
    });

    db.exec("DROP TRIGGER fail_feed_state_insert");

    const reservationCount = db
      .prepare("SELECT COUNT(*) AS cnt FROM budget_reservations")
      .get() as { cnt: number };
    const feedCount = db
      .prepare("SELECT COUNT(*) AS cnt FROM feed_state")
      .get() as { cnt: number };

    expect(reservationCount.cnt).toBe(0);
    expect(feedCount.cnt).toBe(0);
  });

  it("prunes expired reservations per configured budget window and leaves longer and unknown budgets intact", () => {
    const db = trackDb(openDatabase(":memory:"));
    const ledger = new BudgetLedger(db, { now: () => 0 });

    const TEN_MIN_MS = 10 * 60_000;
    const ONE_HOUR_MS = 60 * 60_000;
    const ONE_DAY_MS = 24 * 60 * 60_000;

    // Seed reservations at t=0 across 10m, 24h, and unknown budgets
    expect(
      ledger.tryReserveCredit({
        budgetName: "short_budget",
        feedId: "f_short",
        cost: 1,
        maxCredits: 10,
        windowMs: TEN_MIN_MS,
        effectiveIntervalMs: 1_000,
        nowMs: 0,
      }).granted,
    ).toBe(true);

    expect(
      ledger.tryReserveCredit({
        budgetName: "daily_budget",
        feedId: "f_daily",
        cost: 1,
        maxCredits: 500,
        windowMs: ONE_DAY_MS,
        effectiveIntervalMs: 1_000,
        nowMs: 0,
      }).granted,
    ).toBe(true);

    expect(
      ledger.tryReserveCredit({
        budgetName: "unknown_budget",
        feedId: "f_unknown",
        cost: 1,
        maxCredits: 10,
        windowMs: TEN_MIN_MS,
        effectiveIntervalMs: 1_000,
        nowMs: 0,
      }).granted,
    ).toBe(true);

    // Add a short_budget row at exact expiry boundary (t = 50m when pruning at t = 60m)
    // and one still-active row at t = 50m + 1ms
    expect(
      ledger.tryReserveCredit({
        budgetName: "short_budget",
        feedId: "f_short_boundary",
        cost: 1,
        maxCredits: 10,
        windowMs: TEN_MIN_MS,
        effectiveIntervalMs: 1_000,
        nowMs: ONE_HOUR_MS - TEN_MIN_MS,
      }).granted,
    ).toBe(true);

    expect(
      ledger.tryReserveCredit({
        budgetName: "short_budget",
        feedId: "f_short_active",
        cost: 1,
        maxCredits: 10,
        windowMs: TEN_MIN_MS,
        effectiveIntervalMs: 1_000,
        nowMs: ONE_HOUR_MS - TEN_MIN_MS + 1,
      }).granted,
    ).toBe(true);

    const deleted = ledger.pruneExpiredReservations(
      [
        { name: "short_budget", window_ms: TEN_MIN_MS },
        { name: "daily_budget", window_ms: ONE_DAY_MS },
      ],
      ONE_HOUR_MS,
    );

    // Only the two expired short_budget rows (t=0 and t=50m) are deleted
    expect(deleted).toBe(2);

    const remaining = db
      .prepare(
        "SELECT budget_name, feed_id, reserved_at_ms FROM budget_reservations ORDER BY id ASC",
      )
      .all() as Array<{
      budget_name: string;
      feed_id: string;
      reserved_at_ms: number;
    }>;

    expect(remaining).toEqual([
      { budget_name: "daily_budget", feed_id: "f_daily", reserved_at_ms: 0 },
      { budget_name: "unknown_budget", feed_id: "f_unknown", reserved_at_ms: 0 },
      {
        budget_name: "short_budget",
        feed_id: "f_short_active",
        reserved_at_ms: ONE_HOUR_MS - TEN_MIN_MS + 1,
      },
    ]);
  });

  it("enforces allowSnapshot=false NULL payloads and supports storage_restricted reuse blocks + 429/503 Retry-After", () => {
    const db = trackDb(openDatabase(":memory:"));
    const ledger = new BudgetLedger(db, { now: () => 10_000 });

    // allowSnapshot=false must store NULL payload in SQLite
    ledger.upsertFeedState({
      feedId: "ram_only",
      allowSnapshot: false,
      lastValidPayload: JSON.stringify([{ id: "1" }]),
      lastValidAtMs: 10_000,
      lastAttemptAtMs: 10_000,
      lastAttemptStatus: "ok",
    });

    const ramState = ledger.getFeedState("ram_only");
    expect(ramState?.last_valid_payload).toBeNull();
    expect(ramState?.last_valid_at_ms).toBeNull();
    expect(ramState?.last_attempt_at_ms).toBe(10_000);

    // allowSnapshot=true persists payload
    const r1 = ledger.tryReserveCredit({
      budgetName: "b1",
      feedId: "persisted",
      cost: 1,
      maxCredits: 10,
      windowMs: 60_000,
      effectiveIntervalMs: 1_000,
      nowMs: 10_000,
    });
    expect(r1.granted).toBe(true);
    if (!r1.granted) return;

    ledger.finalizeReservation({
      reservationId: r1.reservationId,
      budgetName: "b1",
      feedId: "persisted",
      status: "ok",
      httpStatus: 200,
      completedAtMs: 10_100,
      allowSnapshot: true,
      validPayloadJson: '[{"id":"v1"}]',
    });
    expect(ledger.getFeedState("persisted")).toMatchObject({
      last_valid_payload: '[{"id":"v1"}]',
      last_valid_at_ms: 10_100,
      last_attempt_status: "ok",
      reuse_blocked: false,
    });

    // 429 + no-store (storage_restricted): clears persisted payload, sets reuse_blocked=1, AND applies shared backoff
    const r2 = ledger.tryReserveCredit({
      budgetName: "b1",
      feedId: "persisted",
      cost: 1,
      maxCredits: 10,
      windowMs: 60_000,
      effectiveIntervalMs: 1_000,
      nowMs: 12_000,
    });
    expect(r2.granted).toBe(true);
    if (!r2.granted) return;

    const f2 = ledger.finalizeReservation({
      reservationId: r2.reservationId,
      budgetName: "b1",
      feedId: "persisted",
      status: "storage_restricted",
      httpStatus: 429,
      errorDetail: "Cache-Control: no-store",
      retryAfterHeader: "120",
      completedAtMs: 12_050,
    });
    expect(f2.backoffAppliedUntilMs).toBe(12_050 + 120_000);
    expect(ledger.getBackoff("b1", 12_050)?.retryAfterMs).toBe(12_050 + 120_000);
    expect(ledger.getFeedState("persisted")).toMatchObject({
      last_valid_payload: null,
      last_valid_at_ms: null,
      last_attempt_status: "storage_restricted",
      reuse_blocked: true,
    });

    // Subsequent cacheable valid 'ok' clears reuse_blocked=0 and restores persisted payload in same commit
    const r3 = ledger.tryReserveCredit({
      budgetName: "b1",
      feedId: "persisted",
      cost: 1,
      maxCredits: 10,
      windowMs: 600_000,
      effectiveIntervalMs: 1_000,
      nowMs: 200_000,
    });
    expect(r3.granted).toBe(true);
    if (!r3.granted) return;

    ledger.finalizeReservation({
      reservationId: r3.reservationId,
      budgetName: "b1",
      feedId: "persisted",
      status: "ok",
      httpStatus: 200,
      completedAtMs: 200_100,
      allowSnapshot: true,
      validPayloadJson: '[{"id":"v2"}]',
    });
    expect(ledger.getFeedState("persisted")).toMatchObject({
      last_valid_payload: '[{"id":"v2"}]',
      last_valid_at_ms: 200_100,
      last_attempt_status: "ok",
      reuse_blocked: false,
    });

    // clearStoredPayload clears payload/timestamp while preserving attempt time & status
    ledger.clearStoredPayload("persisted");
    expect(ledger.getFeedState("persisted")).toMatchObject({
      last_valid_payload: null,
      last_valid_at_ms: null,
      last_attempt_at_ms: 200_000,
      last_attempt_status: "ok",
      reuse_blocked: false,
    });
  });

  it("parses delta-seconds and HTTP-date Retry-After headers and applies 429 default vs 503 header-only rules", () => {
    const now = Date.UTC(2026, 11, 10, 12, 0, 0);
    expect(parseRetryAfterMs("30", now)).toBe(now + 30_000);
    expect(parseRetryAfterMs("Thu, 10 Dec 2026 12:02:00 GMT", now)).toBe(
      now + 120_000,
    );
    expect(parseRetryAfterMs("-5", now)).toBeNull();
    expect(parseRetryAfterMs("not-a-date", now)).toBeNull();
    expect(parseRetryAfterMs(null, now)).toBeNull();

    const db = trackDb(openDatabase(":memory:"));
    const ledger = new BudgetLedger(db, { now: () => now });

    // 503 without Retry-After must NOT set backoff
    const r503NoHdr = ledger.tryReserveCredit({
      budgetName: "b_503",
      feedId: "f1",
      cost: 1,
      maxCredits: 10,
      windowMs: 60_000,
      effectiveIntervalMs: 1_000,
      nowMs: now,
    });
    expect(r503NoHdr.granted).toBe(true);
    if (r503NoHdr.granted) {
      const f = ledger.finalizeReservation({
        reservationId: r503NoHdr.reservationId,
        budgetName: "b_503",
        feedId: "f1",
        status: "http_error",
        httpStatus: 503,
        completedAtMs: now,
      });
      expect(f.backoffAppliedUntilMs).toBeNull();
      expect(ledger.getBackoff("b_503", now)).toBeNull();
    }

    // 429 without Retry-After applies 60s default
    const r429Default = ledger.tryReserveCredit({
      budgetName: "b_429",
      feedId: "f2",
      cost: 1,
      maxCredits: 10,
      windowMs: 60_000,
      effectiveIntervalMs: 1_000,
      nowMs: now,
    });
    expect(r429Default.granted).toBe(true);
    if (r429Default.granted) {
      const f = ledger.finalizeReservation({
        reservationId: r429Default.reservationId,
        budgetName: "b_429",
        feedId: "f2",
        status: "rate_limited",
        httpStatus: 429,
        completedAtMs: now,
      });
      expect(f.backoffAppliedUntilMs).toBe(now + 60_000);
      expect(ledger.getBackoff("b_429", now)?.retryAfterMs).toBe(now + 60_000);
    }

    // 503 with valid Retry-After AND storage_restricted applies shared backoff and reuse_blocked
    const r503NoStore = ledger.tryReserveCredit({
      budgetName: "b_503_nostore",
      feedId: "f3",
      cost: 1,
      maxCredits: 10,
      windowMs: 60_000,
      effectiveIntervalMs: 1_000,
      nowMs: now,
    });
    expect(r503NoStore.granted).toBe(true);
    if (r503NoStore.granted) {
      const f = ledger.finalizeReservation({
        reservationId: r503NoStore.reservationId,
        budgetName: "b_503_nostore",
        feedId: "f3",
        status: "storage_restricted",
        httpStatus: 503,
        retryAfterHeader: "90",
        errorDetail: "Cache-Control: no-store",
        completedAtMs: now,
      });
      expect(f.backoffAppliedUntilMs).toBe(now + 90_000);
      expect(ledger.getBackoff("b_503_nostore", now)?.retryAfterMs).toBe(
        now + 90_000,
      );
      expect(ledger.getFeedState("f3")).toMatchObject({
        last_valid_payload: null,
        last_valid_at_ms: null,
        last_attempt_status: "storage_restricted",
        reuse_blocked: true,
      });
    }
  });
});
