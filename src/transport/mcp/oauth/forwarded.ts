import type { IncomingHttpHeaders } from "node:http";

import type { McpPublicEndpointConfig } from "../../../domain/auth.js";

/**
 * Where a request appears to have come from, for attribution only.
 *
 * "Only" is the important word. This value is used for rate-limit bucketing of
 * *unauthenticated* traffic and for a log line. It never selects a tenant, never
 * grants a scope, and never influences a discovery URL. Nothing that a forwarded
 * header could reach is a security decision, which is what makes reading one
 * safe at all.
 */
export interface RequestOrigin {
  readonly clientAddress: string;
  /** True when a forwarded header was read rather than the socket address. */
  readonly forwarded: boolean;
  /** The `Host` header as received, lowercased, port included. */
  readonly host: string;
}

/**
 * Resolves the client address under an explicit trusted-proxy policy.
 *
 * The default is to trust nothing: with no `trustedProxy` configured, every
 * `X-Forwarded-*` header is ignored and the socket address is used. That is the
 * only correct default, because a forwarded header is written by whoever is
 * talking to the socket unless something in front rewrites it.
 *
 * When one proxy *is* configured, two conditions must both hold before a
 * forwarded value is read:
 *
 * 1. the socket peer is one of the named trusted addresses -- so a direct
 *    connection cannot present a forwarded header at all;
 * 2. the value is taken `hopCount` entries from the **right** of the list -- so
 *    a client-supplied prefix, which is appended on the left, cannot shift which
 *    entry is read.
 */
export function resolveRequestOrigin(
  headers: IncomingHttpHeaders,
  socketAddress: string | undefined,
  endpoint: McpPublicEndpointConfig | undefined,
): RequestOrigin {
  const peer = normaliseAddress(socketAddress);
  const host = readSingleHeader(headers.host).toLowerCase();
  const proxy = endpoint?.trustedProxy;

  if (proxy === undefined || !proxy.trustForwardedFor) {
    return { clientAddress: peer, forwarded: false, host };
  }
  if (!proxy.trustedProxyAddresses.includes(peer)) {
    // A forwarded header from an untrusted peer is not merely ignored for this
    // request -- it is evidence the request did not come through the proxy, so
    // the socket address is the truthful answer.
    return { clientAddress: peer, forwarded: false, host };
  }

  const chain = readSingleHeader(headers["x-forwarded-for"])
    .split(",")
    .map((entry) => normaliseAddress(entry))
    .filter((entry) => entry !== "");
  const index = chain.length - proxy.hopCount;
  const candidate = index >= 0 ? chain[index] : undefined;
  if (candidate === undefined || candidate === "") {
    return { clientAddress: peer, forwarded: false, host };
  }
  return { clientAddress: candidate, forwarded: true, host };
}

/**
 * Whether the `Host` header names a configured host.
 *
 * Hardening, and explicitly **not** authentication. A request that passes this
 * check has proven nothing about who is calling; it has only failed to be an
 * obvious host-header attack. Every authorization decision still runs.
 *
 * An absent allowlist accepts everything, which is the loopback development
 * case; production configuration always supplies one.
 */
export function isAllowedHost(
  host: string,
  endpoint: McpPublicEndpointConfig | undefined,
): boolean {
  if (endpoint === undefined) return true;
  const normalised = host.trim().toLowerCase();
  if (normalised === "") return false;
  // Compared with and without the port, so a configuration naming
  // `mcp.example.com` accepts `mcp.example.com:443` and vice versa.
  const withoutPort = normalised.replace(/:\d+$/u, "");
  return endpoint.allowedHosts.some(
    (allowed) => allowed === normalised || allowed.replace(/:\d+$/u, "") === withoutPort,
  );
}

/**
 * The first value of a header that may legitimately arrive repeated.
 *
 * Node hands back an array when a header appeared more than once. Taking the
 * first is the conservative reading: a duplicated `Host` or `X-Forwarded-For` is
 * either a proxy misconfiguration or a request-smuggling attempt, and neither is
 * something to reconcile by concatenating them.
 */
function readSingleHeader(value: string | string[] | undefined): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value[0] ?? "";
  return "";
}

/** Trims an address and strips an IPv6-mapped IPv4 prefix and brackets. */
function normaliseAddress(value: string | undefined): string {
  const trimmed = (value ?? "").trim().toLowerCase();
  if (trimmed.startsWith("::ffff:")) return trimmed.slice("::ffff:".length);
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) return trimmed.slice(1, -1);
  return trimmed;
}
