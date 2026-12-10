const DURATION_PATTERN = /^([1-9]\d*)(s|m|h|d)$/;

const UNIT_MULTIPLIERS_MS: Record<string, number> = {
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

export function parseDurationMs(raw: string): number {
  const match = DURATION_PATTERN.exec(raw);
  if (!match) {
    throw new Error(
      `Invalid duration "${raw}". Expected <positive integer><s|m|h|d> (for example "60s", "5m", "24h", "7d").`,
    );
  }

  const amountStr = match[1];
  const unit = match[2];
  if (amountStr === undefined || unit === undefined) {
    throw new Error(`Invalid duration "${raw}".`);
  }

  const multiplier = UNIT_MULTIPLIERS_MS[unit];
  if (multiplier === undefined) {
    throw new Error(`Unsupported duration unit "${unit}" in "${raw}".`);
  }

  const amount = Number(amountStr);
  if (!Number.isSafeInteger(amount) || amount < 1) {
    throw new Error(`Duration value "${raw}" exceeds safe integer bounds.`);
  }

  const ms = amount * multiplier;
  if (!Number.isSafeInteger(ms) || ms <= 0) {
    throw new Error(`Duration "${raw}" exceeds safe millisecond integer bounds.`);
  }

  return ms;
}
