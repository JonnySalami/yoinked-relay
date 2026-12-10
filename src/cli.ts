#!/usr/bin/env node
import { accessSync, constants, existsSync, realpathSync, statSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { serve, type ServerType } from "@hono/node-server";
import { redactUrl } from "./config/env.js";
import { formatConfigError, loadConfigFile } from "./config/loader.js";
import type { NormalizedConfig } from "./config/schema.js";
import { buildDemoConfig } from "./demo/demo-config.js";
import {
  openVerifiedDemoDatabase,
  type VerifiedDemoDatabase,
} from "./demo/demo-db.js";
import {
  startScriptedDemoMock,
  type MockUpstreamHandle,
} from "./demo/mock-upstream.js";
import { RelayEngine, type RelayMode } from "./engine/relay.js";
import { planBudget, type BudgetPlan, type TimerAdapter } from "./engine/scheduler.js";
import { BudgetLedger } from "./ledger/budget-ledger.js";
import { openDatabase, type SqliteDatabase } from "./ledger/db.js";
import { createApp } from "./server/app.js";
import { mountDemoRoutes } from "./server/demo-routes.js";
import { InMemorySnapshotStore, type SnapshotStore } from "./storage/snapshots.js";

export interface StartLiveOrReplayCommand {
  kind: "start";
  mode: "live" | "replay";
  configPath: string;
}

export interface StartDemoCommand {
  kind: "start";
  mode: "demo";
  port: number;
  dbPath: string;
  reset: boolean;
}

export interface DoctorCommand {
  kind: "doctor";
  configPath: string;
}

export interface HelpCommand {
  kind: "help";
}

export type ParsedCliCommand =
  | StartLiveOrReplayCommand
  | StartDemoCommand
  | DoctorCommand
  | HelpCommand;

export class CliUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CliUsageError";
  }
}

export const DEFAULT_DEMO_PORT = 8787;
export const DEFAULT_DEMO_DB_PATH = "./data/demo-yoink.db";

export const CLI_USAGE = `Usage:
  yoink start --config <path>
  yoink start --replay --config <path>
  yoink start --demo [--port <port>] [--db <path>] [--reset]
  yoink doctor --config <path>
  yoink --help`;

function readOptionValue(
  argv: readonly string[],
  index: number,
  flag: string,
): string {
  const next = argv[index + 1];
  if (next === undefined || next.startsWith("--")) {
    throw new CliUsageError(`Flag "${flag}" requires a value.`);
  }
  return next;
}

export function parseCliArgs(argv: readonly string[]): ParsedCliCommand {
  if (
    argv.length === 0 ||
    argv.includes("--help") ||
    argv.includes("-h")
  ) {
    return { kind: "help" };
  }

  const subcommand = argv[0];
  if (subcommand === "doctor") {
    let configPath: string | undefined;
    for (let i = 1; i < argv.length; i++) {
      const arg = argv[i]!;
      if (arg === "--config") {
        configPath = readOptionValue(argv, i, arg);
        i += 1;
      } else {
        throw new CliUsageError(`Unknown flag for "doctor": ${arg}`);
      }
    }
    if (!configPath) {
      throw new CliUsageError('Command "doctor" requires --config <path>.');
    }
    return { kind: "doctor", configPath };
  }

  if (subcommand === "start") {
    let configPath: string | undefined;
    let isReplay = false;
    let isDemo = false;
    let demoPort = DEFAULT_DEMO_PORT;
    let demoDbPath = DEFAULT_DEMO_DB_PATH;
    let demoReset = false;
    let hasPortFlag = false;
    let hasDbFlag = false;

    for (let i = 1; i < argv.length; i++) {
      const arg = argv[i]!;
      if (arg === "--config") {
        configPath = readOptionValue(argv, i, arg);
        i += 1;
      } else if (arg === "--replay") {
        isReplay = true;
      } else if (arg === "--demo") {
        isDemo = true;
      } else if (arg === "--reset") {
        demoReset = true;
      } else if (arg === "--port") {
        const rawPort = readOptionValue(argv, i, arg);
        i += 1;
        if (!/^\d+$/.test(rawPort)) {
          throw new CliUsageError(`Invalid --port value "${rawPort}".`);
        }
        const parsedPort = Number(rawPort);
        if (
          !Number.isSafeInteger(parsedPort) ||
          parsedPort < 0 ||
          parsedPort > 65_535
        ) {
          throw new CliUsageError(
            `--port must be an integer between 0 and 65535 (got "${rawPort}").`,
          );
        }
        demoPort = parsedPort;
        hasPortFlag = true;
      } else if (arg === "--db") {
        demoDbPath = readOptionValue(argv, i, arg);
        i += 1;
        hasDbFlag = true;
      } else {
        throw new CliUsageError(`Unknown flag for "start": ${arg}`);
      }
    }

    if (isDemo && isReplay) {
      throw new CliUsageError("Cannot combine --demo with --replay.");
    }
    if (isDemo && configPath !== undefined) {
      throw new CliUsageError("Cannot combine --demo with --config.");
    }
    if (!isDemo && (demoReset || hasPortFlag || hasDbFlag)) {
      throw new CliUsageError(
        "Flags --port, --db, and --reset are only valid with --demo.",
      );
    }

    if (isDemo) {
      return {
        kind: "start",
        mode: "demo",
        port: demoPort,
        dbPath: demoDbPath,
        reset: demoReset,
      };
    }

    if (!configPath) {
      throw new CliUsageError('Command "start" requires --config <path> or --demo.');
    }

    return {
      kind: "start",
      mode: isReplay ? "replay" : "live",
      configPath,
    };
  }

  throw new CliUsageError(`Unknown command "${subcommand}".`);
}

function checkDirectoryWritable(targetDir: string, label: string): string | null {
  const absTarget = resolve(targetDir);

  if (existsSync(absTarget)) {
    try {
      const st = statSync(absTarget);
      if (!st.isDirectory()) {
        return `${label} "${absTarget}" exists but is not a directory.`;
      }
      accessSync(absTarget, constants.W_OK);
      return null;
    } catch (err) {
      return `${label} "${absTarget}" is not writable: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  // Walk up to nearest existing ancestor directory without mutating disk
  let probe = dirname(absTarget);
  for (;;) {
    if (existsSync(probe)) {
      try {
        const st = statSync(probe);
        if (!st.isDirectory()) {
          return `${label} parent "${probe}" is not a directory.`;
        }
        accessSync(probe, constants.W_OK);
        return null;
      } catch (err) {
        return `${label} ancestor "${probe}" is not writable: ${err instanceof Error ? err.message : String(err)}`;
      }
    }
    const parent = dirname(probe);
    if (parent === probe) {
      return `${label} "${absTarget}" has no existing writable ancestor directory.`;
    }
    probe = parent;
  }
}

export interface DoctorBudgetReport {
  all_active: BudgetPlan;
  single_feed: Record<string, BudgetPlan>;
  warnings: string[];
}

export interface DoctorOptions {
  env?: NodeJS.ProcessEnv;
}

export interface DoctorResult {
  ok: boolean;
  exitCode: 0 | 1;
  output: string;
  warnings: string[];
  errors: string[];
  budgets?: Record<string, DoctorBudgetReport>;
}

/**
 * Diagnostic validator (`yoink doctor`). Never reserves credits or mutates SQLite.
 */
export function runDoctor(
  configPath: string,
  options: DoctorOptions = {},
): DoctorResult {
  let config: NormalizedConfig;
  try {
    config = loadConfigFile(configPath, options);
  } catch (err) {
    const formatted = formatConfigError(err);
    return {
      ok: false,
      exitCode: 1,
      output: formatted,
      warnings: [],
      errors: [formatted],
    };
  }

  const errors: string[] = [];
  const warnings: string[] = [];
  const lines: string[] = [];

  const resolvedDbPath = resolve(config.server.db_path);
  const resolvedDbDir = dirname(resolvedDbPath);
  const resolvedSnapshotDir = resolve(config.server.snapshot_dir);

  if (existsSync(resolvedDbPath)) {
    try {
      if (statSync(resolvedDbPath).isDirectory()) {
        errors.push(`SQLite db_path "${resolvedDbPath}" is a directory, not a file.`);
      } else {
        accessSync(resolvedDbPath, constants.R_OK | constants.W_OK);
      }
    } catch (err) {
      errors.push(
        `SQLite db_path "${resolvedDbPath}" is not readable/writable: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  const dbDirErr = checkDirectoryWritable(resolvedDbDir, "SQLite directory");
  if (dbDirErr !== null) {
    errors.push(dbDirErr);
  }

  const snapDirErr = checkDirectoryWritable(
    resolvedSnapshotDir,
    "Snapshot directory",
  );
  if (snapDirErr !== null) {
    errors.push(snapDirErr);
  }

  lines.push(`YOINK Doctor — ${configPath}`);
  lines.push(
    `Server: http://${config.server.host}:${config.server.port}`,
  );
  lines.push(
    `SQLite DB: ${config.server.db_path} (${dbDirErr === null ? "writable" : "ERROR"})`,
  );
  lines.push(
    `Snapshot Dir: ${config.server.snapshot_dir} (${snapDirErr === null ? "writable" : "ERROR"})`,
  );
  lines.push("");

  // Feeds section — redacted URLs and header key names ONLY (§3.2, §7.3)
  lines.push("Feeds:");
  for (const feed of Object.values(config.feeds)) {
    const redacted = redactUrl(feed.upstream);
    const headerKeys = Object.keys(feed.headers);
    const headerSummary =
      headerKeys.length > 0 ? headerKeys.join(", ") : "(none)";
    const pacingSummary =
      feed.pacing_override !== null
        ? `override=${feed.pacing_override} (${feed.pacing_override_ms}ms)`
        : "weighted_round_robin";

    lines.push(`  - ${feed.id}:`);
    lines.push(`      upstream: ${redacted}`);
    lines.push(`      headers (keys only): ${headerSummary}`);
    lines.push(
      `      budget: ${feed.budget} | cost: ${feed.cost} | pacing: ${pacingSummary}`,
    );
    lines.push(
      `      root: ${feed.yoink.root} (${feed.yoink.root_type}) | allow_snapshot: ${feed.retention.allow_snapshot}`,
    );
  }
  lines.push("");

  // Budgets & Pacing Plans using the single shared planBudget() (§6.2, §7.3)
  lines.push("Budgets & Pacing Plans:");
  const budgetReports: Record<string, DoctorBudgetReport> = {};

  for (const budget of Object.values(config.budgets)) {
    const attachedFeeds = Object.values(config.feeds).filter(
      (f) => f.budget === budget.name,
    );
    const allActivePlan = planBudget(budget, attachedFeeds);
    const singleFeedPlans: Record<string, BudgetPlan> = {};
    const budgetWarnings: string[] = [];

    for (const feed of attachedFeeds) {
      singleFeedPlans[feed.id] = planBudget(budget, [feed]);
    }

    lines.push(
      `  - ${budget.name}: max_credits=${budget.max_credits}, window=${budget.window} (${budget.window_ms}ms), target_utilization=${budget.target_utilization}, target_credits=${allActivePlan.target_credits}`,
    );

    if (allActivePlan.override_projections.length > 0) {
      lines.push("      Overrides (all active):");
      for (const proj of allActivePlan.override_projections) {
        lines.push(
          `        * ${proj.feed_id}: override=${proj.override_ms}ms, cost=${proj.cost}, projected_credits=${proj.projected_credits}`,
        );
      }
    } else {
      lines.push("      Overrides (all active): (none)");
    }

    lines.push(
      `      All-active summary: override_projected_credits=${allActivePlan.override_projected_credits}, target_credits=${allActivePlan.target_credits}, auto_target_credits=${allActivePlan.auto_target_credits}, projected_hard_cap_headroom=${allActivePlan.projected_hard_cap_headroom}, active_round_cost=${allActivePlan.active_round_cost}, computed_round_interval_ms=${allActivePlan.computed_round_interval_ms ?? "null"}`,
    );

    lines.push("      Single-feed plans:");
    for (const feed of attachedFeeds) {
      const single = singleFeedPlans[feed.id]!;
      if (feed.pacing_override_ms !== null) {
        lines.push(
          `        * ${feed.id} (override): interval=${feed.pacing_override_ms}ms, projected_credits=${single.override_projected_credits}, hard_cap_headroom=${single.projected_hard_cap_headroom}`,
        );
      } else {
        lines.push(
          `        * ${feed.id} (auto): computed_round_interval_ms=${single.computed_round_interval_ms ?? "null"}`,
        );
      }
    }

    if (allActivePlan.override_projected_credits > budget.max_credits) {
      const msg = `WARNING [budget "${budget.name}"]: Combined override projections (${allActivePlan.override_projected_credits}) exceed hard cap max_credits (${budget.max_credits}); projected_hard_cap_headroom=0.`;
      budgetWarnings.push(msg);
      warnings.push(msg);
    }

    if (allActivePlan.no_auto_capacity) {
      const msg = `WARNING [budget "${budget.name}"]: Combined override projections (${allActivePlan.override_projected_credits}) leave zero target capacity (auto_target_credits=0, no_auto_capacity) for configured auto feeds: ${allActivePlan.auto_feed_ids.join(", ")}.`;
      budgetWarnings.push(msg);
      warnings.push(msg);
    } else if (
      allActivePlan.override_projected_credits > allActivePlan.target_credits &&
      allActivePlan.override_projected_credits <= budget.max_credits
    ) {
      const msg = `WARNING [budget "${budget.name}"]: Combined override projections (${allActivePlan.override_projected_credits}) exceed target_credits (${allActivePlan.target_credits}).`;
      budgetWarnings.push(msg);
      warnings.push(msg);
    }

    for (const warning of budgetWarnings) {
      lines.push(`      ${warning}`);
    }

    budgetReports[budget.name] = {
      all_active: allActivePlan,
      single_feed: singleFeedPlans,
      warnings: budgetWarnings,
    };
  }

  if (errors.length > 0) {
    lines.push("");
    lines.push("Errors:");
    for (const error of errors) {
      lines.push(`  - ${error}`);
    }
    return {
      ok: false,
      exitCode: 1,
      output: lines.join("\n"),
      warnings,
      errors,
      budgets: budgetReports,
    };
  }

  lines.push("");
  lines.push(
    warnings.length > 0
      ? `Doctor check passed with ${warnings.length} warning(s).`
      : "Doctor check passed with 0 errors and 0 warnings.",
  );

  return {
    ok: true,
    exitCode: 0,
    output: lines.join("\n"),
    warnings,
    errors: [],
    budgets: budgetReports,
  };
}

export interface RunningRelayHandle {
  server: ServerType;
  engine: RelayEngine;
  db: SqliteDatabase;
  port: number;
  host: string;
  close: () => Promise<void>;
}

export interface StartRelayServerOptions {
  mode: Exclude<RelayMode, "demo">;
  snapshotStore?: SnapshotStore;
  fetchImpl?: (input: string | URL, init?: RequestInit) => Promise<Response>;
}

export async function closeNodeServer(server: ServerType): Promise<void> {
  await new Promise<void>((resolvePromise, rejectPromise) => {
    server.close((err) => {
      if (err) {
        rejectPromise(err);
      } else {
        resolvePromise();
      }
    });
  });
}

export async function startRelayServer(
  config: NormalizedConfig,
  options: StartRelayServerOptions,
): Promise<RunningRelayHandle> {
  const db = openDatabase(config.server.db_path);
  let engine: RelayEngine;
  let server: ServerType;

  try {
    const ledger = new BudgetLedger(db);
    // Real atomic DiskSnapshotStore is wired in Phase 7
    const snapshotStore = options.snapshotStore ?? new InMemorySnapshotStore();
    engine = new RelayEngine({
      config,
      ledger,
      snapshotStore,
      mode: options.mode,
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    });

    const app = createApp(engine);
    engine.start();

    server = await new Promise<ServerType>((resolvePromise, rejectPromise) => {
      const srv = serve(
        {
          fetch: app.fetch,
          hostname: config.server.host,
          port: config.server.port,
        },
        () => resolvePromise(srv),
      );
      srv.on("error", rejectPromise);
    });
  } catch (err) {
    try {
      db.close();
    } catch {
      // Ignore close error on failed boot
    }
    throw err;
  }

  const address = server.address() as AddressInfo | null;
  const boundPort = address?.port ?? config.server.port;

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) {
      return;
    }
    closed = true;
    // §7.3 graceful shutdown sequence:
    // 1. Stop scheduler & prune timers
    engine.stopTimers();
    // 2. Close HTTP server
    try {
      await closeNodeServer(server);
    } catch {
      // Ignore if server was already closed
    }
    // 3. Drain/cancel and finalize in-flight work
    await engine.shutdown({ abortInFlight: true });
    // 4. Close SQLite cleanly
    db.close();
  };

  return {
    server,
    engine,
    db,
    port: boundPort,
    host: config.server.host,
    close,
  };
}

export interface StartDemoServerOptions {
  port: number;
  dbPath: string;
  reset?: boolean;
  host?: string;
  snapshotDir?: string;
  timers?: TimerAdapter;
}

export interface RunningDemoHandle extends RunningRelayHandle {
  mock: MockUpstreamHandle;
  verifiedDemo: VerifiedDemoDatabase;
}

export async function startDemoServer(
  options: StartDemoServerOptions,
): Promise<RunningDemoHandle> {
  const verifiedDemo = openVerifiedDemoDatabase(options.dbPath, {
    reset: options.reset ?? false,
    ...(options.snapshotDir ? { snapshotDir: options.snapshotDir } : {}),
  });

  let mock: MockUpstreamHandle | undefined;
  let engine: RelayEngine | undefined;
  let server: ServerType | undefined;

  try {
    mock = await startScriptedDemoMock(verifiedDemo.db);
    const config = buildDemoConfig({
      upstreamUrl: mock.url,
      port: options.port,
      dbPath: verifiedDemo.dbPath,
      snapshotDir: verifiedDemo.snapshotDir,
      ...(options.host ? { host: options.host } : {}),
    });

    const ledger = new BudgetLedger(
      verifiedDemo.db,
      options.timers ? { now: () => options.timers!.now() } : {},
    );
    const mockRef = mock;
    engine = new RelayEngine({
      config,
      ledger,
      snapshotStore: verifiedDemo.snapshotStore,
      mode: "demo",
      ...(options.timers ? { timers: options.timers } : {}),
      getDemoStats: () => ({ mock_arrivals: mockRef.getArrivals() }),
    });

    const app = createApp(engine, {
      demoStatusProvider: () => ({ mock_arrivals: mockRef.getArrivals() }),
    });
    mountDemoRoutes(app);

    engine.start();

    server = await new Promise<ServerType>((resolvePromise, rejectPromise) => {
      const srv = serve(
        {
          fetch: app.fetch,
          hostname: config.server.host,
          port: config.server.port,
        },
        () => resolvePromise(srv),
      );
      srv.on("error", rejectPromise);
    });

    const address = server.address() as AddressInfo | null;
    const boundPort = address?.port ?? config.server.port;
    const runningServer = server;
    const runningEngine = engine;
    const runningMock = mock;

    let closed = false;
    const close = async (): Promise<void> => {
      if (closed) {
        return;
      }
      closed = true;
      // §7.3 graceful shutdown sequence:
      // 1. Stop scheduler & prune timers
      runningEngine.stopTimers();
      // 2. Close relay HTTP server and mock upstream
      try {
        await closeNodeServer(runningServer);
      } catch {
        // Ignore already-closed server
      }
      try {
        await runningMock.close();
      } catch {
        // Ignore already-closed mock
      }
      // 3. Drain/cancel and finalize in-flight work
      await runningEngine.shutdown({ abortInFlight: true });
      // 4. Close SQLite and release single-owner demo lock
      verifiedDemo.close();
    };

    return {
      server: runningServer,
      engine: runningEngine,
      db: verifiedDemo.db,
      mock: runningMock,
      verifiedDemo,
      port: boundPort,
      host: config.server.host,
      close,
    };
  } catch (err) {
    engine?.stopTimers();
    if (server) {
      try {
        await closeNodeServer(server);
      } catch {
        // Ignore cleanup failure
      }
    }
    if (mock) {
      try {
        await mock.close();
      } catch {
        // Ignore cleanup failure
      }
    }
    if (engine) {
      try {
        await engine.shutdown({ abortInFlight: true });
      } catch {
        // Ignore cleanup failure
      }
    }
    verifiedDemo.close();
    throw err;
  }
}

export interface RunCliDependencies {
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
  env?: NodeJS.ProcessEnv;
  /**
   * Clean extension hook wired by Phase 6 (`src/demo/`) for `yoink start --demo`.
   */
  demoRunner?: (command: StartDemoCommand) => Promise<number>;
}

export async function runCli(
  argv: readonly string[],
  deps: RunCliDependencies = {},
): Promise<number> {
  const stdout = deps.stdout ?? ((line: string) => console.log(line));
  const stderr = deps.stderr ?? ((line: string) => console.error(line));

  let parsed: ParsedCliCommand;
  try {
    parsed = parseCliArgs(argv);
  } catch (err) {
    stderr(err instanceof Error ? err.message : String(err));
    stderr(CLI_USAGE);
    return 1;
  }

  if (parsed.kind === "help") {
    stdout(CLI_USAGE);
    return 0;
  }

  if (parsed.kind === "doctor") {
    const report = runDoctor(parsed.configPath, {
      ...(deps.env ? { env: deps.env } : {}),
    });
    if (report.ok) {
      stdout(report.output);
    } else {
      stderr(report.output);
    }
    return report.exitCode;
  }

  if (parsed.mode === "demo") {
    if (deps.demoRunner) {
      return deps.demoRunner(parsed);
    }

    let handle: RunningDemoHandle;
    try {
      handle = await startDemoServer({
        port: parsed.port,
        dbPath: parsed.dbPath,
        reset: parsed.reset,
      });
    } catch (err) {
      stderr(
        `Failed to start YOINK demo: ${err instanceof Error ? err.message : String(err)}`,
      );
      return 1;
    }

    const baseUrl = `http://${handle.host}:${handle.port}`;
    stdout(`YOINK (demo) listening on ${baseUrl}`);
    stdout(`  Status dashboard: ${baseUrl}/demo/status`);
    stdout(`  Feed viewer:      ${baseUrl}/demo/feed`);
    stdout(`  Demo SQLite DB:   ${handle.verifiedDemo.dbPath}`);

    return await new Promise<number>((resolveExit) => {
      let shuttingDown = false;
      const onSignal = (signal: NodeJS.Signals) => {
        if (shuttingDown) {
          return;
        }
        shuttingDown = true;
        stdout(`Received ${signal}; shutting down demo cleanly...`);
        process.off("SIGINT", onSignal);
        process.off("SIGTERM", onSignal);
        void handle
          .close()
          .then(() => resolveExit(0))
          .catch((err) => {
            stderr(
              `Error during demo shutdown: ${err instanceof Error ? err.message : String(err)}`,
            );
            resolveExit(1);
          });
      };

      process.on("SIGINT", onSignal);
      process.on("SIGTERM", onSignal);
    });
  }

  let config: NormalizedConfig;
  try {
    config = loadConfigFile(parsed.configPath, {
      ...(deps.env ? { env: deps.env } : {}),
    });
  } catch (err) {
    stderr(formatConfigError(err));
    return 1;
  }

  let handle: RunningRelayHandle;
  try {
    handle = await startRelayServer(config, { mode: parsed.mode });
  } catch (err) {
    stderr(
      `Failed to start YOINK (${parsed.mode}): ${err instanceof Error ? err.message : String(err)}`,
    );
    return 1;
  }

  stdout(
    `YOINK (${parsed.mode}) listening on http://${handle.host}:${handle.port}`,
  );

  return await new Promise<number>((resolveExit) => {
    let shuttingDown = false;
    const onSignal = (signal: NodeJS.Signals) => {
      if (shuttingDown) {
        return;
      }
      shuttingDown = true;
      stdout(`Received ${signal}; shutting down cleanly...`);
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
      void handle
        .close()
        .then(() => resolveExit(0))
        .catch((err) => {
          stderr(
            `Error during shutdown: ${err instanceof Error ? err.message : String(err)}`,
          );
          resolveExit(1);
        });
    };

    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
  });
}

function isDirectExecution(): boolean {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  let entryUrl: string;
  try {
    entryUrl = pathToFileURL(realpathSync(entry)).href;
  } catch {
    entryUrl = pathToFileURL(resolve(entry)).href;
  }
  if (process.platform === "win32") {
    return entryUrl.toLowerCase() === import.meta.url.toLowerCase();
  }
  return entryUrl === import.meta.url;
}

if (isDirectExecution()) {
  void runCli(process.argv.slice(2)).then((code) => {
    process.exit(code);
  });
}
