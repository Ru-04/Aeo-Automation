const SAFE_ID = /^[a-z0-9][a-z0-9_-]{2,63}$/u;

export type IdentifierKind = "client" | "workspace" | "run" | "profile" | "plan" | "execution";

export function assertSafeId(value: string, kind: IdentifierKind): void {
  if (!SAFE_ID.test(value)) {
    throw new Error(
      `${kind} ID must be 3-64 lowercase letters, digits, underscores, or hyphens: ${value}`,
    );
  }
}
