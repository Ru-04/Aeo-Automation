/**
 * The narrow browser surface the Screencast adapter needs.
 *
 * Item matching is deliberately NOT expressed here as a query. The adapter reads
 * the raw anchor/card pairs and decides in TypeScript, so the matching rule --
 * including the duplicate detection that turns an ambiguous folder into a
 * blocker -- is unit-testable without a browser.
 */

/** One candidate library item: its root-level path and the visible card text. */
export interface ScreencastAnchor {
  /** The anchor's own href, e.g. `/iTBwOfILiVuOZ`. */
  readonly href: string;
  /**
   * Text of the nearest ancestor that actually carries a label.
   *
   * Screencast shows an item's name in its card, not in the anchor: the anchor's
   * own text is a counter ("0", "3"). Matching on anchor text therefore finds
   * nothing, which is what made an earlier lookup fall through to `page.url()`.
   */
  readonly cardText: string;
}

export interface ScreencastPage {
  goto(url: string): Promise<void>;
  currentUrl(): string;
  title(): Promise<string>;
  wait(milliseconds: number): Promise<void>;
  /** Every root-level item anchor in the open folder, with its card text. */
  itemAnchors(): Promise<readonly ScreencastAnchor[]>;
  /** Clicks the folder's Upload control, which is what creates the file input. */
  clickUpload(): Promise<void>;
  /**
   * Attaches a file to the upload input.
   *
   * This is the operation that was a HARD BLOCKER under Playwright MCP's
   * extension mode ("Not allowed" at the CDP level) and that a persistent
   * context lifts.
   */
  attachFile(localPath: string): Promise<void>;
}

export interface ScreencastPageResolver {
  resolve(sessionId: string): Promise<ScreencastPage>;
}
