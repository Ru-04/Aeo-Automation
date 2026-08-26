const SENSITIVE_KEY =
  /^(authorization|cookie|cookies|set-cookie|password|passwd|secret|token|access_token|refresh_token|browserstorage|browser_storage|storageState|storage_state|profileContents|profile_contents|profilePath|profile_path|prompt|exactPrompt|accountLabel|account_label)$/iu;

export function redactTextForAudit(value: string): string {
  return value
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/giu, "Bearer [REDACTED]")
    .replace(
      /\b(password|passwd|token|secret|cookie|authorization)\s*[:=]\s*[^\s,;]+/giu,
      "$1=[REDACTED]",
    )
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/gu, "[REDACTED_JWT]");
}

function redact(value: unknown, seen: WeakSet<object>): unknown {
  if (typeof value === "string") return redactTextForAudit(value);
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return "[REDACTED_CIRCULAR]";
  seen.add(value);
  if (Array.isArray(value)) return value.map((item) => redact(item, seen));
  const result: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    result[key] = SENSITIVE_KEY.test(key) ? "[REDACTED]" : redact(child, seen);
  }
  return result;
}

export function redactAuditDetails(
  details: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  return redact(details, new WeakSet<object>()) as Record<string, unknown>;
}
