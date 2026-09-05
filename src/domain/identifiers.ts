const SAFE_ID = /^[a-z0-9][a-z0-9_-]{2,63}$/u;

export type IdentifierKind =
  | "client"
  | "workspace"
  | "run"
  | "profile"
  | "plan"
  | "execution"
  // Remote-transport identities. They share the same opaque, lowercase shape so
  // that every identifier crossing the API boundary is validated by one rule.
  | "workbook"
  | "job"
  | "output"
  // The application identity a credential resolves to. It names a storage
  // namespace like the others, so it is held to the same shape.
  | "principal";

export function assertSafeId(value: string, kind: IdentifierKind): void {
  if (!SAFE_ID.test(value)) {
    throw new Error(
      `${kind} ID must be 3-64 lowercase letters, digits, underscores, or hyphens: ${value}`,
    );
  }
}
