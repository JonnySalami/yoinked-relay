import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { SqliteDatabase } from "../ledger/db.js";
import { getDemoMockArrivals, incrementDemoMockArrivals } from "./demo-db.js";

export interface MockUpstreamHandle {
  server: Server;
  port: number;
  url: string;
  getArrivals: () => number;
  close: () => Promise<void>;
}

function buildDemoV1Payload() {
  return {
    type: "FeatureCollection",
    title: "YOINK Demo Upstream — v1",
    features: [
      {
        type: "Feature",
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [-122.45, 37.75],
              [-122.38, 37.75],
              [-122.38, 37.81],
              [-122.45, 37.81],
              [-122.45, 37.75],
            ],
          ],
        },
        properties: {
          id: "demo-v1-flood-watch",
          event: "Flood Watch",
          severity: "Severe",
          headline: "Flood Watch in effect for Coastal Basin until evening",
          expires: "2026-12-11T04:00:00Z",
          unusedRawBloat: "Dropped by YOINK edge shaper",
        },
      },
      {
        type: "Feature",
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [-121.95, 37.30],
              [-121.85, 37.30],
              [-121.85, 37.38],
              [-121.95, 37.38],
              [-121.95, 37.30],
            ],
          ],
        },
        properties: {
          id: "demo-v1-wind-advisory",
          event: "Wind Advisory",
          severity: "Moderate",
          headline: "Wind Advisory issued for Bay Hills — gusts up to 45 mph",
          expires: "2026-12-11T02:00:00Z",
          unusedRawBloat: "Dropped by YOINK edge shaper",
        },
      },
    ],
  };
}

function buildDemoV2MalformedPayload() {
  return {
    type: "FeatureCollection",
    title: "YOINK Demo Upstream — Malformed Drift (Arrival #2)",
    features: [
      {
        type: "Feature",
        geometry: null,
        properties: {
          id: "demo-v2-malformed",
          event: "Schema Drift Event",
          // Intentional type mismatch (number instead of string) -> whole-feed quarantine
          severity: 42,
          headline: "Upstream accidentally emitted numeric severity",
          expires: "2026-12-11T06:00:00Z",
        },
      },
    ],
  };
}

function buildDemoV2RecoveredPayload() {
  return {
    type: "FeatureCollection",
    title: "YOINK Demo Upstream — v2 Recovered (Arrival #3+)",
    features: [
      {
        type: "Feature",
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [-122.25, 37.80],
              [-122.15, 37.80],
              [-122.15, 37.88],
              [-122.25, 37.88],
              [-122.25, 37.80],
            ],
          ],
        },
        properties: {
          id: "demo-v2-severe-thunderstorm",
          event: "Severe Thunderstorm Warning",
          severity: "Extreme",
          headline:
            "Severe Thunderstorm Warning issued for East Bay Corridor (v2 recovered)",
          expires: "2026-12-11T08:00:00Z",
        },
      },
    ],
  };
}

async function closeHttpServer(server: Server): Promise<void> {
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
}

/**
 * Bundled 3-credit demo mock upstream (§8.2).
 * Increments persisted `demo_meta.mock_arrivals` ONCE at HTTP handler entry
 * before generating the response (completely independent of budget_reservations).
 */
export async function startScriptedDemoMock(
  db: SqliteDatabase,
): Promise<MockUpstreamHandle> {
  const server = createServer((req, res) => {
    if (req.method !== "GET" || req.url !== "/alerts") {
      res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "Not found" }));
      return;
    }

    const arrival = incrementDemoMockArrivals(db);
    let payload: unknown;
    if (arrival === 1) {
      payload = buildDemoV1Payload();
    } else if (arrival === 2) {
      payload = buildDemoV2MalformedPayload();
    } else {
      payload = buildDemoV2RecoveredPayload();
    }

    res.writeHead(200, {
      "Content-Type": "application/geo+json; charset=utf-8",
      "Cache-Control": "public, max-age=60",
    });
    res.end(JSON.stringify(payload));
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const port = (server.address() as AddressInfo).port;
  return {
    server,
    port,
    url: `http://127.0.0.1:${port}/alerts`,
    getArrivals: () => getDemoMockArrivals(db),
    close: () => closeHttpServer(server),
  };
}

/**
 * Separate always-healthy local mock upstream for the §8.4 independent idle-pause
 * acceptance test. Tracks its own in-memory handler-entry arrival counter.
 */
export async function startHealthyMockUpstream(): Promise<MockUpstreamHandle> {
  let arrivals = 0;

  const server = createServer((req, res) => {
    if (req.method !== "GET" || req.url !== "/healthy-alerts") {
      res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "Not found" }));
      return;
    }

    arrivals += 1;
    const payload = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          geometry: null,
          properties: {
            id: `healthy-arrival-${arrivals}`,
            event: "Coastal Advisory",
            severity: "Minor",
            headline: `Healthy observation #${arrivals}`,
            expires: "2026-12-11T12:00:00Z",
          },
        },
      ],
    };

    res.writeHead(200, {
      "Content-Type": "application/geo+json; charset=utf-8",
      "Cache-Control": "public, max-age=60",
    });
    res.end(JSON.stringify(payload));
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const port = (server.address() as AddressInfo).port;
  return {
    server,
    port,
    url: `http://127.0.0.1:${port}/healthy-alerts`,
    getArrivals: () => arrivals,
    close: () => closeHttpServer(server),
  };
}
