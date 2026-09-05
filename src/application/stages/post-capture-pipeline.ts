import type { StageExecutor } from "../../domain/execution.js";
import type { ScreencastAdapter } from "../../browser/adapters/screencast/contracts.js";
import type { PythonToolExecutor } from "../../infrastructure/python-tool-runner.js";
import type { WorkbookGateway } from "../../infrastructure/workbook-gateway.js";
import type { WorkbookRowGuardReader } from "../../infrastructure/workbook-row-guard-reader.js";
import type { ArtifactRepository } from "../../persistence/artifact-repository.js";
import type { OutputRepository } from "../../persistence/output-repository.js";
import { ClassificationStageExecutor } from "./classification-stage.js";
import type { ProviderJudgmentSource } from "./provider-judgment.js";
import { CompositeStageExecutor } from "./composite-stage-executor.js";
import { EvidenceUploadStageExecutor } from "./evidence-upload-stage.js";
import { WorkbookStageExecutor } from "./workbook-stage.js";

export interface PostCapturePipelineOptions {
  /** The existing platform adapter, used unchanged for READY through CAPTURED. */
  readonly platformAdapter: StageExecutor;
  readonly artifacts: ArtifactRepository;
  readonly outputs: OutputRepository;
  readonly screencast: ScreencastAdapter;
  readonly python: PythonToolExecutor;
  readonly classifyScript: string;
  readonly gateway: WorkbookGateway;
  readonly guards: WorkbookRowGuardReader;
  readonly clientId: string;
  readonly workspaceId: string;
  readonly planId: string;
  readonly jobId: string;
  readonly workbookId: string;
  readonly sourceWorkbookPath: string;
  readonly outputDisplayName: string;
  readonly workbookExtension: string;
  readonly contentType: string;
  /** Absent leaves score, position and competitors unwritten rather than guessed. */
  readonly providerJudgments?: ProviderJudgmentSource;
}

/**
 * Composes one execution's full stage pipeline.
 *
 * This is the single place the platform adapter and the post-capture executors
 * are joined, so a caller cannot accidentally run a plan that requires the
 * later stages against an adapter that stops at CAPTURED.
 */
export function createPostCapturePipeline(
  options: PostCapturePipelineOptions,
): CompositeStageExecutor {
  return new CompositeStageExecutor({
    platformAdapter: options.platformAdapter,
    classification: new ClassificationStageExecutor({
      artifacts: options.artifacts,
      python: options.python,
      classifyScript: options.classifyScript,
      ...(options.providerJudgments === undefined
        ? {}
        : { providerJudgments: options.providerJudgments }),
    }),
    evidence: new EvidenceUploadStageExecutor({
      artifacts: options.artifacts,
      screencast: options.screencast,
      clientId: options.clientId,
      workspaceId: options.workspaceId,
      planId: options.planId,
    }),
    workbook: new WorkbookStageExecutor({
      artifacts: options.artifacts,
      outputs: options.outputs,
      gateway: options.gateway,
      guards: options.guards,
      sourceWorkbookPath: options.sourceWorkbookPath,
      outputDisplayName: options.outputDisplayName,
      workbookExtension: options.workbookExtension,
      contentType: options.contentType,
      jobId: options.jobId,
      workbookId: options.workbookId,
    }),
  });
}
