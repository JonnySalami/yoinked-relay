import type { NormalizedConfig, NormalizedFeedConfig } from "../config/schema.js";
import type {
  BudgetLedger,
  ReservationDenialReason,
  TerminalReservationStatus,
} from "../ledger/budget-ledger.js";
import { readBoundedBody } from "../shaper/body.js";
import { shapeAndValidate, validateTopLevelShape } from "../shaper/contract.js";
import {
  isValidSnapshotRecord,
  type SnapshotStore,
} from "../storage/snapshots.js";
import {
  Scheduler,
  systemTimerAdapter,
  type ActivityState,
  type TimerAdapter,
  type TimerHandle,
} from "./scheduler.js";

export type RelayMode = "live" | "demo" | "replay";

export type ResponseFreshnessState = "fresh" | "stale" | "degraded" | "snapshot";
export type StatusFreshnessState = ResponseFreshnessState | "unavailable";

export type UnavailableReason =
  | "budget_exhausted"
  | "backoff_active"
  | "quarantine_backoff"
  | "pacing_wait"
  | "no_auto_capacity"
  | "upstream_failed"
  | "quarantined"
  | "storage_restricted"
  | "snapshot_write_failed"
  | "ledger_error"
  | "retention_disabled"
  | "no_snapshot";

export type FeedReadResult =
  | {
      kind: "not_found";
      feedId: string;
    }
  | {
      kind: "ok";
      feedId: string;
      payload: unknown;
      state: ResponseFreshnessState;
      ageSec: number;
      budgetRemaining: number;
    }
  | {
      kind: "unavailable";
      feedId: string;
      status: 503;
      reason: UnavailableReason;
      error: string;
      retryAfterSec?: number;
    };

export interface RefreshOutcome {
  attempted: boolean;
  reason:
    | TerminalReservationStatus
    | ReservationDenialReason
    | "quarantine_backoff"
    | "sleeping"
    | "replay_mode"
    | "stopped"
    | "unknown_feed"
    | "snapshot_write_failed";
  retryAfterMs?: number;
}

export interface BudgetStatusEntry {
  max_credits: number;
  window_ms: number;
  target_utilization: number;
  used_credits: number;
  remaining_credits: number;
  active_round_cost: number;
  override_projected_credits: number;
  auto_target_credits: number;
  projected_hard_cap_headroom: number;
  computed_round_interval_ms: number | null;
  backoff_remaining_ms: number;
}

export interface FeedStatusEntry {
  budget: string;
  cost: number;
  activity_state: ActivityState;
  freshness_state: StatusFreshnessState;
  pacing_mode: "override" | "weighted_round_robin";
  effective_interval_ms: number | null;
  client_reads: number;
  upstream_calls: number;
  quarantined_count: number;
  quarantine_backoff_remaining_ms: number;
  payload_age_sec: number | null;
  last_attempt_status: string | null;
  last_error_detail: string | null;
  retention_allow_snapshot: boolean;
}

export interface RelayStatus {
  mode: RelayMode;
  now_ms: number;
  uptime_sec: number;
  ledger_ok: boolean;
  last_ledger_error: string | null;
  budgets: Record<string, BudgetStatusEntry>;
  feeds: Record<string, FeedStatusEntry>;
  demo?: {
    mock_arrivals: number;
  };
}

export type FetchLike = (
  input: string | URL,
  init?: RequestInit,
) => Promise<Response>;

export interface RelayEngineOptions {
  config: NormalizedConfig;
  ledger: BudgetLedger;
  snapshotStore: SnapshotStore;
  mode?: RelayMode;
  timers?: TimerAdapter;
  fetchImpl?: FetchLike;
  getDemoStats?: () => { mock_arrivals: number };
}

interface FeedRuntimeState {
  validPayload: unknown | null;
  validAtMs: number | null;
  lastAttemptAtMs: number | null;
  lastAttemptStatus: string | null;
  lastErrorDetail: string | null;
  reuseBlocked: boolean;
  cleanupFailed: boolean;
  /** reuse_blocked was kept because a snapshot disk write failed (not a genuine no-store). */
  snapshotWriteBlocked: boolean;
  upstreamCalls: number;
  quarantinedCount: number;
  quarantineBackoffUntilMs: number | null;
}

export const STALE_GRACE_MS = 2_000;
export const RESERVE_ERROR_RETRY_CAP_MS = 30_000;
export const HOURLY_PRUNE_INTERVAL_MS = 3_600_000;

/**
 * Case-insensitive RFC 9111 Cache-Control `no-store` directive detector (§5.6).
 * Scans all Cache-Control field values outside quoted strings before any body bytes are read.
 */
export function hasNoStoreDirective(headers: Headers): boolean {
  const raw = headers.get("cache-control");
  if (raw === null || raw.length === 0) {
    return false;
  }

  let token = "";
  let inQuotes = false;
  let escaped = false;

  const checkToken = (segment: string): boolean => {
    const trimmed = segment.trim();
    if (trimmed.length === 0) {
      return false;
    }
    const eqIdx = trimmed.indexOf("=");
    const name = (eqIdx === -1 ? trimmed : trimmed.slice(0, eqIdx))
      .trim()
      .toLowerCase();
    return name === "no-store";
  };

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (inQuotes) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inQuotes = false;
      }
      token += ch;
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
      token += ch;
    } else if (ch === ",") {
      if (checkToken(token)) {
        return true;
      }
      token = "";
    } else {
      token += ch;
    }
  }

  return checkToken(token);
}

async function releaseResponseBody(response: Response): Promise<void> {
  if (response.body === null) {
    return;
  }
  try {
    await response.body.cancel();
  } catch {
    // Ignore cancellation failures
  }
}

function toRetryAfterSec(
  retryAfterMs: number | undefined,
  nowMs: number,
): number | undefined {
  if (retryAfterMs === undefined || !Number.isFinite(retryAfterMs)) {
    return undefined;
  }
  const deltaMs = retryAfterMs - nowMs;
  if (deltaMs <= 0) {
    return undefined;
  }
  return Math.ceil(deltaMs / 1_000);
}

function mapOutcomeToUnavailableReason(
  outcome: RefreshOutcome,
): { reason: UnavailableReason; error: string } {
  switch (outcome.reason) {
    case "budget_exhausted":
      return { reason: "budget_exhausted", error: "Budget credits exhausted" };
    case "backoff_active":
      return { reason: "backoff_active", error: "Budget backoff active" };
    case "quarantine_backoff":
      return {
        reason: "quarantine_backoff",
        error: "Feed quarantine backoff active",
      };
    case "pacing_wait":
      return { reason: "pacing_wait", error: "Feed pacing interval active" };
    case "no_auto_capacity":
      return {
        reason: "no_auto_capacity",
        error: "No automatic pacing capacity available on budget",
      };
    case "quarantined":
      return {
        reason: "quarantined",
        error: "Upstream payload failed contract validation",
      };
    case "storage_restricted":
      return {
        reason: "storage_restricted",
        error: "Upstream prohibited response storage (Cache-Control: no-store)",
      };
    case "ledger_error":
      return { reason: "ledger_error", error: "Persistence failure" };
    case "snapshot_write_failed":
      return {
        reason: "snapshot_write_failed",
        error: "Snapshot write or cleanup failed",
      };
    default:
      return {
        reason: "upstream_failed",
        error: "Upstream request failed",
      };
  }
}

export class RelayEngine {
  readonly mode: RelayMode;
  readonly config: NormalizedConfig;
  readonly scheduler: Scheduler;

  private readonly ledger: BudgetLedger;
  private readonly snapshotStore: SnapshotStore;
  private readonly timers: TimerAdapter;
  private readonly fetchImpl: FetchLike;
  private readonly getDemoStats:
    | (() => { mock_arrivals: number })
    | undefined;

  private readonly feedStates = new Map<string, FeedRuntimeState>();
  private readonly inFlight = new Map<string, Promise<RefreshOutcome>>();
  private readonly startedAtMs: number;
  private pruneHandle: TimerHandle | null = null;
  private shutdownController = new AbortController();
  private stopped = false;
  private reserveError: { detail: string; seq: number } | null = null;
  private finalizeError: { detail: string; seq: number } | null = null;
  private ledgerErrorSeq = 0;

  constructor(options: RelayEngineOptions) {
    this.config = options.config;
    this.ledger = options.ledger;
    this.snapshotStore = options.snapshotStore;
    this.mode = options.mode ?? "live";
    this.timers = options.timers ?? systemTimerAdapter;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.getDemoStats = options.getDemoStats;
    this.startedAtMs = this.timers.now();

    this.scheduler = new Scheduler(
      this.config,
      {
        getFeedScheduleInfo: (feedId, effectiveIntervalMs, nowMs) =>
          this.getFeedScheduleInfo(feedId, effectiveIntervalMs, nowMs),
        onTick: async (feedId) => {
          await this.refreshFeed(feedId);
        },
      },
      this.timers,
    );

    this.reconcileAndHydrateOnBoot();
  }

  private reconcileAndHydrateOnBoot(): void {
    for (const feed of Object.values(this.config.feeds)) {
      const persisted = this.ledger.getFeedState(feed.id);
      const state: FeedRuntimeState = {
        validPayload: null,
        validAtMs: null,
        lastAttemptAtMs: persisted?.last_attempt_at_ms ?? null,
        lastAttemptStatus: persisted?.last_attempt_status ?? null,
        lastErrorDetail: persisted?.last_error_detail ?? null,
        reuseBlocked: persisted?.reuse_blocked ?? false,
        cleanupFailed: false,
        snapshotWriteBlocked: false,
        upstreamCalls: 0,
        quarantinedCount: 0,
        quarantineBackoffUntilMs: null,
      };

      this.scheduler.hydrateLastReadAt(
        feed.id,
        persisted?.last_read_at_ms ?? null,
      );

      // §5.6 #3 & #4: Apply current feed retention & durable reuse blocks BEFORE hydration/serving
      if (!feed.retention.allow_snapshot || state.reuseBlocked) {
        try {
          this.ledger.clearStoredPayload(feed.id);
          this.snapshotStore.removeFeedAndTemps(feed.id);
        } catch (err) {
          state.cleanupFailed = true;
          state.validPayload = null;
          state.validAtMs = null;
          state.lastErrorDetail =
            err instanceof Error ? err.message : String(err);
        }
      } else if (
        this.mode !== "replay" &&
        persisted !== null &&
        persisted.last_valid_payload !== null &&
        persisted.last_valid_at_ms !== null
      ) {
        try {
          const parsed: unknown = JSON.parse(persisted.last_valid_payload);
          if (validateTopLevelShape(parsed, feed.yoink.root_type)) {
            state.validPayload = parsed;
            state.validAtMs = persisted.last_valid_at_ms;
          }
        } catch {
          // Ignore corrupted SQLite payload; cold start will refresh or fallback safely
        }
      }

      this.feedStates.set(feed.id, state);
    }
  }

  start(): void {
    this.stopped = false;
    if (this.shutdownController.signal.aborted) {
      this.shutdownController = new AbortController();
    }
    if (this.mode === "replay") {
      return;
    }

    this.pruneConfiguredBudgets();
    this.pruneHandle = this.timers.setInterval(() => {
      this.pruneConfiguredBudgets();
    }, HOURLY_PRUNE_INTERVAL_MS);

    this.scheduler.start();
  }

  /**
   * Stops scheduler and hourly pruning timers without waiting for in-flight requests.
   * Used during §7.3 graceful shutdown before closing the HTTP server.
   */
  stopTimers(): void {
    this.stopped = true;
    this.scheduler.stop();
    if (this.pruneHandle !== null) {
      this.timers.clearInterval(this.pruneHandle);
      this.pruneHandle = null;
    }
  }

  async stop(options: { abortInFlight?: boolean } = {}): Promise<void> {
    this.stopTimers();
    if (options.abortInFlight && !this.shutdownController.signal.aborted) {
      this.shutdownController.abort(new Error("Relay shutting down"));
    }

    const activeRefreshes = [...this.inFlight.values()];
    if (activeRefreshes.length > 0) {
      await Promise.allSettled(activeRefreshes);
    }
  }

  async shutdown(options: { abortInFlight?: boolean } = {}): Promise<void> {
    return this.stop(options);
  }

  pruneConfiguredBudgets(nowMs?: number): number {
    const specs = Object.values(this.config.budgets).map((b) => ({
      name: b.name,
      window_ms: b.window_ms,
    }));
    return this.ledger.pruneExpiredReservations(
      specs,
      nowMs ?? this.timers.now(),
    );
  }

  private getFeedScheduleInfo(
    feedId: string,
    effectiveIntervalMs: number,
    nowMs: number,
  ): {
    hasAttemptHistory: boolean;
    lastAttemptAtMs: number | null;
    nextEligibleAtMs: number;
  } {
    const feed = this.config.feeds[feedId];
    const state = this.feedStates.get(feedId);
    if (!feed || !state) {
      return {
        hasAttemptHistory: false,
        lastAttemptAtMs: null,
        nextEligibleAtMs: nowMs,
      };
    }

    const backoff = this.ledger.getBackoff(feed.budget, nowMs);
    const backoffUntil = backoff ? backoff.retryAfterMs : 0;
    const quarantineUntil = state.quarantineBackoffUntilMs ?? 0;

    if (state.lastAttemptAtMs === null) {
      const nextEligibleAtMs = Math.max(nowMs, backoffUntil, quarantineUntil);
      return {
        hasAttemptHistory: false,
        lastAttemptAtMs: null,
        nextEligibleAtMs,
      };
    }

    const pacingUntil = state.lastAttemptAtMs + effectiveIntervalMs;
    const nextEligibleAtMs = Math.max(pacingUntil, backoffUntil, quarantineUntil);
    return {
      hasAttemptHistory: true,
      lastAttemptAtMs: state.lastAttemptAtMs,
      nextEligibleAtMs,
    };
  }

  /**
   * Unified single-flight refresh gate (§6.3) used by cold reads, wake-ups, and scheduler timers.
   */
  refreshFeed(feedId: string): Promise<RefreshOutcome> {
    const existing = this.inFlight.get(feedId);
    if (existing) {
      return existing;
    }

    let releaseStart!: () => void;
    const startGate = new Promise<void>((resolve) => {
      releaseStart = resolve;
    });

    const promise = startGate
      .then(() => this.executeRefresh(feedId))
      .finally(() => {
        if (this.inFlight.get(feedId) === promise) {
          this.inFlight.delete(feedId);
        }
      });

    // Register BEFORE work starts so simultaneous callers always coalesce
    this.inFlight.set(feedId, promise);
    releaseStart();
    return promise;
  }

  private getLastLedgerError(): string | null {
    const r = this.reserveError;
    const f = this.finalizeError;
    if (r !== null && f !== null) {
      return r.seq > f.seq ? r.detail : f.detail;
    }
    return (r ?? f)?.detail ?? null;
  }

  private async executeRefresh(feedId: string): Promise<RefreshOutcome> {
    const feed = this.config.feeds[feedId];
    const state = this.feedStates.get(feedId);
    if (!feed || !state) {
      return { attempted: false, reason: "unknown_feed" };
    }

    if (this.mode === "replay") {
      return { attempted: false, reason: "replay_mode" };
    }
    if (this.stopped) {
      return { attempted: false, reason: "stopped" };
    }
    if (!this.scheduler.isActive(feedId)) {
      return { attempted: false, reason: "sleeping" };
    }

    const budget = this.config.budgets[feed.budget]!;
    const effectiveIntervalMs = this.scheduler.getEffectiveIntervalMs(feedId);
    if (effectiveIntervalMs === null) {
      return { attempted: false, reason: "no_auto_capacity" };
    }

    const nowMs = this.timers.now();

    if (
      state.quarantineBackoffUntilMs !== null &&
      nowMs < state.quarantineBackoffUntilMs
    ) {
      this.scheduler.scheduleFeedAt(feedId, state.quarantineBackoffUntilMs);
      return {
        attempted: false,
        reason: "quarantine_backoff",
        retryAfterMs: state.quarantineBackoffUntilMs,
      };
    }

    const reservation = this.ledger.tryReserveCredit({
      budgetName: budget.name,
      feedId,
      cost: feed.cost,
      maxCredits: budget.max_credits,
      windowMs: budget.window_ms,
      effectiveIntervalMs,
      nowMs,
    });

    if (!reservation.granted) {
      if (reservation.reason === "ledger_error") {
        // No credit was spent; the ledger's pacing_wait check still guards early fetches.
        return this.recordLedgerFailure(
          "reserve",
          feedId,
          state,
          new Error(reservation.errorDetail ?? "Ledger reservation failed"),
          nowMs + Math.min(effectiveIntervalMs, RESERVE_ERROR_RETRY_CAP_MS),
        );
      }
      if (reservation.retryAfterMs !== undefined) {
        this.scheduler.scheduleFeedAt(feedId, reservation.retryAfterMs);
      }
      return {
        attempted: false,
        reason: reservation.reason,
        ...(reservation.retryAfterMs !== undefined
          ? { retryAfterMs: reservation.retryAfterMs }
          : {}),
      };
    }

    this.reserveError = null;

    // Committed reservation starts the pacing interval immediately (§6.3 #3)
    state.lastAttemptAtMs = nowMs;
    state.upstreamCalls += 1;

    const nextPacingMs = nowMs + effectiveIntervalMs;

    let response: Response;
    try {
      const signal = AbortSignal.any([
        AbortSignal.timeout(feed.timeout_ms),
        this.shutdownController.signal,
      ]);
      response = await this.fetchImpl(feed.upstream, {
        method: "GET",
        headers: feed.headers,
        redirect: "manual",
        signal,
      });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      return this.finalizeAndScheduleFailure({
        feed,
        state,
        reservationId: reservation.reservationId,
        status: "network_error",
        httpStatus: null,
        errorDetail: detail,
        retryAfterHeader: null,
        nextPacingMs,
      });
    }

    // §5.6 #1 & #2: Inspect Cache-Control: no-store BEFORE reading or logging body bytes
    if (hasNoStoreDirective(response.headers)) {
      state.reuseBlocked = true;
      state.snapshotWriteBlocked = false;
      state.validPayload = null;
      state.validAtMs = null;
      await releaseResponseBody(response);

      const completedAtMs = this.timers.now();
      const retryAfterHeader = response.headers.get("retry-after");
      const errorDetail =
        "Upstream response prohibited storage (Cache-Control: no-store)";

      let backoffUntilMs: number | null = null;
      try {
        const finalized = this.ledger.finalizeReservation({
          reservationId: reservation.reservationId,
          budgetName: feed.budget,
          feedId: feed.id,
          status: "storage_restricted",
          httpStatus: response.status,
          errorDetail,
          completedAtMs,
          retryAfterHeader,
        });
        backoffUntilMs = finalized.backoffAppliedUntilMs;
      } catch (err) {
        return this.recordLedgerFailure("finalize", feed.id, state, err, nextPacingMs);
      }
      this.finalizeError = null;

      try {
        this.snapshotStore.removeFeedAndTemps(feed.id);
      } catch (err) {
        state.cleanupFailed = true;
        state.lastErrorDetail =
          err instanceof Error ? err.message : String(err);
      }

      state.lastAttemptStatus = "storage_restricted";
      state.lastErrorDetail = errorDetail;

      const nextDeadlineMs = Math.max(nextPacingMs, backoffUntilMs ?? 0);
      this.scheduler.scheduleFeedAt(feed.id, nextDeadlineMs);

      return {
        attempted: true,
        reason: "storage_restricted",
        retryAfterMs: nextDeadlineMs,
      };
    }

    // Non-2xx (including 3xx redirects handled manually without following Location)
    if (response.status < 200 || response.status >= 300) {
      await releaseResponseBody(response);
      const status: TerminalReservationStatus =
        response.status === 429 ? "rate_limited" : "http_error";
      const detail = `HTTP ${response.status}`;
      return this.finalizeAndScheduleFailure({
        feed,
        state,
        reservationId: reservation.reservationId,
        status,
        httpStatus: response.status,
        errorDetail: detail,
        retryAfterHeader: response.headers.get("retry-after"),
        nextPacingMs,
      });
    }

    // Reusable 2xx: bound, parse, shape, and validate
    let bodyResult;
    try {
      bodyResult = await readBoundedBody(response, feed.max_body_bytes);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      return this.finalizeAndScheduleFailure({
        feed,
        state,
        reservationId: reservation.reservationId,
        status: "network_error",
        httpStatus: response.status,
        errorDetail: detail,
        retryAfterHeader: null,
        nextPacingMs,
      });
    }

    if (!bodyResult.ok) {
      return this.finalizeQuarantine({
        feed,
        state,
        reservationId: reservation.reservationId,
        httpStatus: response.status,
        reason: bodyResult.reason,
        nextPacingMs,
      });
    }

    const shaped = shapeAndValidate(bodyResult.data, feed);
    if (!shaped.ok) {
      return this.finalizeQuarantine({
        feed,
        state,
        reservationId: reservation.reservationId,
        httpStatus: response.status,
        reason: shaped.reason,
        nextPacingMs,
      });
    }

    // §5.6 #5 recovery ordering:
    // 1. For retention-enabled feed, write the new snapshot BEFORE clearing the durable block.
    // 2. Persist validation success & clear reuse_blocked in the SAME SQLite commit.
    // 3. Publish the new memory entry.
    const completedAtMs = this.timers.now();
    const payloadJson = JSON.stringify(shaped.data);

    let diskError: string | null = null;
    if (feed.retention.allow_snapshot) {
      try {
        this.snapshotStore.write({
          feed_id: feed.id,
          captured_at_ms: completedAtMs,
          payload: shaped.data,
        });
      } catch (err) {
        diskError = `Snapshot write failed: ${err instanceof Error ? err.message : String(err)}`;
      }
    } else if (state.cleanupFailed) {
      try {
        this.snapshotStore.removeFeedAndTemps(feed.id);
      } catch (err) {
        const detail = `Snapshot cleanup failed: ${err instanceof Error ? err.message : String(err)}`;
        state.lastErrorDetail = detail;
        this.scheduler.scheduleFeedAt(feed.id, nextPacingMs);
        return {
          attempted: true,
          reason: "snapshot_write_failed",
          retryAfterMs: nextPacingMs,
        };
      }
    }

    // A failed disk write must not clear a durable reuse block (§5.6 #5 ordering).
    const keepBlock = diskError !== null && state.reuseBlocked;
    const persistPayload = feed.retention.allow_snapshot && !keepBlock;

    try {
      this.ledger.finalizeReservation({
        reservationId: reservation.reservationId,
        budgetName: feed.budget,
        feedId: feed.id,
        status: "ok",
        httpStatus: response.status,
        completedAtMs,
        allowSnapshot: persistPayload,
        validPayloadJson: persistPayload ? payloadJson : null,
        ...(keepBlock ? { preserveReuseBlock: true } : {}),
      });
    } catch (err) {
      return this.recordLedgerFailure("finalize", feed.id, state, err, nextPacingMs);
    }
    this.finalizeError = null;

    state.lastAttemptStatus = "ok";
    if (keepBlock) {
      state.snapshotWriteBlocked = true;
      state.lastErrorDetail = diskError;
    } else {
      // Publish to memory only after the SQLite commit succeeds
      state.validPayload = shaped.data;
      state.validAtMs = completedAtMs;
      state.reuseBlocked = false;
      state.snapshotWriteBlocked = false;
      state.cleanupFailed = false;
      state.quarantineBackoffUntilMs = null;
      state.lastErrorDetail = diskError;
    }

    this.scheduler.scheduleFeedAt(feed.id, nextPacingMs);
    return { attempted: true, reason: "ok" };
  }

  /**
   * A failed finalize leaves the row 'reserved', which still counts against the cap,
   * so safety holds without a permanent latch: record the error and keep ticking.
   */
  private recordLedgerFailure(
    kind: "reserve" | "finalize",
    feedId: string,
    state: FeedRuntimeState,
    err: unknown,
    nextPacingMs: number,
  ): RefreshOutcome {
    const detail = err instanceof Error ? err.message : String(err);
    const entry = { detail, seq: ++this.ledgerErrorSeq };
    if (kind === "reserve") {
      this.reserveError = entry;
    } else {
      this.finalizeError = entry;
    }
    state.lastAttemptStatus = "ledger_error";
    state.lastErrorDetail = detail;
    this.scheduler.scheduleFeedAt(feedId, nextPacingMs);
    return { attempted: true, reason: "ledger_error", retryAfterMs: nextPacingMs };
  }

  private finalizeAndScheduleFailure(params: {
    feed: NormalizedFeedConfig;
    state: FeedRuntimeState;
    reservationId: number;
    status: "rate_limited" | "http_error" | "network_error";
    httpStatus: number | null;
    errorDetail: string;
    retryAfterHeader: string | null;
    nextPacingMs: number;
  }): RefreshOutcome {
    const completedAtMs = this.timers.now();
    let backoffUntilMs: number | null = null;
    try {
      const finalized = this.ledger.finalizeReservation({
        reservationId: params.reservationId,
        budgetName: params.feed.budget,
        feedId: params.feed.id,
        status: params.status,
        httpStatus: params.httpStatus,
        errorDetail: params.errorDetail,
        completedAtMs,
        retryAfterHeader: params.retryAfterHeader,
      });
      backoffUntilMs = finalized.backoffAppliedUntilMs;
    } catch (err) {
      return this.recordLedgerFailure(
        "finalize",
        params.feed.id,
        params.state,
        err,
        params.nextPacingMs,
      );
    }
    this.finalizeError = null;

    params.state.lastAttemptStatus = params.status;
    params.state.lastErrorDetail = params.errorDetail;

    const nextDeadlineMs = Math.max(params.nextPacingMs, backoffUntilMs ?? 0);
    this.scheduler.scheduleFeedAt(params.feed.id, nextDeadlineMs);

    return {
      attempted: true,
      reason: params.status,
      retryAfterMs: nextDeadlineMs,
    };
  }

  private finalizeQuarantine(params: {
    feed: NormalizedFeedConfig;
    state: FeedRuntimeState;
    reservationId: number;
    httpStatus: number;
    reason: string;
    nextPacingMs: number;
  }): RefreshOutcome {
    const completedAtMs = this.timers.now();
    try {
      this.ledger.finalizeReservation({
        reservationId: params.reservationId,
        budgetName: params.feed.budget,
        feedId: params.feed.id,
        status: "quarantined",
        httpStatus: params.httpStatus,
        errorDetail: params.reason,
        completedAtMs,
      });
    } catch (err) {
      return this.recordLedgerFailure(
        "finalize",
        params.feed.id,
        params.state,
        err,
        params.nextPacingMs,
      );
    }
    this.finalizeError = null;

    params.state.quarantinedCount += 1;
    params.state.quarantineBackoffUntilMs =
      completedAtMs + params.feed.quarantine_backoff_ms;
    params.state.lastAttemptStatus = "quarantined";
    params.state.lastErrorDetail = params.reason;

    const nextDeadlineMs = Math.max(
      params.nextPacingMs,
      params.state.quarantineBackoffUntilMs,
    );
    this.scheduler.scheduleFeedAt(params.feed.id, nextDeadlineMs);

    return {
      attempted: true,
      reason: "quarantined",
      retryAfterMs: nextDeadlineMs,
    };
  }

  private resolveWarmFreshness(
    feed: NormalizedFeedConfig,
    state: FeedRuntimeState,
    ageMs: number,
  ): "fresh" | "stale" | "degraded" {
    if (
      state.lastAttemptStatus !== null &&
      state.lastAttemptStatus !== "ok"
    ) {
      return "degraded";
    }

    const effectiveIntervalMs = this.scheduler.getEffectiveIntervalMs(feed.id);
    const staleThresholdMs =
      effectiveIntervalMs === null
        ? null
        : effectiveIntervalMs + feed.timeout_ms + STALE_GRACE_MS;

    if (staleThresholdMs === null || ageMs > staleThresholdMs) {
      return "stale";
    }

    return "fresh";
  }

  async readFeed(feedId: string): Promise<FeedReadResult> {
    const feed = this.config.feeds[feedId];
    const state = this.feedStates.get(feedId);
    if (!feed || !state) {
      return { kind: "not_found", feedId };
    }

    const budget = this.config.budgets[feed.budget]!;

    // 1. Replay Mode (§6.4 #1 & §5.6 #5): zero upstream calls, zero demand tracking
    if (this.mode === "replay") {
      if (!feed.retention.allow_snapshot) {
        return {
          kind: "unavailable",
          feedId,
          status: 503,
          reason: "retention_disabled",
          error: "Disk snapshot retention is disabled for this feed",
        };
      }
      if (state.reuseBlocked || state.cleanupFailed) {
        return {
          kind: "unavailable",
          feedId,
          status: 503,
          reason: "storage_restricted",
          error: "Feed reuse is blocked by an upstream storage directive",
        };
      }

      const snap = this.snapshotStore.read(feedId);
      if (!isValidSnapshotRecord(snap, feedId, feed.yoink.root_type)) {
        return {
          kind: "unavailable",
          feedId,
          status: 503,
          reason: "no_snapshot",
          error: "No usable disk snapshot available for replay",
        };
      }

      const nowMs = this.timers.now();
      const stats = this.ledger.getBudgetStats(
        budget.name,
        budget.max_credits,
        budget.window_ms,
        nowMs,
      );
      return {
        kind: "ok",
        feedId,
        payload: snap.payload,
        state: "snapshot",
        ageSec: Math.floor(Math.max(0, nowMs - snap.captured_at_ms) / 1_000),
        budgetRemaining: stats.remainingCredits,
      };
    }

    // 2. Normal / Demo Mode: demand tracking
    const readNowMs = this.timers.now();
    const { wokeFromSleep } = this.scheduler.recordRead(feedId, readNowMs);
    try {
      this.ledger.recordFeedRead(feedId, readNowMs);
    } catch {
      // Do not fail a warm read solely on non-critical read-timestamp write
    }

    // 2a. Cold Start or Storage-Blocked Recovery (§6.4 #2)
    if (
      state.validPayload === null ||
      state.validAtMs === null ||
      state.reuseBlocked ||
      state.cleanupFailed
    ) {
      const outcome = await this.refreshFeed(feedId);
      const afterNowMs = this.timers.now();
      const stats = this.ledger.getBudgetStats(
        budget.name,
        budget.max_credits,
        budget.window_ms,
        afterNowMs,
      );

      if (
        state.validPayload !== null &&
        state.validAtMs !== null &&
        !state.reuseBlocked &&
        !state.cleanupFailed
      ) {
        return {
          kind: "ok",
          feedId,
          payload: state.validPayload,
          state: "fresh",
          ageSec: Math.floor(Math.max(0, afterNowMs - state.validAtMs) / 1_000),
          budgetRemaining: stats.remainingCredits,
        };
      }

      if (state.reuseBlocked || state.cleanupFailed) {
        const retryAfterSec = toRetryAfterSec(outcome.retryAfterMs, afterNowMs);
        const diskFailure = state.snapshotWriteBlocked;
        return {
          kind: "unavailable",
          feedId,
          status: 503,
          reason: diskFailure ? "snapshot_write_failed" : "storage_restricted",
          error: diskFailure
            ? "Snapshot write failed; feed reuse remains blocked until a snapshot can be stored"
            : "Upstream response prohibited storage (Cache-Control: no-store)",
          ...(retryAfterSec !== undefined ? { retryAfterSec } : {}),
        };
      }

      if (feed.retention.allow_snapshot) {
        const snap = this.snapshotStore.read(feedId);
        if (isValidSnapshotRecord(snap, feedId, feed.yoink.root_type)) {
          return {
            kind: "ok",
            feedId,
            payload: snap.payload,
            state: "snapshot",
            ageSec: Math.floor(
              Math.max(0, afterNowMs - snap.captured_at_ms) / 1_000,
            ),
            budgetRemaining: stats.remainingCredits,
          };
        }
      }

      const mapped = mapOutcomeToUnavailableReason(outcome);
      const retryAfterSec = toRetryAfterSec(outcome.retryAfterMs, afterNowMs);
      return {
        kind: "unavailable",
        feedId,
        status: 503,
        reason: mapped.reason,
        error: mapped.error,
        ...(retryAfterSec !== undefined ? { retryAfterSec } : {}),
      };
    }

    // 2b. Warm Read (§6.4 #3)
    const ageMs = Math.max(0, readNowMs - state.validAtMs);
    const ageSec = Math.floor(ageMs / 1_000);
    const freshness = this.resolveWarmFreshness(feed, state, ageMs);

    // Non-blocking wake-up refresh for stale or degraded feeds
    if (wokeFromSleep && (freshness === "stale" || freshness === "degraded")) {
      void this.refreshFeed(feedId);
    }

    const stats = this.ledger.getBudgetStats(
      budget.name,
      budget.max_credits,
      budget.window_ms,
      readNowMs,
    );

    return {
      kind: "ok",
      feedId,
      payload: state.validPayload,
      state: freshness,
      ageSec,
      budgetRemaining: stats.remainingCredits,
    };
  }

  /**
   * Read-only telemetry (§7.2). NEVER updates last_read_at or wakes a SLEEPING feed.
   */
  getStatus(): RelayStatus {
    const nowMs = this.timers.now();
    const uptimeSec = Math.floor(Math.max(0, nowMs - this.startedAtMs) / 1_000);

    const budgetsOut: Record<string, BudgetStatusEntry> = {};
    for (const budget of Object.values(this.config.budgets)) {
      const plan = this.scheduler.getBudgetPlan(budget.name);
      const stats = this.ledger.getBudgetStats(
        budget.name,
        budget.max_credits,
        budget.window_ms,
        nowMs,
      );

      budgetsOut[budget.name] = {
        max_credits: budget.max_credits,
        window_ms: budget.window_ms,
        target_utilization: budget.target_utilization,
        used_credits: stats.usedCredits,
        remaining_credits: stats.remainingCredits,
        active_round_cost: plan.active_round_cost,
        override_projected_credits: plan.override_projected_credits,
        auto_target_credits: plan.auto_target_credits,
        projected_hard_cap_headroom: plan.projected_hard_cap_headroom,
        computed_round_interval_ms: plan.computed_round_interval_ms,
        backoff_remaining_ms: stats.backoffRemainingMs,
      };
    }

    const feedsOut: Record<string, FeedStatusEntry> = {};
    for (const feed of Object.values(this.config.feeds)) {
      const state = this.feedStates.get(feed.id)!;
      const effectiveIntervalMs = this.scheduler.getEffectiveIntervalMs(feed.id);
      const quarantineRemainingMs =
        state.quarantineBackoffUntilMs !== null &&
        state.quarantineBackoffUntilMs > nowMs
          ? state.quarantineBackoffUntilMs - nowMs
          : 0;

      let freshnessState: StatusFreshnessState = "unavailable";
      let payloadAgeSec: number | null = null;

      if (this.mode === "replay") {
        if (
          feed.retention.allow_snapshot &&
          !state.reuseBlocked &&
          !state.cleanupFailed
        ) {
          const snap = this.snapshotStore.read(feed.id);
          if (isValidSnapshotRecord(snap, feed.id, feed.yoink.root_type)) {
            freshnessState = "snapshot";
            payloadAgeSec = Math.floor(
              Math.max(0, nowMs - snap.captured_at_ms) / 1_000,
            );
          }
        }
      } else if (
        state.validPayload !== null &&
        state.validAtMs !== null &&
        !state.reuseBlocked &&
        !state.cleanupFailed
      ) {
        const ageMs = Math.max(0, nowMs - state.validAtMs);
        payloadAgeSec = Math.floor(ageMs / 1_000);
        freshnessState = this.resolveWarmFreshness(feed, state, ageMs);
      }

      feedsOut[feed.id] = {
        budget: feed.budget,
        cost: feed.cost,
        activity_state: this.scheduler.getActivityState(feed.id),
        freshness_state: freshnessState,
        pacing_mode:
          feed.pacing_override_ms !== null ? "override" : "weighted_round_robin",
        effective_interval_ms: effectiveIntervalMs,
        client_reads: this.scheduler.getClientReads(feed.id),
        upstream_calls: state.upstreamCalls,
        quarantined_count: state.quarantinedCount,
        quarantine_backoff_remaining_ms: quarantineRemainingMs,
        payload_age_sec: payloadAgeSec,
        last_attempt_status: state.lastAttemptStatus,
        last_error_detail: state.lastErrorDetail,
        retention_allow_snapshot: feed.retention.allow_snapshot,
      };
    }

    const status: RelayStatus = {
      mode: this.mode,
      now_ms: nowMs,
      uptime_sec: uptimeSec,
      ledger_ok: this.reserveError === null && this.finalizeError === null,
      last_ledger_error: this.getLastLedgerError(),
      budgets: budgetsOut,
      feeds: feedsOut,
    };

    if (this.getDemoStats) {
      status.demo = this.getDemoStats();
    }

    return status;
  }
}
