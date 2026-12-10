import { describe, expect, it } from "vitest";
import type { NormalizedFeedConfig } from "../src/config/schema.js";
import { readBoundedBody } from "../src/shaper/body.js";
import {
  readAndShapeResponse,
  shapeAndValidate,
  validateTopLevelShape,
} from "../src/shaper/contract.js";
import { resolvePath } from "../src/shaper/projector.js";

function makeGeoJsonFeed(
  overrides: Partial<Pick<NormalizedFeedConfig, "yoink" | "contract" | "max_body_bytes">> = {},
): Pick<NormalizedFeedConfig, "yoink" | "contract" | "max_body_bytes"> {
  return {
    max_body_bytes: overrides.max_body_bytes ?? 10_485_760,
    yoink: overrides.yoink ?? {
      root: "features",
      root_type: "array",
      item_path: null,
      fields: {
        id: { path: "properties.id", type: "string", optional: false, nullable: false },
        event: { path: "properties.event", type: "string", optional: false, nullable: false },
        severity: { path: "properties.severity", type: "string", optional: false, nullable: false },
        headline: { path: "properties.headline", type: "string", optional: true, nullable: true },
        expires: { path: "properties.expires", type: "string", optional: false, nullable: true },
        geometry: { path: "geometry", type: "json", optional: false, nullable: true },
      },
    },
    contract: overrides.contract ?? { min_items: 0 },
  };
}

describe("resolvePath", () => {
  it("resolves nested own properties and rejects prototype properties or missing segments", () => {
    const obj = { a: { b: { c: 42, empty: null } } };
    expect(resolvePath(obj, "a.b.c")).toEqual({ found: true, value: 42 });
    expect(resolvePath(obj, "a.b.empty")).toEqual({ found: true, value: null });
    expect(resolvePath(obj, "a.b.missing")).toEqual({ found: false, value: undefined });
    expect(resolvePath(obj, "a.b.c.deeper")).toEqual({ found: false, value: undefined });
    expect(resolvePath(obj, "toString")).toEqual({ found: false, value: undefined });
    expect(resolvePath(obj, "a.constructor")).toEqual({ found: false, value: undefined });
  });
});

describe("edge shaper and typed contract firewall", () => {
  it("projects GeoJSON properties.* and sibling geometry (type: json) while stripping unrequested bloat", () => {
    const feed = makeGeoJsonFeed();
    const rawGeoJson = {
      "@context": ["https://geojson.org/geojson-ld/geojson-context.jsonld"],
      type: "FeatureCollection",
      title: "Current watches, warnings, and advisories",
      hugeUnusedMetadata: { nested: [1, 2, 3, 4, 5] },
      features: [
        {
          id: "https://api.weather.gov/alerts/1",
          type: "Feature",
          geometry: {
            type: "Polygon",
            coordinates: [[[-122.4, 37.7], [-122.3, 37.7], [-122.3, 37.8], [-122.4, 37.7]]],
          },
          properties: {
            id: "urn:oid:2.49.0.1.840.0.1",
            event: "Flood Watch",
            severity: "Severe",
            headline: "Flood Watch issued for Coastal Basin",
            expires: "2026-12-11T00:00:00-08:00",
            description: "Very long prose payload that should be stripped",
            instruction: "More unrequested bloat",
          },
        },
        {
          type: "Feature",
          geometry: null,
          properties: {
            id: "urn:oid:2.49.0.1.840.0.2",
            event: "Wind Advisory",
            severity: "Moderate",
            expires: null,
          },
        },
      ],
    };

    const result = shapeAndValidate(rawGeoJson, feed);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.data).toEqual([
      {
        id: "urn:oid:2.49.0.1.840.0.1",
        event: "Flood Watch",
        severity: "Severe",
        headline: "Flood Watch issued for Coastal Basin",
        expires: "2026-12-11T00:00:00-08:00",
        geometry: {
          type: "Polygon",
          coordinates: [[[-122.4, 37.7], [-122.3, 37.7], [-122.3, 37.8], [-122.4, 37.7]]],
        },
      },
      {
        id: "urn:oid:2.49.0.1.840.0.2",
        event: "Wind Advisory",
        severity: "Moderate",
        expires: null,
        geometry: null,
      },
    ]);
    // Optional omitted field 'headline' must not be present as an own key on item 2
    expect("headline" in (result.data as Record<string, unknown>[])[1]!).toBe(false);
  });

  it("allows explicit empty array when min_items is 0, rejects when min_items > 0, and quarantines missing root key", () => {
    const feedMinZero = makeGeoJsonFeed({ contract: { min_items: 0 } });
    expect(shapeAndValidate({ features: [] }, feedMinZero)).toEqual({
      ok: true,
      data: [],
    });

    const feedMinOne = makeGeoJsonFeed({ contract: { min_items: 1 } });
    const tooFew = shapeAndValidate({ features: [] }, feedMinOne);
    expect(tooFew.ok).toBe(false);
    if (!tooFew.ok) {
      expect(tooFew.reason).toMatch(/min_items/i);
    }

    // Missing root key !== empty array
    const maintenance = shapeAndValidate({ error: "maintenance" }, feedMinZero);
    expect(maintenance.ok).toBe(false);
    if (!maintenance.ok) {
      expect(maintenance.reason).toContain("Missing root path 'features'");
    }

    const nullRoot = shapeAndValidate({ features: null }, feedMinZero);
    expect(nullRoot.ok).toBe(false);
  });

  it("enforces declared root_type strictly (array vs object vs scalar) while preserving prior valid data", () => {
    const arrayFeed = makeGeoJsonFeed({
      yoink: {
        root: "payload",
        root_type: "array",
        item_path: null,
        fields: {
          id: { path: "id", type: "string", optional: false, nullable: false },
        },
      },
      contract: { min_items: 0 },
    });

    const objectFeed: Pick<NormalizedFeedConfig, "yoink" | "contract"> = {
      yoink: {
        root: "payload",
        root_type: "object",
        item_path: "meta",
        fields: {
          status: { path: "status", type: "string", optional: false, nullable: false },
          count: { path: "count", type: "number", optional: false, nullable: false },
          ok: { path: "ok", type: "boolean", optional: false, nullable: false },
        },
      },
      contract: { min_items: null },
    };

    // Valid baseline cache for array feed
    let lastValidArray: unknown = null;
    const goodArray = shapeAndValidate({ payload: [{ id: "a1" }] }, arrayFeed);
    expect(goodArray.ok).toBe(true);
    if (goodArray.ok) {
      lastValidArray = goodArray.data;
      expect(validateTopLevelShape(lastValidArray, "array")).toBe(true);
      expect(validateTopLevelShape(lastValidArray, "object")).toBe(false);
    }

    // Object with valid item fields at an array root must quarantine
    const objAtArrayRoot = shapeAndValidate({ payload: { id: "a1" } }, arrayFeed);
    expect(objAtArrayRoot.ok).toBe(false);
    if (!objAtArrayRoot.ok) {
      expect(objAtArrayRoot.reason).toMatch(/expected array, got object/i);
    }
    expect(lastValidArray).toEqual([{ id: "a1" }]);

    // Scalar root at array root must quarantine
    const scalarAtArrayRoot = shapeAndValidate({ payload: "hello" }, arrayFeed);
    expect(scalarAtArrayRoot.ok).toBe(false);
    expect(lastValidArray).toEqual([{ id: "a1" }]);

    // Valid object root with item_path
    let lastValidObj: unknown = null;
    const goodObj = shapeAndValidate(
      { payload: { meta: { status: "up", count: 3, ok: true, extra: "drop" } } },
      objectFeed,
    );
    expect(goodObj).toEqual({
      ok: true,
      data: { status: "up", count: 3, ok: true },
    });
    if (goodObj.ok) {
      lastValidObj = goodObj.data;
      expect(validateTopLevelShape(lastValidObj, "object")).toBe(true);
      expect(validateTopLevelShape(lastValidObj, "array")).toBe(false);
    }

    // Reverse mismatch: array at object root must quarantine
    const arrayAtObjRoot = shapeAndValidate(
      { payload: [{ meta: { status: "up", count: 3, ok: true } }] },
      objectFeed,
    );
    expect(arrayAtObjRoot.ok).toBe(false);
    if (!arrayAtObjRoot.ok) {
      expect(arrayAtObjRoot.reason).toMatch(/expected object, got array/i);
    }

    // Scalar at object root must quarantine
    const scalarAtObjRoot = shapeAndValidate({ payload: 123 }, objectFeed);
    expect(scalarAtObjRoot.ok).toBe(false);
    expect(lastValidObj).toEqual({ status: "up", count: 3, ok: true });

    // Array at item_path must quarantine because isPlainObject rejects arrays
    const arrayAtItemPath = shapeAndValidate(
      { payload: { meta: [{ status: "up", count: 3, ok: true }] } },
      objectFeed,
    );
    expect(arrayAtItemPath.ok).toBe(false);
    if (!arrayAtItemPath.ok) {
      expect(arrayAtItemPath.reason).toMatch(/Item path 'meta'.*not a plain object/i);
    }
    expect(lastValidObj).toEqual({ status: "up", count: 3, ok: true });
  });

  it("quarantines the entire feed on type mismatch (severity: 42, NaN, Infinity, numeric string)", () => {
    const feed = makeGeoJsonFeed();

    // Item 0 valid, item 1 has numeric severity: 42 -> whole feed quarantined
    const badSeverity = shapeAndValidate(
      {
        features: [
          {
            properties: { id: "1", event: "Watch", severity: "Severe", expires: null },
            geometry: null,
          },
          {
            properties: { id: "2", event: "Watch", severity: 42, expires: null },
            geometry: null,
          },
        ],
      },
      feed,
    );
    expect(badSeverity.ok).toBe(false);
    if (!badSeverity.ok) {
      expect(badSeverity.reason).toMatch(/Item \[1\].*severity.*expected string, got number/i);
    }

    const numericFeed: Pick<NormalizedFeedConfig, "yoink" | "contract"> = {
      yoink: {
        root: "items",
        root_type: "array",
        item_path: null,
        fields: {
          val: { path: "val", type: "number", optional: false, nullable: false },
        },
      },
      contract: { min_items: 0 },
    };

    expect(shapeAndValidate({ items: [{ val: 42.5 }] }, numericFeed)).toEqual({
      ok: true,
      data: [{ val: 42.5 }],
    });
    expect(shapeAndValidate({ items: [{ val: Number.NaN }] }, numericFeed).ok).toBe(false);
    expect(
      shapeAndValidate({ items: [{ val: Number.POSITIVE_INFINITY }] }, numericFeed).ok,
    ).toBe(false);
    expect(shapeAndValidate({ items: [{ val: "42" }] }, numericFeed).ok).toBe(false);
  });

  it("enforces the complete optional x nullable matrix including type: json", () => {
    const feed: Pick<NormalizedFeedConfig, "yoink" | "contract"> = {
      yoink: {
        root: "item",
        root_type: "object",
        item_path: null,
        fields: {
          reqNonNull: { path: "reqNonNull", type: "string", optional: false, nullable: false },
          reqNullable: { path: "reqNullable", type: "string", optional: false, nullable: true },
          optNonNull: { path: "optNonNull", type: "json", optional: true, nullable: false },
          optNullable: { path: "optNullable", type: "json", optional: true, nullable: true },
        },
      },
      contract: { min_items: null },
    };

    // Valid minimal (optional keys omitted, reqNullable is null)
    expect(
      shapeAndValidate({ item: { reqNonNull: "x", reqNullable: null } }, feed),
    ).toEqual({
      ok: true,
      data: { reqNonNull: "x", reqNullable: null },
    });

    // Valid with optNullable = null and optNonNull = nested json
    expect(
      shapeAndValidate(
        {
          item: {
            reqNonNull: "x",
            reqNullable: "y",
            optNonNull: { nested: [1, true, null] },
            optNullable: null,
          },
        },
        feed,
      ),
    ).toEqual({
      ok: true,
      data: {
        reqNonNull: "x",
        reqNullable: "y",
        optNonNull: { nested: [1, true, null] },
        optNullable: null,
      },
    });

    // Missing reqNullable (optional: false) -> quarantine
    expect(shapeAndValidate({ item: { reqNonNull: "x" } }, feed).ok).toBe(false);

    // Null reqNonNull (nullable: false) -> quarantine
    expect(
      shapeAndValidate({ item: { reqNonNull: null, reqNullable: "y" } }, feed).ok,
    ).toBe(false);

    // Null optNonNull (optional: true, nullable: false) -> quarantine
    expect(
      shapeAndValidate(
        { item: { reqNonNull: "x", reqNullable: "y", optNonNull: null } },
        feed,
      ).ok,
    ).toBe(false);
  });
});

describe("readBoundedBody and readAndShapeResponse", () => {
  it("accepts valid JSON within max_body_bytes and rejects invalid JSON/HTML", async () => {
    const payload = JSON.stringify({ features: [] });
    const exactBytes = Buffer.byteLength(payload, "utf8");

    const okResponse = new Response(payload, {
      status: 200,
      headers: {
        "content-type": "application/json",
        "content-length": String(exactBytes),
      },
    });

    const okResult = await readBoundedBody(okResponse, exactBytes);
    expect(okResult).toEqual({
      ok: true,
      data: { features: [] },
      byteLength: exactBytes,
    });

    const htmlResponse = new Response("<html><body>502 Bad Gateway</body></html>", {
      status: 200,
      headers: { "content-type": "text/html" },
    });
    const htmlResult = await readBoundedBody(htmlResponse, 1024);
    expect(htmlResult).toEqual({
      ok: false,
      code: "invalid_json",
      reason: "Invalid JSON response body",
    });
  });

  it("rejects immediately when Content-Length exceeds max_body_bytes and cancels stream", async () => {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new TextEncoder().encode('{"features":[]}'));
      },
      cancel() {
        cancelled = true;
      },
    });

    const response = new Response(stream, {
      status: 200,
      headers: { "content-length": "5000" },
    });

    const result = await readBoundedBody(response, 1024);
    expect(result).toEqual({
      ok: false,
      code: "body_too_large",
      reason: "Response Content-Length exceeded max_body_bytes",
    });
    expect(cancelled).toBe(true);
  });

  it("rejects streaming body without Content-Length once chunks exceed max_body_bytes and cancels reader", async () => {
    let pulledChunks = 0;
    let cancelled = false;

    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulledChunks += 1;
        controller.enqueue(new Uint8Array(600).fill(97)); // 'a' * 600
      },
      cancel() {
        cancelled = true;
      },
    });

    const response = new Response(stream, { status: 200 });
    const result = await readBoundedBody(response, 1024);

    expect(result).toEqual({
      ok: false,
      code: "body_too_large",
      reason: "Response body exceeded max_body_bytes",
    });
    expect(pulledChunks).toBe(2); // 600 + 600 = 1200 > 1024 -> stopped immediately
    expect(cancelled).toBe(true);
  });

  it("readAndShapeResponse combines bounded reading and contract validation", async () => {
    const feed = makeGeoJsonFeed({ max_body_bytes: 2048 });
    const response = new Response(
      JSON.stringify({
        features: [
          {
            properties: {
              id: "1",
              event: "Storm",
              severity: "Extreme",
              expires: null,
            },
            geometry: null,
          },
        ],
      }),
      { status: 200 },
    );

    const shaped = await readAndShapeResponse(response, feed);
    expect(shaped).toEqual({
      ok: true,
      data: [
        {
          id: "1",
          event: "Storm",
          severity: "Extreme",
          expires: null,
          geometry: null,
        },
      ],
    });
  });

  it("decodes multi-byte UTF-8 split across chunks, handles null body, and ignores non-numeric Content-Length", async () => {
    // 4-byte UTF-8 emoji "🌊" = [0xF0, 0x9F, 0x8C, 0x8A] split across two chunks
    const rawBytes = new TextEncoder().encode('{"msg":"wave 🌊 ok"}');
    const emojiStart = rawBytes.indexOf(0xf0);
    expect(emojiStart).toBeGreaterThan(0);

    const chunk1 = rawBytes.slice(0, emojiStart + 2);
    const chunk2 = rawBytes.slice(emojiStart + 2);

    const splitStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(chunk1);
        controller.enqueue(chunk2);
        controller.close();
      },
    });

    const splitResponse = new Response(splitStream, {
      status: 200,
      headers: { "content-length": "not-a-number" },
    });

    const decoded = await readBoundedBody(splitResponse, 1024);
    expect(decoded).toEqual({
      ok: true,
      data: { msg: "wave 🌊 ok" },
      byteLength: rawBytes.byteLength,
    });

    // Non-numeric Content-Length still enforces streaming max_body_bytes
    const oversizedWithBadCl = new Response("a".repeat(200), {
      status: 200,
      headers: { "content-length": "invalid" },
    });
    const oversizedResult = await readBoundedBody(oversizedWithBadCl, 100);
    expect(oversizedResult).toEqual({
      ok: false,
      code: "body_too_large",
      reason: "Response body exceeded max_body_bytes",
    });

    // Null response.body returns clean invalid_json result without throwing
    const emptyBodyResponse = new Response(null, { status: 200 });
    expect(emptyBodyResponse.body).toBeNull();
    const nullResult = await readBoundedBody(emptyBodyResponse, 1024);
    expect(nullResult).toEqual({
      ok: false,
      code: "invalid_json",
      reason: "Invalid JSON response body",
    });
  });
});
