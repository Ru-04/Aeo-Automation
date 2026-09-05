import type { PrincipalScope } from "../../domain/principal.js";

/**
 * The scope every MCP tool requires.
 *
 * There is no default and no fallback: `requiredScopeForTool` returns
 * `undefined` for a name that is not in this table, and the caller treats that
 * as "refuse", not as "allow". A tool added without an entry here therefore
 * fails closed, which is the only safe way for this table to be wrong.
 *
 * Approval, execution and download are separated from reading because they are
 * the operations a mistake is expensive in: a token issued to a status dashboard
 * must not be able to approve a plan, open a browser or pull a workbook back
 * out.
 *
 * `seo:admin` appears nowhere. Administrative provisioning is a local CLI
 * command, so there is deliberately no token that can create or enable a user.
 */
export const TOOL_SCOPES: Readonly<Record<string, PrincipalScope>> = Object.freeze({
  upload_workbook: "seo:plan",
  inspect_workbook: "seo:inspect",
  create_run_plan: "seo:plan",
  approve_run_plan: "seo:approve",
  check_readiness: "seo:inspect",
  start_pilot: "seo:execute",
  approve_pilot: "seo:approve",
  start_batch: "seo:execute",
  resume_run: "seo:execute",
  get_run_status: "seo:status",
  download_output: "seo:download",
});

export function requiredScopeForTool(name: string): PrincipalScope | undefined {
  return Object.prototype.hasOwnProperty.call(TOOL_SCOPES, name) ? TOOL_SCOPES[name] : undefined;
}

/**
 * The scopes a JSON-RPC body will need, read before anything is dispatched.
 *
 * Reading the body first is what lets an insufficient-scope failure be the HTTP
 * `403` with `WWW-Authenticate: error="insufficient_scope"` that the
 * specification asks for, rather than a tool-level error a client cannot
 * step up from. The specification is also explicit that all the scopes an
 * operation needs should be challenged **together**, so a batch is answered with
 * the union rather than one scope at a time.
 *
 * A body this does not understand yields no requirement. That is not a gap: the
 * application service checks the same scope again on every operation, so the
 * only consequence is that the failure arrives as a tool error instead of a 403.
 */
export function requiredScopesForRequestBody(body: unknown): readonly PrincipalScope[] {
  const messages = Array.isArray(body) ? body : [body];
  const required = new Set<PrincipalScope>();
  for (const message of messages) {
    if (typeof message !== "object" || message === null) continue;
    const record = message as Record<string, unknown>;
    if (record.method !== "tools/call") continue;
    const params = record.params;
    if (typeof params !== "object" || params === null) continue;
    const name = (params as Record<string, unknown>).name;
    if (typeof name !== "string") continue;
    const scope = requiredScopeForTool(name);
    // An unknown tool name contributes nothing here. The registry will reject it
    // by name; inventing a scope requirement for a tool that does not exist
    // would answer "you lack a permission" to a caller whose actual mistake was
    // a typo.
    if (scope !== undefined) required.add(scope);
  }
  return Object.freeze([...required]);
}

/** True when the body is a status read, which carries its own tighter budget. */
export function isStatusPollBody(body: unknown): boolean {
  const messages = Array.isArray(body) ? body : [body];
  return messages.some((message) => {
    if (typeof message !== "object" || message === null) return false;
    const record = message as Record<string, unknown>;
    if (record.method !== "tools/call") return false;
    const params = record.params;
    if (typeof params !== "object" || params === null) return false;
    return (params as Record<string, unknown>).name === "get_run_status";
  });
}
