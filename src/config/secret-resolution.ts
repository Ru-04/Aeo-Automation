import { readFileSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";

import { ConfigurationError } from "../domain/runtime-config.js";

/**
 * The environment variable naming a protected local secret file.
 *
 * A file rather than a longer list of environment variables because a Windows
 * service's environment is awkward to manage and easy to dump; a file can be
 * ACL'd to the service account. It must live **outside the repository**, which
 * is checked rather than documented.
 */
export const SECRETS_FILE_ENV = "SEO_MCP_SECRETS_FILE";

/** `${env:NAME}` -- the only substitution form. Nothing else is interpolated. */
const PLACEHOLDER = /^\$\{env:(?<name>[A-Z][A-Z0-9_]*)\}$/u;

export interface SecretResolutionOptions {
  readonly env?: NodeJS.ProcessEnv;
  /** Where the repository lives, so a secret file inside it can be refused. */
  readonly repositoryRoot?: string;
}

export interface SecretResolution {
  readonly config: unknown;
  /**
   * Names of the placeholders that were resolved.
   *
   * Names only, never values. This is what the startup banner and the preflight
   * print, so an operator can confirm a secret was supplied without the secret
   * appearing in a terminal, a log file or a screenshot.
   */
  readonly resolvedKeys: readonly string[];
}

/**
 * Replaces `${env:NAME}` placeholders in a configuration document.
 *
 * Whole-value only: a placeholder is substituted when it is the entire string,
 * never when it is embedded in one. Partial interpolation would let a secret be
 * concatenated into a URL or a message and reach a log by accident, and the
 * restriction costs nothing an operator actually needs.
 *
 * An unresolved placeholder is an error, not an empty string. Silently resolving
 * a missing secret to `""` produces a server that starts and then fails to
 * validate every token, which is a much worse diagnostic than not starting.
 */
export function resolveConfigSecrets(
  document: unknown,
  options: SecretResolutionOptions = {},
): SecretResolution {
  const env = options.env ?? process.env;
  const fileValues = loadSecretsFile(env, options.repositoryRoot);
  const resolved = new Set<string>();

  const walk = (value: unknown): unknown => {
    if (typeof value === "string") {
      const match = PLACEHOLDER.exec(value);
      const name = match?.groups?.name;
      if (name === undefined) return value;
      const found = env[name] ?? fileValues[name];
      if (found === undefined || found === "") {
        throw new ConfigurationError(
          `Configuration references the secret ${name}, which is not set in the environment or in the file named by ${SECRETS_FILE_ENV}. It is not defaulted to an empty value: a server that starts with an unset secret fails every request instead of failing to start.`,
        );
      }
      resolved.add(name);
      return found;
    }
    if (Array.isArray(value)) return value.map(walk);
    if (typeof value === "object" && value !== null) {
      const result: Record<string, unknown> = {};
      for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
        result[key] = walk(child);
      }
      return result;
    }
    return value;
  };

  return { config: walk(document), resolvedKeys: Object.freeze([...resolved].sort()) };
}

function loadSecretsFile(
  env: NodeJS.ProcessEnv,
  repositoryRoot: string | undefined,
): Readonly<Record<string, string>> {
  const path = env[SECRETS_FILE_ENV];
  if (path === undefined || path.trim() === "") return Object.freeze({});
  if (!isAbsolute(path)) {
    throw new ConfigurationError(`${SECRETS_FILE_ENV} must be an absolute path`);
  }
  // A secret file inside the working tree is one `git add -A` from being
  // committed. Refused rather than warned about, because the warning would be
  // read after the commit.
  if (repositoryRoot !== undefined && isInside(repositoryRoot, path)) {
    throw new ConfigurationError(
      `${SECRETS_FILE_ENV} points inside the repository. Keep the secret file outside the working tree so it cannot be committed.`,
    );
  }
  let raw: string;
  try {
    const stats = statSync(path);
    if (!stats.isFile()) {
      throw new ConfigurationError(`${SECRETS_FILE_ENV} must name a file`);
    }
    raw = readFileSync(path, "utf8");
  } catch (error) {
    if (error instanceof ConfigurationError) throw error;
    // The path is named but not the reason, which may quote a directory listing.
    throw new ConfigurationError(`The file named by ${SECRETS_FILE_ENV} could not be read`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ConfigurationError(`The file named by ${SECRETS_FILE_ENV} is not valid JSON`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new ConfigurationError(
      `The file named by ${SECRETS_FILE_ENV} must be a JSON object of NAME to string value`,
    );
  }
  const values: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof value !== "string") {
      throw new ConfigurationError(
        `The secret ${key} in the file named by ${SECRETS_FILE_ENV} must be a string`,
      );
    }
    values[key] = value;
  }
  return Object.freeze(values);
}

function isInside(root: string, candidate: string): boolean {
  const normalise = (value: string): string =>
    value.replace(/\\/gu, "/").replace(/\/+$/u, "").toLowerCase();
  const normalisedRoot = normalise(root);
  const normalisedCandidate = normalise(candidate);
  return (
    normalisedCandidate === normalisedRoot || normalisedCandidate.startsWith(`${normalisedRoot}/`)
  );
}
