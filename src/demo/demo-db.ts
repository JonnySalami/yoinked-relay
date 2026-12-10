import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import {
  applyDurabilityAndSchema,
  DatabaseOwnershipError,
  DEMO_APPLICATION_ID,
  getSqliteDatabaseCtor,
  readPragmaSingleValue,
  runImmediateTransaction,
  SQLITE_BUSY_TIMEOUT_MS,
  type SqliteDatabase,
} from "../ledger/db.js";
import type { SnapshotRecord, SnapshotStore } from "../storage/snapshots.js";

export const DEMO_FEED_ID = "demo_alerts";
export const DEMO_BUDGET_NAME = "demo_budget";
export const DEMO_META_SCHEMA_VERSION = 1;

const DEMO_META_DDL = `
CREATE TABLE IF NOT EXISTS demo_meta (
  id                 INTEGER PRIMARY KEY CHECK (id = 1),
  schema_version     INTEGER NOT NULL,
  mock_arrivals      INTEGER NOT NULL DEFAULT 0 CHECK (mock_arrivals >= 0),
  reset_in_progress  INTEGER NOT NULL DEFAULT 0 CHECK (reset_in_progress IN (0, 1))
);
`;

export interface DemoMetaRow {
  schema_version: number;
  mock_arrivals: number;
  reset_in_progress: number;
}

export interface DemoOwnerLock {
  lockPath: string;
  release: () => void;
}

export interface VerifiedDemoDatabase {
  db: SqliteDatabase;
  dbPath: string;
  snapshotDir: string;
  snapshotStore: DemoSnapshotStore;
  lock: DemoOwnerLock;
  close: () => void;
}

export interface OpenDemoDatabaseOptions {
  reset?: boolean;
  snapshotDir?: string;
}

function lstatIfExists(targetPath: string) {
  try {
    return lstatSync(targetPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      return null;
    }
    throw err;
  }
}

export function assertPathNotSymlink(targetPath: string, label: string): void {
  const st = lstatIfExists(targetPath);
  if (st !== null && st.isSymbolicLink()) {
    throw new DatabaseOwnershipError(
      `Refusing symlink for ${label}: "${targetPath}".`,
    );
  }
}

function assertExistingAncestorsNotSymlinks(targetPath: string): void {
  let curr = dirname(resolve(targetPath));
  for (;;) {
    const st = lstatIfExists(curr);
    if (st !== null && st.isSymbolicLink()) {
      throw new DatabaseOwnershipError(
        `Refusing symlinked directory in demo path: "${curr}".`,
      );
    }
    const parent = dirname(curr);
    if (parent === curr) {
      break;
    }
    curr = parent;
  }
}

export function resolveDemoSnapshotDir(dbPath: string): string {
  const absDb = resolve(dbPath);
  const slug = basename(absDb).replace(/[^a-zA-Z0-9_-]/g, "_");
  const hash = createHash("sha256").update(absDb).digest("hex").slice(0, 8);
  return join(dirname(absDb), ".yoink-demo-snapshots", `${slug}-${hash}`);
}

function assertNoSymlinksOnDemoTargets(
  absDbPath: string,
  absSnapshotDir: string,
): void {
  assertExistingAncestorsNotSymlinks(absDbPath);
  assertPathNotSymlink(absDbPath, "demo database");
  assertPathNotSymlink(`${absDbPath}-wal`, "demo WAL sidecar");
  assertPathNotSymlink(`${absDbPath}-shm`, "demo SHM sidecar");
  assertPathNotSymlink(`${absDbPath}-journal`, "demo journal sidecar");
  assertPathNotSymlink(`${absDbPath}.lock`, "demo owner lock");

  assertExistingAncestorsNotSymlinks(absSnapshotDir);
  assertPathNotSymlink(absSnapshotDir, "demo snapshot directory");
  assertPathNotSymlink(
    join(absSnapshotDir, `${DEMO_FEED_ID}.json`),
    "demo snapshot file",
  );
}

function isPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ESRCH") {
      return false;
    }
    // EPERM or other non-ESRCH error means the process exists
    return true;
  }
}

export function acquireDemoOwnerLock(absDbPath: string): DemoOwnerLock {
  const lockPath = `${absDbPath}.lock`;
  assertExistingAncestorsNotSymlinks(absDbPath);
  assertPathNotSymlink(lockPath, "demo owner lock");
  mkdirSync(dirname(absDbPath), { recursive: true });

  const payload = JSON.stringify({
    pid: process.pid,
    started_at_ms: Date.now(),
  });

  for (let attempt = 0; attempt < 2; attempt++) {
    assertPathNotSymlink(lockPath, "demo owner lock");
    try {
      const fd = openSync(
        lockPath,
        constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY,
        0o600,
      );
      try {
        writeFileSync(fd, payload, "utf8");
      } finally {
        closeSync(fd);
      }

      let released = false;
      return {
        lockPath,
        release: () => {
          if (released) {
            return;
          }
          released = true;
          try {
            const st = lstatIfExists(lockPath);
            if (st === null || st.isSymbolicLink() || !st.isFile()) {
              return;
            }
            const raw = readFileSync(lockPath, "utf8");
            const parsed = JSON.parse(raw) as { pid?: unknown };
            if (parsed.pid === process.pid) {
              unlinkSync(lockPath);
            }
          } catch {
            // Ignore cleanup errors on lock release
          }
        },
      };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") {
        throw err;
      }

      // Inspect existing lock: reclaim ONLY if PID is valid and kill(pid, 0) throws ESRCH
      assertPathNotSymlink(lockPath, "demo owner lock");
      let existingPid: number | null = null;
      try {
        const raw = readFileSync(lockPath, "utf8");
        const parsed = JSON.parse(raw) as { pid?: unknown };
        if (typeof parsed.pid === "number" && Number.isSafeInteger(parsed.pid)) {
          existingPid = parsed.pid;
        }
      } catch {
        throw new DatabaseOwnershipError(
          `Demo lock "${lockPath}" exists and could not be verified as stale.`,
        );
      }

      if (existingPid === null || isPidAlive(existingPid)) {
        throw new DatabaseOwnershipError(
          `Another YOINK demo process (pid=${existingPid ?? "unknown"}) owns "${absDbPath}".`,
        );
      }

      // Stale lock confirmed via ESRCH -> unlink and retry exclusive acquire once
      try {
        unlinkSync(lockPath);
      } catch (unlinkErr) {
        if ((unlinkErr as NodeJS.ErrnoException).code !== "ENOENT") {
          throw new DatabaseOwnershipError(
            `Unable to reclaim stale demo lock "${lockPath}": ${unlinkErr instanceof Error ? unlinkErr.message : String(unlinkErr)}`,
          );
        }
      }
    }
  }

  throw new DatabaseOwnershipError(
    `Failed to acquire exclusive demo owner lock for "${absDbPath}".`,
  );
}

/**
 * Dedicated snapshot store strictly scoped to `demo_alerts` inside the demo's
 * isolated snapshot directory. Refuses symlinks and never touches adjacent fixtures.
 */
export class DemoSnapshotStore implements SnapshotStore {
  private readonly snapshotDir: string;

  constructor(snapshotDir: string) {
    this.snapshotDir = resolve(snapshotDir);
  }

  private assertAllowedFeed(feedId: string): void {
    if (feedId !== DEMO_FEED_ID) {
      throw new DatabaseOwnershipError(
        `DemoSnapshotStore refuses non-demo feed "${feedId}".`,
      );
    }
  }

  private snapshotFilePath(feedId: string): string {
    this.assertAllowedFeed(feedId);
    return join(this.snapshotDir, `${feedId}.json`);
  }

  read(feedId: string): SnapshotRecord | null {
    const filePath = this.snapshotFilePath(feedId);
    assertPathNotSymlink(this.snapshotDir, "demo snapshot directory");
    assertPathNotSymlink(filePath, "demo snapshot file");
    if (!existsSync(filePath)) {
      return null;
    }
    try {
      const raw = readFileSync(filePath, "utf8");
      return JSON.parse(raw) as SnapshotRecord;
    } catch {
      return null;
    }
  }

  write(record: SnapshotRecord): void {
    const filePath = this.snapshotFilePath(record.feed_id);
    assertExistingAncestorsNotSymlinks(this.snapshotDir);
    assertPathNotSymlink(this.snapshotDir, "demo snapshot directory");
    assertPathNotSymlink(filePath, "demo snapshot file");
    mkdirSync(this.snapshotDir, { recursive: true });

    const tmpPath = join(
      this.snapshotDir,
      `${record.feed_id}.tmp.${process.pid}.${Date.now()}`,
    );
    assertPathNotSymlink(tmpPath, "demo snapshot temp file");
    writeFileSync(tmpPath, JSON.stringify(record), "utf8");
    renameSync(tmpPath, filePath);
  }

  removeFeedAndTemps(feedId: string): void {
    const filePath = this.snapshotFilePath(feedId);
    assertPathNotSymlink(this.snapshotDir, "demo snapshot directory");
    assertPathNotSymlink(filePath, "demo snapshot file");

    if (existsSync(filePath)) {
      unlinkSync(filePath);
    }

    if (!existsSync(this.snapshotDir)) {
      return;
    }

    const prefix = `${feedId}.tmp.`;
    for (const entry of readdirSync(this.snapshotDir)) {
      if (!entry.startsWith(prefix)) {
        continue;
      }
      const candidate = join(this.snapshotDir, entry);
      assertPathNotSymlink(candidate, "demo snapshot temp file");
      unlinkSync(candidate);
    }
  }
}

function readAndVerifyDemoMarkers(
  db: SqliteDatabase,
  absDbPath: string,
): DemoMetaRow {
  const appId = Number(readPragmaSingleValue(db, "application_id") ?? 0);
  if (appId !== DEMO_APPLICATION_ID) {
    throw new DatabaseOwnershipError(
      `Refusing to use "${absDbPath}" in --demo mode: missing demo application_id marker (found 0x${appId.toString(16)}).`,
    );
  }

  const tableRow = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'demo_meta'",
    )
    .get() as { name?: string } | undefined;

  if (tableRow?.name !== "demo_meta") {
    throw new DatabaseOwnershipError(
      `Refusing to use "${absDbPath}" in --demo mode: missing demo_meta table.`,
    );
  }

  const meta = db
    .prepare(
      "SELECT schema_version, mock_arrivals, reset_in_progress FROM demo_meta WHERE id = 1",
    )
    .get() as
    | {
        schema_version: unknown;
        mock_arrivals: unknown;
        reset_in_progress: unknown;
      }
    | undefined;

  if (!meta) {
    throw new DatabaseOwnershipError(
      `Refusing to use "${absDbPath}" in --demo mode: missing demo_meta row.`,
    );
  }

  const schemaVersion = Number(meta.schema_version);
  const mockArrivals = Number(meta.mock_arrivals);
  const resetInProgress = Number(meta.reset_in_progress);

  if (
    schemaVersion !== DEMO_META_SCHEMA_VERSION ||
    !Number.isSafeInteger(mockArrivals) ||
    mockArrivals < 0 ||
    (resetInProgress !== 0 && resetInProgress !== 1)
  ) {
    throw new DatabaseOwnershipError(
      `Refusing to use "${absDbPath}" in --demo mode: invalid or unsupported demo_meta marker.`,
    );
  }

  return {
    schema_version: schemaVersion,
    mock_arrivals: mockArrivals,
    reset_in_progress: resetInProgress,
  };
}

function verifyExistingDemoDbReadOnly(absDbPath: string): DemoMetaRow {
  const st = lstatIfExists(absDbPath);
  if (st === null) {
    throw new DatabaseOwnershipError(`Demo database "${absDbPath}" does not exist.`);
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new DatabaseOwnershipError(
      `Refusing non-regular or symlinked file for demo database: "${absDbPath}".`,
    );
  }

  const DatabaseCtor = getSqliteDatabaseCtor();
  let roDb: SqliteDatabase | undefined;
  try {
    roDb = new DatabaseCtor(absDbPath, {
      readOnly: true,
      timeout: SQLITE_BUSY_TIMEOUT_MS,
    });
    return readAndVerifyDemoMarkers(roDb, absDbPath);
  } catch (err) {
    if (err instanceof DatabaseOwnershipError) {
      throw err;
    }
    throw new DatabaseOwnershipError(
      `Refusing to use "${absDbPath}" in --demo mode: file is not a verified demo SQLite database (${err instanceof Error ? err.message : String(err)}).`,
    );
  } finally {
    try {
      roDb?.close();
    } catch {
      // Ignore close error
    }
  }
}

function executeVerifiedDemoReset(
  db: SqliteDatabase,
  snapshotStore: DemoSnapshotStore,
): void {
  // 1. Durably mark reset_in_progress = 1 so interrupted resets reconcile on next boot
  runImmediateTransaction(db, () => {
    db.prepare("UPDATE demo_meta SET reset_in_progress = 1 WHERE id = 1").run();
  });

  // 2. Remove ONLY the demo feed's dedicated snapshot and temp copies
  snapshotStore.removeFeedAndTemps(DEMO_FEED_ID);

  // 3. Transactionally clear demo ledger/state tables and zero mock_arrivals
  runImmediateTransaction(db, () => {
    db.exec("DELETE FROM budget_reservations");
    db.exec("DELETE FROM budget_backoff");
    db.exec("DELETE FROM feed_state");
    db.prepare(
      "UPDATE demo_meta SET mock_arrivals = 0, reset_in_progress = 0 WHERE id = 1",
    ).run();
  });
}

export function getDemoMockArrivals(db: SqliteDatabase): number {
  const row = db
    .prepare("SELECT mock_arrivals FROM demo_meta WHERE id = 1")
    .get() as { mock_arrivals: number } | undefined;
  return Number(row?.mock_arrivals ?? 0);
}

export function incrementDemoMockArrivals(db: SqliteDatabase): number {
  return runImmediateTransaction(db, () => {
    db.prepare(
      "UPDATE demo_meta SET mock_arrivals = mock_arrivals + 1 WHERE id = 1",
    ).run();
    const row = db
      .prepare("SELECT mock_arrivals FROM demo_meta WHERE id = 1")
      .get() as { mock_arrivals: number };
    return Number(row.mock_arrivals);
  });
}

export function openVerifiedDemoDatabase(
  dbPath: string,
  options: OpenDemoDatabaseOptions = {},
): VerifiedDemoDatabase {
  const absDbPath = resolve(dbPath);
  const absSnapshotDir = resolve(
    options.snapshotDir ?? resolveDemoSnapshotDir(absDbPath),
  );

  // Step 1: Symlink checks BEFORE any file open, lock creation, or mutation
  assertNoSymlinksOnDemoTargets(absDbPath, absSnapshotDir);

  // Step 2: If DB already exists, open READ-ONLY FIRST before touching a lock file or anything else
  if (lstatIfExists(absDbPath) !== null) {
    verifyExistingDemoDbReadOnly(absDbPath);
  }

  // Step 3: Acquire single-owner PID-checked demo lock
  const lock = acquireDemoOwnerLock(absDbPath);
  const snapshotStore = new DemoSnapshotStore(absSnapshotDir);
  const DatabaseCtor = getSqliteDatabaseCtor();

  let db: SqliteDatabase | undefined;
  let claimedFreshFile = false;

  try {
    assertNoSymlinksOnDemoTargets(absDbPath, absSnapshotDir);

    // Step 4: Attempt exclusive creation to distinguish new vs existing DB atomically under lock
    let isNew = false;
    try {
      const fd = openSync(
        absDbPath,
        constants.O_CREAT | constants.O_EXCL | constants.O_RDWR,
        0o600,
      );
      closeSync(fd);
      isNew = true;
      claimedFreshFile = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
        throw err;
      }
      isNew = false;
    }

    if (isNew) {
      // Fresh demo DB: initialize durability PRAGMAs, v1 ledger schema, application_id, and demo_meta
      db = new DatabaseCtor(absDbPath, { timeout: SQLITE_BUSY_TIMEOUT_MS });
      applyDurabilityAndSchema(db, absDbPath);
      db.exec(`PRAGMA application_id = ${DEMO_APPLICATION_ID}`);
      runImmediateTransaction(db, () => {
        db!.exec(DEMO_META_DDL);
        db!
          .prepare(
            "INSERT INTO demo_meta (id, schema_version, mock_arrivals, reset_in_progress) VALUES (1, ?, 0, 0)",
          )
          .run(DEMO_META_SCHEMA_VERSION);
      });
      // Re-verify fresh markers
      readAndVerifyDemoMarkers(db, absDbPath);
    } else {
      // Existing path: re-check read-only first, then re-verify on the WRITE connection
      // BEFORE any writing PRAGMA, DDL, pruning, mock startup, or reset (§8.1).
      verifyExistingDemoDbReadOnly(absDbPath);

      db = new DatabaseCtor(absDbPath, { timeout: SQLITE_BUSY_TIMEOUT_MS });
      const meta = readAndVerifyDemoMarkers(db, absDbPath);

      applyDurabilityAndSchema(db, absDbPath);

      if (options.reset === true || meta.reset_in_progress === 1) {
        executeVerifiedDemoReset(db, snapshotStore);
      }
    }

    const openedDb = db;
    let closed = false;
    return {
      db: openedDb,
      dbPath: absDbPath,
      snapshotDir: absSnapshotDir,
      snapshotStore,
      lock,
      close: () => {
        if (closed) {
          return;
        }
        closed = true;
        try {
          openedDb.close();
        } finally {
          lock.release();
        }
      },
    };
  } catch (err) {
    try {
      db?.close();
    } catch {
      // Ignore close error
    }
    if (claimedFreshFile) {
      try {
        if (lstatIfExists(absDbPath)?.isFile()) {
          unlinkSync(absDbPath);
        }
      } catch {
        // Ignore cleanup failure for newly claimed file
      }
    }
    lock.release();
    throw err;
  }
}
