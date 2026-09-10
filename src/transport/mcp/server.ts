import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

import type { SeoAutomationService } from "../../application/seo-automation-service.js";
import { isLoopbackHost } from "../../config/runtime-config.js";
import { AuthorizationError, authorizationHttpStatus } from "../../domain/auth.js";
import type { Principal } from "../../domain/principal.js";
import type { McpRuntimeConfig } from "../../domain/runtime-config.js";
import { mapError, type ErrorLogSink } from "./error-mapper.js";
import { isAllowedHost, resolveRequestOrigin } from "./oauth/forwarded.js";
import {
  buildProtectedResourceMetadata,
  protectedResourceMetadataPaths,
  protectedResourceMetadataUrl,
} from "./oauth/resource-metadata.js";
import { buildWwwAuthenticate } from "./oauth/www-authenticate.js";
import type { PrincipalResolver } from "./principal-resolver.js";
import { RateLimiter } from "./rate-limiter.js";
import { isStatusPollBody, requiredScopesForRequestBody } from "./tool-scopes.js";
import { createToolDefinitions, invokeTool, type ToolContext } from "./tool-registry.js";

export const MCP_ENDPOINT_PATH = "/mcp";
export const MCP_SERVER_NAME = "seo-automation";
export const MCP_SERVER_VERSION = "0.1.0";

/**
 * Protection space named in a static-bearer challenge.
 *
 * A fixed, non-descriptive label. It identifies what the caller failed to reach
 * and says nothing about the credential that would have worked.
 */
export const MCP_REALM = "SEO Automation MCP";

/**
 * Query parameters that are refused outright when present.
 *
 * The MCP specification: "Access tokens **MUST NOT** be included in the URI
 * query string." A request carrying one is rejected rather than served without
 * it, because serving it would leave the credential in every access log and
 * proxy cache along the way while appearing to work.
 */
const CREDENTIAL_QUERY_PARAMETERS = Object.freeze([
  "access_token",
  "token",
  "apikey",
  "api_key",
  "usertoken",
  "auth",
  "authorization",
  "bearer",
]);

/** One line of sanitized request attribution. Carries no credential, ever. */
export interface AccessLogEntry {
  readonly correlationId: string;
  readonly outcome: "SERVED" | "UNAUTHORIZED" | "FORBIDDEN" | "RATE_LIMITED" | "REJECTED";
  /** Absent until a principal is established. Never a subject or an email. */
  readonly principalId?: string;
  readonly reason?: string;
  readonly clientAddress: string;
}

export interface AccessLogSink {
  record(entry: AccessLogEntry): void;
}

export interface McpServerOptions {
  readonly config: McpRuntimeConfig;
  /** How long an in-flight response may finish before sockets are closed. */
  readonly shutdownGraceMs?: number;
  readonly service: SeoAutomationService;
  readonly principals: PrincipalResolver;
  readonly errorLog?: ErrorLogSink;
  readonly accessLog?: AccessLogSink;
}

export interface RunningMcpServer {
  readonly host: string;
  readonly port: number;
  readonly endpoint: string;
  /** The canonical external identity, when one is configured. */
  readonly resourceUri?: string;
  /** Stops accepting connections and closes resources. Safe to call twice. */
  close(): Promise<void>;
}

/**
 * Builds the MCP server and registers every tool.
 *
 * The tool handlers here do three things and nothing else: delegate to the
 * application, sanitize what comes back, and map a failure onto the stable error
 * contract. No selector, no navigation and no workbook rule lives at this layer.
 */
export function createMcpServer(options: McpServerOptions, principal?: Principal): McpServer {
  const server = new McpServer({ name: MCP_SERVER_NAME, version: MCP_SERVER_VERSION });
  const context: ToolContext = { service: options.service, limits: options.config };

  for (const tool of createToolDefinitions()) {
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        // The whole schema, not its `.shape`.
        //
        // Passing the raw shape makes the SDK rebuild a permissive object: it
        // then STRIPS unknown fields before the handler runs, so the `.strict()`
        // rejection never fires and the advertised JSON Schema omits
        // `additionalProperties: false`. Handing over the schema itself keeps
        // both the client-visible contract and the server-side rejection.
        inputSchema: tool.schema,
        annotations: {
          readOnlyHint: !tool.mutating,
          // Nothing this server exposes destroys data: no delete, no overwrite.
          destructiveHint: false,
          openWorldHint: false,
        },
      },
      async (rawInput: unknown) => {
        try {
          const result = await invokeTool(tool, rawInput, options.principals, context, principal);
          return {
            content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }],
          };
        } catch (error) {
          const mapped = mapError(error, options.errorLog);
          return {
            isError: true,
            content: [{ type: "text" as const, text: JSON.stringify(mapped, null, 2) }],
          };
        }
      },
    );
  }
  return server;
}

/**
 * Starts the Streamable HTTP endpoint.
 *
 * Two identity modes reach this function, and the checks below are the last
 * gate before a socket opens. They repeat what configuration validation already
 * refused, because this is the call that actually exposes something, and a
 * defence that lives only in a validator is one refactor from being bypassed.
 */
export async function startMcpServer(options: McpServerOptions): Promise<RunningMcpServer> {
  const { config } = options;
  const mode = options.principals.mode;
  const authenticated = mode === "PRODUCTION_OAUTH" || mode === "STATIC_BEARER";

  if (mode === "DEVELOPMENT_LOCAL") {
    if (!isLoopbackHost(config.host)) {
      throw new Error(
        "Refusing to bind: the development local identity is unauthenticated and must never listen on a non-loopback interface",
      );
    }
    if (config.auth !== undefined || config.staticBearer !== undefined) {
      throw new Error(
        "Refusing to bind: the development local identity cannot serve a configuration that also carries production authentication settings",
      );
    }
  }
  if (mode === "PRODUCTION_OAUTH") {
    if (
      config.auth === undefined ||
      config.publicEndpoint === undefined ||
      config.rateLimits === undefined
    ) {
      throw new Error(
        "Refusing to bind: production OAuth identity requires config.mcp.auth, config.mcp.publicEndpoint and config.mcp.rateLimits",
      );
    }
  }
  if (mode === "STATIC_BEARER") {
    if (
      config.staticBearer === undefined ||
      config.publicEndpoint === undefined ||
      config.rateLimits === undefined
    ) {
      throw new Error(
        "Refusing to bind: static bearer identity requires config.mcp.staticBearer, config.mcp.publicEndpoint and config.mcp.rateLimits",
      );
    }
    if (config.auth !== undefined) {
      throw new Error(
        "Refusing to bind: config.mcp.auth is present alongside config.mcp.staticBearer. The two are mutually exclusive and one of the readings is always weaker than intended.",
      );
    }
  }
  if (authenticated && config.developmentLocalIdentity !== undefined) {
    throw new Error(
      "Refusing to bind: config.mcp.developmentLocalIdentity is present alongside production authentication",
    );
  }
  // A non-loopback bind is only ever reached through an authenticated mode.
  // Stated as its own refusal rather than inferred from the branches above,
  // because this is the exact condition that must never hold.
  if (!isLoopbackHost(config.host) && !authenticated) {
    throw new Error(
      "Refusing to bind: a non-loopback interface may only be served with production token validation configured, either config.mcp.auth or config.mcp.staticBearer",
    );
  }

  const endpoint = config.publicEndpoint;
  const limits = config.rateLimits;
  const limiter = limits === undefined ? undefined : new RateLimiter(limits);
  // OAuth discovery is advertised only in OAuth mode.
  //
  // A static-bearer deployment has no authorization server to point a client at,
  // so publishing Protected Resource Metadata would name one that does not
  // exist and send a client into a flow that cannot complete. The well-known
  // paths simply do not resolve in that mode.
  const metadata =
    mode === "PRODUCTION_OAUTH" && config.auth !== undefined && endpoint !== undefined
      ? buildProtectedResourceMetadata(config.auth, endpoint)
      : undefined;
  const metadataPaths =
    metadata === undefined || endpoint === undefined
      ? []
      : protectedResourceMetadataPaths(endpoint.resourceUri);
  const metadataUrl =
    metadata === undefined || endpoint === undefined
      ? ""
      : protectedResourceMetadataUrl(endpoint.resourceUri);
  // Names the protection space without describing how it is protected. Used
  // only where there is no metadata document to point a client at.
  const challengeRealm = mode === "STATIC_BEARER" ? MCP_REALM : undefined;

  // Stateless Streamable HTTP: one McpServer and one transport per request.
  //
  // A single shared stateless transport cannot serve more than one request --
  // the second arrives at an already-initialized instance and fails. Building a
  // pair per request is the SDK's documented stateless recipe, it costs only the
  // eleven tool definitions, and it means a disconnect leaves no session state
  // behind to reconcile.
  const http: Server = createServer((request, response) => {
    handleRequest(request, response).catch(() => {
      if (!response.headersSent) {
        respondJson(response, 500, {
          category: "INTERNAL_ERROR",
          message: "Request could not be handled",
        });
      } else response.end();
    });
  });

  async function handleRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const correlationId = randomUUID();
    const origin = resolveRequestOrigin(request.headers, request.socket.remoteAddress, endpoint);
    const url = new URL(request.url ?? "/", "http://placeholder.invalid");

    const log = (
      outcome: AccessLogEntry["outcome"],
      reason?: string,
      principalId?: string,
    ): void => {
      options.accessLog?.record({
        correlationId,
        outcome,
        clientAddress: origin.clientAddress,
        ...(reason === undefined ? {} : { reason }),
        ...(principalId === undefined ? {} : { principalId }),
      });
    };

    // A credential in the query string is refused before anything else,
    // including before the path is matched: the value has already been logged by
    // whatever sits in front, so the only useful answer is to make the pattern
    // fail loudly rather than work quietly.
    // Matched case-insensitively against the names actually present. A
    // case-sensitive `has()` would let `?apiKey=` through while refusing
    // `?apikey=`, which is a check that only stops the spelling nobody uses.
    for (const name of url.searchParams.keys()) {
      if (CREDENTIAL_QUERY_PARAMETERS.includes(name.toLowerCase())) {
        log("REJECTED", "TOKEN_IN_QUERY_STRING");
        respondJson(response, 400, {
          category: "INVALID_REQUEST",
          message:
            "Credentials must not appear in the query string. Send the access token in the Authorization header.",
          correlationId,
        });
        return;
      }
    }

    // Host validation, as hardening only. A request that passes has proven
    // nothing about who is calling; every authorization check below still runs.
    if (!isAllowedHost(origin.host, endpoint)) {
      log("REJECTED", "HOST_NOT_ALLOWED");
      respondJson(response, 400, {
        category: "INVALID_REQUEST",
        message: "Unrecognised Host header",
        correlationId,
      });
      return;
    }

    // Discovery is deliberately unauthenticated: a client that cannot read the
    // metadata cannot learn where to authenticate, which would make the 401 it
    // just received unactionable.
    if (metadata !== undefined && metadataPaths.includes(url.pathname)) {
      if (limiter !== undefined && !limiter.admitUnauthenticated().allowed) {
        log("RATE_LIMITED", "UNAUTHENTICATED");
        respondJson(response, 429, { category: "TEMPORARILY_UNAVAILABLE", message: "Slow down" });
        return;
      }
      log("SERVED", "PROTECTED_RESOURCE_METADATA");
      respondJson(response, 200, metadata, {
        // Public, cacheable, and identical for every caller.
        "cache-control": "public, max-age=300",
      });
      return;
    }

    if (!url.pathname.startsWith(MCP_ENDPOINT_PATH)) {
      respondJson(response, 404, { error: "NOT_FOUND", endpoint: MCP_ENDPOINT_PATH });
      return;
    }

    /* ----------------------------- authentication ---------------------------- */

    let principal: Principal | undefined;
    if (authenticated) {
      if (limiter !== undefined && !limiter.admitUnauthenticated().allowed) {
        log("RATE_LIMITED", "UNAUTHENTICATED");
        respondJson(response, 429, { category: "TEMPORARILY_UNAVAILABLE", message: "Slow down" });
        return;
      }
      let credential: string | undefined;
      try {
        credential = readBearerCredential(request.headers.authorization);
        principal = await options.principals.resolve(credential);
      } catch (error) {
        const failure =
          error instanceof AuthorizationError
            ? error
            : new AuthorizationError("INVALID_TOKEN", "The access token is not valid");
        const status = authorizationHttpStatus(failure.reason);
        log(status === 403 ? "FORBIDDEN" : "UNAUTHORIZED", failure.reason);
        respondChallenge(response, status, failure, metadataUrl, correlationId, challengeRealm);
        return;
      }

      const admitted = limiter?.admitPrincipal(principal.principalId);
      if (admitted !== undefined && !admitted.allowed) {
        log("RATE_LIMITED", "PRINCIPAL", principal.principalId);
        respondJson(
          response,
          429,
          {
            category: "TEMPORARILY_UNAVAILABLE",
            message: "Request rate limit reached for this credential",
            correlationId,
          },
          { "retry-after": String(admitted.retryAfterSeconds) },
        );
        return;
      }
    }

    /* -------------------------------- method --------------------------------- */

    // This transport is stateless by construction: `sessionIdGenerator` is
    // undefined and a fresh server and transport are built per request. A GET
    // therefore opens a standalone SSE stream that belongs to a transport no
    // other request will ever reach, so nothing can ever be written to it. The
    // SDK's session check is disabled in stateless mode and does not catch this,
    // so the stream is held open until the client gives up -- a connection spent
    // on a message that cannot arrive.
    //
    // The specification lets a server that does not offer the stream answer 405,
    // and that is the honest answer here. Placed after authentication so an
    // anonymous caller still gets 401 and learns nothing about the endpoint.
    if (request.method === "GET") {
      log("REJECTED", "SSE_STREAM_NOT_OFFERED", principal?.principalId);
      respondJson(
        response,
        405,
        {
          category: "INVALID_REQUEST",
          message:
            "This endpoint is stateless and offers no standalone SSE stream. Send JSON-RPC messages with POST.",
          correlationId,
        },
        { allow: "POST" },
      );
      return;
    }

    /* --------------------------------- body ---------------------------------- */

    const body = await collectBody(request, config.maximumRequestBytes);
    if (body.status === "TOO_LARGE") {
      log("REJECTED", "BODY_TOO_LARGE", principal?.principalId);
      respondJson(response, 413, {
        category: "INVALID_REQUEST",
        message: `Request body exceeds the ${String(config.maximumRequestBytes)} byte limit`,
        correlationId,
      });
      return;
    }
    if (body.status === "INVALID_JSON") {
      log("REJECTED", "INVALID_JSON", principal?.principalId);
      respondJson(response, 400, {
        category: "INVALID_REQUEST",
        message: "Request body is not JSON",
        correlationId,
      });
      return;
    }

    if (principal !== undefined && limiter !== undefined && isStatusPollBody(body.value)) {
      const polls = limiter.admitStatusPoll(principal.principalId);
      if (!polls.allowed) {
        log("RATE_LIMITED", "STATUS_POLL", principal.principalId);
        respondJson(
          response,
          429,
          {
            category: "TEMPORARILY_UNAVAILABLE",
            message:
              "Status polling limit reached. A browser run takes minutes; poll less frequently.",
            correlationId,
          },
          { "retry-after": String(polls.retryAfterSeconds) },
        );
        return;
      }
    }

    /* --------------------------- scope pre-dispatch -------------------------- */

    // The specification asks for HTTP 403 with `error="insufficient_scope"` and
    // the scopes needed, so a client can step up in one round trip. That is only
    // possible before dispatch, because once the call is inside a JSON-RPC
    // envelope the answer is a tool error the client cannot step up from. All
    // the scopes an operation needs are challenged together, as the spec
    // requires -- challenging one at a time forces a round trip per scope.
    if (principal !== undefined) {
      const required = requiredScopesForRequestBody(body.value);
      const missing = required.filter((scope) => !principal.scopes.includes(scope));
      if (missing.length > 0) {
        log("FORBIDDEN", "INSUFFICIENT_SCOPE", principal.principalId);
        respondChallenge(
          response,
          403,
          new AuthorizationError("INSUFFICIENT_SCOPE", "Insufficient scope", missing),
          metadataUrl,
          correlationId,
          challengeRealm,
        );
        return;
      }
    }

    /* -------------------------------- dispatch ------------------------------- */

    const mcp = createMcpServer(options, principal);
    // Two casts, both confined to this boundary. The SDK declares optional
    // members as `T | undefined`-valued properties, which this project's
    // `exactOptionalPropertyTypes` rejects; the values are correct, only the
    // variance differs. Relaxing that option project-wide to satisfy one
    // dependency would cost every other module its strictness.
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    } as unknown as ConstructorParameters<typeof StreamableHTTPServerTransport>[0]);
    // Released when the response finishes, however it finishes.
    response.on("close", () => {
      void transport.close().catch(() => undefined);
      void mcp.close().catch(() => undefined);
    });
    log("SERVED", undefined, principal?.principalId);
    await mcp.connect(transport as unknown as Parameters<McpServer["connect"]>[0]);
    await transport.handleRequest(request, response, body.value);
  }

  if (limits !== undefined) {
    // A request that never finishes arriving must not hold a connection open
    // indefinitely. Both ceilings are needed: `headersTimeout` bounds a slow
    // header phase, `requestTimeout` bounds the whole exchange.
    http.requestTimeout = limits.requestTimeoutMs;
    http.headersTimeout = Math.min(limits.requestTimeoutMs, 30_000);
  }

  await new Promise<void>((resolve, reject) => {
    http.once("error", reject);
    http.listen(config.port, config.host, () => {
      http.removeListener("error", reject);
      resolve();
    });
  });

  // Rate-limit windows are discarded once expired. Unref'd so it never holds the
  // process open, which is what would turn a clean shutdown into a hang.
  const eviction =
    limiter === undefined
      ? undefined
      : setInterval(() => {
          limiter.evictExpired();
        }, 60_000);
  eviction?.unref();

  const shutdownGraceMs = options.shutdownGraceMs ?? limits?.shutdownGraceMs ?? 2_000;
  const address = http.address();
  const port = typeof address === "object" && address !== null ? address.port : config.port;
  let closed = false;

  return {
    host: config.host,
    port,
    endpoint: `http://${config.host}:${String(port)}${MCP_ENDPOINT_PATH}`,
    ...(endpoint === undefined ? {} : { resourceUri: endpoint.resourceUri }),
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      if (eviction !== undefined) clearInterval(eviction);
      // Stop accepting new connections, then let what is in flight finish.
      //
      // `close` alone waits for every keep-alive socket to go idle, which a
      // connected MCP client does not do on its own -- shutdown then never
      // completes. Idle sockets are dropped immediately, and anything still
      // mid-response gets a bounded grace period before the remaining sockets
      // are closed, so a slow response is not cut off but a lingering one cannot
      // hold the process open.
      await new Promise<void>((resolve) => {
        let settled = false;
        const finish = (): void => {
          if (settled) return;
          settled = true;
          clearTimeout(grace);
          resolve();
        };
        http.close(finish);
        http.closeIdleConnections();
        const grace = setTimeout(() => {
          http.closeAllConnections();
          finish();
        }, shutdownGraceMs);
        grace.unref();
      });
    },
  };
}

/**
 * Extracts the bearer credential, or reports precisely how it was malformed.
 *
 * A missing header and a malformed one are different answers: the first invites
 * authorization, the second says the client is broken. Collapsing them would
 * send a client that sent `Authorization: Basic …` around an OAuth flow it
 * already completed.
 */
function readBearerCredential(header: string | undefined): string {
  if (header === undefined || header.trim() === "") {
    throw new AuthorizationError("MISSING_CREDENTIAL", "This resource requires authorization");
  }
  const match = /^Bearer[ \t]+(?<token>[^\s]+)[ \t]*$/u.exec(header.trim());
  const token = match?.groups?.token;
  if (token === undefined) {
    throw new AuthorizationError(
      "MALFORMED_CREDENTIAL",
      "Expected an Authorization header of the form 'Bearer <token>'",
    );
  }
  return token;
}

function respondChallenge(
  response: ServerResponse,
  status: 400 | 401 | 403,
  failure: AuthorizationError,
  resourceMetadataUrl: string,
  correlationId: string,
  realm?: string,
): void {
  const headers: Record<string, string> = {};
  // A challenge is always emitted by an authenticated mode. In OAuth mode it
  // carries `resource_metadata`, which is how a client discovers where to
  // authenticate; in static-bearer mode there is no authorization server to
  // name, so it carries a realm and nothing else. Neither form describes the
  // credential, and no form of it can reveal the token.
  if (resourceMetadataUrl !== "" || realm !== undefined) {
    headers["www-authenticate"] = buildWwwAuthenticate({
      reason: failure.reason,
      ...(resourceMetadataUrl === "" ? {} : { resourceMetadataUrl }),
      ...(realm === undefined ? {} : { realm }),
      ...(failure.requiredScopes.length > 0 ? { scopes: failure.requiredScopes } : {}),
    });
  }
  respondJson(
    response,
    status,
    {
      category: status === 403 ? "FORBIDDEN" : "UNAUTHORIZED",
      // The reason code, never the token, the subject, the issuer or any
      // configured value.
      code: failure.reason,
      message: failure.message,
      correlationId,
    },
    headers,
  );
}

function respondJson(
  response: ServerResponse,
  status: number,
  payload: unknown,
  headers: Readonly<Record<string, string>> = {},
): void {
  if (response.headersSent) {
    response.end();
    return;
  }
  response.writeHead(status, { "content-type": "application/json", ...headers });
  response.end(JSON.stringify(payload));
}

type BodyResult =
  | { readonly status: "OK"; readonly value: unknown }
  | { readonly status: "TOO_LARGE" }
  | { readonly status: "INVALID_JSON" };

/**
 * Reads and parses a request body under a hard byte ceiling.
 *
 * The limit is enforced while reading rather than after, so an oversized body is
 * abandoned instead of being buffered in full first.
 */
function collectBody(request: NodeJS.ReadableStream, maximumBytes: number): Promise<BodyResult> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    request.on("data", (chunk: Buffer) => {
      if (settled) return;
      total += chunk.byteLength;
      if (total > maximumBytes) {
        settled = true;
        resolve({ status: "TOO_LARGE" });
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      if (settled) return;
      settled = true;
      const text = Buffer.concat(chunks).toString("utf8");
      if (text.trim() === "") {
        resolve({ status: "OK", value: undefined });
        return;
      }
      try {
        resolve({ status: "OK", value: JSON.parse(text) });
      } catch {
        resolve({ status: "INVALID_JSON" });
      }
    });
    request.on("error", () => {
      if (settled) return;
      settled = true;
      resolve({ status: "INVALID_JSON" });
    });
  });
}
