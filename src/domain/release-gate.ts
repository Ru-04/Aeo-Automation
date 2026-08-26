export type GateStatus = "PASS" | "FAIL";

export interface ReleaseGateItem {
  readonly id: string;
  readonly label: string;
  readonly status: GateStatus;
  readonly detail: string;
}

export interface ReleaseGateReport {
  readonly schemaVersion: "1";
  readonly generatedAt: string;
  readonly overall: GateStatus;
  readonly items: readonly ReleaseGateItem[];
}

export function gate(id: string, label: string, passed: boolean, detail: string): ReleaseGateItem {
  return { id, label, status: passed ? "PASS" : "FAIL", detail };
}

export function createReleaseGateReport(items: readonly ReleaseGateItem[]): ReleaseGateReport {
  return {
    schemaVersion: "1",
    generatedAt: new Date().toISOString(),
    overall: items.every((item) => item.status === "PASS") ? "PASS" : "FAIL",
    items,
  };
}
