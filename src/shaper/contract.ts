import type { NormalizedFeedConfig, RootType } from "../config/schema.js";
import { readBoundedBody } from "./body.js";
import {
  isPlainObject,
  projectPayload,
  type ProjectionResult,
  type ShapedPayload,
} from "./projector.js";

export type ShapeAndValidateResult = ProjectionResult;
export type { ShapedPayload };

export function validateTopLevelShape(
  payload: unknown,
  rootType: RootType,
): payload is ShapedPayload {
  if (rootType === "array") {
    return Array.isArray(payload);
  }
  return isPlainObject(payload);
}

export function shapeAndValidate(
  parsedJson: unknown,
  feed: Pick<NormalizedFeedConfig, "yoink" | "contract">,
): ShapeAndValidateResult {
  return projectPayload(parsedJson, feed.yoink, feed.contract);
}

export async function readAndShapeResponse(
  response: Response,
  feed: Pick<NormalizedFeedConfig, "max_body_bytes" | "yoink" | "contract">,
): Promise<ShapeAndValidateResult> {
  const bodyResult = await readBoundedBody(response, feed.max_body_bytes);
  if (!bodyResult.ok) {
    return { ok: false, reason: bodyResult.reason };
  }
  return shapeAndValidate(bodyResult.data, feed);
}
