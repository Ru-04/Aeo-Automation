import type { PlatformElementBounds } from "../../platform-dom.js";
import type { Locator, Page } from "playwright";
import type { PerplexityClickMethod, PerplexityDomElement, PerplexityDomPage } from "./dom.js";

class PlaywrightPerplexityElement implements PerplexityDomElement {
  public constructor(private readonly locator: Locator) {}
  public isVisible(): Promise<boolean> {
    return this.locator.isVisible();
  }
  /**
   * The element's explicit role, falling back to the role its tag implies.
   *
   * Reading only the `role` attribute made every `expectedRole: "button"` entry
   * unsatisfiable against real markup. Perplexity renders a native `<button>`
   * for the answer's Copy control, which carries no `role` attribute, so the
   * check compared `undefined` against `"button"` and never matched. That made
   * `terminal.copy` permanently ABSENT, and since the completion quorum requires
   * `terminalAffordancePresent`, ANSWER_STABLE could never reach COMPLETE and
   * every Perplexity run timed out on a fully rendered answer.
   *
   * The ChatGPT and Gemini bridges were corrected for exactly this; Perplexity
   * was not. The unit fakes return a constructor-supplied role, which is why the
   * suite never caught it.
   */
  public async role(): Promise<string | undefined> {
    const explicit = await this.locator.getAttribute("role");
    if (explicit !== null && explicit.trim() !== "") return explicit;
    return this.locator.evaluate((element) => {
      const tag = element.tagName.toLowerCase();
      if (tag === "button") return "button";
      if (tag === "a") return element.hasAttribute("href") ? "link" : undefined;
      if (tag === "textarea") return "textbox";
      if (tag === "select") return "combobox";
      if (tag === "input") {
        const type = (element.getAttribute("type") ?? "text").toLowerCase();
        if (type === "button" || type === "submit" || type === "reset") return "button";
        if (type === "checkbox") return "checkbox";
        if (type === "radio") return "radio";
        return "textbox";
      }
      return undefined;
    });
  }
  public async text(): Promise<string> {
    return (
      await this.locator.innerText().catch(async () => (await this.locator.textContent()) ?? "")
    ).trim();
  }
  public async inputValue(): Promise<string> {
    return this.locator.evaluate((element) =>
      element instanceof HTMLTextAreaElement || element instanceof HTMLInputElement
        ? element.value
        : (element.textContent ?? ""),
    );
  }
  public pressSequentially(value: string): Promise<void> {
    return this.locator.pressSequentially(value);
  }
  public press(key: string): Promise<void> {
    return this.locator.press(key);
  }
  public click(method: PerplexityClickMethod): Promise<void> {
    return method === "JAVASCRIPT"
      ? this.locator.evaluate((element) => {
          (element as HTMLElement).click();
        })
      : this.locator.click();
  }
  public async attribute(name: string): Promise<string | undefined> {
    return (await this.locator.getAttribute(name)) ?? undefined;
  }
  public async bounds(): Promise<PlatformElementBounds | undefined> {
    const measured = await this.locator.evaluate((element) => {
      const rect = element.getBoundingClientRect();
      return { documentTop: rect.top + window.scrollY, height: rect.height };
    });
    return measured.height > 0 ? measured : undefined;
  }

  public async setAttribute(name: string, value: string | undefined): Promise<void> {
    await this.locator.evaluate(
      (element, input) => {
        if (input.value === undefined) element.removeAttribute(input.name);
        else element.setAttribute(input.name, input.value);
      },
      { name, value },
    );
  }
  public scrollHeight(): Promise<number> {
    return this.locator.evaluate((element) => element.scrollHeight);
  }
  public clientHeight(): Promise<number> {
    return this.locator.evaluate((element) => element.clientHeight);
  }
  public scrollWidth(): Promise<number> {
    return this.locator.evaluate((element) => element.scrollWidth);
  }
  public clientWidth(): Promise<number> {
    return this.locator.evaluate((element) => element.clientWidth);
  }
}

export class PlaywrightPerplexityPage implements PerplexityDomPage {
  public constructor(private readonly page: Page) {}
  public url(): string {
    return this.page.url();
  }
  /**
   * Re-renders the current address before capture.
   *
   * Perplexity streams the answer in and keeps the sources pane in a transient
   * state; capturing mid-render produced images that did not show the finished
   * conversation. A reload renders it statically, as the Gemini bridge does.
   */
  public async reload(): Promise<void> {
    await this.page.reload({ waitUntil: "domcontentloaded" });
  }

  public documentScrollHeight(): Promise<number> {
    return this.page.evaluate(() =>
      Math.max(document.documentElement.scrollHeight, document.body.scrollHeight),
    );
  }

  public viewportHeight(): Promise<number> {
    return this.page.evaluate(() => window.innerHeight);
  }

  public async screenshot(path: string): Promise<void> {
    await this.page.screenshot({ path, fullPage: true });
  }

  public async goto(url: string): Promise<void> {
    await this.page.goto(url, { waitUntil: "domcontentloaded" });
    await this.page.waitForTimeout(300);
  }
  public wait(milliseconds: number): Promise<void> {
    return this.page.waitForTimeout(milliseconds);
  }
  public frameUrls(): readonly string[] {
    return Object.freeze(this.page.frames().map((frame) => frame.url()));
  }
  public async queryAll(selector: string): Promise<readonly PerplexityDomElement[]> {
    await this.annotate();
    const locator = this.page.locator(selector);
    const count = await locator.count();
    const result: PerplexityDomElement[] = [];
    for (let index = 0; index < count; index += 1)
      result.push(new PlaywrightPerplexityElement(locator.nth(index)));
    return Object.freeze(result);
  }

  /**
   * Stamps semantic markers onto the live Perplexity DOM so the versioned
   * SelectorRegistry can address regions the product does not label itself.
   *
   * Three rules govern this function, and each exists because breaking it
   * caused a real defect:
   *
   * 1. Every user turn is stamped, never only the first. The exactly-once
   *    guarantee compares turn counts, so a capped count makes duplicate
   *    submission undetectable.
   * 2. Detection quality is recorded on <main>. When the user-turn contract
   *    cannot be positively established the page is marked `broken`, and the
   *    submission observer must treat that as ambiguous rather than as zero
   *    turns. "We could not find it" is not "it did not happen".
   * 3. The answer region is a bounded subtree, never <main>. Using <main>
   *    folded the prompt, sources, navigation and composer into the answer
   *    hash and made every link on the page look answer-associated.
   */
  private async annotate(): Promise<void> {
    await this.page.evaluate(() => {
      // A capture transaction has mutated inline styles; re-deriving geometry
      // now would stamp different elements than the ones being restored.
      if (document.documentElement.hasAttribute("data-perplexity-capture-active")) return;

      const MARKERS = [
        "data-perplexity-user-turn",
        "data-perplexity-answer",
        "data-perplexity-answer-degraded",
        "data-perplexity-turn-detection",
        "data-perplexity-conversation-scroller",
        "data-perplexity-capture-ancestor",
        "data-perplexity-sources-pane",
        "data-perplexity-source-card",
        "data-perplexity-inline-citation",
        "data-perplexity-sticky-composer",
        "data-perplexity-floating-overlay",
      ];
      for (const marker of MARKERS) {
        document.querySelectorAll(`[${marker}]`).forEach((element) => {
          element.removeAttribute(marker);
        });
      }

      const main = document.querySelector("main");
      if (!(main instanceof HTMLElement)) return;

      const isScrollable = (node: HTMLElement): boolean =>
        node.scrollHeight > node.clientHeight + 40 &&
        ["auto", "scroll"].includes(getComputedStyle(node).overflowY);

      // ---- conversation scroller -------------------------------------------
      const scrollables = [...document.querySelectorAll("body *")].filter(
        (node): node is HTMLElement =>
          node instanceof HTMLElement && node.clientHeight > 100 && isScrollable(node),
      );
      // The thread's own scroll container is named in the markup; fall back to
      // geometry only if that name disappears.
      const namedScroller = main.querySelector<HTMLElement>(".scrollable-container");
      const conversation = namedScroller ?? scrollables.find((node) => node.contains(main)) ?? main;
      conversation.setAttribute("data-perplexity-conversation-scroller", "true");

      // Every ancestor of the scroller, so capture can release the whole chain.
      //
      // Releasing only <html>, <body> and the scroller left the page exactly one
      // viewport tall: between them sit a `max-h-screen` <main>, an
      // `overflow-clip` container and several `h-dvh` wrappers, any one of which
      // clips the expanded conversation back to 720px.
      for (
        let ancestor = conversation.parentElement;
        ancestor !== null;
        ancestor = ancestor.parentElement
      ) {
        ancestor.setAttribute("data-perplexity-capture-ancestor", "true");
      }

      // ---- user turns: every one of them ------------------------------------
      // `group/user-bubble` is Perplexity's own named Tailwind group for the
      // question bubble. Live diagnostic on 2026-08-27 found exactly one per
      // exchange across three conversations, and its text is the query.
      //
      // An earlier revision counted `[role='tablist'][aria-label='Answer mode
      // tabs']` instead, on the assumption of one tab strip per exchange. The
      // diagnostic disproved that: the tab strip lives in the page header and
      // there is exactly one per page, so it stamped the header as both the
      // user turn and the answer.
      const threadContent = main.querySelector("[class*='group/thread-content']");
      const userTurns = [
        ...main.querySelectorAll<HTMLElement>(
          "[class*='group/user-bubble'], [aria-label='User query'], [data-testid*='user-query' i]",
        ),
      ].filter((node) => node.innerText.trim().length > 0);

      let detection: "semantic" | "broken";
      if (userTurns.length > 0) {
        detection = "semantic";
        userTurns.forEach((node) => {
          node.setAttribute("data-perplexity-user-turn", "true");
        });
      } else {
        // No question bubble. A conversation that has not started yet renders
        // no thread content at all, and zero turns is then the truth. If thread
        // content exists but no bubble can be found, the contract has changed
        // and the count is unknowable -- which must never be reported as zero.
        detection = threadContent === null ? "semantic" : "broken";
      }
      main.setAttribute("data-perplexity-turn-detection", detection);

      // ---- answer boundary: latest answer only ------------------------------
      // `group/final-text` is the answer prose container, confirmed by the same
      // diagnostic: one per answer, and its text is the answer body.
      const finalTexts = [...main.querySelectorAll<HTMLElement>("[class*='group/final-text']")];
      const answer =
        finalTexts[finalTexts.length - 1] ??
        main.querySelector<HTMLElement>("[aria-label='Answer']");
      if (answer !== null && answer !== undefined) {
        answer.setAttribute("data-perplexity-answer", "true");
      } else {
        // Degraded: no bounded answer region could be established. <main> is
        // stamped so completion can still observe stability, but the degraded
        // marker forces citation extraction to return UNKNOWN rather than
        // reporting page-wide links as answer citations.
        main.setAttribute("data-perplexity-answer", "true");
        main.setAttribute("data-perplexity-answer-degraded", "true");
      }

      // ---- sources and inline citations, split by the answer boundary --------
      // The answer subtree is the dividing line. Links inside it are inline
      // citations; links outside it that are not page chrome are source cards.
      //
      // This replaces a walk upward from the "Sources" heading until a
      // scrollable ancestor was found. The live diagnostic showed that walk
      // landing on the thread's own scroll container, which contains the answer
      // too -- so every answer link was excluded as "inside the sources pane"
      // and citation extraction reported zero on conversations that had 4 and 7.
      const answerRegion = answer ?? main;
      const isChrome = (node: Element): boolean =>
        node.closest("nav, footer, header, aside") !== null ||
        /more results|related|people also ask|sponsored|advertisement/iu.test(
          node.closest("div,section")?.getAttribute("aria-label") ?? "",
        );

      const answerLinks: HTMLElement[] = [];
      const sourceLinks: HTMLElement[] = [];
      for (const link of main.querySelectorAll<HTMLElement>("a[href^='http']")) {
        if (isChrome(link)) continue;
        if (answerRegion !== main && answerRegion.contains(link)) answerLinks.push(link);
        else if (answerRegion !== main) sourceLinks.push(link);
      }

      answerLinks.forEach((link) => {
        link.setAttribute("data-perplexity-inline-citation", "true");
      });
      sourceLinks.forEach((link) => {
        link.closest("div")?.setAttribute("data-perplexity-source-card", "true");
      });

      // The pane is the tightest container holding the source links and NOT the
      // answer. A candidate that contains the answer is rejected outright rather
      // than stamped, because that is the failure this logic exists to prevent.
      let sourcesPane: HTMLElement | null = null;
      const firstSource = sourceLinks[0];
      if (firstSource !== undefined) {
        let candidate: HTMLElement | null = firstSource.closest("div");
        while (candidate !== null) {
          const holdsAll = sourceLinks.every((link) => candidate?.contains(link) === true);
          if (holdsAll && !candidate.contains(answerRegion)) {
            sourcesPane = candidate;
            break;
          }
          if (candidate.contains(answerRegion)) break;
          candidate = candidate.parentElement;
        }
      }
      sourcesPane?.setAttribute("data-perplexity-sources-pane", "true");

      // ---- capture obstructions ---------------------------------------------
      const composer = main.querySelector("#ask-input");
      if (composer instanceof HTMLElement) {
        let sticky: HTMLElement | null = composer;
        while (
          sticky !== null &&
          !["sticky", "fixed"].includes(getComputedStyle(sticky).position)
        ) {
          sticky = sticky.parentElement;
        }
        (sticky ?? composer).setAttribute("data-perplexity-sticky-composer", "true");
      }
      [...main.querySelectorAll<HTMLElement>("div")]
        .filter(
          (node) =>
            /free preview of advanced search/iu.test(node.innerText) &&
            ["sticky", "fixed"].includes(getComputedStyle(node).position),
        )
        .slice(0, 1)
        .forEach((node) => {
          node.setAttribute("data-perplexity-floating-overlay", "true");
        });
    });
  }
}
