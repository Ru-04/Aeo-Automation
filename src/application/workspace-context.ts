import type { RuntimeConfig } from "../domain/runtime-config.js";
import type { Principal } from "../domain/principal.js";
import { WorkbookGateway } from "../infrastructure/workbook-gateway.js";
import { PythonToolRunner } from "../infrastructure/python-tool-runner.js";
import type { PythonToolExecutor } from "../infrastructure/python-tool-runner.js";
import { AuditLog } from "../logging/audit-log.js";
import { ArtifactRepository } from "../persistence/artifact-repository.js";
import { OutputRepository } from "../persistence/output-repository.js";
import { PilotApprovalRepository } from "../persistence/pilot-approval-repository.js";
import { ProfileRegistry } from "../persistence/profile-registry.js";
import { RunPlanRepository } from "../persistence/run-plan-repository.js";
import {
  initializeClientWorkspaceStorage,
  resolveClientWorkspaceStorage,
  type ClientWorkspaceStorage,
} from "../persistence/storage-layout.js";
import { WorkbookRepository } from "../persistence/workbook-repository.js";

/**
 * Every repository a request may touch, already bound to one tenant.
 *
 * The bundle exists so that tenant scoping happens exactly once, at resolution,
 * rather than being re-derived by each operation. A service method that holds a
 * context physically cannot address another tenant's namespace: the layout it
 * was built from is the only root any of these repositories will resolve
 * against.
 */
export interface WorkspaceContext {
  readonly clientId: string;
  readonly workspaceId: string;
  readonly layout: ClientWorkspaceStorage;
  readonly workbooks: WorkbookRepository;
  readonly artifacts: ArtifactRepository;
  readonly outputs: OutputRepository;
  readonly runPlans: RunPlanRepository;
  readonly pilotApprovals: PilotApprovalRepository;
  readonly profiles: ProfileRegistry;
  readonly workbookGateway: WorkbookGateway;
  readonly audit: AuditLog;
}

export interface WorkspaceContextProviderOptions {
  readonly config: RuntimeConfig;
  readonly inspectScript: string;
  readonly updateScript: string;
  readonly maximumWorkbookBytes?: number;
  /** Injected in tests so no Python process is spawned. */
  readonly pythonRunner?: PythonToolExecutor;
}

/**
 * Resolves and caches one WorkspaceContext per tenant.
 *
 * Caching matters for correctness as well as cost: repository constructors
 * create directories, and building a fresh set per request would race with
 * itself under concurrent calls.
 */
export class WorkspaceContextProvider {
  private readonly contexts = new Map<string, WorkspaceContext>();
  private readonly runner: PythonToolExecutor;

  public constructor(private readonly options: WorkspaceContextProviderOptions) {
    this.runner =
      options.pythonRunner ??
      new PythonToolRunner(options.config.python.command, options.config.python.timeoutMs * 12);
  }

  /**
   * The only way to obtain a context.
   *
   * It takes a Principal rather than identifier strings so that no call site can
   * assemble a context for a tenant the caller was not authenticated for.
   */
  public forPrincipal(principal: Principal): WorkspaceContext {
    const key = `${principal.clientId}:${principal.workspaceId}`;
    const existing = this.contexts.get(key);
    if (existing !== undefined) return existing;

    const layout = resolveClientWorkspaceStorage(
      this.options.config,
      principal.clientId,
      principal.workspaceId,
    );
    initializeClientWorkspaceStorage(layout);

    const context: WorkspaceContext = {
      clientId: principal.clientId,
      workspaceId: principal.workspaceId,
      layout,
      workbooks: new WorkbookRepository(layout, this.options.maximumWorkbookBytes),
      artifacts: new ArtifactRepository(layout),
      outputs: new OutputRepository(layout),
      runPlans: new RunPlanRepository(layout),
      pilotApprovals: new PilotApprovalRepository(layout),
      profiles: new ProfileRegistry(layout),
      workbookGateway: new WorkbookGateway(
        this.runner,
        this.options.inspectScript,
        this.options.updateScript,
      ),
      audit: new AuditLog(layout),
    };
    this.contexts.set(key, context);
    return context;
  }
}
