import { z } from "zod";

/**
 * Input schemas for the MCP tools.
 *
 * Every schema is `.strict()`, so an unknown field is a rejection rather than a
 * silently ignored value. That matters more than it looks: the fields a caller
 * must NOT be able to supply -- filesystem paths, profile identifiers, Screencast
 * URLs, model policy -- are refused precisely because they are unknown here, so
 * a permissive schema would quietly accept a field a later refactor might read.
 *
 * Nothing in this file describes storage, browsers or workbook rules. It
 * describes only the business identifiers a remote caller is allowed to name.
 */

/** Server-issued identifiers. Opaque to the caller, never a path. */
const OPAQUE_ID = z
  .string()
  .min(3)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/u, "must be a server-issued identifier, not a path");

const SHA256 = z.string().regex(/^[a-f0-9]{64}$/u, "must be a SHA-256 digest");

const IDEMPOTENCY_KEY = z
  .string()
  .min(8)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]*$/u);

/**
 * A display filename, never a path.
 *
 * Separators are refused outright so the value cannot express a location even
 * before the repository sanitizes it.
 */
const DISPLAY_FILENAME = z
  .string()
  .min(1)
  .max(200)
  .refine((value) => !value.includes("/") && !value.includes("\\"), {
    message: "must be a filename, not a path",
  })
  .refine((value) => !value.includes(".."), { message: "must not contain a traversal sequence" });

/** Hostname only: a URL here would let a caller point a run at another site. */
const HOSTNAME = z
  .string()
  .min(4)
  .max(253)
  .regex(
    /^(?!-)[a-z0-9-]{1,63}(?<!-)(\.(?!-)[a-z0-9-]{1,63}(?<!-))+$/u,
    "must be a bare hostname, not a URL",
  );

const PLATFORM = z.enum(["chatgpt", "gemini", "perplexity"]);

export const uploadWorkbookInput = z
  .object({
    filename: DISPLAY_FILENAME,
    /** Base64 workbook bytes. Decoded and size-checked before anything is stored. */
    contentBase64: z.string().min(1),
    /** Advisory only; the extension in `filename` is what the repository enforces. */
    mimeType: z.string().max(255).optional(),
  })
  .strict();

export const inspectWorkbookInput = z
  .object({
    workbookId: OPAQUE_ID,
    targetDomain: HOSTNAME.optional(),
  })
  .strict();

export const createRunPlanInput = z
  .object({
    workbookId: OPAQUE_ID,
    targetHostname: HOSTNAME,
    /** Narrows planning. Model, mode and profile stay server-side policy. */
    platforms: z.array(PLATFORM).min(1).max(3).optional(),
  })
  .strict();

export const approveRunPlanInput = z
  .object({
    planId: OPAQUE_ID,
    revision: z.number().int().min(1).max(10_000),
    /** The hash the approver reviewed. A mismatch means the plan changed. */
    planHash: SHA256,
  })
  .strict();

export const approvePilotInput = z
  .object({
    planId: OPAQUE_ID,
    revision: z.number().int().min(1).max(10_000),
    planHash: SHA256,
    pilotJobId: OPAQUE_ID,
  })
  .strict();

export const checkReadinessInput = z
  .object({
    planId: OPAQUE_ID.optional(),
    revision: z.number().int().min(1).max(10_000).optional(),
  })
  .strict();

export const startRunInput = z
  .object({
    planId: OPAQUE_ID,
    revision: z.number().int().min(1).max(10_000),
    planHash: SHA256,
    idempotencyKey: IDEMPOTENCY_KEY,
  })
  .strict();

export const resumeRunInput = z
  .object({
    jobId: OPAQUE_ID,
    idempotencyKey: IDEMPOTENCY_KEY,
  })
  .strict();

export const getRunStatusInput = z.object({ jobId: OPAQUE_ID }).strict();

export const downloadOutputInput = z
  .object({
    jobId: OPAQUE_ID,
    outputId: OPAQUE_ID,
  })
  .strict();

/**
 * Field names a caller must never be able to supply.
 *
 * The strict schemas already reject them. This list exists so a test can assert
 * the prohibition directly rather than inferring it, and so the intent survives
 * a future schema edit.
 */
export const PROHIBITED_INPUT_FIELDS: readonly string[] = Object.freeze([
  "path",
  "filePath",
  "localPath",
  "sourceWorkbookPath",
  "outputPath",
  "artifactPath",
  "checkpointPath",
  "profileId",
  "profilePath",
  "userDataDir",
  "folderUrl",
  "screencast",
  "verificationUrl",
  "loginUrl",
  "model",
  "modelPolicy",
  "mode",
  "clientId",
  "workspaceId",
  "principalId",
  "command",
  "env",
  "config",
]);
