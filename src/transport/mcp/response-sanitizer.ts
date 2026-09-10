/**
 * The last check before anything leaves the process.
 *
 * The application layer is already careful -- prompts stay in local RunPlan
 * records, artifacts carry digests rather than text, blockers carry safe
 * messages. This is a second, independent barrier at the boundary, because the
 * cost of the two disagreeing is a leaked prompt or an absolute path in a remote
 * response, and a boundary that only trusts its callers has no way to notice.
 */

/** Keys whose values never cross the boundary, whatever they contain. */
const FORBIDDEN_KEY =
  /^(exactprompt|prompt|prompttext|answertext|cookie|cookies|authorization|token|access_token|refresh_token|password|secret|storagestate|browserstorage|profilepath|profilecontents|userdatadir|accountlabel|localpath|destinationpath|sourceworkbookpath|path|filepath)$/iu;

/**
 * Values that look like a local filesystem location.
 *
 * Windows drive paths, UNC shares and POSIX absolute paths all describe the
 * server's disk, which a remote caller has no business seeing even incidentally.
 */
const ABSOLUTE_PATH = /(^|["'\s(])([A-Za-z]:[\\/]|\\\\[^\\]|\/(?:home|root|Users|var|etc|tmp)\/)/u;

export class ResponseSanitizationError extends Error {
  public constructor(
    public readonly reason: string,
    public readonly pointer: string,
  ) {
    super(`Response withheld: ${reason} at ${pointer}`);
    this.name = "ResponseSanitizationError";
  }
}

function scrub(value: unknown, pointer: string, seen: WeakSet<object>): unknown {
  if (typeof value === "string") {
    if (ABSOLUTE_PATH.test(value)) {
      // Refused rather than redacted: a path reaching here means an application
      // response carried one, and quietly masking it would hide the defect.
      throw new ResponseSanitizationError("a local filesystem path was present", pointer);
    }
    return value;
  }
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return "[CIRCULAR]";
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item, index) => scrub(item, `${pointer}/${String(index)}`, seen));
    }
    const result: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_KEY.test(key)) {
        throw new ResponseSanitizationError(`a prohibited field "${key}" was present`, pointer);
      }
      result[key] = scrub(child, `${pointer}/${key}`, seen);
    }
    return result;
  } finally {
    // `seen` is the active recursion stack, not a global visited set. The same
    // safe object may legitimately appear twice in a response (for example the
    // proposed pilot is also plannedRows[0]); only an ancestor reference is a
    // true cycle.
    seen.delete(value);
  }
}

/**
 * Verifies one application response is safe to return, and returns it.
 *
 * Throws rather than edits. A response that would have leaked is a defect in the
 * layer that produced it, and the boundary's job is to stop it and say so, not
 * to paper over it.
 */
export function sanitizeResponse<T>(value: T): T {
  return scrub(value, "", new WeakSet<object>()) as T;
}

/**
 * Whether a base64 payload is small enough to return inline.
 *
 * Checked against the decoded size, since that is what the caller receives and
 * what the response limit is meant to bound.
 */
export function withinResponseLimit(decodedBytes: number, maximumBytes: number): boolean {
  return decodedBytes > 0 && decodedBytes <= maximumBytes;
}
