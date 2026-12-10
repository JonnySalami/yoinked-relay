export type BoundedBodyResult =
  | {
      ok: true;
      data: unknown;
      byteLength: number;
    }
  | {
      ok: false;
      code: "body_too_large" | "invalid_json";
      reason: string;
    };

async function cancelResponseBody(response: Response): Promise<void> {
  if (response.body === null) {
    return;
  }
  try {
    await response.body.cancel();
  } catch {
    // Ignore cancellation errors if the stream is already closed or errored
  }
}

export async function readBoundedBody(
  response: Response,
  maxBodyBytes: number,
): Promise<BoundedBodyResult> {
  const contentLengthHeader = response.headers.get("content-length");
  if (contentLengthHeader !== null) {
    const trimmed = contentLengthHeader.trim();
    if (/^\d+$/.test(trimmed)) {
      const declaredBytes = Number(trimmed);
      if (Number.isFinite(declaredBytes) && declaredBytes > maxBodyBytes) {
        await cancelResponseBody(response);
        return {
          ok: false,
          code: "body_too_large",
          reason: "Response Content-Length exceeded max_body_bytes",
        };
      }
    }
  }

  if (response.body === null) {
    return {
      ok: false,
      code: "invalid_json",
      reason: "Invalid JSON response body",
    };
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (value === undefined || value.byteLength === 0) {
        continue;
      }

      totalBytes += value.byteLength;
      if (totalBytes > maxBodyBytes) {
        try {
          await reader.cancel();
        } catch {
          // Ignore cancellation errors
        }
        return {
          ok: false,
          code: "body_too_large",
          reason: "Response body exceeded max_body_bytes",
        };
      }

      chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Ignore if stream was already released
    }
  }

  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }

  let decoded: string;
  try {
    decoded = new TextDecoder("utf-8", { fatal: true }).decode(combined);
  } catch {
    return {
      ok: false,
      code: "invalid_json",
      reason: "Invalid JSON response body",
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(decoded);
  } catch {
    return {
      ok: false,
      code: "invalid_json",
      reason: "Invalid JSON response body",
    };
  }

  return {
    ok: true,
    data: parsed,
    byteLength: totalBytes,
  };
}
