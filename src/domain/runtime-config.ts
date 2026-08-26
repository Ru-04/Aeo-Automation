export interface RuntimeConfig {
  readonly schemaVersion: "1";
  readonly workspaceDir: string;
  readonly directories: {
    readonly input: string;
    readonly output: string;
    readonly runs: string;
    readonly artifacts: string;
    readonly profiles: string;
  };
  readonly profile: {
    readonly probeProfileId: string;
  };
  readonly browser: {
    readonly headed: true;
    readonly launchTimeoutMs: number;
  };
  readonly python: {
    readonly command: string;
    readonly args: readonly string[];
    readonly timeoutMs: number;
  };
  readonly versions: {
    readonly nodeMinimumMajor: number;
    readonly nodeMaximumMajorExclusive: number;
    readonly playwright: string;
    readonly typescript: string;
  };
}

export class ConfigurationError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "ConfigurationError";
  }
}
