const ENV_VAR_PATTERN = /\$\{([A-Z0-9_]+)\}/g;

export interface InterpolationContext {
  feedId: string;
  field: string;
}

export class MissingEnvVarError extends Error {
  readonly variableName: string;
  readonly feedId: string;
  readonly field: string;

  constructor(variableName: string, context: InterpolationContext) {
    super(
      `Feed "${context.feedId}" (${context.field}) references missing or empty environment variable "${variableName}".`,
    );
    this.name = "MissingEnvVarError";
    this.variableName = variableName;
    this.feedId = context.feedId;
    this.field = context.field;
  }
}

export function interpolateEnvVars(
  input: string,
  context: InterpolationContext,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return input.replace(ENV_VAR_PATTERN, (_fullMatch, varName: string) => {
    const value = env[varName];
    if (value === undefined || value === "") {
      throw new MissingEnvVarError(varName, context);
    }
    return value;
  });
}

export function redactUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  const queryEntries = [...parsed.searchParams.entries()];
  const hash = parsed.hash;

  parsed.search = "";
  parsed.hash = "";

  if (parsed.username !== "") {
    parsed.username = "REDACTED";
  }
  if (parsed.password !== "") {
    parsed.password = "REDACTED";
  }

  const base = parsed.toString();
  if (queryEntries.length === 0) {
    return `${base}${hash}`;
  }

  const redactedQuery = queryEntries
    .map(([key]) => `${encodeURIComponent(key)}=[REDACTED]`)
    .join("&");

  return `${base}?${redactedQuery}${hash}`;
}
