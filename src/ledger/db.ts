import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import * as sqlite from "node:sqlite";

export type SqliteDatabase = sqlite.DatabaseSync;

export const SQLITE_BUSY_TIMEOUT_MS = 250;
export const LEDGER_SCHEMA_VERSION = 1;
export const DEMO_APPLICATION_ID = 0x594f444d; // "YODM"

const DatabaseCtor = sqlite.Database ?? sqlite.DatabaseSync;

export class UnsupportedSchemaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsupportedSchemaError";
  }
}

export class DatabaseOwnershipError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DatabaseOwnershipError";
  }
}

export interface OpenDatabaseOptions {
  /**
   * Must remain false in live mode so live startup refuses demo-marked databases (§8.1).
   */
  allowDemoDatabase?: boolean;
}

const SCHEMA_V1_DDL = `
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
  reuse_blocked         INTEGER NOT NULL DEFAULT 0 CHECK (reuse_blocked IN (0, 1))
);
`;

const REQUIRED_CORE_TABLES = [
  "budget_reservations",
  "budget_backoff",
  "feed_state",
] as const;

export function isInMemoryDbPath(dbPath: string): boolean {
  return dbPath === ":memory:" || dbPath.startsWith("file::memory:");
}

export function getSqliteDatabaseCtor(): typeof sqlite.DatabaseSync {
  return DatabaseCtor;
}

export function readPragmaSingleValue(
  db: SqliteDatabase,
  pragmaName: string,
): unknown {
  const row = db.prepare(`PRAGMA ${pragmaName}`).get() as
    | Record<string, unknown>
    | undefined;
  if (!row) {
    return undefined;
  }
  const values = Object.values(row);
  return values[0];
}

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

function getUserTables(db: SqliteDatabase): Set<string> {
  const rows = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
    )
    .all() as Array<{ name: string }>;
  return new Set(rows.map((r) => r.name));
}

function getTableColumns(db: SqliteDatabase, tableName: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{
    name: string;
  }>;
  return new Set(rows.map((r) => r.name));
}

function verifyV1SchemaIntegrity(db: SqliteDatabase, tables: Set<string>): void {
  for (const required of REQUIRED_CORE_TABLES) {
    if (!tables.has(required)) {
      throw new UnsupportedSchemaError(
        `Database schema version ${LEDGER_SCHEMA_VERSION} is missing required table "${required}".`,
      );
    }
  }

  const reservationCols = getTableColumns(db, "budget_reservations");
  for (const col of [
    "id",
    "budget_name",
    "feed_id",
    "cost",
    "reserved_at_ms",
    "status",
    "http_status",
    "error_detail",
    "completed_at_ms",
  ]) {
    if (!reservationCols.has(col)) {
      throw new UnsupportedSchemaError(
        `Table "budget_reservations" is missing required column "${col}".`,
      );
    }
  }

  const backoffCols = getTableColumns(db, "budget_backoff");
  for (const col of ["budget_name", "retry_after_ms", "updated_at_ms"]) {
    if (!backoffCols.has(col)) {
      throw new UnsupportedSchemaError(
        `Table "budget_backoff" is missing required column "${col}".`,
      );
    }
  }

  const feedCols = getTableColumns(db, "feed_state");
  for (const col of [
    "feed_id",
    "last_valid_payload",
    "last_valid_at_ms",
    "last_attempt_at_ms",
    "last_attempt_status",
    "last_error_detail",
    "last_read_at_ms",
    "reuse_blocked",
  ]) {
    if (!feedCols.has(col)) {
      throw new UnsupportedSchemaError(
        `Table "feed_state" is missing required column "${col}".`,
      );
    }
  }

  const ddlRow = db
    .prepare(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'budget_reservations'",
    )
    .get() as { sql?: string } | undefined;
  if (!ddlRow?.sql || !ddlRow.sql.includes("storage_restricted")) {
    throw new UnsupportedSchemaError(
      'Table "budget_reservations" does not permit status "storage_restricted".',
    );
  }
}

function hasSupportedLegacyV0Schema(
  db: SqliteDatabase,
  tables: Set<string>,
): boolean {
  for (const required of REQUIRED_CORE_TABLES) {
    if (!tables.has(required)) {
      return false;
    }
  }

  const resCols = getTableColumns(db, "budget_reservations");
  const requiredResCols = [
    "id",
    "budget_name",
    "feed_id",
    "cost",
    "reserved_at_ms",
    "status",
    "http_status",
    "error_detail",
    "completed_at_ms",
  ];
  if (!requiredResCols.every((c) => resCols.has(c))) {
    return false;
  }

  const backoffCols = getTableColumns(db, "budget_backoff");
  if (!["budget_name", "retry_after_ms", "updated_at_ms"].every((c) => backoffCols.has(c))) {
    return false;
  }

  const feedCols = getTableColumns(db, "feed_state");
  const requiredFeedCols = [
    "feed_id",
    "last_valid_payload",
    "last_valid_at_ms",
    "last_attempt_at_ms",
    "last_attempt_status",
    "last_error_detail",
    "last_read_at_ms",
  ];
  return requiredFeedCols.every((c) => feedCols.has(c));
}

function migrateLegacyV0ToV1(db: SqliteDatabase): void {
  // Rebuild budget_reservations so its CHECK constraint includes 'storage_restricted'
  // while preserving all existing reservation rows and IDs.
  db.exec(`
    CREATE TABLE budget_reservations_v1 (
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

    INSERT INTO budget_reservations_v1 (
      id, budget_name, feed_id, cost, reserved_at_ms, status, http_status, error_detail, completed_at_ms
    )
    SELECT
      id, budget_name, feed_id, cost, reserved_at_ms, status, http_status, error_detail, completed_at_ms
    FROM budget_reservations;

    DROP TABLE budget_reservations;
    ALTER TABLE budget_reservations_v1 RENAME TO budget_reservations;

    CREATE INDEX IF NOT EXISTS idx_budget_window
      ON budget_reservations (budget_name, reserved_at_ms);
  `);

  const feedCols = getTableColumns(db, "feed_state");
  if (!feedCols.has("reuse_blocked")) {
    db.exec(
      "ALTER TABLE feed_state ADD COLUMN reuse_blocked INTEGER NOT NULL DEFAULT 0 CHECK (reuse_blocked IN (0, 1))",
    );
  }

  db.exec(`PRAGMA user_version = ${LEDGER_SCHEMA_VERSION}`);
}

function initializeSchema(db: SqliteDatabase): void {
  runImmediateTransaction(db, () => {
    const userVersion = Number(readPragmaSingleValue(db, "user_version") ?? 0);
    const tables = getUserTables(db);

    if (userVersion === 0 && tables.size === 0) {
      db.exec(SCHEMA_V1_DDL);
      db.exec(`PRAGMA user_version = ${LEDGER_SCHEMA_VERSION}`);
      return;
    }

    if (userVersion === LEDGER_SCHEMA_VERSION) {
      verifyV1SchemaIntegrity(db, tables);
      return;
    }

    if (userVersion === 0 && hasSupportedLegacyV0Schema(db, tables)) {
      migrateLegacyV0ToV1(db);
      verifyV1SchemaIntegrity(db, getUserTables(db));
      return;
    }

    throw new UnsupportedSchemaError(
      `Unsupported SQLite schema (user_version=${userVersion}). Refusing to open or reset database.`,
    );
  });
}

function assertNotDemoDatabase(dbPath: string): void {
  if (!existsSync(dbPath)) {
    return;
  }

  let roDb: SqliteDatabase | undefined;
  try {
    roDb = new DatabaseCtor(dbPath, {
      readOnly: true,
      timeout: SQLITE_BUSY_TIMEOUT_MS,
    });
    const appId = Number(readPragmaSingleValue(roDb, "application_id") ?? 0);
    if (appId === DEMO_APPLICATION_ID) {
      throw new DatabaseOwnershipError(
        `Refusing to open demo-marked database "${dbPath}" in live mode.`,
      );
    }
  } finally {
    roDb?.close();
  }
}

export function applyDurabilityAndSchema(
  db: SqliteDatabase,
  dbPath: string,
): void {
  const inMemory = isInMemoryDbPath(dbPath);

  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA synchronous = FULL");
  db.exec("PRAGMA foreign_keys = ON");

  if (!inMemory) {
    const effectiveJournalMode = String(
      readPragmaSingleValue(db, "journal_mode") ?? "",
    ).toLowerCase();
    const effectiveSynchronous = Number(
      readPragmaSingleValue(db, "synchronous") ?? -1,
    );

    if (effectiveJournalMode !== "wal" || effectiveSynchronous !== 2) {
      throw new Error(
        `Failed to establish required SQLite durability settings on "${dbPath}" (expected journal_mode=wal, synchronous=2; got journal_mode=${effectiveJournalMode}, synchronous=${effectiveSynchronous}).`,
      );
    }
  }

  initializeSchema(db);
}

export function openDatabase(
  dbPath: string,
  options: OpenDatabaseOptions = {},
): SqliteDatabase {
  const inMemory = isInMemoryDbPath(dbPath);
  const allowDemo = options.allowDemoDatabase ?? false;

  if (!inMemory) {
    if (!allowDemo) {
      assertNotDemoDatabase(dbPath);
    }
    mkdirSync(dirname(dbPath), { recursive: true });
  }

  const db = new DatabaseCtor(dbPath, { timeout: SQLITE_BUSY_TIMEOUT_MS });
  try {
    if (!inMemory && !allowDemo) {
      const appId = Number(readPragmaSingleValue(db, "application_id") ?? 0);
      if (appId === DEMO_APPLICATION_ID) {
        throw new DatabaseOwnershipError(
          `Refusing to open demo-marked database "${dbPath}" in live mode.`,
        );
      }
    }

    applyDurabilityAndSchema(db, dbPath);
    return db;
  } catch (err) {
    try {
      db.close();
    } catch {
      // Ignore close error on failed initialization
    }
    throw err;
  }
}
