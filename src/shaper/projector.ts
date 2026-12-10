import type {
  FieldType,
  NormalizedFeedConfig,
  NormalizedFieldConfig,
} from "../config/schema.js";

export interface ResolvedPath {
  found: boolean;
  value: unknown;
}

export type ShapedPayload =
  | Record<string, unknown>[]
  | Record<string, unknown>;

export type ProjectionResult =
  | {
      ok: true;
      data: ShapedPayload;
    }
  | {
      ok: false;
      reason: string;
    };

export function isPlainObject(
  value: unknown,
): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function describeType(value: unknown): string {
  if (value === null) {
    return "null";
  }
  if (Array.isArray(value)) {
    return "array";
  }
  if (typeof value === "number" && !Number.isFinite(value)) {
    return String(value);
  }
  return typeof value;
}

function isValidJsonValue(value: unknown): boolean {
  if (value === null) {
    return true;
  }
  const t = typeof value;
  if (t === "string" || t === "boolean") {
    return true;
  }
  if (t === "number") {
    return Number.isFinite(value);
  }
  if (Array.isArray(value)) {
    return value.every((item) => isValidJsonValue(item));
  }
  if (isPlainObject(value)) {
    return Object.values(value).every((v) => isValidJsonValue(v));
  }
  return false;
}

function matchesFieldType(value: unknown, type: FieldType): boolean {
  switch (type) {
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "boolean":
      return typeof value === "boolean";
    case "json":
      return isValidJsonValue(value);
  }
}

export function resolvePath(obj: unknown, dotPath: string): ResolvedPath {
  if (dotPath.length === 0) {
    return { found: false, value: undefined };
  }

  const segments = dotPath.split(".");
  let current: unknown = obj;

  for (const segment of segments) {
    if (segment.length === 0 || !isPlainObject(current)) {
      return { found: false, value: undefined };
    }
    if (!Object.prototype.hasOwnProperty.call(current, segment)) {
      return { found: false, value: undefined };
    }
    current = current[segment];
  }

  return { found: true, value: current };
}

function projectSingleItem(
  element: unknown,
  itemPath: string | null,
  fields: Record<string, NormalizedFieldConfig>,
):
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; reason: string } {
  let source: Record<string, unknown>;

  if (itemPath !== null) {
    const resolvedItem = resolvePath(element, itemPath);
    if (!resolvedItem.found || !isPlainObject(resolvedItem.value)) {
      return {
        ok: false,
        reason: `Item path '${itemPath}' is missing or not a plain object`,
      };
    }
    source = resolvedItem.value;
  } else {
    if (!isPlainObject(element)) {
      return {
        ok: false,
        reason: `Expected plain object item, got ${describeType(element)}`,
      };
    }
    source = element;
  }

  const projected: Record<string, unknown> = {};

  for (const [outputKey, fieldCfg] of Object.entries(fields)) {
    const resolved = resolvePath(source, fieldCfg.path);

    if (!resolved.found || resolved.value === undefined) {
      if (fieldCfg.optional) {
        continue;
      }
      return {
        ok: false,
        reason: `Missing required field '${outputKey}' at path '${fieldCfg.path}'`,
      };
    }

    if (resolved.value === null) {
      if (fieldCfg.nullable) {
        projected[outputKey] = null;
        continue;
      }
      return {
        ok: false,
        reason: `Field '${outputKey}' is null but nullable is false`,
      };
    }

    if (!matchesFieldType(resolved.value, fieldCfg.type)) {
      return {
        ok: false,
        reason: `Field '${outputKey}' expected ${fieldCfg.type}, got ${describeType(resolved.value)}`,
      };
    }

    projected[outputKey] = resolved.value;
  }

  return { ok: true, value: projected };
}

export function projectPayload(
  parsedJson: unknown,
  yoink: NormalizedFeedConfig["yoink"],
  contract: NormalizedFeedConfig["contract"],
): ProjectionResult {
  const rootResolved = resolvePath(parsedJson, yoink.root);

  if (!rootResolved.found) {
    return {
      ok: false,
      reason: `Missing root path '${yoink.root}'`,
    };
  }

  if (rootResolved.value === null || rootResolved.value === undefined) {
    return {
      ok: false,
      reason: `Root path '${yoink.root}' is null or undefined`,
    };
  }

  if (yoink.root_type === "array") {
    if (!Array.isArray(rootResolved.value)) {
      return {
        ok: false,
        reason: `Root path '${yoink.root}' expected array, got ${describeType(rootResolved.value)}`,
      };
    }

    const minItems = contract.min_items ?? 0;
    if (rootResolved.value.length < minItems) {
      return {
        ok: false,
        reason: `Root path '${yoink.root}' has ${rootResolved.value.length} items, fewer than contract.min_items (${minItems})`,
      };
    }

    if (rootResolved.value.length === 0) {
      return { ok: true, data: [] };
    }

    const items: Record<string, unknown>[] = [];
    for (let i = 0; i < rootResolved.value.length; i++) {
      const itemResult = projectSingleItem(
        rootResolved.value[i],
        yoink.item_path,
        yoink.fields,
      );
      if (!itemResult.ok) {
        return {
          ok: false,
          reason: `Item [${i}]: ${itemResult.reason}`,
        };
      }
      items.push(itemResult.value);
    }

    return { ok: true, data: items };
  }

  // yoink.root_type === "object"
  if (!isPlainObject(rootResolved.value)) {
    return {
      ok: false,
      reason: `Root path '${yoink.root}' expected object, got ${describeType(rootResolved.value)}`,
    };
  }

  const objResult = projectSingleItem(
    rootResolved.value,
    yoink.item_path,
    yoink.fields,
  );
  if (!objResult.ok) {
    return { ok: false, reason: objResult.reason };
  }

  return { ok: true, data: objResult.value };
}
