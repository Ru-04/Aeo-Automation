/**
 * The evidence-hosting boundary.
 *
 * Screencast is driven through the same persistent-profile Playwright session
 * manager as every platform adapter. It is expressed as a port so the upload
 * stages can be tested without a browser, and so nothing above this line knows
 * anything about the site's DOM.
 */

export type ScreencastBlockerCode =
  /** No session. Only a human at the worker can fix it; sign-in is never automated. */
  | "SCREENCAST_NOT_AUTHENTICATED"
  /** The approved folder could not be opened, so an upload would land somewhere unknown. */
  | "SCREENCAST_FOLDER_UNAVAILABLE"
  /** The file was sent but the item never appeared in the approved folder. */
  | "SCREENCAST_UPLOAD_NOT_CONFIRMED"
  /** More than one item matches the deterministic name, so identity is not established. */
  | "SCREENCAST_ITEM_AMBIGUOUS"
  /** The item's address is not a per-item HTTPS Screencast URL. */
  | "SCREENCAST_SHARE_URL_INVALID"
  /** The browser or profile could not be opened at all. */
  | "SCREENCAST_SESSION_UNAVAILABLE";

/** One confirmed item in the approved folder. Carries no account or browser data. */
export interface ScreencastItem {
  /** The deterministic file name the item was uploaded under. */
  readonly uploadName: string;
  /** The item's own root-level path, e.g. `/iTBwOfILiVuOZ`. */
  readonly itemPath: string;
  /** Canonical per-item HTTPS address, already validated. */
  readonly shareUrl: string;
  readonly folderName: string;
}

export type ScreencastBlocked = {
  readonly outcome: "BLOCKED";
  readonly code: ScreencastBlockerCode;
  /** Operator-safe text. Never a raw error, URL query, DOM excerpt or account label. */
  readonly safeMessage: string;
};

export type ScreencastAuthenticationResult =
  { readonly outcome: "AUTHENTICATED" } | ScreencastBlocked;

export type ScreencastFindResult =
  | { readonly outcome: "FOUND"; readonly item: ScreencastItem }
  | { readonly outcome: "ABSENT" }
  | ScreencastBlocked;

export type ScreencastUploadResult =
  | { readonly outcome: "UPLOADED"; readonly item: ScreencastItem }
  /**
   * The deterministic name was already present, so the existing item is reused.
   *
   * This is what makes an interrupted run safe to retry: a second attempt finds
   * its own earlier upload rather than creating a duplicate.
   */
  | { readonly outcome: "ALREADY_PRESENT"; readonly item: ScreencastItem }
  | ScreencastBlocked;

export interface ScreencastUploadRequest {
  /**
   * Absolute path of the file to upload.
   *
   * Screencast names the item after the file, so this file must already carry
   * the deterministic upload name.
   */
  readonly localPath: string;
  readonly uploadName: string;
}

export interface ScreencastAdapter {
  /**
   * Proves a session exists by reaching a page a signed-out visitor cannot.
   *
   * Reading a landing page is not a check: `www.screencast.com` serves "Sign In"
   * to signed-in visitors too, which produced three confident wrong answers on
   * 2026-08-31. The discriminator is reaching the library itself.
   */
  verifyAuthentication(): Promise<ScreencastAuthenticationResult>;

  /** Looks for an item by its deterministic upload name in the approved folder. */
  findItem(uploadName: string): Promise<ScreencastFindResult>;

  /** Uploads, confirming the item reaches the approved folder before returning. */
  upload(request: ScreencastUploadRequest): Promise<ScreencastUploadResult>;
}

const RESERVED_PATH_SEGMENTS = Object.freeze([
  "folder",
  "myprofile",
  "teams",
  "trash",
  "account",
  "login",
  "signin",
]);

/**
 * Whether a value is one ITEM's address, never the library's or a folder's.
 *
 * Confirmed live 2026-08-31: an item anchor carries `href="/TOvVI66AkP5TY"`, so
 * a single root-level path segment is the item shape. An earlier check accepted
 * any HTTPS Screencast host, so when a click failed to navigate, the folder
 * address was recorded as per-item evidence and three rows stored the same link.
 * Writing that into a workbook is worse than writing nothing, because it looks
 * valid.
 */
export function isScreencastItemUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== "https:") return false;
  const host = url.hostname.replace(/^www\./u, "").toLowerCase();
  if (host !== "screencast.com" && !host.endsWith(".screencast.com")) return false;
  const segments = url.pathname.split("/").filter((segment) => segment.length > 0);
  if (segments.length !== 1) return false;
  const segment = segments[0];
  if (segment === undefined) return false;
  return !RESERVED_PATH_SEGMENTS.includes(segment.toLowerCase());
}

/** The item address without the per-view query parameters. */
export function canonicalScreencastUrl(value: string): string {
  const url = new URL(value);
  url.search = "";
  url.hash = "";
  return url.toString();
}
