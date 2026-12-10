import { parseConfig, type NormalizedConfig } from "../config/schema.js";
import { DEMO_BUDGET_NAME, DEMO_FEED_ID } from "./demo-db.js";

export interface BuildDemoConfigOptions {
  upstreamUrl: string;
  port: number;
  dbPath: string;
  snapshotDir: string;
  host?: string;
}

export function buildDemoConfig(
  options: BuildDemoConfigOptions,
): NormalizedConfig {
  return parseConfig({
    server: {
      host: options.host ?? "127.0.0.1",
      port: options.port,
      db_path: options.dbPath,
      snapshot_dir: options.snapshotDir,
    },
    budgets: {
      [DEMO_BUDGET_NAME]: {
        max_credits: 3,
        window: "10m",
        target_utilization: 1.0,
      },
    },
    feeds: {
      [DEMO_FEED_ID]: {
        upstream: options.upstreamUrl,
        budget: DEMO_BUDGET_NAME,
        cost: 1,
        timeout_ms: 8000,
        max_body_bytes: 10_485_760,
        pacing_override: "10s",
        idle_pause_after: "15s",
        quarantine_backoff: "10m",
        headers: {
          "User-Agent": "yoink-demo/0.1",
          Accept: "application/geo+json",
        },
        retention: {
          allow_snapshot: true,
        },
        yoink: {
          root: "features",
          root_type: "array",
          fields: {
            id: { path: "properties.id", type: "string" },
            event: { path: "properties.event", type: "string" },
            severity: { path: "properties.severity", type: "string" },
            headline: {
              path: "properties.headline",
              type: "string",
              optional: true,
              nullable: true,
            },
            expires: {
              path: "properties.expires",
              type: "string",
              nullable: true,
            },
            geometry: {
              path: "geometry",
              type: "json",
              nullable: true,
            },
          },
        },
        contract: {
          min_items: 0,
        },
      },
    },
  });
}
