import {
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import type { RootType } from "../config/schema.js";
import { validateTopLevelShape } from "../shaper/contract.js";
import { isPlainObject } from "../shaper/projector.js";

export interface SnapshotRecord {
  feed_id: string;
  captured_at_ms: number;
  payload: unknown;
}

export interface SnapshotStore {
  read(feedId: string, expectedRootType?: RootType): SnapshotRecord | null;
  write(record: SnapshotRecord): void;
  removeFeedAndTemps(feedId: string): void;
}

export function isValidSnapshotRecord(
  value: unknown,
  expectedFeedId: string,
  expectedRootType?: RootType,
): value is SnapshotRecord {
  if (!isPlainObject(value)) {
    return false;
  }
  if (value.feed_id !== expectedFeedId) {
    return false;
  }
  if (
    typeof value.captured_at_ms !== "number" ||
    !Number.isFinite(value.captured_at_ms) ||
    value.captured_at_ms < 0
  ) {
    return false;
  }
  if (expectedRootType !== undefined) {
    return validateTopLevelShape(value.payload, expectedRootType);
  }
  return value.payload !== undefined;
}

function lstatIfExists(targetPath: string) {
  try {
    return lstatSync(targetPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw err;
  }
}

function assertSafeFeedId(feedId: string): void {
  if (
    feedId.length === 0 ||
    feedId.includes("/") ||
    feedId.includes("\\") ||
    feedId.includes("..") ||
    feedId.includes("\0")
  ) {
    throw new Error(`Invalid snapshot feedId "${feedId}".`);
  }
}

function assertNotSymlink(targetPath: string, label: string): void {
  const st = lstatIfExists(targetPath);
  if (st !== null && st.isSymbolicLink()) {
    throw new Error(`Refusing symlink for ${label}: "${targetPath}".`);
  }
}

function assertExistingAncestorsNotSymlinks(targetDir: string): void {
  let curr = resolve(targetDir);
  for (;;) {
    const st = lstatIfExists(curr);
    if (st !== null && st.isSymbolicLink()) {
      throw new Error(`Refusing symlinked directory in snapshot path: "${curr}".`);
    }
    const parent = dirname(curr);
    if (parent === curr) {
      break;
    }
    curr = parent;
  }
}

export interface DiskSnapshotStoreOptions {
  /**
   * Optional allowlist restricting which feed IDs this store may access (used by demo mode).
   */
  allowedFeedIds?: ReadonlySet<string>;
  /**
   * Optional unlink implementation (defaults to fs.unlinkSync) for fault-injection tests.
   */
  unlinkImpl?: (path: string) => void;
}

let tempSequence = 0;

/**
 * Atomic, symlink-safe portable disk snapshot store (§5.6, §6.4, §10 Phase 7).
 * Stores `{ feed_id, captured_at_ms, payload }` in `<snapshot_dir>/<feedId>.json`.
 */
export class DiskSnapshotStore implements SnapshotStore {
  readonly snapshotDir: string;
  private readonly allowedFeedIds: ReadonlySet<string> | undefined;
  private readonly unlinkImpl: (path: string) => void;

  constructor(snapshotDir: string, options: DiskSnapshotStoreOptions = {}) {
    this.snapshotDir = resolve(snapshotDir);
    this.allowedFeedIds = options.allowedFeedIds;
    this.unlinkImpl = options.unlinkImpl ?? unlinkSync;
  }

  getSnapshotPath(feedId: string): string {
    assertSafeFeedId(feedId);
    if (this.allowedFeedIds && !this.allowedFeedIds.has(feedId)) {
      throw new Error(
        `Snapshot store refuses feed "${feedId}" outside its allowed scope.`,
      );
    }
    const candidate = resolve(this.snapshotDir, `${feedId}.json`);
    const rel = relative(this.snapshotDir, candidate);
    if (rel.startsWith("..") || rel.includes("/") || rel.includes("\\")) {
      throw new Error(`Snapshot path escapes snapshot_dir for feed "${feedId}".`);
    }
    return candidate;
  }

  read(feedId: string, expectedRootType?: RootType): SnapshotRecord | null {
    const filePath = this.getSnapshotPath(feedId);

    // Refuse symlinks on directory or target file
    const dirSt = lstatIfExists(this.snapshotDir);
    if (dirSt === null || dirSt.isSymbolicLink() || !dirSt.isDirectory()) {
      return null;
    }
    const fileSt = lstatIfExists(filePath);
    if (fileSt === null || fileSt.isSymbolicLink() || !fileSt.isFile()) {
      return null;
    }

    let parsed: unknown;
    try {
      const raw = readFileSync(filePath, "utf8");
      parsed = JSON.parse(raw);
    } catch {
      return null;
    }

    if (!isValidSnapshotRecord(parsed, feedId, expectedRootType)) {
      return null;
    }

    return {
      feed_id: parsed.feed_id,
      captured_at_ms: parsed.captured_at_ms,
      payload: parsed.payload,
    };
  }

  write(record: SnapshotRecord): void {
    const filePath = this.getSnapshotPath(record.feed_id);
    assertExistingAncestorsNotSymlinks(this.snapshotDir);
    assertNotSymlink(this.snapshotDir, "snapshot directory");
    assertNotSymlink(filePath, "snapshot file");

    mkdirSync(this.snapshotDir, { recursive: true });

    tempSequence += 1;
    const tmpPath = join(
      this.snapshotDir,
      `${record.feed_id}.json.tmp.${process.pid}.${Date.now()}.${tempSequence}`,
    );
    assertNotSymlink(tmpPath, "snapshot temp file");

    const serialized = JSON.stringify({
      feed_id: record.feed_id,
      captured_at_ms: record.captured_at_ms,
      payload: record.payload,
    });

    const fd = openSync(
      tmpPath,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY,
      0o600,
    );
    try {
      writeFileSync(fd, serialized, "utf8");
      fsyncSync(fd);
    } catch (err) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close failure
      }
      try {
        this.unlinkImpl(tmpPath);
      } catch {
        // Ignore temp cleanup failure
      }
      throw err;
    }
    closeSync(fd);

    try {
      assertNotSymlink(filePath, "snapshot file");
      renameSync(tmpPath, filePath);
    } catch (err) {
      try {
        this.unlinkImpl(tmpPath);
      } catch {
        // Ignore temp cleanup failure
      }
      throw err;
    }
  }

  removeFeedAndTemps(feedId: string): void {
    const filePath = this.getSnapshotPath(feedId);
    assertNotSymlink(this.snapshotDir, "snapshot directory");
    assertNotSymlink(filePath, "snapshot file");

    const unlinkOrIgnoreEnoent = (target: string): void => {
      try {
        this.unlinkImpl(target);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          return;
        }
        throw err;
      }
    };

    if (existsSync(filePath)) {
      unlinkOrIgnoreEnoent(filePath);
    }

    if (!existsSync(this.snapshotDir)) {
      return;
    }

    const dirSt = lstatIfExists(this.snapshotDir);
    if (dirSt === null || !dirSt.isDirectory()) {
      return;
    }

    const prefixes = [`${feedId}.json.tmp.`, `${feedId}.tmp.`];
    for (const entry of readdirSync(this.snapshotDir)) {
      if (!prefixes.some((p) => entry.startsWith(p))) {
        continue;
      }
      const candidate = join(this.snapshotDir, entry);
      assertNotSymlink(candidate, "snapshot temp file");
      unlinkOrIgnoreEnoent(candidate);
    }
  }
}

export interface InMemorySnapshotStoreHooks {
  onWrite?: (record: SnapshotRecord) => void;
  onRemove?: (feedId: string) => void;
}

/**
 * In-memory SnapshotStore test double used in unit tests.
 */
export class InMemorySnapshotStore implements SnapshotStore {
  private readonly records = new Map<string, SnapshotRecord>();
  private readonly tempFiles = new Map<string, string[]>();
  private hooks: InMemorySnapshotStoreHooks;

  constructor(hooks: InMemorySnapshotStoreHooks = {}) {
    this.hooks = hooks;
  }

  setHooks(hooks: InMemorySnapshotStoreHooks): void {
    this.hooks = hooks;
  }

  read(feedId: string, expectedRootType?: RootType): SnapshotRecord | null {
    const rec = this.records.get(feedId);
    if (!rec) {
      return null;
    }
    if (
      expectedRootType !== undefined &&
      !isValidSnapshotRecord(rec, feedId, expectedRootType)
    ) {
      return null;
    }
    return structuredClone(rec);
  }

  write(record: SnapshotRecord): void {
    this.hooks.onWrite?.(record);
    this.records.set(record.feed_id, structuredClone(record));
  }

  removeFeedAndTemps(feedId: string): void {
    this.hooks.onRemove?.(feedId);
    this.records.delete(feedId);
    this.tempFiles.delete(feedId);
  }

  seedRaw(feedId: string, record: SnapshotRecord): void {
    this.records.set(feedId, structuredClone(record));
  }

  addTempFile(feedId: string, tempName: string): void {
    const existing = this.tempFiles.get(feedId) ?? [];
    existing.push(tempName);
    this.tempFiles.set(feedId, existing);
  }

  hasRecord(feedId: string): boolean {
    return this.records.has(feedId);
  }

  getTempFiles(feedId: string): readonly string[] {
    return this.tempFiles.get(feedId) ?? [];
  }
}
