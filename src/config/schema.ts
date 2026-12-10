import { z } from "zod";
import { parseDurationMs } from "./duration.js";
import { interpolateEnvVars, MissingEnvVarError, redactUrl } from "./env.js";

export type FieldType = "string" | "number" | "boolean" | "json";
export type RootType = "array" | "object";

export interface NormalizedServerConfig {
  host: string;
  port: number;
  db_path: string;
  snapshot_dir: string;
}

export interface NormalizedBudgetConfig {
  name: string;
  max_credits: number;
  window: string;
  window_ms: number;
  target_utilization: number;
}

export interface NormalizedFieldConfig {
  path: string;
  type: FieldType;
  optional: boolean;
  nullable: boolean;
}

export interface NormalizedFeedConfig {
  id: string;
  upstream: string;
  redacted_upstream: string;
  budget: string;
  cost: number;
  timeout_ms: number;
  max_body_bytes: number;
  idle_pause_after: string;
  idle_pause_after_ms: number;
  quarantine_backoff: string;
  quarantine_backoff_ms: number;
  pacing_override: string | null;
  pacing_override_ms: number | null;
  headers: Record<string, string>;
  retention: {
    allow_snapshot: boolean;
  };
  yoink: {
    root: string;
    root_type: RootType;
    item_path: string | null;
    fields: Record<string, NormalizedFieldConfig>;
  };
  contract: {
    min_items: number | null;
  };
}

export interface NormalizedConfig {
  server: NormalizedServerConfig;
  budgets: Record<string, NormalizedBudgetConfig>;
  feeds: Record<string, NormalizedFeedConfig>;
}

export class ConfigValidationError extends Error {
  readonly issues: readonly string[];

  constructor(issues: readonly string[], sourceName?: string) {
    const header = sourceName
      ? `Invalid YOINK configuration (${sourceName}):`
      : "Invalid YOINK configuration:";
    const body = issues.map((issue) => `  - ${issue}`).join("\n");
    super(`${header}\n${body}`);
    this.name = "ConfigValidationError";
    this.issues = [...issues];
  }
}

const DEFAULT_SERVER: NormalizedServerConfig = {
  host: "127.0.0.1",
  port: 8787,
  db_path: "./data/yoink.db",
  snapshot_dir: "./data/snapshots",
};

const DEFAULT_TIMEOUT_MS = 8_000;
const DEFAULT_MAX_BODY_BYTES = 10_485_760;
const DEFAULT_QUARANTINE_BACKOFF = "60s";
const DEFAULT_TARGET_UTILIZATION = 0.9;

const safePositiveIntSchema = z
  .number()
  .refine((v) => Number.isSafeInteger(v) && v >= 1, {
    message: "Must be a positive safe integer",
  });

const safeNonNegativeIntSchema = z
  .number()
  .refine((v) => Number.isSafeInteger(v) && v >= 0, {
    message: "Must be a non-negative safe integer",
  });

const nonEmptyStringSchema = z
  .string()
  .refine((v) => v.trim().length > 0, { message: "Must be a non-empty string" });

const dotPathSchema = z
  .string()
  .refine(
    (v) =>
      v.length > 0 &&
      v.trim() === v &&
      v.split(".").every((segment) => segment.length > 0),
    { message: "Must be a valid dot-path with non-empty segments" },
  );

const durationStringSchema = z.string().superRefine((value, ctx) => {
  try {
    parseDurationMs(value);
  } catch (err) {
    ctx.addIssue({
      code: "custom",
      message: err instanceof Error ? err.message : `Invalid duration "${value}"`,
    });
  }
});

const serverSchema = z
  .object({
    host: nonEmptyStringSchema.optional(),
    port: z
      .number()
      .refine((v) => Number.isSafeInteger(v) && v >= 0 && v <= 65_535, {
        message: "Port must be an integer between 0 and 65535",
      })
      .optional(),
    db_path: nonEmptyStringSchema.optional(),
    snapshot_dir: nonEmptyStringSchema.optional(),
  })
  .strict();

const budgetSchema = z
  .object({
    max_credits: safePositiveIntSchema,
    window: durationStringSchema,
    target_utilization: z
      .number()
      .refine((v) => Number.isFinite(v) && v > 0 && v <= 1.0, {
        message: "target_utilization must be a finite number in (0, 1.0]",
      })
      .optional(),
  })
  .strict();

const fieldTypeSchema = z.enum(["string", "number", "boolean", "json"]);
const rootTypeSchema = z.enum(["array", "object"]);

const fieldSchema = z
  .object({
    path: dotPathSchema,
    type: fieldTypeSchema,
    optional: z.boolean().optional(),
    nullable: z.boolean().optional(),
  })
  .strict();

const retentionSchema = z
  .object({
    allow_snapshot: z.boolean().optional(),
  })
  .strict();

const yoinkSchema = z
  .object({
    root: dotPathSchema,
    root_type: rootTypeSchema,
    item_path: dotPathSchema.optional(),
    fields: z
      .record(nonEmptyStringSchema, fieldSchema)
      .refine((fields) => Object.keys(fields).length > 0, {
        message: "yoink.fields must define at least one field",
      }),
  })
  .strict();

const contractSchema = z
  .object({
    min_items: safeNonNegativeIntSchema.optional(),
  })
  .strict();

const feedSchema = z
  .object({
    upstream: nonEmptyStringSchema,
    budget: nonEmptyStringSchema,
    cost: safePositiveIntSchema,
    timeout_ms: z
      .number()
      .refine((v) => Number.isSafeInteger(v) && v >= 100, {
        message: "timeout_ms must be a safe integer >= 100",
      })
      .optional(),
    max_body_bytes: z
      .number()
      .refine((v) => Number.isSafeInteger(v) && v >= 1024, {
        message: "max_body_bytes must be a safe integer >= 1024",
      })
      .optional(),
    idle_pause_after: durationStringSchema,
    quarantine_backoff: durationStringSchema.optional(),
    pacing_override: durationStringSchema.nullable().optional(),
    headers: z.record(nonEmptyStringSchema, z.string()).optional(),
    retention: retentionSchema.optional(),
    yoink: yoinkSchema,
    contract: contractSchema.optional(),
  })
  .strict();

const rawConfigSchema = z
  .object({
    server: serverSchema.optional(),
    budgets: z
      .record(nonEmptyStringSchema, budgetSchema)
      .refine((budgets) => Object.keys(budgets).length > 0, {
        message: "budgets must contain at least one budget",
      }),
    feeds: z
      .record(nonEmptyStringSchema, feedSchema)
      .refine((feeds) => Object.keys(feeds).length > 0, {
        message: "feeds must contain at least one feed",
      }),
  })
  .strict();

function formatZodPath(path: PropertyKey[]): string {
  if (path.length === 0) {
    return "<root>";
  }
  return path.map((segment) => String(segment)).join(".");
}

function validateHttpUrl(rawUrl: string): boolean {
  if (rawUrl.trim() !== rawUrl || /\s/.test(rawUrl)) {
    return false;
  }
  try {
    const parsed = new URL(rawUrl);
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      parsed.hostname.length > 0
    );
  } catch {
    return false;
  }
}

export interface ParseConfigOptions {
  env?: NodeJS.ProcessEnv;
  sourceName?: string;
}

export function parseConfig(
  raw: unknown,
  options: ParseConfigOptions = {},
): NormalizedConfig {
  const env = options.env ?? process.env;
  const parsedResult = rawConfigSchema.safeParse(raw);

  if (!parsedResult.success) {
    const issues = parsedResult.error.issues.map(
      (issue) => `${formatZodPath(issue.path)}: ${issue.message}`,
    );
    throw new ConfigValidationError(issues, options.sourceName);
  }

  const data = parsedResult.data;
  const issues: string[] = [];

  const normalizedServer: NormalizedServerConfig = {
    host: data.server?.host ?? DEFAULT_SERVER.host,
    port: data.server?.port ?? DEFAULT_SERVER.port,
    db_path: data.server?.db_path ?? DEFAULT_SERVER.db_path,
    snapshot_dir: data.server?.snapshot_dir ?? DEFAULT_SERVER.snapshot_dir,
  };

  const normalizedBudgets: Record<string, NormalizedBudgetConfig> = {};
  for (const [budgetName, budget] of Object.entries(data.budgets)) {
    normalizedBudgets[budgetName] = {
      name: budgetName,
      max_credits: budget.max_credits,
      window: budget.window,
      window_ms: parseDurationMs(budget.window),
      target_utilization: budget.target_utilization ?? DEFAULT_TARGET_UTILIZATION,
    };
  }

  const normalizedFeeds: Record<string, NormalizedFeedConfig> = {};
  for (const [feedId, feed] of Object.entries(data.feeds)) {
    const budget = normalizedBudgets[feed.budget];
    if (!budget) {
      issues.push(
        `feeds.${feedId}.budget: References unknown budget "${feed.budget}"`,
      );
    } else if (feed.cost > budget.max_credits) {
      issues.push(
        `feeds.${feedId}.cost: Feed cost (${feed.cost}) exceeds budget "${feed.budget}" max_credits (${budget.max_credits})`,
      );
    }

    if (feed.yoink.root_type === "object" && feed.contract?.min_items !== undefined) {
      issues.push(
        `feeds.${feedId}.contract.min_items: Explicit min_items is not allowed when yoink.root_type is "object"`,
      );
    }

    let resolvedUpstream = "";
    let redactedUpstream = "";
    try {
      resolvedUpstream = interpolateEnvVars(
        feed.upstream,
        { feedId, field: "upstream" },
        env,
      );
      if (!validateHttpUrl(resolvedUpstream)) {
        issues.push(
          `feeds.${feedId}.upstream: Must be a valid http: or https: URL (no Markdown links or whitespace)`,
        );
      } else {
        redactedUpstream = redactUrl(resolvedUpstream);
      }
    } catch (err) {
      if (err instanceof MissingEnvVarError) {
        issues.push(`feeds.${feedId}.upstream: ${err.message}`);
      } else {
        issues.push(
          `feeds.${feedId}.upstream: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    const resolvedHeaders: Record<string, string> = {};
    for (const [headerName, headerValue] of Object.entries(feed.headers ?? {})) {
      try {
        resolvedHeaders[headerName] = interpolateEnvVars(
          headerValue,
          { feedId, field: `headers.${headerName}` },
          env,
        );
      } catch (err) {
        if (err instanceof MissingEnvVarError) {
          issues.push(`feeds.${feedId}.headers.${headerName}: ${err.message}`);
        } else {
          issues.push(
            `feeds.${feedId}.headers.${headerName}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }

    const normalizedFields: Record<string, NormalizedFieldConfig> = {};
    for (const [fieldKey, fieldCfg] of Object.entries(feed.yoink.fields)) {
      normalizedFields[fieldKey] = {
        path: fieldCfg.path,
        type: fieldCfg.type,
        optional: fieldCfg.optional ?? false,
        nullable: fieldCfg.nullable ?? false,
      };
    }

    const quarantineBackoff = feed.quarantine_backoff ?? DEFAULT_QUARANTINE_BACKOFF;
    const pacingOverride = feed.pacing_override ?? null;

    normalizedFeeds[feedId] = {
      id: feedId,
      upstream: resolvedUpstream,
      redacted_upstream: redactedUpstream,
      budget: feed.budget,
      cost: feed.cost,
      timeout_ms: feed.timeout_ms ?? DEFAULT_TIMEOUT_MS,
      max_body_bytes: feed.max_body_bytes ?? DEFAULT_MAX_BODY_BYTES,
      idle_pause_after: feed.idle_pause_after,
      idle_pause_after_ms: parseDurationMs(feed.idle_pause_after),
      quarantine_backoff: quarantineBackoff,
      quarantine_backoff_ms: parseDurationMs(quarantineBackoff),
      pacing_override: pacingOverride,
      pacing_override_ms: pacingOverride === null ? null : parseDurationMs(pacingOverride),
      headers: resolvedHeaders,
      retention: {
        allow_snapshot: feed.retention?.allow_snapshot ?? false,
      },
      yoink: {
        root: feed.yoink.root,
        root_type: feed.yoink.root_type,
        item_path: feed.yoink.item_path ?? null,
        fields: normalizedFields,
      },
      contract: {
        min_items:
          feed.yoink.root_type === "array" ? (feed.contract?.min_items ?? 0) : null,
      },
    };
  }

  if (issues.length > 0) {
    throw new ConfigValidationError(issues, options.sourceName);
  }

  return {
    server: normalizedServer,
    budgets: normalizedBudgets,
    feeds: normalizedFeeds,
  };
}
