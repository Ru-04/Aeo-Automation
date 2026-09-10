import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

/**
 * Keeps the Claude skill in `skill/` honest about the application it drives.
 *
 * The skill is a document, not code, so nothing else would ever fail when it
 * drifts. That matters more here than it usually would: the skill is read by a
 * model and acted on for a non-technical operator who has no way to know that a
 * named operation does not exist, that a parameter was invented, or that an
 * approval gate quietly went missing. The failure would look like a working run
 * that measured the wrong thing.
 *
 * So every claim the skill makes about the MCP surface is compared against
 * `scripts/mcp-surface-manifest.json` -- the same manifest
 * `tests/mcp-surface-manifest.test.ts` compares against the running server, and
 * `scripts/Validate-McpProtocol.ps1` compares against a live one. The chain is:
 * server -> manifest -> skill.
 */

const SKILL_ROOT = fileURLToPath(new URL("../../skill/", import.meta.url));
const MANIFEST_PATH = fileURLToPath(
  new URL("../../scripts/mcp-surface-manifest.json", import.meta.url),
);

interface ManifestTool {
  readonly name: string;
  readonly inputSchema: {
    readonly properties: Readonly<Record<string, unknown>>;
    readonly required?: readonly string[];
  };
}

interface Manifest {
  readonly toolCount: number;
  readonly tools: readonly ManifestTool[];
}

function manifest(): Manifest {
  return JSON.parse(readFileSync(MANIFEST_PATH, "utf8")) as Manifest;
}

function walk(directory: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(directory)) {
    const path = join(directory, entry);
    if (statSync(path).isDirectory()) found.push(...walk(path));
    else found.push(path);
  }
  return found.sort();
}

const FILES = walk(SKILL_ROOT);

function relative(path: string): string {
  return path.slice(SKILL_ROOT.length).replaceAll("\\", "/");
}

function read(name: string): string {
  return readFileSync(join(SKILL_ROOT, name), "utf8");
}

const SKILL_MD = read("SKILL.md");
const OPERATIONS_MD = read(join("references", "mcp-operations.md"));

const MARKDOWN = FILES.filter((path) => path.endsWith(".md"));
const ALL_TEXT = MARKDOWN.map((path) => readFileSync(path, "utf8")).join("\n");

/* ------------------------------ the surface ------------------------------ */

test("the skill names all eleven MCP operations and no others", () => {
  const { tools, toolCount } = manifest();
  assert.equal(toolCount, 11);
  assert.equal(tools.length, 11);

  for (const tool of tools) {
    assert.ok(
      SKILL_MD.includes(tool.name),
      `SKILL.md never names ${tool.name}, so a reader who opens nothing else misses it`,
    );
    assert.ok(
      OPERATIONS_MD.includes(`## `) && OPERATIONS_MD.includes(tool.name),
      `references/mcp-operations.md never documents ${tool.name}`,
    );
  }

  // Anything shaped like one of this application's operation names, that is not
  // one of the eleven, is a call that would fail.
  const known = new Set(tools.map((tool) => tool.name));
  const shaped =
    /\b(?:upload|inspect|create|approve|check|start|get|resume|download|cancel|list|write|update|classify)_[a-z_]+\b/gu;
  const invented = new Set<string>();
  for (const match of ALL_TEXT.matchAll(shaped)) {
    if (!known.has(match[0])) invented.add(match[0]);
  }
  assert.deepEqual([...invented], [], "the skill names operations the application does not offer");
});

test("obsolete tool and script names are gone", () => {
  const obsolete = [
    "inspect_workbook.py",
    "classify_citations.py",
    "update_workbook.py",
    "checkpoint.py",
    "execution_key.py",
    "requirements.txt",
    "APPROVE MAPPING",
    "APPROVE PILOT",
    "run_pilot",
    "run_batch",
    "start_run",
    "approve_mapping",
    "get_output",
  ];
  for (const name of obsolete) {
    assert.ok(!ALL_TEXT.includes(name), `the skill still refers to ${name}`);
  }
});

test("every documented parameter exists in the tool schema, and none is invented", () => {
  const sections = OPERATIONS_MD.split(/^## \d+\. `/mu).slice(1);
  const documented = new Map<string, { fields: Set<string>; required: Set<string> }>();

  for (const section of sections) {
    const name = section.slice(0, section.indexOf("`"));
    const fields = new Set<string>();
    const required = new Set<string>();
    for (const row of section.matchAll(
      /^\| `([A-Za-z][A-Za-z0-9]*)` \| (\*\*yes\*\*|\*optional\*) \|/gmu,
    )) {
      fields.add(row[1]!);
      if (row[2] === "**yes**") required.add(row[1]!);
    }
    documented.set(name, { fields, required });
  }

  for (const tool of manifest().tools) {
    const entry = documented.get(tool.name);
    assert.ok(entry !== undefined, `references/mcp-operations.md has no section for ${tool.name}`);
    assert.deepEqual(
      [...entry.fields].sort(),
      Object.keys(tool.inputSchema.properties).sort(),
      `${tool.name}: documented parameters do not match the tool schema`,
    );
    assert.deepEqual(
      [...entry.required].sort(),
      [...(tool.inputSchema.required ?? [])].sort(),
      `${tool.name}: documented required parameters do not match the tool schema`,
    );
  }
});

/* --------------------------- no browser driving --------------------------- */

test("the skill carries no browser-driving or bundled-script instruction", () => {
  const forbidden: readonly [RegExp, string][] = [
    [
      /\bbrowser_(?:navigate|click|type|snapshot|take_screenshot|tabs|evaluate)\b/u,
      "a browser tool call",
    ],
    [/\bPlaywright MCP\b/iu, "the Playwright MCP server"],
    [/^\s*python\s+scripts\//mu, "a bundled Python script invocation"],
    [/\bpip install\b/u, "a dependency install step"],
    [/\buser-data-dir\b/iu, "a browser profile directory"],
    [/\bAwesome Screenshot\b/iu, "a browser extension prerequisite"],
    [/--(?:target-domain|snapshot|formula-policy|citations-rendered)\b/u, "a script flag"],
    [/^\s*\d+\.\s+(?:Open|Navigate to|Click|Type)\s+the\s+/mu, "an imperative to operate a page"],
  ];
  for (const [pattern, description] of forbidden) {
    const match = pattern.exec(ALL_TEXT);
    assert.equal(match, null, `the skill still contains ${description}: ${match?.[0] ?? ""}`);
  }

  // The prohibition itself must be present, not merely the absence of the act.
  assert.match(SKILL_MD, /## Prohibited actions/u);
  assert.match(SKILL_MD, /Never drive a browser/u);
  assert.match(SKILL_MD, /Never run scripts, shell commands or code/u);
  assert.match(SKILL_MD, /Never read or write files directly/u);
});

test("the bundle carries no executable or dependency file", () => {
  const forbiddenSuffixes = [".py", ".js", ".mjs", ".cjs", ".ts", ".sh", ".ps1", ".bat", ".exe"];
  const forbiddenNames = ["requirements.txt", "package.json", "setup.py"];
  for (const path of FILES) {
    const name = relative(path);
    assert.ok(
      !forbiddenSuffixes.some((suffix) => name.toLowerCase().endsWith(suffix)),
      `${name} is executable content; the application owns every automation step`,
    );
    assert.ok(
      !forbiddenNames.includes(name.split("/").pop() ?? ""),
      `${name} declares dependencies the skill no longer has`,
    );
  }
});

/* ------------------------------ the two gates ----------------------------- */

test("both approvals are required, separately, and neither is inferred", () => {
  assert.match(SKILL_MD, /gate 1 of 2/iu);
  assert.match(SKILL_MD, /gate 2 of 2/iu);
  assert.match(SKILL_MD, /The two approval gates are separate/u);
  assert.match(SKILL_MD, /Never approve either one yourself/u);
  assert.match(
    SKILL_MD,
    /never infer an\s+approval from silence/u,
    "SKILL.md must forbid inferring an approval",
  );
  // Each gate is asked for in its own step, with its own wait.
  assert.match(SKILL_MD, /Get approval for the plan/u);
  assert.match(SKILL_MD, /Get a separate approval for the pilot/u);
  assert.match(SKILL_MD, /Ask each one on its own, in its own message/u);
});

test("the batch cannot precede the pilot approval", () => {
  assert.match(SKILL_MD, /Never call `start_batch` before `approve_pilot` has succeeded/u);

  // Order, as taught in the numbered sequence: approve_pilot must be reached
  // before start_batch is, and start_pilot before approve_pilot.
  const order = ["start_pilot", "get_run_status", "approve_pilot", "start_batch"];
  let cursor = -1;
  for (const name of order) {
    const at = SKILL_MD.indexOf(name, cursor + 1);
    assert.ok(at > cursor, `${name} does not appear after ${order[order.indexOf(name) - 1] ?? ""}`);
    cursor = at;
  }

  // And the application's own refusal is documented, so an early call is
  // recognised rather than retried.
  assert.match(OPERATIONS_MD, /PILOT_NOT_APPROVED/u);
  assert.match(OPERATIONS_MD, /Refused unless a pilot approval exists/u);
});

/* -------------------------- completion and output ------------------------- */

test("VERIFIED is required before completion or download", () => {
  assert.match(
    SKILL_MD,
    /Never call a run successful,\s+finished or done until the job reports `COMPLETED`, the rows reached `VERIFIED`,\s+and an output is listed/u,
  );
  assert.match(SKILL_MD, /Never claim a run is complete/u);
  assert.match(SKILL_MD, /\*\*Never download an output\*\* that the status has not listed/u);
  // The distinction the operator is most likely to get wrong.
  assert.match(SKILL_MD, /`COMPLETED` is about the job\. `VERIFIED` is about a row\./u);
  assert.match(OPERATIONS_MD, /An unverified output is never registered/u);
});

/* ------------------------------- workflows -------------------------------- */

test("the one-row pilot and the recovery workflow are both taught", () => {
  assert.match(SKILL_MD, /## Workflow A — the one-row pilot/u);
  assert.match(SKILL_MD, /## Workflow B — recovering an interrupted run/u);
  assert.match(SKILL_MD, /resume_run/u);
  assert.match(SKILL_MD, /Resume only a job that genuinely stopped part-way/u);
});

/* ------------------------------- disclosure ------------------------------- */

test("nothing secret, machine-specific or prompt-bearing is packaged", () => {
  const leaks: readonly [RegExp, string][] = [
    [/\bBearer\s+[A-Za-z0-9._~+/-]{16,}/iu, "a bearer token"],
    [/\b[a-f0-9]{64}\b/u, "a 64-character digest"],
    [/(?:token|secret|password|api[_-]?key)\s*[:=]\s*['"][^'"]{12,}/iu, "a credential assignment"],
    [/[A-Za-z]:\\[A-Za-z0-9_.-]+\\/u, "a Windows path"],
    [/\/(?:home|Users)\/[A-Za-z0-9_.-]+\//u, "a POSIX home path"],
  ];
  for (const path of FILES) {
    const content = readFileSync(path, "utf8");
    for (const [pattern, description] of leaks) {
      const match = pattern.exec(content);
      assert.equal(match, null, `${relative(path)} contains ${description}: ${match?.[0] ?? ""}`);
    }
  }

  assert.match(SKILL_MD, /Never reveal the workbook's question text/u);
  assert.match(SKILL_MD, /Never ask for, accept, repeat, log or display/u);
});
