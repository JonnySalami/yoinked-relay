import type { RootType } from "../config/schema.js";
import { validateTopLevelShape } from "../shaper/contract.js";
import { isPlainObject } from "../shaper/projector.js";

export interface SnapshotRecord {
  feed_id: string;
  captured_at_ms: number;
  payload: unknown;
}

export interface SnapshotStore {
  read(feedId: string): SnapshotRecord | null;
  write(record: SnapshotRecord): void;
  removeFeedAndTemps(feedId: string): void;
}

export function isValidSnapshotRecord(
  value: unknown,
  expectedFeedId: string,
  expectedRootType: RootType,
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
  return validateTopLevelShape(value.payload, expectedRootType);
}

export interface InMemorySnapshotStoreHooks {
  onWrite?: (record: SnapshotRecord) => void;
  onRemove?: (feedId: string) => void;
}

/**
 * In-memory SnapshotStore test double used in Phase 4 unit tests.
 * The real atomic DiskSnapshotStore is implemented in Phase 7.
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

  read(feedId: string): SnapshotRecord | null {
    const rec = this.records.get(feedId);
    if (!rec) {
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
