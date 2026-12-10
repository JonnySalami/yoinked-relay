import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parseDurationMs } from "../src/config/duration.js";
import {
  interpolateEnvVars,
  MissingEnvVarError,
  redactUrl,
} from "../src/config/env.js";
import {
  formatConfigError,
  loadConfigFile,
  loadConfigFromYaml,
} from "../src/config/loader.js";
import { ConfigValidationError, parseConfig } from "../src/config/schema.js";

function makeBaseRawConfig() {
  return {
    budgets: {
      primary: {
        max_credits: 500,
        window: "24h",
      },
    },
    feeds: {
      alerts: {
        upstream: "https://api.example.com/v1/alerts?region=us",
        budget: "primary",
        cost: 1,
        idle_pause_after: "5m",
        yoink: {
          root: "features",
          root_type: "array",
          fields: {
            id: { path: "properties.id", type: "string" },
            score: { path: "properties.score", type: "number" },
            active: { path: "properties.active", type: "boolean" },
            geometry: { path: "geometry", type: "json", nullable: true },
          },
        },
      },
    },
  };
}

describe("parseDurationMs", () => {
  it("parses valid second, minute, hour, and day durations", () => {
    expect(parseDurationMs("1s")).toBe(1_000);
    expect(parseDurationMs("60s")).toBe(60_000);
    expect(parseDurationMs("5m")).toBe(300_000);
    expect(parseDurationMs("24h")).toBe(86_400_000);
    expect(parseDurationMs("7d")).toBe(604_800_000);
  });

  it("rejects zero, negative, fractional, whitespace, unknown units, and unsafe ms overflows", () => {
    const invalid = [
      "",
      "0s",
      "0m",
      "-5m",
      "1.5h",
      "500ms",
      "5m ",
      " 5m",
      "10w",
      "abc",
      "999999999999999999d",
    ];
    for (const value of invalid) {
      expect(() => parseDurationMs(value), `expected "${value}" to throw`).toThrow();
    }
  });
});

describe("env interpolation and URL redaction", () => {
  it("interpolates ${ENV_VAR} placeholders using provided env map", () => {
    const result = interpolateEnvVars(
      "https://api.example.com/feed?api_key=${API_KEY}&org=${ORG_ID}",
      { feedId: "alerts", field: "upstream" },
      { API_KEY: "super-secret-123", ORG_ID: "acme" },
    );
    expect(result).toBe("https://api.example.com/feed?api_key=super-secret-123&org=acme");
  });

  it("fails fast on missing or empty environment variables without leaking secrets", () => {
    expect(() =>
      interpolateEnvVars(
        "Bearer ${MISSING_TOKEN}",
        { feedId: "alerts", field: "headers.Authorization" },
        {},
      ),
    ).toThrow(MissingEnvVarError);

    expect(() =>
      interpolateEnvVars(
        "Bearer ${EMPTY_TOKEN}",
        { feedId: "alerts", field: "headers.Authorization" },
        { EMPTY_TOKEN: "" },
      ),
    ).toThrow(/MISSING_TOKEN|EMPTY_TOKEN/);
  });

  it("redacts all query parameter values while preserving keys and non-query URL parts", () => {
    expect(
      redactUrl("https://api.example.com/v1/feed?area=CA&api_key=secret123#top"),
    ).toBe("https://api.example.com/v1/feed?area=[REDACTED]&api_key=[REDACTED]#top");

    expect(redactUrl("https://api.example.com/v1/feed")).toBe(
      "https://api.example.com/v1/feed",
    );

    expect(redactUrl("https://api.example.com/v1/feed?tag=a&tag=b")).toBe(
      "https://api.example.com/v1/feed?tag=[REDACTED]&tag=[REDACTED]",
    );
  });
});

describe("config schema and boot invariants", () => {
  it("normalizes defaults and millisecond durations for a valid array-root config", () => {
    const config = parseConfig(makeBaseRawConfig());

    expect(config.server).toEqual({
      host: "127.0.0.1",
      port: 8787,
      db_path: "./data/yoink.db",
      snapshot_dir: "./data/snapshots",
    });

    const budget = config.budgets.primary;
    expect(budget).toEqual({
      name: "primary",
      max_credits: 500,
      window: "24h",
      window_ms: 86_400_000,
      target_utilization: 0.9,
    });

    const feed = config.feeds.alerts;
    expect(feed).toBeDefined();
    expect(feed?.timeout_ms).toBe(8_000);
    expect(feed?.max_body_bytes).toBe(10_485_760);
    expect(feed?.idle_pause_after_ms).toBe(300_000);
    expect(feed?.quarantine_backoff_ms).toBe(60_000);
    expect(feed?.pacing_override).toBeNull();
    expect(feed?.pacing_override_ms).toBeNull();
    expect(feed?.retention.allow_snapshot).toBe(false);
    expect(feed?.redacted_upstream).toBe(
      "https://api.example.com/v1/alerts?region=[REDACTED]",
    );
    expect(feed?.yoink.root_type).toBe("array");
    expect(feed?.yoink.item_path).toBeNull();
    expect(feed?.yoink.fields.id).toEqual({
      path: "properties.id",
      type: "string",
      optional: false,
      nullable: false,
    });
    expect(feed?.yoink.fields.geometry).toEqual({
      path: "geometry",
      type: "json",
      optional: false,
      nullable: true,
    });
    expect(feed?.contract.min_items).toBe(0);
  });

  it("supports object-root configs without contract.min_items", () => {
    const raw = makeBaseRawConfig();
    raw.feeds.alerts.yoink.root_type = "object";
    const config = parseConfig(raw);

    expect(config.feeds.alerts?.yoink.root_type).toBe("object");
    expect(config.feeds.alerts?.contract.min_items).toBeNull();
  });

  it("interpolates ${ENV_VAR} in upstream and headers and validates post-interpolation URLs", () => {
    const raw = {
      budgets: {
        primary: { max_credits: 100, window: "1h", target_utilization: 1.0 },
      },
      feeds: {
        secure: {
          upstream: "${BASE_URL}/v1/data?api_key=${SECRET_KEY}",
          budget: "primary",
          cost: 2,
          idle_pause_after: "2m",
          headers: {
            Authorization: "Bearer ${API_TOKEN}",
          },
          yoink: {
            root: "data",
            root_type: "array",
            fields: {
              id: { path: "id", type: "string" },
            },
          },
        },
      },
    };

    const config = parseConfig(raw, {
      env: {
        BASE_URL: "https://secure.example.com",
        SECRET_KEY: "top-secret-key",
        API_TOKEN: "tok-999",
      },
    });

    expect(config.feeds.secure?.upstream).toBe(
      "https://secure.example.com/v1/data?api_key=top-secret-key",
    );
    expect(config.feeds.secure?.redacted_upstream).toBe(
      "https://secure.example.com/v1/data?api_key=[REDACTED]",
    );
    expect(config.feeds.secure?.headers.Authorization).toBe("Bearer tok-999");

    // Missing env var fails fast without leaking other secret values
    try {
      parseConfig(raw, {
        env: {
          BASE_URL: "https://secure.example.com",
          SECRET_KEY: "top-secret-key",
        },
      });
      expect.unreachable("Expected missing API_TOKEN to throw");
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigValidationError);
      const formatted = formatConfigError(err);
      expect(formatted).toContain("API_TOKEN");
      expect(formatted).toContain("secure");
      expect(formatted).not.toContain("top-secret-key");
    }
  });

  it("loads the exact examples/noaa-weather.yoink.yaml file via loadConfigFile", () => {
    const noaaPath = resolve(process.cwd(), "examples/noaa-weather.yoink.yaml");
    const config = loadConfigFile(noaaPath);

    expect(config.server.port).toBe(8787);
    expect(config.budgets.noaa_public?.max_credits).toBe(500);
    expect(config.budgets.noaa_public?.window_ms).toBe(86_400_000);
    expect(config.budgets.noaa_public?.target_utilization).toBe(0.9);

    const feed = config.feeds.weather_alerts;
    expect(feed).toBeDefined();
    expect(feed?.upstream).toBe("https://api.weather.gov/alerts/active?area=CA");
    expect(feed?.redacted_upstream).toBe(
      "https://api.weather.gov/alerts/active?area=[REDACTED]",
    );
    expect(feed?.cost).toBe(1);
    expect(feed?.timeout_ms).toBe(8_000);
    expect(feed?.max_body_bytes).toBe(10_485_760);
    expect(feed?.idle_pause_after_ms).toBe(300_000);
    expect(feed?.quarantine_backoff_ms).toBe(60_000);
    expect(feed?.pacing_override_ms).toBeNull();
    expect(feed?.retention.allow_snapshot).toBe(true);
    expect(feed?.yoink.root).toBe("features");
    expect(feed?.yoink.root_type).toBe("array");
    expect(feed?.yoink.fields.headline).toEqual({
      path: "properties.headline",
      type: "string",
      optional: true,
      nullable: true,
    });
    expect(feed?.yoink.fields.geometry).toEqual({
      path: "geometry",
      type: "json",
      optional: false,
      nullable: true,
    });
    expect(feed?.contract.min_items).toBe(0);
  });

  it("rejects unknown budget references, invalid costs, and unsafe integers", () => {
    const unknownBudget = makeBaseRawConfig();
    unknownBudget.feeds.alerts.budget = "missing_budget";
    expect(() => parseConfig(unknownBudget)).toThrow(/unknown budget/i);

    const costTooHigh = makeBaseRawConfig();
    costTooHigh.feeds.alerts.cost = 501;
    expect(() => parseConfig(costTooHigh)).toThrow(/exceeds budget/i);

    const costZero = makeBaseRawConfig();
    costZero.feeds.alerts.cost = 0;
    expect(() => parseConfig(costZero)).toThrow(ConfigValidationError);

    const unsafeMaxCredits = makeBaseRawConfig();
    unsafeMaxCredits.budgets.primary.max_credits = Number.MAX_SAFE_INTEGER + 1;
    expect(() => parseConfig(unsafeMaxCredits)).toThrow(ConfigValidationError);
  });

  it("rejects invalid target_utilization values", () => {
    for (const invalidUtil of [0, -0.5, 1.2, Number.NaN, Number.POSITIVE_INFINITY]) {
      const raw = makeBaseRawConfig();
      (raw.budgets.primary as Record<string, unknown>).target_utilization = invalidUtil;
      expect(() => parseConfig(raw)).toThrow(ConfigValidationError);
    }
  });

  it("rejects unsupported field types and empty field maps", () => {
    for (const badType of ["date", "nullable_string", "object", "array"]) {
      const raw = makeBaseRawConfig();
      (raw.feeds.alerts.yoink.fields.id as Record<string, unknown>).type = badType;
      expect(() => parseConfig(raw)).toThrow(ConfigValidationError);
    }

    const emptyFields = makeBaseRawConfig();
    emptyFields.feeds.alerts.yoink.fields = {} as typeof emptyFields.feeds.alerts.yoink.fields;
    expect(() => parseConfig(emptyFields)).toThrow(ConfigValidationError);
  });

  it("rejects invalid durations and out-of-range numeric bounds", () => {
    const badWindow = makeBaseRawConfig();
    badWindow.budgets.primary.window = "0h";
    expect(() => parseConfig(badWindow)).toThrow(ConfigValidationError);

    const badIdle = makeBaseRawConfig();
    badIdle.feeds.alerts.idle_pause_after = "-5m";
    expect(() => parseConfig(badIdle)).toThrow(ConfigValidationError);

    const smallBody = makeBaseRawConfig();
    (smallBody.feeds.alerts as Record<string, unknown>).max_body_bytes = 512;
    expect(() => parseConfig(smallBody)).toThrow(ConfigValidationError);

    const smallTimeout = makeBaseRawConfig();
    (smallTimeout.feeds.alerts as Record<string, unknown>).timeout_ms = 50;
    expect(() => parseConfig(smallTimeout)).toThrow(ConfigValidationError);
  });

  it("rejects Markdown-formatted upstream URLs and non-HTTP(S) schemes", () => {
    const markdownUrl = makeBaseRawConfig();
    markdownUrl.feeds.alerts.upstream =
      "[https://api.weather.gov/alerts/active?area=CA](https://api.weather.gov/alerts/active?area=CA)";
    expect(() => parseConfig(markdownUrl)).toThrow(/valid http: or https: URL/i);

    const ftpUrl = makeBaseRawConfig();
    ftpUrl.feeds.alerts.upstream = "ftp://example.com/feed.json";
    expect(() => parseConfig(ftpUrl)).toThrow(/valid http: or https: URL/i);
  });

  it("rejects missing or unknown root_type and explicit min_items on object roots", () => {
    const missingRootType = makeBaseRawConfig();
    delete (missingRootType.feeds.alerts.yoink as Record<string, unknown>).root_type;
    expect(() => parseConfig(missingRootType)).toThrow(ConfigValidationError);

    const unknownRootType = makeBaseRawConfig();
    (unknownRootType.feeds.alerts.yoink as Record<string, unknown>).root_type = "scalar";
    expect(() => parseConfig(unknownRootType)).toThrow(ConfigValidationError);

    const objectWithMinItems = makeBaseRawConfig();
    objectWithMinItems.feeds.alerts.yoink.root_type = "object";
    (objectWithMinItems.feeds.alerts as Record<string, unknown>).contract = {
      min_items: 0,
    };
    expect(() => parseConfig(objectWithMinItems)).toThrow(
      /min_items is not allowed when yoink\.root_type is "object"/i,
    );
  });

  it("rejects empty budgets, empty feeds, and invalid YAML syntax", () => {
    const noBudgets = makeBaseRawConfig();
    noBudgets.budgets = {} as typeof noBudgets.budgets;
    expect(() => parseConfig(noBudgets)).toThrow(ConfigValidationError);

    const noFeeds = makeBaseRawConfig();
    noFeeds.feeds = {} as typeof noFeeds.feeds;
    expect(() => parseConfig(noFeeds)).toThrow(ConfigValidationError);

    expect(() => loadConfigFromYaml("budgets:\n  broken: [1, 2")).toThrow(
      ConfigValidationError,
    );
  });
});
