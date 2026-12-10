import type {
  NormalizedBudgetConfig,
  NormalizedConfig,
  NormalizedFeedConfig,
} from "../config/schema.js";

export type ActivityState = "ACTIVE" | "SLEEPING";

export type TimerHandle = unknown;

export interface TimerAdapter {
  now(): number;
  setTimeout(fn: () => void, delayMs: number): TimerHandle;
  clearTimeout(handle: TimerHandle): void;
  setInterval(fn: () => void, intervalMs: number): TimerHandle;
  clearInterval(handle: TimerHandle): void;
}

export const systemTimerAdapter: TimerAdapter = {
  now: () => Date.now(),
  setTimeout: (fn, delayMs) => globalThis.setTimeout(fn, delayMs),
  clearTimeout: (handle) =>
    globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>),
  setInterval: (fn, intervalMs) => globalThis.setInterval(fn, intervalMs),
  clearInterval: (handle) =>
    globalThis.clearInterval(
      handle as ReturnType<typeof globalThis.setInterval>,
    ),
};

export interface BudgetFeedPlanInput {
  id: string;
  cost: number;
  pacing_override_ms: number | null;
}

export interface OverrideProjection {
  feed_id: string;
  cost: number;
  override_ms: number;
  projected_credits: number;
}

export interface BudgetPlan {
  budget_name: string;
  max_credits: number;
  window_ms: number;
  target_utilization: number;
  target_credits: number;
  override_projections: OverrideProjection[];
  override_projected_credits: number;
  auto_target_credits: number;
  projected_hard_cap_headroom: number;
  active_round_cost: number;
  computed_round_interval_ms: number | null;
  auto_feed_ids: string[];
  override_feed_ids: string[];
  no_auto_capacity: boolean;
}

/**
 * Single pure §6.2 weighted pacing & shared override capacity planner.
 * Shared by Scheduler, /_yoink/status, and `yoink doctor`.
 */
export function planBudget(
  budget: Pick<
    NormalizedBudgetConfig,
    "name" | "max_credits" | "window_ms" | "target_utilization"
  >,
  activeFeeds: readonly BudgetFeedPlanInput[],
): BudgetPlan {
  const autoFeeds: BudgetFeedPlanInput[] = [];
  const overrideFeeds: BudgetFeedPlanInput[] = [];

  for (const feed of activeFeeds) {
    if (feed.pacing_override_ms !== null) {
      overrideFeeds.push(feed);
    } else {
      autoFeeds.push(feed);
    }
  }

  const targetCredits = budget.max_credits * budget.target_utilization;

  const overrideProjections: OverrideProjection[] = overrideFeeds.map(
    (feed) => {
      const overrideMs = feed.pacing_override_ms as number;
      const projected = Math.ceil(budget.window_ms / overrideMs) * feed.cost;
      return {
        feed_id: feed.id,
        cost: feed.cost,
        override_ms: overrideMs,
        projected_credits: projected,
      };
    },
  );

  const overrideProjectedCredits = overrideProjections.reduce(
    (sum, item) => sum + item.projected_credits,
    0,
  );
  const autoTargetCredits = Math.max(0, targetCredits - overrideProjectedCredits);
  const projectedHardCapHeadroom = Math.max(
    0,
    budget.max_credits - overrideProjectedCredits,
  );
  const activeRoundCost = autoFeeds.reduce((sum, feed) => sum + feed.cost, 0);

  const computedRoundIntervalMs =
    autoFeeds.length > 0 && autoTargetCredits > 0
      ? Math.ceil((budget.window_ms * activeRoundCost) / autoTargetCredits)
      : null;

  const noAutoCapacity = autoFeeds.length > 0 && autoTargetCredits <= 0;

  return {
    budget_name: budget.name,
    max_credits: budget.max_credits,
    window_ms: budget.window_ms,
    target_utilization: budget.target_utilization,
    target_credits: targetCredits,
    override_projections: overrideProjections,
    override_projected_credits: overrideProjectedCredits,
    auto_target_credits: autoTargetCredits,
    projected_hard_cap_headroom: projectedHardCapHeadroom,
    active_round_cost: activeRoundCost,
    computed_round_interval_ms: computedRoundIntervalMs,
    auto_feed_ids: autoFeeds.map((f) => f.id),
    override_feed_ids: overrideFeeds.map((f) => f.id),
    no_auto_capacity: noAutoCapacity,
  };
}

export function getEffectiveIntervalForFeed(
  feed: Pick<NormalizedFeedConfig, "pacing_override_ms">,
  plan: BudgetPlan,
): number | null {
  if (feed.pacing_override_ms !== null) {
    return feed.pacing_override_ms;
  }
  return plan.computed_round_interval_ms;
}

export function computeAutoStaggerOffsetMs(
  index: number,
  totalAutoFeeds: number,
  intervalMs: number,
): number {
  if (totalAutoFeeds <= 1 || index <= 0) {
    return 0;
  }
  return Math.floor((index * intervalMs) / totalAutoFeeds);
}

export interface FeedScheduleInfo {
  hasAttemptHistory: boolean;
  lastAttemptAtMs: number | null;
  nextEligibleAtMs: number;
}

export interface SchedulerCallbacks {
  getFeedScheduleInfo: (
    feedId: string,
    effectiveIntervalMs: number,
    nowMs: number,
  ) => FeedScheduleInfo;
  onTick: (feedId: string) => Promise<void> | void;
}

interface FeedDemandState {
  activityState: ActivityState;
  lastReadAtMs: number | null;
  clientReads: number;
}

export const IDLE_SWEEP_INTERVAL_MS = 1_000;

export class Scheduler {
  private readonly config: NormalizedConfig;
  private readonly timers: TimerAdapter;
  private readonly callbacks: SchedulerCallbacks;
  private readonly demand = new Map<string, FeedDemandState>();
  private readonly feedTimers = new Map<string, TimerHandle>();
  private readonly budgetFeedIds = new Map<string, string[]>();
  private idleSweepHandle: TimerHandle | null = null;
  private running = false;

  constructor(
    config: NormalizedConfig,
    callbacks: SchedulerCallbacks,
    timers: TimerAdapter = systemTimerAdapter,
  ) {
    this.config = config;
    this.callbacks = callbacks;
    this.timers = timers;

    for (const budgetName of Object.keys(config.budgets)) {
      this.budgetFeedIds.set(budgetName, []);
    }

    for (const feed of Object.values(config.feeds)) {
      this.demand.set(feed.id, {
        activityState: "SLEEPING",
        lastReadAtMs: null,
        clientReads: 0,
      });
      const list = this.budgetFeedIds.get(feed.budget) ?? [];
      list.push(feed.id);
      this.budgetFeedIds.set(feed.budget, list);
    }
  }

  hydrateLastReadAt(feedId: string, lastReadAtMs: number | null): void {
    const state = this.demand.get(feedId);
    if (state) {
      state.lastReadAtMs = lastReadAtMs;
    }
  }

  start(): void {
    if (this.running) {
      return;
    }
    this.running = true;
    this.idleSweepHandle = this.timers.setInterval(() => {
      this.sweepIdle();
    }, IDLE_SWEEP_INTERVAL_MS);

    for (const budgetName of Object.keys(this.config.budgets)) {
      this.replanBudget(budgetName);
    }
  }

  stop(): void {
    this.running = false;
    if (this.idleSweepHandle !== null) {
      this.timers.clearInterval(this.idleSweepHandle);
      this.idleSweepHandle = null;
    }
    for (const feedId of [...this.feedTimers.keys()]) {
      this.cancelFeedTimer(feedId);
    }
  }

  isRunning(): boolean {
    return this.running;
  }

  isActive(feedId: string): boolean {
    return this.demand.get(feedId)?.activityState === "ACTIVE";
  }

  getActivityState(feedId: string): ActivityState {
    return this.demand.get(feedId)?.activityState ?? "SLEEPING";
  }

  getClientReads(feedId: string): number {
    return this.demand.get(feedId)?.clientReads ?? 0;
  }

  getLastReadAtMs(feedId: string): number | null {
    return this.demand.get(feedId)?.lastReadAtMs ?? null;
  }

  recordRead(feedId: string, nowMs?: number): { wokeFromSleep: boolean } {
    const feed = this.config.feeds[feedId];
    const state = this.demand.get(feedId);
    if (!feed || !state) {
      return { wokeFromSleep: false };
    }

    const now = nowMs ?? this.timers.now();
    state.clientReads += 1;
    state.lastReadAtMs = now;

    if (state.activityState === "SLEEPING") {
      state.activityState = "ACTIVE";
      this.replanBudget(feed.budget);
      return { wokeFromSleep: true };
    }

    return { wokeFromSleep: false };
  }

  sweepIdle(nowMs?: number): string[] {
    const now = nowMs ?? this.timers.now();
    const sleptFeeds: string[] = [];
    const dirtyBudgets = new Set<string>();

    for (const feed of Object.values(this.config.feeds)) {
      const state = this.demand.get(feed.id);
      if (!state || state.activityState !== "ACTIVE") {
        continue;
      }
      if (
        state.lastReadAtMs !== null &&
        now - state.lastReadAtMs >= feed.idle_pause_after_ms
      ) {
        state.activityState = "SLEEPING";
        this.cancelFeedTimer(feed.id);
        sleptFeeds.push(feed.id);
        dirtyBudgets.add(feed.budget);
      }
    }

    for (const budgetName of dirtyBudgets) {
      this.replanBudget(budgetName);
    }

    return sleptFeeds;
  }

  getBudgetPlan(budgetName: string): BudgetPlan {
    const budget = this.config.budgets[budgetName];
    if (!budget) {
      throw new Error(`Unknown budget "${budgetName}"`);
    }

    const feedIds = this.budgetFeedIds.get(budgetName) ?? [];
    const activeFeeds: BudgetFeedPlanInput[] = [];
    for (const feedId of feedIds) {
      const state = this.demand.get(feedId);
      const feed = this.config.feeds[feedId];
      if (state?.activityState === "ACTIVE" && feed) {
        activeFeeds.push(feed);
      }
    }

    return planBudget(budget, activeFeeds);
  }

  getEffectiveIntervalMs(feedId: string): number | null {
    const feed = this.config.feeds[feedId];
    if (!feed) {
      return null;
    }
    const plan = this.getBudgetPlan(feed.budget);
    return getEffectiveIntervalForFeed(feed, plan);
  }

  cancelFeedTimer(feedId: string): void {
    const handle = this.feedTimers.get(feedId);
    if (handle !== undefined) {
      this.timers.clearTimeout(handle);
      this.feedTimers.delete(feedId);
    }
  }

  scheduleFeedAt(feedId: string, targetMs: number): void {
    this.cancelFeedTimer(feedId);
    if (!this.running || !this.isActive(feedId)) {
      return;
    }

    const now = this.timers.now();
    const delayMs = Math.max(1, targetMs - now);
    this.armTimer(feedId, delayMs);
  }

  replanBudget(budgetName: string): BudgetPlan {
    const feedIds = this.budgetFeedIds.get(budgetName) ?? [];
    for (const feedId of feedIds) {
      this.cancelFeedTimer(feedId);
    }

    const plan = this.getBudgetPlan(budgetName);
    if (!this.running) {
      return plan;
    }

    const now = this.timers.now();

    // Schedule override feeds on their fixed intervals
    for (const feedId of plan.override_feed_ids) {
      const feed = this.config.feeds[feedId];
      if (!feed || feed.pacing_override_ms === null) {
        continue;
      }
      const info = this.callbacks.getFeedScheduleInfo(
        feedId,
        feed.pacing_override_ms,
        now,
      );
      const delayMs = Math.max(0, info.nextEligibleAtMs - now);
      this.armTimer(feedId, delayMs);
    }

    // Schedule auto feeds with staggering across the computed round
    const intervalMs = plan.computed_round_interval_ms;
    if (intervalMs !== null && plan.auto_feed_ids.length > 0) {
      const autoCount = plan.auto_feed_ids.length;
      let anchorLastAttemptAtMs: number | null = null;
      let anchorNextEligibleAtMs: number | null = null;

      for (let i = 0; i < autoCount; i++) {
        const feedId = plan.auto_feed_ids[i]!;
        const info = this.callbacks.getFeedScheduleInfo(
          feedId,
          intervalMs,
          now,
        );
        const staggerMs = computeAutoStaggerOffsetMs(i, autoCount, intervalMs);

        if (i === 0) {
          anchorLastAttemptAtMs = info.lastAttemptAtMs;
          anchorNextEligibleAtMs = info.nextEligibleAtMs;
        }

        let targetMs = info.nextEligibleAtMs;
        if (staggerMs > 0) {
          if (!info.hasAttemptHistory) {
            targetMs = Math.max(info.nextEligibleAtMs, now + staggerMs);
          } else if (
            anchorLastAttemptAtMs !== null &&
            anchorNextEligibleAtMs !== null &&
            info.lastAttemptAtMs !== null &&
            Math.abs(info.lastAttemptAtMs - anchorLastAttemptAtMs) < staggerMs
          ) {
            targetMs = Math.max(
              info.nextEligibleAtMs,
              anchorNextEligibleAtMs + staggerMs,
            );
          }
        }

        const delayMs = Math.max(0, targetMs - now);
        this.armTimer(feedId, delayMs);
      }
    }

    return plan;
  }

  private armTimer(feedId: string, delayMs: number): void {
    const handle = this.timers.setTimeout(() => {
      if (this.feedTimers.get(feedId) === handle) {
        this.feedTimers.delete(feedId);
      }
      if (!this.running || !this.isActive(feedId)) {
        return;
      }
      void this.callbacks.onTick(feedId);
    }, delayMs);
    this.feedTimers.set(feedId, handle);
  }
}
