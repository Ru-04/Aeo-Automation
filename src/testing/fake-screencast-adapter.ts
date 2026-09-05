import {
  canonicalScreencastUrl,
  isScreencastItemUrl,
  type ScreencastAdapter,
  type ScreencastAuthenticationResult,
  type ScreencastBlockerCode,
  type ScreencastFindResult,
  type ScreencastItem,
  type ScreencastUploadRequest,
  type ScreencastUploadResult,
} from "../browser/adapters/screencast/contracts.js";

export interface FakeScreencastOptions {
  readonly folderName?: string;
  /** Simulates a profile with no session; the blocker a human must clear. */
  readonly signedOut?: boolean;
  /** Simulates the approved folder being unreachable. */
  readonly folderUnavailable?: boolean;
  /** Simulates an upload that never appears in the folder. */
  readonly neverConfirms?: boolean;
  /** Simulates two indistinguishable items with the same evidence name. */
  readonly ambiguous?: boolean;
  /** Returned instead of a valid per-item address, to exercise URL validation. */
  readonly invalidShareUrl?: string;
}

/**
 * In-memory Screencast, for tests that must never touch the real service.
 *
 * It reproduces the behaviours the upload stages depend on -- authentication as
 * a precondition, idempotency by deterministic name, folder confirmation, and
 * per-item address validation -- and records what happened so a test can assert
 * that a retry uploaded nothing.
 */
export class FakeScreencastAdapter implements ScreencastAdapter {
  private readonly items = new Map<string, ScreencastItem>();
  public uploadAttempts = 0;
  public uploadsPerformed = 0;

  public constructor(private readonly options: FakeScreencastOptions = {}) {}

  public verifyAuthentication(): Promise<ScreencastAuthenticationResult> {
    const blocked = this.precondition();
    return Promise.resolve(blocked ?? { outcome: "AUTHENTICATED" as const });
  }

  public findItem(uploadName: string): Promise<ScreencastFindResult> {
    const blocked = this.precondition();
    if (blocked !== undefined) return Promise.resolve(blocked);
    if (this.options.ambiguous === true && this.items.has(uploadName)) {
      return Promise.resolve(
        this.blocked(
          "SCREENCAST_ITEM_AMBIGUOUS",
          "The approved folder holds 2 items matching this evidence name; identity cannot be established",
        ),
      );
    }
    const item = this.items.get(uploadName);
    return Promise.resolve(
      item === undefined ? { outcome: "ABSENT" as const } : { outcome: "FOUND" as const, item },
    );
  }

  public upload(request: ScreencastUploadRequest): Promise<ScreencastUploadResult> {
    this.uploadAttempts += 1;
    const blocked = this.precondition();
    if (blocked !== undefined) return Promise.resolve(blocked);

    const existing = this.items.get(request.uploadName);
    if (existing !== undefined) {
      // The idempotency property under test: a retry reuses rather than uploads.
      return Promise.resolve({ outcome: "ALREADY_PRESENT" as const, item: existing });
    }
    if (this.options.neverConfirms === true) {
      return Promise.resolve(
        this.blocked(
          "SCREENCAST_UPLOAD_NOT_CONFIRMED",
          "The uploaded item never appeared in the approved folder",
        ),
      );
    }

    const candidate =
      this.options.invalidShareUrl ??
      `https://app.screencast.com/${Buffer.from(request.uploadName)
        .toString("base64url")
        .slice(0, 13)}`;
    if (!isScreencastItemUrl(candidate)) {
      return Promise.resolve(
        this.blocked(
          "SCREENCAST_SHARE_URL_INVALID",
          "The item address is not a per-item HTTPS Screencast URL",
        ),
      );
    }
    const item: ScreencastItem = Object.freeze({
      uploadName: request.uploadName,
      itemPath: new URL(candidate).pathname,
      shareUrl: canonicalScreencastUrl(candidate),
      folderName: this.options.folderName ?? "seo-test",
    });
    this.items.set(request.uploadName, item);
    this.uploadsPerformed += 1;
    return Promise.resolve({ outcome: "UPLOADED" as const, item });
  }

  private precondition():
    | ({ readonly outcome: "BLOCKED" } & {
        readonly code: ScreencastBlockerCode;
        readonly safeMessage: string;
      })
    | undefined {
    if (this.options.signedOut === true) {
      return this.blocked(
        "SCREENCAST_NOT_AUTHENTICATED",
        "The Screencast profile has no active session. A human must sign in at the worker; authentication is never automated.",
      );
    }
    if (this.options.folderUnavailable === true) {
      return this.blocked(
        "SCREENCAST_FOLDER_UNAVAILABLE",
        "The approved Screencast folder could not be opened",
      );
    }
    return undefined;
  }

  private blocked(
    code: ScreencastBlockerCode,
    safeMessage: string,
  ): {
    readonly outcome: "BLOCKED";
    readonly code: ScreencastBlockerCode;
    readonly safeMessage: string;
  } {
    return Object.freeze({ outcome: "BLOCKED" as const, code, safeMessage });
  }
}
