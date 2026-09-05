import { spawn } from "node:child_process";

export interface PythonToolResult<T> {
  readonly exitCode: number;
  readonly stdout: T;
  readonly stderr: string;
}
export interface PythonToolExecutor {
  run<T>(script: string, args: readonly string[]): Promise<PythonToolResult<T>>;
}

export class PythonToolRunner implements PythonToolExecutor {
  public constructor(
    private readonly executable: string,
    private readonly timeoutMs = 30_000,
  ) {
    if (executable.trim() === "") throw new Error("Python executable is required");
  }

  public run<T>(script: string, args: readonly string[]): Promise<PythonToolResult<T>> {
    return new Promise((resolve, reject) => {
      // Force UTF-8 on both sides of the boundary. Python below 3.15 encodes
      // stdout with the system locale, which on Windows mangles non-ASCII
      // workbook headers such as the en-dash in "Score (0-3)" and made a
      // correct mapping look like a contract mismatch.
      const child = spawn(this.executable, [script, ...args], {
        shell: false,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1" },
      });
      let stdout = "";
      let stderr = "";
      let settled = false;
      const timer = setTimeout(() => {
        child.kill();
        if (!settled) reject(new Error("PYTHON_TOOL_TIMEOUT"));
      }, this.timeoutMs);
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (value: string) => {
        stdout += value;
      });
      child.stderr.on("data", (value: string) => {
        stderr += value;
      });
      child.on("error", (error) => {
        clearTimeout(timer);
        settled = true;
        reject(error);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (settled) return;
        settled = true;
        try {
          resolve({ exitCode: code ?? -1, stdout: JSON.parse(stdout) as T, stderr });
        } catch {
          reject(new Error("PYTHON_TOOL_INVALID_JSON"));
        }
      });
    });
  }
}
