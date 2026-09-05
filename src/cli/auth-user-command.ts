import type { AuthPrincipalMapping } from "../domain/auth.js";
import { ConfigurationError, type RuntimeConfig } from "../domain/runtime-config.js";
import { AuthPrincipalStore } from "../persistence/auth-principal-store.js";
import { resolveQueueDatabasePath } from "../persistence/sqlite/database.js";
import {
  initializeClientWorkspaceStorage,
  resolveClientWorkspaceStorage,
} from "../persistence/storage-layout.js";

export type AuthUserAction = "add" | "disable" | "enable" | "list";

export interface AuthUserCliOptions {
  readonly action: AuthUserAction;
  readonly configPath?: string;
  readonly issuer?: string;
  readonly subject?: string;
  readonly principalId?: string;
  readonly clientId?: string;
  readonly workspaceId?: string;
  readonly scopes?: readonly string[];
  readonly note?: string;
  readonly json: boolean;
}

/**
 * A mapping as it is safe to print.
 *
 * The subject is the provider's opaque identifier for a person. It is not a
 * secret, but it is a stable cross-service identifier, and command output ends
 * up in terminals, scrollback, tickets and screenshots -- so it is abbreviated
 * to a prefix that is enough to recognise a row and not enough to hand to
 * another system. `--json` returns the same abbreviation: an interface that
 * prints less by default and more when asked is one that will be asked.
 */
export interface SanitizedMapping {
  readonly issuer: string;
  readonly subjectPreview: string;
  readonly principalId: string;
  readonly clientId: string;
  readonly workspaceId: string;
  readonly scopes: readonly string[];
  readonly enabled: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export function sanitizeMapping(mapping: AuthPrincipalMapping): SanitizedMapping {
  return {
    issuer: mapping.issuer,
    subjectPreview: previewSubject(mapping.subject),
    principalId: mapping.principalId,
    clientId: mapping.clientId,
    workspaceId: mapping.workspaceId,
    scopes: mapping.grantedScopes,
    enabled: mapping.enabled,
    createdAt: mapping.createdAt,
    updatedAt: mapping.updatedAt,
    // The operator's note is deliberately absent. It is free text, and free text
    // in an authorization record is exactly where a name or an address ends up.
  };
}

function previewSubject(subject: string): string {
  return subject.length <= 8 ? `${subject.slice(0, 2)}…` : `${subject.slice(0, 6)}…`;
}

function requireValue(args: readonly string[], index: number, option: string): string {
  const value = args[index + 1];
  if (value === undefined || value.trim() === "") throw new Error(`${option} requires a value`);
  return value;
}

const USAGE = [
  "Usage:",
  "  auth:user:add     --issuer URL --subject SUB --principal ID --client ID --workspace ID --scopes 'seo:inspect seo:status' [--note TEXT] [--config PATH]",
  "  auth:user:disable --issuer URL --subject SUB [--config PATH]",
  "  auth:user:enable  --issuer URL --subject SUB [--config PATH]",
  "  auth:user:list    [--config PATH] [--json]",
].join("\n");

export function parseAuthUserArgs(args: readonly string[]): AuthUserCliOptions {
  const action = args[0];
  if (action !== "add" && action !== "disable" && action !== "enable" && action !== "list") {
    throw new Error(USAGE);
  }
  let configPath: string | undefined;
  let issuer: string | undefined;
  let subject: string | undefined;
  let principalId: string | undefined;
  let clientId: string | undefined;
  let workspaceId: string | undefined;
  let scopes: string[] | undefined;
  let note: string | undefined;
  let json = false;

  for (let index = 1; index < args.length; index += 1) {
    const arg = args[index];
    switch (arg) {
      case "--json":
        json = true;
        break;
      case "--config":
        configPath = requireValue(args, index, "--config");
        index += 1;
        break;
      case "--issuer":
        issuer = requireValue(args, index, "--issuer");
        index += 1;
        break;
      case "--subject":
        subject = requireValue(args, index, "--subject");
        index += 1;
        break;
      case "--principal":
        principalId = requireValue(args, index, "--principal");
        index += 1;
        break;
      case "--client":
        clientId = requireValue(args, index, "--client");
        index += 1;
        break;
      case "--workspace":
        workspaceId = requireValue(args, index, "--workspace");
        index += 1;
        break;
      case "--scopes":
        scopes = requireValue(args, index, "--scopes")
          .split(/[\s,]+/u)
          .filter((s) => s !== "");
        index += 1;
        break;
      case "--note":
        note = requireValue(args, index, "--note");
        index += 1;
        break;
      default:
        throw new Error(`Unknown argument: ${String(arg)}\n\n${USAGE}`);
    }
  }

  if (action !== "list" && (issuer === undefined || subject === undefined)) {
    throw new Error(`--issuer and --subject are required for auth:user:${action}\n\n${USAGE}`);
  }
  if (
    action === "add" &&
    (principalId === undefined ||
      clientId === undefined ||
      workspaceId === undefined ||
      scopes === undefined)
  ) {
    // No defaults. An authorization record created with an assumed workspace or
    // an assumed scope set is an authorization decision nobody made.
    throw new Error(
      `auth:user:add requires --principal, --client, --workspace and --scopes; none of them has a default\n\n${USAGE}`,
    );
  }

  return {
    action,
    json,
    ...(configPath === undefined ? {} : { configPath }),
    ...(issuer === undefined ? {} : { issuer }),
    ...(subject === undefined ? {} : { subject }),
    ...(principalId === undefined ? {} : { principalId }),
    ...(clientId === undefined ? {} : { clientId }),
    ...(workspaceId === undefined ? {} : { workspaceId }),
    ...(scopes === undefined ? {} : { scopes }),
    ...(note === undefined ? {} : { note }),
  };
}

export interface AuthUserCommandResult {
  readonly action: AuthUserAction;
  readonly mappings: readonly SanitizedMapping[];
}

/**
 * Administrative provisioning.
 *
 * Deliberately a **local CLI command and not an MCP tool**. Creating or enabling
 * an authorization mapping is the one operation that grants access to everything
 * else, so exposing it remotely would mean a token could widen its own reach.
 * Running it requires a shell on the host and write access to the storage root,
 * which is a meaningfully higher bar than holding a bearer token.
 */
export function executeAuthUserCommand(
  config: RuntimeConfig,
  options: AuthUserCliOptions,
): AuthUserCommandResult {
  if (config.queue === undefined) {
    throw new ConfigurationError(
      "config.queue is required: the authorization mapping lives in the same database as the job queue, so that one storage root and one backup covers both.",
    );
  }
  const store = new AuthPrincipalStore({
    databasePath: resolveQueueDatabasePath(config, config.queue),
    busyTimeoutMs: config.queue.busyTimeoutMs,
  });
  try {
    switch (options.action) {
      case "list":
        return { action: "list", mappings: store.list().map(sanitizeMapping) };
      case "disable":
      case "enable": {
        const updated = store.setEnabled(
          requireField(options.issuer, "--issuer"),
          requireField(options.subject, "--subject"),
          options.action === "enable",
        );
        return { action: options.action, mappings: [sanitizeMapping(updated)] };
      }
      case "add": {
        const clientId = requireField(options.clientId, "--client");
        const workspaceId = requireField(options.workspaceId, "--workspace");
        const created = store.upsert({
          issuer: requireField(options.issuer, "--issuer"),
          subject: requireField(options.subject, "--subject"),
          principalId: requireField(options.principalId, "--principal"),
          clientId,
          workspaceId,
          grantedScopes: options.scopes ?? [],
          ...(options.note === undefined ? {} : { note: options.note }),
        });
        // The tenant's storage root is created here rather than on first use, so
        // a provisioned identity's first request is not also the first time a
        // directory is created under a token-driven code path.
        initializeClientWorkspaceStorage(
          resolveClientWorkspaceStorage(config, clientId, workspaceId),
        );
        return { action: "add", mappings: [sanitizeMapping(created)] };
      }
    }
  } finally {
    store.close();
  }
}

function requireField(value: string | undefined, option: string): string {
  if (value === undefined) throw new Error(`${option} is required`);
  return value;
}

/** Fixed-width listing. Carries no subject, no note and no token. */
export function formatAuthUserResult(result: AuthUserCommandResult): string {
  if (result.mappings.length === 0) {
    return "No authorization mappings exist. Production requests will all be refused as UNKNOWN_SUBJECT.\n";
  }
  const lines = result.mappings.map(
    (mapping) =>
      `${mapping.enabled ? "ENABLED " : "DISABLED"}  ${mapping.principalId.padEnd(20)} ${`${mapping.clientId}/${mapping.workspaceId}`.padEnd(24)} ${mapping.subjectPreview.padEnd(9)} ${mapping.scopes.join(" ")}`,
  );
  return `${lines.join("\n")}\n`;
}
