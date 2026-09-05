import type { McpRateLimitConfig } from "../../domain/auth.js";

export type RateLimitScope = "UNAUTHENTICATED" | "PRINCIPAL" | "STATUS_POLL";

export interface RateLimitDecision {
  readonly allowed: boolean;
  readonly scope: RateLimitScope;
  /** Seconds a caller should wait, for the `Retry-After` header. */
  readonly retryAfterSeconds: number;
}

interface Window {
  count: number;
  resetAt: number;
}

const WINDOW_MS = 60_000;

/**
 * Fixed-window request limiting, keyed on the authenticated principal.
 *
 * **Not keyed on the source address**, and that is the point. Requests from
 * Claude originate from shared Anthropic infrastructure (`160.79.104.0/21`), so
 * an address identifies neither a user nor a tenant: an address-only limiter
 * would either throttle every user of the connector together or, sized to
 * accommodate them all, throttle nobody. The principal is the only unit of
 * attribution that means anything here.
 *
 * The unauthenticated bucket is the exception, and it is deliberately **global**
 * rather than per-address: before a token is validated there is no trustworthy
 * key to bucket on, so the only honest limit is one on the whole pre-auth
 * surface.
 *
 * A fixed window rather than a token bucket: the burst it permits at a window
 * boundary is bounded and understood, and the state is one integer per
 * principal, which matters because the map is keyed by a value an operator
 * provisions rather than one a caller invents.
 */
export class RateLimiter {
  private readonly windows = new Map<string, Window>();
  private unauthenticated: Window = { count: 0, resetAt: 0 };

  public constructor(
    private readonly limits: McpRateLimitConfig,
    private readonly now: () => number = () => Date.now(),
  ) {}

  /** Consumes one unit from the pre-authentication budget. */
  public admitUnauthenticated(): RateLimitDecision {
    const at = this.now();
    if (at >= this.unauthenticated.resetAt) {
      this.unauthenticated = { count: 0, resetAt: at + WINDOW_MS };
    }
    this.unauthenticated.count += 1;
    const allowed = this.unauthenticated.count <= this.limits.unauthenticatedRequestsPerMinute;
    return {
      allowed,
      scope: "UNAUTHENTICATED",
      retryAfterSeconds: retryAfter(this.unauthenticated.resetAt, at),
    };
  }

  /**
   * Consumes one unit from a principal's general budget.
   *
   * Charged immediately after authentication and before the body is read, so an
   * authenticated caller cannot spend the server's buffer budget faster than
   * their request budget allows.
   */
  public admitPrincipal(principalId: string): RateLimitDecision {
    const at = this.now();
    const window = this.consume(`req:${principalId}`, at);
    return {
      allowed: window.count <= this.limits.requestsPerMinutePerPrincipal,
      scope: "PRINCIPAL",
      retryAfterSeconds: retryAfter(window.resetAt, at),
    };
  }

  /**
   * Consumes one unit from a principal's status-polling budget.
   *
   * Charged *in addition to* the general budget, never instead of it, so making
   * every request a status poll does not escape the general ceiling. Polling is
   * the cheap loop a client falls into while waiting for a browser run that
   * takes minutes, so it gets its own tighter number.
   */
  public admitStatusPoll(principalId: string): RateLimitDecision {
    const at = this.now();
    const window = this.consume(`status:${principalId}`, at);
    return {
      allowed: window.count <= this.limits.statusPollsPerMinutePerPrincipal,
      scope: "STATUS_POLL",
      retryAfterSeconds: retryAfter(window.resetAt, at),
    };
  }

  /**
   * Discards windows that have expired.
   *
   * Called on a timer by the server. Without it the map grows once per
   * provisioned principal and never shrinks -- bounded, but there is no reason
   * to hold state for a principal that stopped calling an hour ago.
   */
  public evictExpired(): void {
    const at = this.now();
    for (const [key, window] of this.windows) {
      if (at >= window.resetAt) this.windows.delete(key);
    }
  }

  private consume(key: string, at: number): Window {
    const existing = this.windows.get(key);
    if (existing === undefined || at >= existing.resetAt) {
      const fresh: Window = { count: 1, resetAt: at + WINDOW_MS };
      this.windows.set(key, fresh);
      return fresh;
    }
    existing.count += 1;
    return existing;
  }
}

function retryAfter(resetAt: number, at: number): number {
  return Math.max(1, Math.ceil((resetAt - at) / 1000));
}

export interface QueueDepthReader {
  /** Non-terminal jobs created by this principal, across the whole installation. */
  countActiveForPrincipal(clientId: string, workspaceId: string, principalId: string): number;
  /** Non-terminal jobs across every tenant. */
  countActiveGlobally(): number;
}

export type QueueAdmission =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: "PRINCIPAL_QUEUE_FULL" | "GLOBAL_QUEUE_FULL" };

/**
 * Decides whether another job may be queued.
 *
 * Two ceilings rather than one. The per-principal ceiling stops a single caller
 * filling the queue; the global ceiling stops several from doing it together.
 * Both are checked before enqueue rather than at claim time, because a job that
 * is accepted and then never runnable has already told the caller something
 * untrue.
 */
export function admitQueuedJob(
  limits: McpRateLimitConfig,
  reader: QueueDepthReader,
  principal: {
    readonly clientId: string;
    readonly workspaceId: string;
    readonly principalId: string;
  },
): QueueAdmission {
  if (reader.countActiveGlobally() >= limits.queuedJobsGlobal) {
    return { allowed: false, reason: "GLOBAL_QUEUE_FULL" };
  }
  const mine = reader.countActiveForPrincipal(
    principal.clientId,
    principal.workspaceId,
    principal.principalId,
  );
  if (mine >= limits.queuedJobsPerPrincipal) {
    return { allowed: false, reason: "PRINCIPAL_QUEUE_FULL" };
  }
  return { allowed: true };
}
