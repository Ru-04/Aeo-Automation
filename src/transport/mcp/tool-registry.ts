import type { z } from "zod";

import type { SeoAutomationService } from "../../application/seo-automation-service.js";
import { AuthorizationError } from "../../domain/auth.js";
import type { Principal } from "../../domain/principal.js";
import type { McpRuntimeConfig } from "../../domain/runtime-config.js";
import { requiredScopeForTool } from "./tool-scopes.js";
import { decodeBase64Payload, encodeBase64Payload } from "./content-codec.js";
import { sanitizeResponse, withinResponseLimit } from "./response-sanitizer.js";
import type { PrincipalResolver } from "./principal-resolver.js";
import {
  approvePilotInput,
  approveRunPlanInput,
  checkReadinessInput,
  createRunPlanInput,
  downloadOutputInput,
  getRunStatusInput,
  inspectWorkbookInput,
  resumeRunInput,
  startRunInput,
  uploadWorkbookInput,
} from "./schemas.js";

/**
 * One MCP tool, bound to the application operation it delegates to.
 *
 * The handler receives an already-validated input and the resolved Principal.
 * It performs no business logic: its whole job is to call one service method and
 * shape the result. Anything more here would be a rule living outside the
 * application layer, where nothing else can see it.
 */
export interface McpToolDefinition<Schema extends z.ZodTypeAny = z.ZodTypeAny> {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly schema: Schema;
  /** True when the tool changes server state; false for pure reads. */
  readonly mutating: boolean;
  handle(input: z.infer<Schema>, principal: Principal, context: ToolContext): unknown;
}

export interface ToolContext {
  readonly service: SeoAutomationService;
  readonly limits: McpRuntimeConfig;
}

const MIME_BY_EXTENSION: Readonly<Record<string, string>> = Object.freeze({
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".xlsm": "application/vnd.ms-excel.sheet.macroEnabled.12",
  ".csv": "text/csv",
});

function mimeFor(displayName: string): string {
  const match = /\.[a-z0-9]+$/iu.exec(displayName.toLowerCase());
  return (match === null ? undefined : MIME_BY_EXTENSION[match[0]]) ?? "application/octet-stream";
}

/**
 * Preserves each tool's own schema type through construction.
 *
 * Without it the array literal widens every schema to `ZodTypeAny` and each
 * handler's `input` becomes `unknown`, which would push the tools toward
 * casting their own arguments -- exactly where a validation gap hides.
 */
function defineTool<Schema extends z.ZodTypeAny>(
  definition: McpToolDefinition<Schema>,
): McpToolDefinition<Schema> {
  return definition;
}

/**
 * The complete tool surface.
 *
 * Everything a remote caller can do is in this array. There is no browser tool,
 * no shell tool, no file tool and no configuration tool -- not because they are
 * filtered out somewhere, but because they are never defined.
 */
export function createToolDefinitions(): readonly McpToolDefinition[] {
  const tools = [
    defineTool({
      name: "upload_workbook",
      title: "Upload a benchmark workbook",
      description:
        "Stores a workbook for this workspace and returns an opaque workbook ID with its fingerprint. Accepts base64 bytes only; a filesystem path is never accepted.",
      schema: uploadWorkbookInput,
      mutating: true,
      handle: (input, principal, { service, limits }) => {
        // Decoded and size-checked before the repository sees it, so an
        // oversized or malformed payload never reaches persistence.
        //
        // The tighter of the two ceilings applies. `maximumRequestBytes` bounds
        // any request; the production workbook ceiling bounds this one, and a
        // workbook limit that a caller could exceed by staying under the
        // transport limit would not be a limit.
        const content = decodeBase64Payload(
          input.contentBase64,
          Math.min(limits.maximumRequestBytes, limits.rateLimits?.maximumWorkbookBytes ?? Infinity),
        );
        const result = service.uploadWorkbook({
          principal,
          filename: input.filename,
          content,
        });
        // The bytes are deliberately not echoed back.
        return {
          status: "STORED",
          workbookId: result.workbookId,
          displayName: result.displayName,
          fingerprint: result.fingerprint,
          bytes: result.bytes,
          uploadedAt: result.uploadedAt,
        };
      },
    }),
    defineTool({
      name: "inspect_workbook",
      title: "Inspect a workbook read-only",
      description:
        "Returns the sanitized inspection report for a stored workbook: mapping, eligible rows, ambiguities, warnings and the proposed pilot. Opens no browser and writes nothing. Prompt text is never returned.",
      schema: inspectWorkbookInput,
      mutating: false,
      handle: async (input, principal, { service }) =>
        service.inspectWorkbook({
          principal,
          workbookId: input.workbookId,
          ...(input.targetDomain === undefined ? {} : { targetDomain: input.targetDomain }),
        }),
    }),
    defineTool({
      name: "create_run_plan",
      title: "Create a draft run plan",
      description:
        "Builds a draft plan from a stored workbook and returns its immutable plan hash, the planned rows and any excluded rows. Requires approval before anything executes. Model, mode and browser profile are server-side policy and cannot be supplied. Returns the task scope and the target display names the plan will be scored against; supply targetDisplayNames when they cannot be derived from the hostname without guessing.",
      schema: createRunPlanInput,
      mutating: true,
      handle: async (input, principal, { service }) =>
        service.createRunPlan({
          principal,
          workbookId: input.workbookId,
          targetHostname: input.targetHostname,
          ...(input.platforms === undefined ? {} : { platforms: input.platforms }),
          ...(input.targetDisplayNames === undefined
            ? {}
            : { targetDisplayNames: input.targetDisplayNames }),
        }),
    }),
    defineTool({
      name: "approve_run_plan",
      title: "Approve the mapping (gate 1 of 2)",
      description:
        "Approves a draft plan, bound to the exact plan hash the approver reviewed. Freezes the task scope, target hostname and target display names into the plan and echoes them back. A re-planned workbook, or a change to those names, produces a different hash and invalidates this approval. Production execution still requires a separate pilot approval.",
      schema: approveRunPlanInput,
      mutating: true,
      handle: (input, principal, { service }) =>
        service.approveRunPlan({
          principal,
          planId: input.planId,
          revision: input.revision,
          planHash: input.planHash,
        }),
    }),
    defineTool({
      name: "check_readiness",
      title: "Check execution readiness",
      description:
        "Reports profile registration, lease state and whether the approved task scope's production dependencies are configured. Never claims an account is signed in; that is proven only by a run.",
      schema: checkReadinessInput,
      mutating: false,
      handle: (input, principal, { service }) =>
        service.checkReadiness({
          principal,
          ...(input.planId === undefined ? {} : { planId: input.planId }),
          ...(input.revision === undefined ? {} : { revision: input.revision }),
        }),
    }),
    defineTool({
      name: "start_pilot",
      title: "Queue the approved pilot row",
      description:
        "Queues the first approved execution and returns a job ID. Queuing is not execution: a worker must claim the job. Use get_run_status to observe it.",
      schema: startRunInput,
      mutating: true,
      handle: (input, principal, { service }) =>
        service.startPilot({
          principal,
          planId: input.planId,
          revision: input.revision,
          planHash: input.planHash,
          idempotencyKey: input.idempotencyKey,
        }),
    }),
    defineTool({
      name: "approve_pilot",
      title: "Approve the pilot result (gate 2 of 2)",
      description:
        "Records that a human accepted a completed pilot job's evidence. Bound to the plan hash, the workbook fingerprint and that pilot job. Only a completed pilot can be approved.",
      schema: approvePilotInput,
      mutating: true,
      handle: (input, principal, { service }) =>
        service.approvePilot({
          principal,
          planId: input.planId,
          revision: input.revision,
          planHash: input.planHash,
          pilotJobId: input.pilotJobId,
        }),
    }),
    defineTool({
      name: "start_batch",
      title: "Queue the approved production batch",
      description:
        "Queues every approved execution. Refused unless a pilot approval exists for this exact plan hash and workbook fingerprint.",
      schema: startRunInput,
      mutating: true,
      handle: (input, principal, { service }) =>
        service.startBatch({
          principal,
          planId: input.planId,
          revision: input.revision,
          planHash: input.planHash,
          idempotencyKey: input.idempotencyKey,
        }),
    }),
    defineTool({
      name: "resume_run",
      title: "Resume a stopped run",
      description:
        "Queues a resume of an earlier job. The orchestrator replays checkpoints and continues from the first incomplete stage; a prompt already submitted is never submitted again.",
      schema: resumeRunInput,
      mutating: true,
      handle: (input, principal, { service }) =>
        service.resumeRun({
          principal,
          jobId: input.jobId,
          idempotencyKey: input.idempotencyKey,
        }),
    }),
    defineTool({
      name: "get_run_status",
      title: "Read sanitized run status",
      description:
        "Returns the job state, per-execution stage progress, blockers and any registered outputs. Carries no prompt text, page content or filesystem path.",
      schema: getRunStatusInput,
      mutating: false,
      handle: (input, principal, { service }) =>
        service.getRunStatus({ principal, jobId: input.jobId }),
    }),
    defineTool({
      name: "download_output",
      title: "Download a verified output workbook",
      description:
        "Returns a verified output workbook as base64, after checking the full user, workspace, job and output ownership chain. An unverified output is not registered and therefore cannot be downloaded.",
      schema: downloadOutputInput,
      mutating: false,
      handle: (input, principal, { service, limits }) => {
        const output = service.downloadOutput({
          principal,
          jobId: input.jobId,
          outputId: input.outputId,
        });
        if (!withinResponseLimit(output.bytes, limits.maximumResponseBytes)) {
          throw new Error(
            `OUTPUT_TOO_LARGE_FOR_TRANSPORT: ${String(output.bytes)} bytes exceeds the response limit`,
          );
        }
        return {
          outputId: output.outputId,
          // A display name, never the stored location.
          filename: output.displayName,
          mimeType: mimeFor(output.displayName),
          bytes: output.bytes,
          sha256: output.sha256,
          contentBase64: encodeBase64Payload(output.content),
        };
      },
    }),
  ];
  // The array is heterogeneous by construction; the public surface is uniform.
  return Object.freeze(tools);
}

/**
 * Runs one tool end to end: resolve identity, validate, delegate, sanitize.
 *
 * The Principal is resolved here rather than taken from the input, so no tool
 * can be pointed at another tenant. The result passes the sanitizer before it
 * is returned, whatever the application produced.
 */
export async function invokeTool(
  tool: McpToolDefinition,
  rawInput: unknown,
  resolver: PrincipalResolver,
  context: ToolContext,
  /**
   * A principal already resolved for this HTTP request.
   *
   * The transport resolves once per request so that a batch does not verify the
   * same token repeatedly, and passes the result here. Absent, this function
   * resolves for itself -- which is the path unit tests and any future transport
   * take.
   */
  resolved?: Principal,
): Promise<unknown> {
  // Re-validated here even though the SDK already validated against the same
  // schema: this function is also the direct entry point used by unit tests and
  // by any future transport, and a boundary that trusts its caller is not one.
  const parsed = tool.schema.parse(rawInput) as never;
  const principal = resolved ?? (await resolver.resolve());

  // Second, independent scope check.
  //
  // The transport already answered an insufficient-scope request with the
  // specification's 403 challenge before dispatch. This one exists because that
  // check reads a JSON-RPC body and this one reads the tool that is actually
  // about to run: a shape the pre-dispatch reader does not understand must not
  // become a way past the requirement. An unmapped tool name yields `undefined`
  // and is refused, so a tool added without a scope entry fails closed.
  const required = requiredScopeForTool(tool.name);
  if (required === undefined) {
    throw new AuthorizationError(
      "INSUFFICIENT_SCOPE",
      `No scope is defined for ${tool.name}, so it cannot be authorized`,
    );
  }
  if (!principal.scopes.includes(required)) {
    throw new AuthorizationError(
      "INSUFFICIENT_SCOPE",
      `This credential lacks the ${required} scope`,
      [required],
    );
  }

  const result = await tool.handle(parsed, principal, context);
  return sanitizeResponse(result);
}
