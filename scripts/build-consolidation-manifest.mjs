/**
 * Derives the provenance manifest for a consolidated results workbook.
 *
 * Each completed execution writes its OWN copy of the source workbook, with
 * only its own row filled in. Three platforms therefore produce three
 * workbooks, none of which is the deliverable. Consolidation merges them --
 * but a merged sheet whose rows cannot be traced back to the run that produced
 * them is worse than three separate files, so every row carries its origin.
 *
 * This script reads facts and writes no workbook. The queue database is the
 * authority for job state, plan and execution key; the output metadata is the
 * authority for the file digest. Both are read here, in Node, because the
 * queue is Node's to open; the workbook itself is merged by the Python tool
 * that consumes this manifest (ARCHITECTURE.md section 12 keeps workbook
 * mutation on the Python side).
 *
 * It refuses to name a job that did not COMPLETE. A row copied from a job that
 * ended REVIEW_REQUIRED would be an unreviewed result presented as a verified
 * one.
 *
 * Usage:
 *   node scripts/build-consolidation-manifest.mjs \
 *     --queue runs/queue.db --outputs output/user/main \
 *     --row <jobId>:<row> [--row ...] --out <manifest.json> --workbook <out.xlsx>
 */

import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";

function parseArgs(argv) {
  const options = { rows: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const take = () => {
      const next = argv[index + 1];
      if (next === undefined) throw new Error(`${arg} requires a value`);
      index += 1;
      return next;
    };
    if (arg === "--queue") options.queue = take();
    else if (arg === "--outputs") options.outputs = take();
    else if (arg === "--out") options.out = take();
    else if (arg === "--workbook") options.workbook = take();
    else if (arg === "--row") {
      const [jobId, row] = take().split(":");
      const parsed = Number.parseInt(row ?? "", 10);
      if (!jobId || !Number.isInteger(parsed) || parsed < 2) {
        throw new Error("--row expects <jobId>:<rowNumber>, row 2 or greater");
      }
      options.rows.push({ jobId, row: parsed });
    } else throw new Error(`Unknown argument: ${arg}`);
  }
  for (const required of ["queue", "outputs", "out", "workbook"]) {
    if (options[required] === undefined) throw new Error(`--${required} is required`);
  }
  if (options.rows.length === 0) throw new Error("At least one --row is required");
  return options;
}

/** The output directory whose metadata names this job. */
function findOutput(outputsRoot, jobId) {
  const matches = [];
  for (const entry of readdirSync(outputsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const metadataPath = join(outputsRoot, entry.name, "metadata.json");
    if (!existsSync(metadataPath)) continue;
    const metadata = JSON.parse(readFileSync(metadataPath, "utf8"));
    if (metadata.jobId === jobId) matches.push({ directory: entry.name, metadata });
  }
  if (matches.length === 0) throw new Error(`No registered output for job ${jobId}`);
  if (matches.length > 1) {
    // Ambiguity is not resolvable here and guessing would silently pick a
    // version of the results.
    throw new Error(
      `Job ${jobId} has ${String(matches.length)} registered outputs; name the one you mean`,
    );
  }
  return matches[0];
}

const options = parseArgs(process.argv.slice(2));
const database = new DatabaseSync(resolve(options.queue), { readOnly: true });
const jobRow = database.prepare(
  "select job_id, state, plan_id, plan_hash, execution_keys, profile_ids, updated_at from jobs where job_id = ?",
);

const sources = options.rows.map(({ jobId, row }) => {
  const job = jobRow.get(jobId);
  if (job === undefined) throw new Error(`Job ${jobId} is not in the queue database`);
  if (job.state !== "COMPLETED") {
    throw new Error(
      `Job ${jobId} is ${job.state}, not COMPLETED. A row from a job that did not complete is not a verified result.`,
    );
  }
  const { directory, metadata } = findOutput(options.outputs, jobId);
  const workbookPath = join(options.outputs, directory, "output.xlsx");
  const observedDigest = createHash("sha256").update(readFileSync(workbookPath)).digest("hex");

  return {
    row,
    platform: JSON.parse(job.profile_ids)[0],
    jobId,
    jobState: job.state,
    planId: job.plan_id,
    planHash: job.plan_hash,
    executionKeys: JSON.parse(job.execution_keys),
    completedAt: job.updated_at,
    outputId: metadata.outputId,
    workbookId: metadata.workbookId,
    displayName: metadata.displayName,
    sourceWorkbook: workbookPath.replace(/\\/gu, "/"),
    // Recorded from the registry AND recomputed from the bytes. The Python tool
    // re-checks; disagreement here means the registered output was replaced.
    registeredSha256: metadata.sha256,
    observedSha256: observedDigest,
    registeredAt: metadata.createdAt,
  };
});

const mismatched = sources.filter((s) => s.registeredSha256 !== s.observedSha256);
if (mismatched.length > 0) {
  throw new Error(
    `Registered digest does not match file contents for: ${mismatched.map((s) => s.outputId).join(", ")}`,
  );
}

const manifest = {
  schemaVersion: "1",
  generatedAt: new Date().toISOString(),
  workbook: options.workbook.replace(/\\/gu, "/"),
  sources,
};

writeFileSync(options.out, `${JSON.stringify(manifest, null, 2)}\n`);
process.stdout.write(
  `${JSON.stringify({ schema_version: "1.0.0", manifest: options.out, sources: sources.length }, null, 2)}\n`,
);
