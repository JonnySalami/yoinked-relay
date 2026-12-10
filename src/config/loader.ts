import { readFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import {
  ConfigValidationError,
  parseConfig,
  type NormalizedConfig,
  type ParseConfigOptions,
} from "./schema.js";

export function loadConfigFromYaml(
  yamlContent: string,
  options: ParseConfigOptions = {},
): NormalizedConfig {
  let parsed: unknown;
  try {
    parsed = parseYaml(yamlContent);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new ConfigValidationError([`YAML parse error: ${detail}`], options.sourceName);
  }

  return parseConfig(parsed, options);
}

export function loadConfigFile(
  filePath: string,
  options: Omit<ParseConfigOptions, "sourceName"> = {},
): NormalizedConfig {
  let rawContent: string;
  try {
    rawContent = readFileSync(filePath, "utf8");
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new ConfigValidationError(
      [`Unable to read config file "${filePath}": ${detail}`],
      filePath,
    );
  }

  return loadConfigFromYaml(rawContent, {
    ...options,
    sourceName: filePath,
  });
}

export function formatConfigError(error: unknown): string {
  if (error instanceof ConfigValidationError) {
    return error.message;
  }
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}
