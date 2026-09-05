/**
 * Read-only probe of Gemini's citation chips.
 *
 * An earlier probe asked only for `model-response a[href]`, found none, and
 * concluded Gemini renders sources as inert text. The operator's screenshot
 * shows otherwise: the "totalimageworks.com" chips are interactive source
 * citations that reveal a titled link card. So the URL is in the DOM somewhere
 * this query never looked -- a different element, an attribute, or a subtree
 * outside `model-response`.
 *
 * This dumps the full structure around every chip so the real extraction target
 * can be identified from evidence instead of assumed.
 *
 * Uploads nothing, submits nothing, types nothing.
 *
 * Usage:  GEMINI_DIAGNOSTIC_URL=<durable /app/ url> \
 *         node scripts/diagnose-gemini-citation-chips.mjs
 */

import { writeFileSync } from "node:fs";
import { resolve } from "node:path";

import { PlaywrightBrowserSessionManager } from "../.build/src/browser/playwright-session-manager.js";
import { defaultRuntimeConfig } from "../.build/src/config/runtime-config.js";
import { ProfileLeaseManager } from "../.build/src/infrastructure/profile-lease-manager.js";
import { ProfileRegistry } from "../.build/src/persistence/profile-registry.js";
import {
  initializeClientWorkspaceStorage,
  resolveClientWorkspaceStorage,
} from "../.build/src/persistence/storage-layout.js";

const TARGET = process.env.GEMINI_DIAGNOSTIC_URL;
const OUT = resolve("artifacts", "gemini-citation-chips-diagnostic.json");
const log = (line) => process.stdout.write(`${line}\n`);

async function main() {
  if (TARGET === undefined) throw new Error("GEMINI_DIAGNOSTIC_URL is required");
  const config = defaultRuntimeConfig();
  const layout = resolveClientWorkspaceStorage(config, "user", "main");
  initializeClientWorkspaceStorage(layout);
  const profiles = new ProfileRegistry(layout);
  const leases = new ProfileLeaseManager(profiles);
  const sessions = new PlaywrightBrowserSessionManager(profiles, config.browser);
  const lease = leases.acquire("gemini-user-profile", "gemini-citation-chips", "prober");

  const report = { observedAt: new Date().toISOString(), url: TARGET };
  let session;
  try {
    session = await sessions.openSession({
      clientId: "user",
      workspaceId: "main",
      runId: "gemini-citation-chips",
      profileId: "gemini-user-profile",
      profileLease: lease,
    });
    const page = await sessions.pageForSession(session.sessionId);
    await page.goto(TARGET, { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(9000);

    report.scan = await page.evaluate(() => {
      const out = { anchorsWholeDocument: [], chips: [], customElements: [] };

      // 1. Every anchor anywhere on the page that points at a real site.
      out.anchorsWholeDocument = [...document.querySelectorAll("a[href]")]
        .map((a) => ({ href: a.getAttribute("href"), text: (a.textContent ?? "").trim().slice(0, 60) }))
        .filter((a) => /^https?:/iu.test(a.href ?? ""))
        .filter((a) => !/google\.com|gstatic|youtube/iu.test(a.href ?? ""))
        .slice(0, 40);

      // 2. Anything whose text is the domain: report its whole ancestor chain
      //    with every attribute, so a URL held in an attribute is visible.
      const describe = (el) => ({
        tag: el.tagName.toLowerCase(),
        attrs: Object.fromEntries(
          [...el.attributes].map((attribute) => [
            attribute.name,
            attribute.value.length > 200 ? `${attribute.value.slice(0, 200)}...` : attribute.value,
          ]),
        ),
      });
      const leaves = [...document.querySelectorAll("*")].filter(
        (el) => el.children.length === 0 && /totalimageworks/iu.test(el.textContent ?? ""),
      );
      for (const leaf of leaves.slice(0, 6)) {
        const chain = [];
        let node = leaf;
        for (let hop = 0; hop < 7 && node !== null; hop += 1) {
          chain.push(describe(node));
          node = node.parentElement;
        }
        out.chips.push({ text: (leaf.textContent ?? "").trim(), chain });
      }

      // 3. Custom elements present inside the answer, which is where Angular
      //    tends to park a citation component.
      const answer = document.querySelector("model-response");
      if (answer !== null) {
        out.customElements = [
          ...new Set(
            [...answer.querySelectorAll("*")]
              .map((el) => el.tagName.toLowerCase())
              .filter((tag) => tag.includes("-")),
          ),
        ];
      }
      return out;
    });

    log(`site anchors in whole document: ${report.scan.anchorsWholeDocument.length}`);
    for (const anchor of report.scan.anchorsWholeDocument)
      log(`   ${anchor.href}  ${JSON.stringify(anchor.text)}`);
    log(`\ncustom elements inside model-response: ${report.scan.customElements.join(", ")}`);
    log(`\nchips found: ${report.scan.chips.length}`);
    if (report.scan.chips[0] !== undefined) {
      log("first chip ancestor chain:");
      for (const level of report.scan.chips[0].chain)
        log(`   <${level.tag}> ${JSON.stringify(level.attrs)}`);
    }
  } finally {
    if (session !== undefined) await session.close();
    lease.release();
    log("\nBrowser closed, lease released.");
  }

  writeFileSync(OUT, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  log(`Written to ${OUT}`);
}

main().catch((error) => {
  process.stderr.write(`${String(error?.stack ?? error)}\n`);
  process.exitCode = 1;
});
