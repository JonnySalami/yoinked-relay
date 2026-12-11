import { runImmediateTransaction, type SqliteDatabase } from "./db.js";

export type ReservationStatus =
  | "reserved"
  | "ok"
  | "quarantined"
  | "rate_limited"
  | "http_error"
  | "network_error"
  | "storage_restricted";

export type TerminalReservationStatus = Exclude<ReservationStatus, "reserved">;

export type ReservationDenialReason =
  | "no_auto_capacity"
  | "backoff_active"
  | "pacing_wait"
  | "budget_exhausted"
  | "ledger_error";

export type ReservationResult =
  | {
      granted: true;
      reservationId: number;
      remainingCredits: number;
      usedCredits: number;
    }
  | {
      granted: false;
      reason: ReservationDenialReason;
      remainingCredits: number;
      usedCredits: number;
      retryAfterMs?: number;
      errorDetail?: string;
    };

export interface TryReserveParams {
  budgetName: string;
  feedId: string;
  cost: number;
  maxCredits: number;
  windowMs: number;
  effectiveIntervalMs: number | null;
  nowMs?: number;
}

export interface FinalizeReservationParams {
  reservationId: number;
  budgetName: string;
  feedId: string;
  status: TerminalReservationStatus;
  httpStatus?: number | null;
  errorDetail?: string | null;
  completedAtMs?: number;
  retryAfterHeader?: string | null;
  allowSnapshot?: boolean;
  validPayloadJson?: string | null;
  /** When true, an 'ok' finalize keeps the durable reuse_blocked flag and stores no payload. */
  preserveReuseBlock?: boolean;
}

export interface FinalizeReservationResult {
  backoffAppliedUntilMs: number | null;
}

export interface BudgetStats {
  usedCredits: number;
  remainingCredits: number;
  backoffUntilMs: number | null;
  backoffRemainingMs: number;
}

export interface FeedStateRow {
  feed_id: string;
  last_valid_payload: string | null;
  last_valid_at_ms: number | null;
  last_attempt_at_ms: number | null;
  last_attempt_status: string | null;
  last_error_detail: string | null;
  last_read_at_ms: number | null;
  reuse_blocked: boolean;
}

export interface UpsertFeedStateParams {
  feedId: string;
  allowSnapshot: boolean;
  lastValidPayload?: string | null;
  lastValidAtMs?: number | null;
  lastAttemptAtMs?: number | null;
  lastAttemptStatus?: string | null;
  lastErrorDetail?: string | null;
  lastReadAtMs?: number | null;
  reuseBlocked?: boolean;
}

export interface BudgetWindowSpec {
  name: string;
  window_ms: number;
}

export interface BudgetLedgerOptions {
  now?: () => number;
}

export const DEFAULT_RATE_LIMIT_BACKOFF_MS = 60_000;

export function parseRetryAfterMs(
  headerValue: string | null | undefined,
  nowMs: number,
): number | null {
  if (headerValue === null || headerValue === undefined) {
    return null;
  }
  const trimmed = headerValue.trim();
  if (trimmed.length === 0) {
    return null;
  }

  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isSafeInteger(seconds) || seconds < 0) {
      return null;
    }
    const deadlineMs = nowMs + seconds * 1_000;
    return Number.isSafeInteger(deadlineMs) ? deadlineMs : null;
  }

  // Reject bare numeric strings (negative integers or floats) before Date.parse
  if (/^-?\d+(\.\d+)?$/.test(trimmed)) {
    return null;
  }

  const parsedMs = Date.parse(trimmed);
  if (!Number.isFinite(parsedMs) || !Number.isSafeInteger(parsedMs)) {
    return null;
  }

  return parsedMs;
}

export class BudgetLedger {
  private readonly db: SqliteDatabase;
  private readonly now: () => number;

  constructor(db: SqliteDatabase, options: BudgetLedgerOptions = {}) {
    this.db = db;
    this.now = options.now ?? (() => Date.now());
  }

  private queryUsedCredits(
    budgetName: string,
    windowMs: number,
    nowMs: number,
  ): number {
    const cutoffMs = nowMs - windowMs;
    const row = this.db
      .prepare(
        `SELECT COALESCE(SUM(cost), 0) AS used
         FROM budget_reservations
         WHERE budget_name = ? AND reserved_at_ms > ?`,
      )
      .get(budgetName, cutoffMs) as { used: number } | undefined;
    return Number(row?.used ?? 0);
  }

  private computeBudgetExhaustedRetryAfterMs(
    budgetName: string,
    cost: number,
    maxCredits: number,
    windowMs: number,
    nowMs: number,
    currentUsed: number,
  ): number | undefined {
    const needed = currentUsed + cost - maxCredits;
    if (needed <= 0) {
      return undefined;
    }

    const cutoffMs = nowMs - windowMs;
    const rows = this.db
      .prepare(
        `SELECT reserved_at_ms, cost
         FROM budget_reservations
         WHERE budget_name = ? AND reserved_at_ms > ?
         ORDER BY reserved_at_ms ASC`,
      )
      .all(budgetName, cutoffMs) as Array<{
      reserved_at_ms: number;
      cost: number;
    }>;

    let freed = 0;
    for (const row of rows) {
      freed += Number(row.cost);
      if (freed >= needed) {
        return Number(row.reserved_at_ms) + windowMs;
      }
    }
    return undefined;
  }

  private upsertBackoffInternal(
    budgetName: string,
    retryAfterMs: number,
    updatedAtMs: number,
  ): void {
    this.db
      .prepare(
        `INSERT INTO budget_backoff (budget_name, retry_after_ms, updated_at_ms)
         VALUES (?, ?, ?)
         ON CONFLICT(budget_name) DO UPDATE SET
           retry_after_ms = CASE
             WHEN excluded.retry_after_ms > budget_backoff.retry_after_ms
             THEN excluded.retry_after_ms
             ELSE budget_backoff.retry_after_ms
           END,
           updated_at_ms = excluded.updated_at_ms`,
      )
      .run(budgetName, retryAfterMs, updatedAtMs);
  }

  tryReserveCredit(params: TryReserveParams): ReservationResult {
    const nowMs = params.nowMs ?? this.now();

    try {
      if (
        params.effectiveIntervalMs === null ||
        !Number.isFinite(params.effectiveIntervalMs) ||
        params.effectiveIntervalMs <= 0
      ) {
        const used = this.queryUsedCredits(
          params.budgetName,
          params.windowMs,
          nowMs,
        );
        return {
          granted: false,
          reason: "no_auto_capacity",
          usedCredits: used,
          remainingCredits: Math.max(0, params.maxCredits - used),
        };
      }

      const effectiveIntervalMs = params.effectiveIntervalMs;

      return runImmediateTransaction(this.db, (): ReservationResult => {
        // 1. Read budget backoff deadline
        const backoffRow = this.db
          .prepare(
            "SELECT retry_after_ms FROM budget_backoff WHERE budget_name = ?",
          )
          .get(params.budgetName) as { retry_after_ms: number } | undefined;

        // 2. Compute used credits in rolling window (now - window, now]
        const used = this.queryUsedCredits(
          params.budgetName,
          params.windowMs,
          nowMs,
        );
        const remainingCredits = Math.max(0, params.maxCredits - used);

        if (
          backoffRow !== undefined &&
          Number(backoffRow.retry_after_ms) > nowMs
        ) {
          return {
            granted: false,
            reason: "backoff_active",
            usedCredits: used,
            remainingCredits,
            retryAfterMs: Number(backoffRow.retry_after_ms),
          };
        }

        // 3. Verify persisted feed pacing interval and budget cap
        const feedRow = this.db
          .prepare(
            "SELECT last_attempt_at_ms FROM feed_state WHERE feed_id = ?",
          )
          .get(params.feedId) as { last_attempt_at_ms: number | null } | undefined;

        if (
          feedRow !== undefined &&
          feedRow.last_attempt_at_ms !== null
        ) {
          const nextEligibleAtMs =
            Number(feedRow.last_attempt_at_ms) + effectiveIntervalMs;
          if (nowMs < nextEligibleAtMs) {
            return {
              granted: false,
              reason: "pacing_wait",
              usedCredits: used,
              remainingCredits,
              retryAfterMs: nextEligibleAtMs,
            };
          }
        }

        if (used + params.cost > params.maxCredits) {
          const retryAfterMs = this.computeBudgetExhaustedRetryAfterMs(
            params.budgetName,
            params.cost,
            params.maxCredits,
            params.windowMs,
            nowMs,
            used,
          );
          return {
            granted: false,
            reason: "budget_exhausted",
            usedCredits: used,
            remainingCredits,
            ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
          };
        }

        // 4. Insert reservation row
        const insertResult = this.db
          .prepare(
            `INSERT INTO budget_reservations (budget_name, feed_id, cost, reserved_at_ms, status)
             VALUES (?, ?, ?, ?, 'reserved')`,
          )
          .run(params.budgetName, params.feedId, params.cost, nowMs);

        const reservationId = Number(insertResult.lastInsertRowid);

        // 5. Atomically upsert feed_state.last_attempt_at_ms in the SAME transaction
        //    without modifying last completed outcome or last valid payload.
        this.db
          .prepare(
            `INSERT INTO feed_state (feed_id, last_attempt_at_ms)
             VALUES (?, ?)
             ON CONFLICT(feed_id) DO UPDATE SET
               last_attempt_at_ms = excluded.last_attempt_at_ms`,
          )
          .run(params.feedId, nowMs);

        const newUsed = used + params.cost;
        return {
          granted: true,
          reservationId,
          usedCredits: newUsed,
          remainingCredits: params.maxCredits - newUsed,
        };
      });
    } catch (err) {
      return {
        granted: false,
        reason: "ledger_error",
        usedCredits: 0,
        remainingCredits: 0,
        errorDetail: err instanceof Error ? err.message : String(err),
      };
    }
  }

  finalizeReservation(
    params: FinalizeReservationParams,
  ): FinalizeReservationResult {
    const completedAtMs = params.completedAtMs ?? this.now();
    const httpStatus = params.httpStatus ?? null;
    const errorDetail = params.errorDetail ?? null;
    const allowSnapshot = params.allowSnapshot ?? false;

    return runImmediateTransaction(this.db, () => {
      this.db
        .prepare(
          `UPDATE budget_reservations
           SET status = ?, http_status = ?, error_detail = ?, completed_at_ms = ?
           WHERE id = ?`,
        )
        .run(
          params.status,
          httpStatus,
          errorDetail,
          completedAtMs,
          params.reservationId,
        );

      if (params.status === "storage_restricted") {
        this.db
          .prepare(
            `INSERT INTO feed_state (
               feed_id, last_valid_payload, last_valid_at_ms, last_attempt_status, last_error_detail, reuse_blocked
             )
             VALUES (?, NULL, NULL, 'storage_restricted', ?, 1)
             ON CONFLICT(feed_id) DO UPDATE SET
               last_valid_payload = NULL,
               last_valid_at_ms = NULL,
               last_attempt_status = 'storage_restricted',
               last_error_detail = excluded.last_error_detail,
               reuse_blocked = 1`,
          )
          .run(params.feedId, errorDetail);
      } else if (params.status === "ok") {
        const persistedPayload =
          allowSnapshot && params.validPayloadJson !== undefined
            ? params.validPayloadJson
            : null;
        const persistedValidAtMs =
          persistedPayload !== null ? completedAtMs : null;

        this.db
          .prepare(
            `INSERT INTO feed_state (
               feed_id, last_valid_payload, last_valid_at_ms, last_attempt_status, last_error_detail, reuse_blocked
             )
             VALUES (?, ?, ?, 'ok', NULL, ?)
             ON CONFLICT(feed_id) DO UPDATE SET
               last_valid_payload = excluded.last_valid_payload,
               last_valid_at_ms = excluded.last_valid_at_ms,
               last_attempt_status = 'ok',
               last_error_detail = NULL,
               reuse_blocked = CASE WHEN ? = 1 THEN feed_state.reuse_blocked ELSE 0 END`,
          )
          .run(
            params.feedId,
            persistedPayload,
            persistedValidAtMs,
            params.preserveReuseBlock ? 1 : 0,
            params.preserveReuseBlock ? 1 : 0,
          );
      } else {
        this.db
          .prepare(
            `INSERT INTO feed_state (
               feed_id, last_attempt_status, last_error_detail
             )
             VALUES (?, ?, ?)
             ON CONFLICT(feed_id) DO UPDATE SET
               last_attempt_status = excluded.last_attempt_status,
               last_error_detail = excluded.last_error_detail`,
          )
          .run(params.feedId, params.status, errorDetail);
      }

      let backoffDeadlineMs: number | null = null;
      if (httpStatus === 429) {
        backoffDeadlineMs =
          parseRetryAfterMs(params.retryAfterHeader, completedAtMs) ??
          completedAtMs + DEFAULT_RATE_LIMIT_BACKOFF_MS;
      } else if (httpStatus === 503) {
        backoffDeadlineMs = parseRetryAfterMs(
          params.retryAfterHeader,
          completedAtMs,
        );
      }

      if (backoffDeadlineMs !== null && backoffDeadlineMs > completedAtMs) {
        this.upsertBackoffInternal(
          params.budgetName,
          backoffDeadlineMs,
          completedAtMs,
        );
        return { backoffAppliedUntilMs: backoffDeadlineMs };
      }

      return { backoffAppliedUntilMs: null };
    });
  }

  setBackoff(budgetName: string, retryAfterMs: number, nowMs?: number): void {
    const updatedAtMs = nowMs ?? this.now();
    runImmediateTransaction(this.db, () => {
      this.upsertBackoffInternal(budgetName, retryAfterMs, updatedAtMs);
    });
  }

  getBackoff(
    budgetName: string,
    nowMs?: number,
  ): { retryAfterMs: number; remainingMs: number } | null {
    const currentMs = nowMs ?? this.now();
    const row = this.db
      .prepare("SELECT retry_after_ms FROM budget_backoff WHERE budget_name = ?")
      .get(budgetName) as { retry_after_ms: number } | undefined;

    if (!row) {
      return null;
    }

    const retryAfterMs = Number(row.retry_after_ms);
    if (retryAfterMs <= currentMs) {
      return null;
    }

    return {
      retryAfterMs,
      remainingMs: retryAfterMs - currentMs,
    };
  }

  getBudgetStats(
    budgetName: string,
    maxCredits: number,
    windowMs: number,
    nowMs?: number,
  ): BudgetStats {
    const currentMs = nowMs ?? this.now();
    const usedCredits = this.queryUsedCredits(budgetName, windowMs, currentMs);
    const remainingCredits = Math.max(0, maxCredits - usedCredits);
    const backoff = this.getBackoff(budgetName, currentMs);

    return {
      usedCredits,
      remainingCredits,
      backoffUntilMs: backoff ? backoff.retryAfterMs : null,
      backoffRemainingMs: backoff ? backoff.remainingMs : 0,
    };
  }

  getFeedState(feedId: string): FeedStateRow | null {
    const row = this.db
      .prepare(
        `SELECT
           feed_id,
           last_valid_payload,
           last_valid_at_ms,
           last_attempt_at_ms,
           last_attempt_status,
           last_error_detail,
           last_read_at_ms,
           reuse_blocked
         FROM feed_state
         WHERE feed_id = ?`,
      )
      .get(feedId) as
      | {
          feed_id: string;
          last_valid_payload: string | null;
          last_valid_at_ms: number | null;
          last_attempt_at_ms: number | null;
          last_attempt_status: string | null;
          last_error_detail: string | null;
          last_read_at_ms: number | null;
          reuse_blocked: number;
        }
      | undefined;

    if (!row) {
      return null;
    }

    return {
      feed_id: row.feed_id,
      last_valid_payload: row.last_valid_payload,
      last_valid_at_ms:
        row.last_valid_at_ms === null ? null : Number(row.last_valid_at_ms),
      last_attempt_at_ms:
        row.last_attempt_at_ms === null ? null : Number(row.last_attempt_at_ms),
      last_attempt_status: row.last_attempt_status,
      last_error_detail: row.last_error_detail,
      last_read_at_ms:
        row.last_read_at_ms === null ? null : Number(row.last_read_at_ms),
      reuse_blocked: Number(row.reuse_blocked) === 1,
    };
  }

  upsertFeedState(params: UpsertFeedStateParams): void {
    runImmediateTransaction(this.db, () => {
      const existing = this.getFeedState(params.feedId);

      const nextPayload = params.allowSnapshot
        ? params.lastValidPayload !== undefined
          ? params.lastValidPayload
          : (existing?.last_valid_payload ?? null)
        : null;

      const nextValidAtMs = params.allowSnapshot
        ? params.lastValidAtMs !== undefined
          ? params.lastValidAtMs
          : nextPayload === null
            ? null
            : (existing?.last_valid_at_ms ?? null)
        : null;

      const nextAttemptAtMs =
        params.lastAttemptAtMs !== undefined
          ? params.lastAttemptAtMs
          : (existing?.last_attempt_at_ms ?? null);

      const nextAttemptStatus =
        params.lastAttemptStatus !== undefined
          ? params.lastAttemptStatus
          : (existing?.last_attempt_status ?? null);

      const nextErrorDetail =
        params.lastErrorDetail !== undefined
          ? params.lastErrorDetail
          : (existing?.last_error_detail ?? null);

      const nextReadAtMs =
        params.lastReadAtMs !== undefined
          ? params.lastReadAtMs
          : (existing?.last_read_at_ms ?? null);

      const nextReuseBlocked =
        params.reuseBlocked !== undefined
          ? params.reuseBlocked
          : (existing?.reuse_blocked ?? false);

      this.db
        .prepare(
          `INSERT INTO feed_state (
             feed_id,
             last_valid_payload,
             last_valid_at_ms,
             last_attempt_at_ms,
             last_attempt_status,
             last_error_detail,
             last_read_at_ms,
             reuse_blocked
           )
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(feed_id) DO UPDATE SET
             last_valid_payload = excluded.last_valid_payload,
             last_valid_at_ms = excluded.last_valid_at_ms,
             last_attempt_at_ms = excluded.last_attempt_at_ms,
             last_attempt_status = excluded.last_attempt_status,
             last_error_detail = excluded.last_error_detail,
             last_read_at_ms = excluded.last_read_at_ms,
             reuse_blocked = excluded.reuse_blocked`,
        )
        .run(
          params.feedId,
          nextPayload,
          nextValidAtMs,
          nextAttemptAtMs,
          nextAttemptStatus,
          nextErrorDetail,
          nextReadAtMs,
          nextReuseBlocked ? 1 : 0,
        );
    });
  }

  recordFeedRead(feedId: string, readAtMs?: number): void {
    const timestamp = readAtMs ?? this.now();
    runImmediateTransaction(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO feed_state (feed_id, last_read_at_ms)
           VALUES (?, ?)
           ON CONFLICT(feed_id) DO UPDATE SET
             last_read_at_ms = excluded.last_read_at_ms`,
        )
        .run(feedId, timestamp);
    });
  }

  markReuseBlocked(feedId: string, errorDetail: string | null = null): void {
    runImmediateTransaction(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO feed_state (
             feed_id, last_valid_payload, last_valid_at_ms, last_attempt_status, last_error_detail, reuse_blocked
           )
           VALUES (?, NULL, NULL, 'storage_restricted', ?, 1)
           ON CONFLICT(feed_id) DO UPDATE SET
             last_valid_payload = NULL,
             last_valid_at_ms = NULL,
             last_attempt_status = 'storage_restricted',
             last_error_detail = excluded.last_error_detail,
             reuse_blocked = 1`,
        )
        .run(feedId, errorDetail);
    });
  }

  clearStoredPayload(feedId: string): void {
    runImmediateTransaction(this.db, () => {
      this.db
        .prepare(
          `UPDATE feed_state
           SET last_valid_payload = NULL, last_valid_at_ms = NULL
           WHERE feed_id = ?`,
        )
        .run(feedId);
    });
  }

  pruneExpiredReservations(
    budgets: Iterable<BudgetWindowSpec>,
    nowMs?: number,
  ): number {
    const currentMs = nowMs ?? this.now();
    return runImmediateTransaction(this.db, () => {
      const stmt = this.db.prepare(
        `DELETE FROM budget_reservations
         WHERE budget_name = ? AND reserved_at_ms <= ?`,
      );
      let deleted = 0;
      for (const budget of budgets) {
        const cutoffMs = currentMs - budget.window_ms;
        const result = stmt.run(budget.name, cutoffMs);
        deleted += Number(result.changes);
      }
      return deleted;
    });
  }
}
