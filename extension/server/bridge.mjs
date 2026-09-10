#!/usr/bin/env node
/**
 * A stdio-to-Streamable-HTTP bridge for the SEO Automation MCP server.
 *
 * Claude Desktop speaks MCP over stdio. The application speaks MCP over
 * Streamable HTTP on loopback. This file is the whole of what sits between
 * them, and it is deliberately the smallest thing that can: it moves JSON-RPC
 * messages across, adds the Authorization header, and does nothing else.
 *
 * WHAT THIS FILE MUST NEVER BECOME
 * There is no tool defined here, no schema, no retry policy, no cache and no
 * business rule. Every tool Claude sees is the application's, forwarded
 * verbatim, because a tool defined in a bridge is a capability the application's
 * scope checks, audit log and approval gates never see. If a behaviour is
 * missing, it belongs in the application, not here.
 *
 * It also drives no browser. It cannot: it holds no Playwright, opens no page
 * and knows no platform. The application performs every browser action itself,
 * in the worker process, and that boundary is what this file exists to keep.
 *
 * THE CREDENTIAL
 * The token arrives in the environment from Claude Desktop's secure storage,
 * is held in memory for the life of the process, and is written to exactly one
 * place: the Authorization header of a request to the configured loopback
 * endpoint. It is never printed, never logged, never written to disk, and every
 * diagnostic this file emits passes through `redact` first.
 *
 * Zero dependencies, on purpose. A bridge that carries a credential should be
 * short enough to read in full.
 */

import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

/* -------------------------------------------------------------------------- */
/* Endpoint safety                                                            */
/* -------------------------------------------------------------------------- */

/**
 * Accepts only a literal loopback address.
 *
 * A hostname is refused even when it is `localhost`. A hostname has to be
 * resolved, resolution is not this process's to control, and a bearer token
 * forwarded to whatever an entry in `hosts` or a DNS answer happens to name is
 * a token sent somewhere nobody chose. An IP literal cannot be redirected.
 *
 * The whole point of the loopback rule is that the credential never leaves the
 * machine, so this is checked before any request is made rather than trusted
 * from configuration.
 */
export function assertLoopbackEndpoint(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`The MCP endpoint is not a valid URL: ${String(raw)}`);
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`The MCP endpoint must be http or https, not ${url.protocol}`);
  }

  const host = url.hostname.toLowerCase();
  // `new URL` keeps IPv6 hosts in brackets.
  const isIpv6Loopback = host === "[::1]" || host === "::1";
  const isIpv4Loopback = /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/u.test(host);

  if (!isIpv4Loopback && !isIpv6Loopback) {
    throw new Error(
      // Deliberately avoids the literal phrase "bearer <word>": `redact` treats
      // that sequence as a credential, and a refusal the operator cannot read
      // is a refusal they cannot act on.
      `Refusing to connect to ${host}: this bridge forwards a credential and may only ` +
        `reach a loopback address given as a literal, such as 127.0.0.1. ` +
        `A hostname (including "localhost") is refused because resolving it could point ` +
        `the credential somewhere it was never meant to go.`,
    );
  }
  return url;
}

/* -------------------------------------------------------------------------- */
/* Redaction                                                                  */
/* -------------------------------------------------------------------------- */

const AUTHORIZATION_LINE = /(authorization\s*[:=]\s*)(?:bearer\s+)?\S+/giu;
const BEARER_ANYWHERE = /\bbearer\s+[A-Za-z0-9._~+/-]+=*/giu;

/**
 * Removes anything credential-shaped from text that is about to be emitted.
 *
 * Two layers, because they fail differently. The exact-value pass catches the
 * token this process holds wherever it appears -- inside a URL, a quoted
 * message, a stack frame. The pattern pass catches a credential this process
 * never saw, such as one echoed by a proxy in an error body. Neither alone is
 * enough: the first misses other people's secrets, the second misses a token
 * that happens not to look like one.
 */
export function redact(text, token) {
  let output = typeof text === "string" ? text : String(text);
  if (typeof token === "string" && token.length >= 8) {
    // Split/join rather than a built regex: a token is arbitrary bytes and could
    // otherwise be interpreted as a pattern.
    output = output.split(token).join("[redacted]");
  }
  output = output.replace(AUTHORIZATION_LINE, "$1[redacted]");
  output = output.replace(BEARER_ANYWHERE, "Bearer [redacted]");
  return output;
}

/* -------------------------------------------------------------------------- */
/* Streamable HTTP                                                            */
/* -------------------------------------------------------------------------- */

/**
 * Pulls JSON-RPC payloads out of a Server-Sent Events body.
 *
 * The application answers a request over SSE and a transport-level refusal as
 * plain JSON, so both shapes are read here rather than at each call site.
 */
export function parseSsePayloads(body) {
  if (typeof body !== "string" || body.trim() === "") return [];
  const payloads = [];
  for (const line of body.split("\n")) {
    const trimmed = line.replace(/\r$/u, "");
    if (!trimmed.startsWith("data:")) continue;
    const value = trimmed.slice("data:".length).trim();
    if (value !== "") payloads.push(value);
  }
  if (payloads.length === 0 && body.trimStart().startsWith("{")) payloads.push(body.trim());
  return payloads;
}

/** True when the message (or any message in a batch) expects a reply. */
export function expectsResponse(message) {
  const list = Array.isArray(message) ? message : [message];
  return list.some(
    (entry) => entry !== null && typeof entry === "object" && entry.id !== undefined,
  );
}

/** The id a synthesized error must carry so the client can match it. */
function firstId(message) {
  const list = Array.isArray(message) ? message : [message];
  for (const entry of list) {
    if (entry !== null && typeof entry === "object" && entry.id !== undefined) return entry.id;
  }
  return null;
}

/* -------------------------------------------------------------------------- */
/* The bridge                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * JSON-RPC error codes emitted by the bridge itself.
 *
 * Distinct from anything the application returns, so a failure that belongs to
 * the bridge is never mistaken for one the application reported.
 */
const BRIDGE_ERROR = -32010;

export function createBridge(options) {
  const endpoint = assertLoopbackEndpoint(options.endpoint);
  const token = options.token;
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const stdout = options.stdout;
  const stderr = options.stderr;

  /**
   * Negotiated at initialize and echoed afterwards.
   *
   * The application validates `MCP-Protocol-Version` when present and answers
   * 400 for a version it does not support, so sending back exactly what it
   * negotiated is the only value guaranteed to be accepted.
   */
  let protocolVersion;
  /**
   * Only ever set if a server issues one.
   *
   * This application is stateless and issues none. Echoing it when present costs
   * three lines and is the difference between a bridge that works here and one
   * that works against any conformant server.
   */
  let sessionId;

  let closed = false;
  /** In-flight forwards, so shutdown can wait for them rather than cutting them off. */
  const pending = new Set();

  function write(line) {
    // stdout carries JSON-RPC and nothing else. A stray diagnostic here would
    // be parsed by the client as a malformed message.
    stdout.write(`${line}\n`);
  }

  function diagnose(message) {
    stderr.write(`${redact(message, token)}\n`);
  }

  function emitError(message, code, text) {
    if (!expectsResponse(message)) {
      diagnose(`[bridge] ${text}`);
      return;
    }
    write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: firstId(message),
        error: { code, message: redact(text, token) },
      }),
    );
  }

  async function forward(raw, message) {
    const headers = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      // The one place the credential is used, on a request to an endpoint
      // already proven to be a loopback literal.
      authorization: `Bearer ${token}`,
    };
    if (protocolVersion !== undefined) headers["mcp-protocol-version"] = protocolVersion;
    if (sessionId !== undefined) headers["mcp-session-id"] = sessionId;

    let response;
    try {
      response = await fetchImpl(endpoint.href, { method: "POST", headers, body: raw });
    } catch (error) {
      // The cause of a fetch failure can carry the request, and the request
      // carries the header. Only the type and a fixed hint are surfaced.
      emitError(
        message,
        BRIDGE_ERROR,
        `Cannot reach the SEO Automation MCP server at ${endpoint.origin}${endpoint.pathname}. ` +
          `Is it running? (${error instanceof Error ? error.name : "network error"})`,
      );
      return;
    }

    const issued = response.headers.get("mcp-session-id");
    if (issued !== null && issued !== "") sessionId = issued;

    if (response.status === 202) return;

    const body = await response.text();

    if (!response.ok) {
      // The application's own refusals are already sanitized and actionable, so
      // they are passed through rather than replaced -- but they still go
      // through `redact`, because this is the one path where text the bridge did
      // not write reaches the client.
      let detail = body.trim();
      if (detail.length > 600) detail = `${detail.slice(0, 600)}...`;
      const label =
        response.status === 401 || response.status === 403
          ? "The SEO Automation MCP server rejected the credential. Check the bearer token " +
            "in the extension's settings; the token itself is never shown here."
          : `The SEO Automation MCP server returned HTTP ${String(response.status)}.`;
      emitError(message, BRIDGE_ERROR, `${label} ${detail}`);
      return;
    }

    for (const payload of parseSsePayloads(body)) {
      // Captured, not rewritten. The bridge must not alter a single field of a
      // tool listing or a tool result.
      if (protocolVersion === undefined) {
        try {
          const parsed = JSON.parse(payload);
          const negotiated = parsed?.result?.protocolVersion;
          if (typeof negotiated === "string") protocolVersion = negotiated;
        } catch {
          /* Not our business: forward whatever the server said. */
        }
      }
      write(payload);
    }
  }

  function handleLine(line) {
    const raw = line.trim();
    if (raw === "") return;

    let message;
    try {
      message = JSON.parse(raw);
    } catch {
      diagnose("[bridge] Discarded a line from the client that was not JSON.");
      return;
    }

    const task = forward(raw, message)
      .catch((error) => {
        emitError(
          message,
          BRIDGE_ERROR,
          `The bridge failed to forward a message (${error instanceof Error ? error.name : "error"}).`,
        );
      })
      .finally(() => pending.delete(task));
    pending.add(task);
  }

  const reader = createInterface({ input: options.stdin, crlfDelay: Infinity });
  reader.on("line", handleLine);

  const finished = new Promise((resolve) => {
    reader.once("close", () => {
      void (async () => {
        // Let what is in flight finish. A response abandoned mid-forward is a
        // request the client will wait on forever.
        await Promise.allSettled([...pending]);
        closed = true;
        resolve();
      })();
    });
  });

  return {
    endpoint,
    get closed() {
      return closed;
    },
    /** Resolves once stdin has ended and every in-flight forward has settled. */
    finished,
    /** Stops reading. In-flight forwards still settle. */
    close() {
      reader.close();
      return finished;
    },
  };
}

/* -------------------------------------------------------------------------- */
/* Entry point                                                                */
/* -------------------------------------------------------------------------- */

export async function main(env = process.env) {
  const endpoint = env.SEO_MCP_ENDPOINT ?? "http://127.0.0.1:3000/mcp";
  const token = env.SEO_MCP_TOKEN ?? "";

  if (token.trim() === "") {
    // Fails closed and says what to do, without hinting at any value.
    process.stderr.write(
      "[bridge] No bearer token is configured. Open Claude Desktop settings, find the " +
        "SEO Automation extension, and set the bearer token. The extension cannot start " +
        "without it.\n",
    );
    process.exitCode = 2;
    return;
  }

  let bridge;
  try {
    bridge = createBridge({
      endpoint,
      token: token.trim(),
      stdin: process.stdin,
      stdout: process.stdout,
      stderr: process.stderr,
    });
  } catch (error) {
    process.stderr.write(
      `[bridge] ${redact(error instanceof Error ? error.message : String(error), token)}\n`,
    );
    process.exitCode = 2;
    return;
  }

  process.stderr.write(
    `[bridge] Forwarding MCP over stdio to ${bridge.endpoint.origin}${bridge.endpoint.pathname}. ` +
      "Every tool comes from the application; this bridge defines none.\n",
  );

  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.once(signal, () => {
      void bridge.close();
    });
  }

  await bridge.finished;
}

/**
 * Runs only when this file is the process entry point.
 *
 * Compared against argv rather than gated by an environment variable: a test
 * that forgot to set the variable would import this module and block forever on
 * the real stdin, and a hang is the least debuggable way for a test to fail.
 * `import.meta.main` would be neater but does not exist on every Node version
 * this project supports.
 */
const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  await main();
}
