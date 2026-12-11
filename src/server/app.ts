import { Hono } from "hono";
import type { RelayEngine, RelayStatus } from "../engine/relay.js";

export interface CreateAppOptions {
  /**
   * Optional hook for --demo mode (Phase 6) to attach `demo: { mock_arrivals }`
   * to `/_yoink/status` without touching feed demand.
   */
  demoStatusProvider?: () => { mock_arrivals: number };
}

const JSON_CONTENT_TYPE = "application/json; charset=utf-8";

export function createApp(
  engine: RelayEngine,
  options: CreateAppOptions = {},
): Hono {
  const app = new Hono();

  app.get("/health", (c) => {
    const status = engine.getStatus();
    return c.body(
      JSON.stringify({
        status: status.ledger_ok ? "ok" : "ledger_error",
        mode: status.mode,
        uptime_sec: status.uptime_sec,
        ...(status.ledger_ok
          ? {}
          : { ledger_ok: false, last_ledger_error: status.last_ledger_error }),
      }),
      status.ledger_ok ? 200 : 503,
      {
        "Content-Type": JSON_CONTENT_TYPE,
        "Cache-Control": "no-store",
      },
    );
  });

  app.get("/_yoink/status", (c) => {
    const status: RelayStatus = engine.getStatus();
    if (options.demoStatusProvider) {
      status.demo = options.demoStatusProvider();
    }

    return c.body(JSON.stringify(status), 200, {
      "Content-Type": JSON_CONTENT_TYPE,
      "Cache-Control": "no-store",
    });
  });

  app.get("/feeds/:feedId", async (c) => {
    const feedId = c.req.param("feedId");
    const result = await engine.readFeed(feedId);

    if (result.kind === "not_found") {
      return c.body(
        JSON.stringify({
          error: "Unknown feed",
          feed: feedId,
        }),
        404,
        {
          "Content-Type": JSON_CONTENT_TYPE,
          "Cache-Control": "no-store",
        },
      );
    }

    if (result.kind === "unavailable") {
      const headers: Record<string, string> = {
        "Content-Type": JSON_CONTENT_TYPE,
        "Cache-Control": "no-store",
      };
      if (result.retryAfterSec !== undefined) {
        headers["Retry-After"] = String(
          Math.max(1, Math.ceil(result.retryAfterSec)),
        );
      }

      return c.body(
        JSON.stringify({
          error: result.error,
          reason: result.reason,
          feed: result.feedId,
        }),
        503,
        headers,
      );
    }

    return c.body(JSON.stringify(result.payload), 200, {
      "Content-Type": JSON_CONTENT_TYPE,
      "X-Yoink-State": result.state,
      "X-Yoink-Age-Sec": String(result.ageSec),
      "X-Yoink-Budget-Remaining": String(result.budgetRemaining),
      "Cache-Control": "no-store",
    });
  });

  return app;
}
