/**
 * Packages a tagged release for transfer to the deployment VM.
 *
 * Ships SOURCE at a tag, not a build. `.build/` and `node_modules/` are
 * deliberately excluded: node_modules carries platform-specific and natively
 * compiled artefacts, and a build produced on one machine and run on another is
 * a build nobody can reproduce. The VM runs `npm ci` and `npm run build`, which
 * also proves the VM's toolchain works before anything is installed as a
 * service.
 *
 * `git archive` is the source of truth for what goes in, so .gitignore decides
 * the contents: secrets, browser profiles, the queue database, run artifacts
 * and written workbooks cannot be in the package because they are not in the
 * commit.
 *
 * Refuses a dirty tree and refuses an untagged commit. A package whose contents
 * cannot be named by a tag is one nobody can match to a running deployment.
 *
 * Usage:  node scripts/pack-release.mjs [--tag v0.2.0-vm-rc1] [--out dist]
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

function git(...args) {
  return execFileSync("git", args, { encoding: "utf8" }).trim();
}

function parseArgs(argv) {
  const options = { out: "dist" };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--tag") options.tag = argv[++index];
    else if (arg === "--out") options.out = argv[++index];
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return options;
}

const options = parseArgs(process.argv.slice(2));

const dirty = git("status", "--porcelain");
if (dirty !== "") {
  throw new Error(
    `The working tree has ${String(dirty.split("\n").length)} uncommitted change(s). ` +
      "A release package must correspond to a commit.",
  );
}

const tag = options.tag ?? git("describe", "--tags", "--exact-match", "HEAD");
const commit = git("rev-list", "-n", "1", tag);
const head = git("rev-parse", "HEAD");
if (commit !== head) {
  throw new Error(`Tag ${tag} points at ${commit.slice(0, 12)}, but HEAD is ${head.slice(0, 12)}.`);
}

mkdirSync(options.out, { recursive: true });
const archivePath = resolve(join(options.out, `seo-automation-${tag}.zip`));

// `git archive` writes only tracked content at the tag.
execFileSync("git", ["archive", "--format=zip", `--prefix=seo-automation-${tag}/`, "-o", archivePath, tag]);

const bytes = readFileSync(archivePath);
const sha256 = createHash("sha256").update(bytes).digest("hex");

const manifest = {
  schemaVersion: "1",
  tag,
  commit,
  builtAt: new Date().toISOString(),
  archive: `seo-automation-${tag}.zip`,
  bytes: bytes.length,
  sha256,
  contains: "tracked source at the tag; no build output, no dependencies, no runtime data",
  vmRequirements: {
    node: JSON.parse(readFileSync("package.json", "utf8")).engines.node,
    playwright: JSON.parse(readFileSync("package.json", "utf8")).dependencies.playwright,
    // Two browsers, and both are needed. The Gemini, Perplexity and Screencast
    // profiles are registered with browserChannel "chrome", which is real
    // Google Chrome; the ChatGPT profile uses Playwright's bundled Chromium.
    // Google refuses its sign-in inside bundled Chromium, which is why the
    // channel is set at all.
    googleChrome: "required (browserChannel: chrome profiles)",
    playwrightChromium: "required (npx playwright install chromium)",
    python: "required for the workbook tools (openpyxl)",
  },
  afterUnpack: ["npm ci", "npm run build", "npm run test:unit"],
};

const manifestPath = resolve(join(options.out, `seo-automation-${tag}.manifest.json`));
writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

process.stdout.write(`${JSON.stringify({ archive: archivePath, manifest: manifestPath, sha256, bytes: bytes.length }, null, 2)}\n`);
