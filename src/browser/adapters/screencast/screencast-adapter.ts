import type { ProfileLeaseManager } from "../../../infrastructure/profile-lease-manager.js";
import type {
  BrowserSession,
  BrowserSessionManager,
  BrowserSessionPageAccessLike,
} from "./session-access.js";
import {
  canonicalScreencastUrl,
  isScreencastItemUrl,
  type ScreencastAdapter,
  type ScreencastAuthenticationResult,
  type ScreencastBlocked,
  type ScreencastBlockerCode,
  type ScreencastFindResult,
  type ScreencastItem,
  type ScreencastUploadRequest,
  type ScreencastUploadResult,
} from "./contracts.js";
import type { ScreencastAnchor, ScreencastPage, ScreencastPageResolver } from "./dom.js";

export interface ScreencastConfiguration {
  /** Absolute URL of the approved destination folder. */
  readonly folderUrl: string;
  readonly folderName: string;
  /**
   * A page a signed-OUT visitor cannot reach.
   *
   * This is the whole point of the check. `www.screencast.com` serves "Sign In"
   * and "Create an Account" to signed-in visitors too, so reading the landing
   * page produced three confident wrong answers on 2026-08-31 and asked the
   * operator to sign in twice for nothing.
   */
  readonly verifyUrl: string;
  readonly verifyTitlePattern: RegExp;
  readonly profileId: string;
  readonly clientId: string;
  readonly workspaceId: string;
  /** Owner recorded on the profile lease, for audit attribution. */
  readonly owner: string;
  readonly folderSettleMs?: number;
  readonly uploadPollIntervalMs?: number;
  readonly uploadPollCount?: number;
}

export interface PlaywrightScreencastAdapterDependencies {
  readonly sessions: BrowserSessionManager & BrowserSessionPageAccessLike;
  readonly pages: ScreencastPageResolver;
  readonly profileLeases: ProfileLeaseManager;
  readonly configuration: ScreencastConfiguration;
}

function blocked(code: ScreencastBlockerCode, safeMessage: string): ScreencastBlocked {
  return Object.freeze({ outcome: "BLOCKED" as const, code, safeMessage });
}

/**
 * Selects the one item whose card names the uploaded file.
 *
 * Exported for testing: this rule decides evidence identity, and a wrong match
 * writes someone else's link into a workbook. Two matches are an ambiguity, not
 * a tie to be broken -- the caller turns it into a blocker.
 */
export function matchItemAnchors(
  anchors: readonly ScreencastAnchor[],
  uploadName: string,
):
  | { readonly status: "FOUND"; readonly href: string }
  | { readonly status: "ABSENT" }
  | {
      readonly status: "AMBIGUOUS";
      readonly count: number;
    } {
  const matches = anchors.filter((anchor) => anchor.cardText.includes(uploadName));
  if (matches.length === 0) return { status: "ABSENT" };
  if (matches.length > 1) {
    // De-duplicate identical hrefs first: the same item can legitimately be
    // reachable through more than one anchor in the card markup.
    const hrefs = new Set(matches.map((match) => match.href));
    if (hrefs.size > 1) return { status: "AMBIGUOUS", count: hrefs.size };
  }
  const href = matches[0]?.href;
  return href === undefined ? { status: "ABSENT" } : { status: "FOUND", href };
}

/**
 * Drives Screencast through the same persistent-profile session manager every
 * platform adapter uses.
 *
 * Each operation opens and closes its own session and holds the Screencast
 * profile lease only for its duration. That costs a browser launch per stage,
 * and buys two things worth more: UPLOADED and SHARE_URL stay independently
 * resumable across processes, and the lease is never held across a stage
 * boundary where a crash would strand it.
 *
 * The platform profile's lease and the workstation lock are owned by the
 * orchestrator and are untouched here -- this adapter leases only the
 * Screencast profile, which is a different profile.
 */
export class PlaywrightScreencastAdapter implements ScreencastAdapter {
  public constructor(private readonly dependencies: PlaywrightScreencastAdapterDependencies) {}

  public async verifyAuthentication(): Promise<ScreencastAuthenticationResult> {
    return this.withPage(async (page) => {
      const authenticated = await this.assertAuthenticated(page);
      return authenticated ?? { outcome: "AUTHENTICATED" as const };
    });
  }

  public async findItem(uploadName: string): Promise<ScreencastFindResult> {
    return this.withPage(async (page) => {
      const authenticated = await this.assertAuthenticated(page);
      if (authenticated !== undefined) return authenticated;
      const opened = await this.openFolder(page);
      if (opened !== undefined) return opened;
      return this.locate(page, uploadName);
    });
  }

  public async upload(request: ScreencastUploadRequest): Promise<ScreencastUploadResult> {
    return this.withPage(async (page) => {
      const authenticated = await this.assertAuthenticated(page);
      if (authenticated !== undefined) return authenticated;
      const opened = await this.openFolder(page);
      if (opened !== undefined) return opened;

      // Idempotency: an interrupted attempt must find its own earlier upload
      // rather than creating a second copy of the same evidence.
      const existing = await this.locate(page, request.uploadName);
      if (existing.outcome === "BLOCKED") return existing;
      if (existing.outcome === "FOUND") {
        return { outcome: "ALREADY_PRESENT" as const, item: existing.item };
      }

      await page.clickUpload();
      await page.wait(this.dependencies.configuration.folderSettleMs ?? 2_500);
      await page.attachFile(request.localPath);

      // The item must reach the approved folder before any URL is read.
      const pollCount = this.dependencies.configuration.uploadPollCount ?? 60;
      const pollInterval = this.dependencies.configuration.uploadPollIntervalMs ?? 2_000;
      for (let poll = 0; poll < pollCount; poll += 1) {
        await page.wait(pollInterval);
        const found = await this.locate(page, request.uploadName);
        if (found.outcome === "BLOCKED") return found;
        if (found.outcome === "FOUND") {
          return { outcome: "UPLOADED" as const, item: found.item };
        }
      }
      return blocked(
        "SCREENCAST_UPLOAD_NOT_CONFIRMED",
        "The uploaded item never appeared in the approved folder",
      );
    });
  }

  /**
   * Resolves an item to a validated per-item address.
   *
   * The href is read from the anchor rather than by clicking and sampling the
   * current URL: a click that fails to navigate leaves the folder address in
   * place, and an earlier validator accepted it.
   */
  private async locate(page: ScreencastPage, uploadName: string): Promise<ScreencastFindResult> {
    const anchors = await page.itemAnchors();
    const match = matchItemAnchors(anchors, uploadName);
    if (match.status === "ABSENT") return { outcome: "ABSENT" };
    if (match.status === "AMBIGUOUS") {
      return blocked(
        "SCREENCAST_ITEM_AMBIGUOUS",
        `The approved folder holds ${String(match.count)} items matching this evidence name; identity cannot be established`,
      );
    }
    let absolute: string;
    try {
      absolute = new URL(match.href, this.dependencies.configuration.folderUrl).toString();
    } catch {
      return blocked(
        "SCREENCAST_SHARE_URL_INVALID",
        "The item address could not be resolved to an absolute URL",
      );
    }
    if (!isScreencastItemUrl(absolute)) {
      return blocked(
        "SCREENCAST_SHARE_URL_INVALID",
        "The item address is not a per-item HTTPS Screencast URL",
      );
    }
    const item: ScreencastItem = Object.freeze({
      uploadName,
      itemPath: new URL(absolute).pathname,
      shareUrl: canonicalScreencastUrl(absolute),
      folderName: this.dependencies.configuration.folderName,
    });
    return { outcome: "FOUND", item };
  }

  private async assertAuthenticated(page: ScreencastPage): Promise<ScreencastBlocked | undefined> {
    await page.goto(this.dependencies.configuration.verifyUrl);
    await page.wait(this.dependencies.configuration.folderSettleMs ?? 2_500);
    const title = await page.title();
    if (!this.dependencies.configuration.verifyTitlePattern.test(title)) {
      // Reported, never repaired: sign-in, OTP, CAPTCHA and consent screens are
      // never automated. A human at the worker clears this.
      return blocked(
        "SCREENCAST_NOT_AUTHENTICATED",
        "The Screencast profile has no active session. A human must sign in at the worker; authentication is never automated.",
      );
    }
    return undefined;
  }

  private async openFolder(page: ScreencastPage): Promise<ScreencastBlocked | undefined> {
    await page.goto(this.dependencies.configuration.folderUrl);
    await page.wait(this.dependencies.configuration.folderSettleMs ?? 2_500);
    const title = await page.title();
    if (!this.dependencies.configuration.verifyTitlePattern.test(title)) {
      return blocked(
        "SCREENCAST_FOLDER_UNAVAILABLE",
        "The approved Screencast folder could not be opened",
      );
    }
    return undefined;
  }

  /**
   * Runs one operation under a freshly leased Screencast session.
   *
   * The lease and the session are released in `finally` on every path, so a
   * blocker or a thrown error cannot strand the profile.
   */
  private async withPage<T>(
    operation: (page: ScreencastPage) => Promise<T | ScreencastBlocked>,
  ): Promise<T | ScreencastBlocked> {
    const { configuration, profileLeases, sessions, pages } = this.dependencies;
    const runId = `screencast-${Date.now().toString(36)}`;
    let lease;
    let session: BrowserSession | undefined;
    try {
      lease = profileLeases.acquire(configuration.profileId, runId, configuration.owner);
    } catch {
      return blocked(
        "SCREENCAST_SESSION_UNAVAILABLE",
        "The Screencast profile is already leased by another run",
      );
    }
    try {
      session = await sessions.openSession({
        clientId: configuration.clientId,
        workspaceId: configuration.workspaceId,
        runId,
        profileId: configuration.profileId,
        profileLease: lease,
      });
      if (session.state !== "AVAILABLE") {
        return blocked(
          "SCREENCAST_SESSION_UNAVAILABLE",
          "The Screencast browser session is unavailable",
        );
      }
      await sessions.pageForSession(session.sessionId);
      return await operation(await pages.resolve(session.sessionId));
    } catch {
      // Sanitized on purpose: a raw Playwright error can carry URLs, selectors
      // and profile paths that must not reach a remote caller.
      return blocked(
        "SCREENCAST_SESSION_UNAVAILABLE",
        "The Screencast session failed and requires operator review",
      );
    } finally {
      if (session !== undefined) await session.close().catch(() => undefined);
      try {
        lease.release();
      } catch {
        // A lease already released by a crashed peer is not this run's problem;
        // refusing to release someone else's lease is the safe behaviour.
      }
    }
  }
}
