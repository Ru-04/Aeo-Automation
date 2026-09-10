/**
 * Takes a consistent snapshot of the durable job queue.
 *
 * Copying `queue.db` with a file copy is not a backup. The database runs in WAL
 * mode, so committed transactions live in `queue.db-wal` until a checkpoint
 * folds them in; a copy of the `.db` alone silently loses them, and a copy of
 * the three files taken one after another can catch a checkpoint mid-flight and
 * produce a set that is individually valid and jointly torn. Either would
 * restore a queue that disagrees with the run artifacts on disk about which
 * jobs completed.
 *
 * `VACUUM INTO` asks SQLite for the snapshot instead: it runs inside a read
 * transaction, so the destination is a single self-consistent database with no
 * sidecar files, and the MCP service and worker can keep running while it does.
 *
 * The alternative -- stopping both writers and copying all three files -- is
 * documented in deploy/windows/README.md and is what you want before a restore
 * or an upgrade. This is what you want on a schedule.
 *
 * Usage:  node scripts/backup-queue.mjs --database runs/queue.db --out backups
 */

import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

function parseArgs(argv) {
  const options = { database: "runs/queue.db", out: "backups" };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--database") options.database = argv[++index];
    else if (arg === "--out") options.out = argv[++index];
    else if (arg === "--label") options.label = argv[++index];
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return options;
}

const options = parseArgs(process.argv.slice(2));
const source = resolve(options.database);
if (!existsSync(source)) throw new Error(`No queue database at ${source}`);

mkdirSync(options.out, { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/gu, "-");
const label = options.label === undefined ? "" : `-${options.label}`;
const destination = resolve(join(options.out, `queue-${stamp}${label}.db`));

if (existsSync(destination)) throw new Error(`Refusing to overwrite ${destination}`);

// Read-only on the source: a backup must never be able to damage what it backs
// up, and VACUUM INTO only reads.
const database = new DatabaseSync(source, { readOnly: true });
let jobCount;
try {
  jobCount = database.prepare("select count(*) as n from jobs").get().n;
  // The destination path is interpolated because SQLite does not bind
  // parameters in VACUUM. Single quotes are doubled so a path containing one
  // cannot terminate the literal.
  database.exec(`VACUUM INTO '${destination.replace(/'/gu, "''")}'`);
} finally {
  database.close();
}

// Reopened and counted, because a backup nobody has read is a file, not a
// backup.
const verify = new DatabaseSync(destination, { readOnly: true });
let restoredCount;
try {
  restoredCount = verify.prepare("select count(*) as n from jobs").get().n;
} finally {
  verify.close();
}
if (restoredCount !== jobCount) {
  throw new Error(`Snapshot holds ${String(restoredCount)} jobs; the source had ${String(jobCount)}`);
}

const bytes = readFileSync(destination);
const report = {
  schemaVersion: "1",
  takenAt: new Date().toISOString(),
  source: source.replace(/\\/gu, "/"),
  snapshot: destination.replace(/\\/gu, "/"),
  bytes: statSync(destination).size,
  sha256: createHash("sha256").update(bytes).digest("hex"),
  jobs: restoredCount,
  method: "VACUUM INTO (consistent; no sidecar files; writers may keep running)",
};
writeFileSync(`${destination}.json`, `${JSON.stringify(report, null, 2)}\n`);
process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
