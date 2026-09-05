/**
 * An authenticated caller of the remote API.
 *
 * A principal is produced only by the authentication layer from a verified
 * credential. Nothing downstream may construct one from request input: the
 * client and workspace it names are the authorization boundary for every
 * namespace the request can reach, so accepting them as parameters would let a
 * caller choose whose data to read.
 *
 * In production the values come from a durable local mapping row keyed on the
 * token's `(issuer, subject)` -- never from a token claim, because a provider
 * that lets a user edit their own profile must not thereby let them choose a
 * workspace. See `docs/AUTH_DECISION_RECORD.md` section 10.
 */
export interface Principal {
  /** Stable identity used for audit attribution. Never an email or account label. */
  readonly principalId: string;
  readonly clientId: string;
  readonly workspaceId: string;
  readonly scopes: readonly PrincipalScope[];
}

/**
 * Capability scopes.
 *
 * One vocabulary serves as both the OAuth scope string a token carries and the
 * application scope this code checks. A translation table between the two would
 * be a place for them to drift, and the drift would be silent.
 *
 * Approval, execution and download are separate from reading on purpose: a token
 * issued for status polling must not be able to approve a plan, start a browser
 * or pull a workbook back out.
 */
export const PRINCIPAL_SCOPES = Object.freeze([
  /** Read a workbook's mapping and read execution readiness. */
  "seo:inspect",
  /** Upload a workbook and create a draft run plan. */
  "seo:plan",
  /** Approve a run plan (gate 1) or a completed pilot (gate 2). */
  "seo:approve",
  /** Queue a pilot, a batch or a resume. */
  "seo:execute",
  /** Read sanitized job status. */
  "seo:status",
  /** Download a verified output workbook. */
  "seo:download",
  /**
   * Local administration.
   *
   * **Grants no MCP tool.** Provisioning is a local CLI command, never a
   * remotely callable one, so there is deliberately no token that can create or
   * enable a user. The scope exists so that an administrative surface added
   * later has a name to require, and so a token that somehow carries it is still
   * unable to do anything remotely.
   */
  "seo:admin",
] as const);

export type PrincipalScope = (typeof PRINCIPAL_SCOPES)[number];

export function isPrincipalScope(value: unknown): value is PrincipalScope {
  return PRINCIPAL_SCOPES.includes(value as PrincipalScope);
}

/**
 * The scopes advertised in Protected Resource Metadata.
 *
 * RFC 9728's `scopes_supported` is described by the MCP specification as "the
 * minimal set of scopes necessary for basic functionality", with anything more
 * requested through the step-up flow. Advertising the full set would make a
 * client's first consent prompt ask for permission to start a browser and
 * download results, which is the opposite of least privilege.
 */
export const ADVERTISED_SCOPES: readonly PrincipalScope[] = Object.freeze([
  "seo:inspect",
  "seo:status",
]);
