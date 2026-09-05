import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";

import { ConfigurationError } from "../domain/runtime-config.js";
import { SECRETS_FILE_ENV } from "../config/secret-resolution.js";
import { generateStaticToken, TOKEN_ENTROPY_BYTES } from "../transport/mcp/static-bearer.js";

/** Secret-file keys the generated digests are written under. */
export const TOKEN_DIGEST_KEY = "SEO_MCP_STATIC_TOKEN_DIGEST";
export const PREVIOUS_TOKEN_DIGEST_KEY = "SEO_MCP_STATIC_TOKEN_DIGEST_PREVIOUS";

export type StaticTokenAction = "generate" | "rotate";

export interface StaticTokenCliOptions {
  readonly action: StaticTokenAction;
  /** Absolute path to the protected secret file. Must be outside the repository. */
  readonly secretsFile?: string;
  /** Minutes the retired token stays valid. 0 (the default) invalidates it at once. */
  readonly overlapMinutes: number;
}

const USAGE = [
  "Usage:",
  "  token:generate [--secrets-file PATH]",
  "  token:rotate   [--secrets-file PATH] [--overlap-minutes N]",
  "",
  "--secrets-file defaults to the path in " + SECRETS_FILE_ENV + ".",
  "It must be an absolute path outside the repository.",
  "",
  "The token is printed once, at creation, and never stored. Only its SHA-256",
  "digest is written to the secret file. There is no command that can print it",
  "again: if it is lost, rotate.",
].join("\n");

export function parseStaticTokenArgs(args: readonly string[]): StaticTokenCliOptions {
  const action = args[0];
  if (action !== "generate" && action !== "rotate") throw new Error(USAGE);

  let secretsFile: string | undefined;
  let overlapMinutes = 0;
  for (let index = 1; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--secrets-file") {
      const next = args[index + 1];
      if (next === undefined) throw new Error("--secrets-file requires a path");
      secretsFile = next;
      index += 1;
    } else if (arg === "--overlap-minutes") {
      const next = args[index + 1];
      if (next === undefined) throw new Error("--overlap-minutes requires a value");
      const parsed = Number.parseInt(next, 10);
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > 10_080) {
        // Seven days. An overlap longer than that is not a rotation, it is two
        // live tokens with a note attached.
        throw new Error("--overlap-minutes must be an integer between 0 and 10080 (seven days)");
      }
      overlapMinutes = parsed;
      index += 1;
    } else throw new Error(`Unknown argument: ${String(arg)}\n\n${USAGE}`);
  }
  if (action === "generate" && overlapMinutes !== 0) {
    throw new Error("--overlap-minutes applies to token:rotate; there is nothing to overlap with");
  }
  return { action, overlapMinutes, ...(secretsFile === undefined ? {} : { secretsFile }) };
}

export interface StaticTokenCommandResult {
  readonly action: StaticTokenAction;
  /**
   * The generated token. Printed once by the caller and then dropped.
   *
   * It is on this object because the command has to hand it somewhere; it is
   * never written to the secret file, never logged, and never recoverable.
   */
  readonly token: string;
  readonly digest: string;
  readonly secretsFile: string;
  readonly tokenVersion: number;
  /** Present only when a rotation kept the retired token alive for a window. */
  readonly previousTokenExpiresAt?: string;
  readonly retiredPreviousToken: boolean;
}

/**
 * Generates a token, stores only its digest, and returns the token once.
 *
 * `generate` establishes the first token; `rotate` replaces it. Rotation
 * invalidates the retired token immediately unless `--overlap-minutes` asks for
 * a bounded window, because a rotation that leaves the old credential working
 * indefinitely has not rotated anything.
 */
export function executeStaticTokenCommand(
  options: StaticTokenCliOptions,
  env: NodeJS.ProcessEnv = process.env,
  repositoryRoot: string = process.cwd(),
): StaticTokenCommandResult {
  const secretsFile = resolveSecretsFile(options.secretsFile, env, repositoryRoot);
  const existing = readSecrets(secretsFile);
  const previousDigest = existing[TOKEN_DIGEST_KEY];

  if (options.action === "generate" && previousDigest !== undefined) {
    throw new ConfigurationError(
      `${TOKEN_DIGEST_KEY} already exists in the secret file. Use token:rotate to replace it, so the change is deliberate and the old digest is handled explicitly.`,
    );
  }
  if (options.action === "rotate" && previousDigest === undefined) {
    throw new ConfigurationError(
      `${TOKEN_DIGEST_KEY} is not present in the secret file, so there is nothing to rotate. Use token:generate.`,
    );
  }

  const { token, digest } = generateStaticToken();
  const next: Record<string, string> = { ...existing, [TOKEN_DIGEST_KEY]: digest };

  let previousTokenExpiresAt: string | undefined;
  let retiredPreviousToken = true;
  if (options.action === "rotate" && previousDigest !== undefined && options.overlapMinutes > 0) {
    next[PREVIOUS_TOKEN_DIGEST_KEY] = previousDigest;
    previousTokenExpiresAt = new Date(Date.now() + options.overlapMinutes * 60_000).toISOString();
    retiredPreviousToken = false;
  } else {
    // The default. The retired digest is removed from the file entirely rather
    // than left behind for a later configuration to point at by accident.
    delete next[PREVIOUS_TOKEN_DIGEST_KEY];
  }

  writeSecrets(secretsFile, next);

  return {
    action: options.action,
    token,
    digest,
    secretsFile,
    // The operator sets this in configuration; the command reports what it
    // should become rather than editing a trusted config file behind their back.
    tokenVersion: options.action === "generate" ? 1 : 0,
    retiredPreviousToken,
    ...(previousTokenExpiresAt === undefined ? {} : { previousTokenExpiresAt }),
  };
}

function resolveSecretsFile(
  supplied: string | undefined,
  env: NodeJS.ProcessEnv,
  repositoryRoot: string,
): string {
  const candidate = supplied ?? env[SECRETS_FILE_ENV];
  if (candidate === undefined || candidate.trim() === "") {
    throw new ConfigurationError(
      `No secret file. Pass --secrets-file or set ${SECRETS_FILE_ENV} to an absolute path outside the repository.`,
    );
  }
  if (!isAbsolute(candidate)) {
    throw new ConfigurationError("The secret file path must be absolute");
  }
  const resolved = resolve(candidate);
  // The same refusal the configuration loader makes, applied at the moment the
  // file is created rather than the moment it is read -- a secret file inside
  // the working tree is one `git add -A` away from being committed, and that
  // warning would be read after the commit.
  if (isInside(repositoryRoot, resolved)) {
    throw new ConfigurationError(
      "The secret file must live outside the repository, so it cannot be committed.",
    );
  }
  return resolved;
}

function readSecrets(path: string): Record<string, string> {
  if (!existsSync(path)) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new ConfigurationError(
      "The secret file exists but is not valid JSON; refusing to overwrite it",
    );
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new ConfigurationError("The secret file must be a JSON object of NAME to string value");
  }
  const values: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof value !== "string") {
      throw new ConfigurationError(`The secret ${key} must be a string`);
    }
    values[key] = value;
  }
  return values;
}

function writeSecrets(path: string, values: Record<string, string>): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(values, null, 2)}\n`, { mode: 0o600 });
  try {
    // Best effort. On Windows the POSIX mode is largely advisory and the real
    // control is the ACL, which the operator sets with `icacls` -- the command
    // prints that instruction rather than pretending this call was sufficient.
    chmodSync(path, 0o600);
  } catch {
    /* The printed guidance covers it. */
  }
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

/**
 * The operator-facing output.
 *
 * The token appears here and nowhere else, ever. Everything below it is
 * instruction rather than secret, so a screenshot of the lower half is harmless
 * while a screenshot of the upper half is a credential.
 */
export function formatStaticTokenResult(result: StaticTokenCommandResult): string {
  const lines: string[] = [
    "",
    "================================================================",
    "  BEARER TOKEN -- SHOWN ONCE, NOW. IT IS NOT STORED ANYWHERE.",
    "================================================================",
    "",
    `  ${result.token}`,
    "",
    "================================================================",
    "",
    `Copy it into your MCP client now. Nothing can print it again: only its`,
    `SHA-256 digest was kept, and a digest cannot be turned back into a token.`,
    `If it is lost, run token:rotate.`,
    "",
    `Entropy:      ${String(TOKEN_ENTROPY_BYTES * 8)} bits from the OS random source`,
    `Digest:       ${result.digest}`,
    `Written to:   ${result.secretsFile}`,
    `Secret keys:  ${TOKEN_DIGEST_KEY}${result.retiredPreviousToken ? "" : `, ${PREVIOUS_TOKEN_DIGEST_KEY}`}`,
    "",
  ];

  if (result.action === "rotate") {
    lines.push(
      result.retiredPreviousToken
        ? "The previous token is INVALID as of now. Any client still using it will be refused."
        : `The previous token stays valid until ${String(result.previousTokenExpiresAt)}, then stops.`,
      "",
    );
  }

  lines.push(
    "Set these in config.mcp.staticBearer:",
    "",
    '  "tokenDigest": "${env:' + TOKEN_DIGEST_KEY + '}",',
    `  "tokenVersion": ${result.action === "generate" ? "1" : "<previous version + 1>"},`,
  );
  if (!result.retiredPreviousToken) {
    lines.push(
      '  "previousTokenDigest": "${env:' + PREVIOUS_TOKEN_DIGEST_KEY + '}",',
      `  "previousTokenExpiresAt": "${String(result.previousTokenExpiresAt)}",`,
    );
  }
  lines.push(
    "",
    "Restrict the secret file to the service account:",
    "",
    `  icacls "${result.secretsFile}" /inheritance:r`,
    `  icacls "${result.secretsFile}" /grant "<service-account>:(R)"`,
    "",
    "Then restart the MCP process so it reads the new digest.",
    "",
  );
  return lines.join("\n");
}
