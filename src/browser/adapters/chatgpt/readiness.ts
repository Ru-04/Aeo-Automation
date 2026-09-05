import type { SelectorRegistry } from "../../selector-registry.js";
import { blocker, resolveOne } from "./helpers.js";
import type { ChatGPTDomPage } from "./dom.js";
import type {
  ChatGPTReadinessExpectation,
  ChatGPTReadinessProbe,
  ChatGPTReadinessResult,
} from "./types.js";

export class ChatGPTReadinessCapability implements ChatGPTReadinessProbe {
  public constructor(private readonly selectors: SelectorRegistry) {}

  public async assertReady(
    page: ChatGPTDomPage,
    expectation: ChatGPTReadinessExpectation,
  ): Promise<ChatGPTReadinessResult> {
    const unpinned = expectation.modelPolicy === "UNPINNED_FREE_TIER";
    if (
      !unpinned &&
      (expectation.expectedModel.trim() === "" || expectation.expectedMode.trim() === "")
    ) {
      return {
        status: "BLOCKED",
        blocker: blocker(
          "OPERATOR_REVIEW_REQUIRED",
          "REVIEW",
          "An approved ChatGPT model/mode is required before readiness can pass",
        ),
      };
    }
    const root = await this.selectors.resolve(page, "app.root");
    if (root.status !== "RESOLVED") {
      return {
        status: "BLOCKED",
        blocker: blocker(
          "BROWSER_SESSION_UNAVAILABLE",
          "HUMAN_CLEARABLE",
          "ChatGPT is unavailable",
        ),
      };
    }
    if ((await this.selectors.resolve(page, "security.warning")).status === "RESOLVED") {
      return {
        status: "BLOCKED",
        blocker: blocker(
          "BLOCKED_SECURITY_CHALLENGE",
          "HUMAN_CLEARABLE",
          "ChatGPT displayed a suspicious-activity or security warning",
        ),
      };
    }
    if ((await this.selectors.resolve(page, "auth.login")).status === "RESOLVED") {
      return {
        status: "BLOCKED",
        blocker: blocker(
          "BLOCKED_LOGIN",
          "HUMAN_CLEARABLE",
          "ChatGPT session is not authenticated",
        ),
      };
    }
    if ((await this.selectors.resolve(page, "chat.unavailable")).status === "RESOLVED") {
      return {
        status: "BLOCKED",
        blocker: blocker(
          "BROWSER_SESSION_UNAVAILABLE",
          "HUMAN_CLEARABLE",
          "ChatGPT is unavailable",
        ),
      };
    }
    const account = await this.selectors.resolve(page, "account.menu");
    if (account.status !== "RESOLVED") {
      return {
        status: "BLOCKED",
        blocker: blocker(
          "BLOCKED_LOGIN",
          "HUMAN_CLEARABLE",
          "Expected authenticated ChatGPT account controls are not visible",
        ),
      };
    }
    // Under an explicit unpinned policy the model is neither selected nor
    // verified, so the model control is not consulted at all. This account
    // exposes no model name anywhere, and reading a control that states none
    // could only produce a claim the operator did not approve. Authentication
    // and availability above are still fully enforced.
    if (unpinned) return { status: "READY" };
    const mode = await resolveOne(this.selectors, page, "mode.visible");
    if (mode === undefined) {
      return {
        status: "BLOCKED",
        blocker: blocker(
          "UI_CONTRACT_CHANGED",
          "REVIEW",
          "ChatGPT model/mode control could not be validated",
        ),
      };
    }
    const visibleMode = await mode.text();
    if (
      !visibleMode.includes(expectation.expectedModel) ||
      !visibleMode.includes(expectation.expectedMode)
    ) {
      return {
        status: "BLOCKED",
        blocker: blocker(
          "OPERATOR_REVIEW_REQUIRED",
          "REVIEW",
          "Visible ChatGPT model/mode does not match the approved configuration",
        ),
      };
    }
    return { status: "READY", visibleMode };
  }
}
