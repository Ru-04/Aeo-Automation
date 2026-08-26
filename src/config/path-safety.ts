import { existsSync, lstatSync, realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";

import { ConfigurationError } from "../domain/runtime-config.js";

function isWithin(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

export function resolveSafeChild(rootInput: string, childInput: string): string {
  const root = resolve(rootInput);
  const candidate = resolve(root, childInput);

  if (!isWithin(root, candidate)) {
    throw new ConfigurationError(`Path must be a child of ${root}: ${childInput}`);
  }

  if (existsSync(root)) {
    const realRoot = realpathSync(root);
    let current = root;
    for (const segment of relative(root, candidate).split(sep)) {
      current = resolve(current, segment);
      if (existsSync(current) && lstatSync(current).isSymbolicLink()) {
        throw new ConfigurationError(`Symbolic links are not allowed in managed paths: ${current}`);
      }
    }
    if (existsSync(candidate) && !isWithin(realRoot, realpathSync(candidate))) {
      throw new ConfigurationError(`Resolved path escapes managed root: ${candidate}`);
    }
  }

  return candidate;
}

export function assertSafeProfileId(profileId: string): void {
  if (!/^[a-z0-9][a-z0-9_-]{2,63}$/u.test(profileId)) {
    throw new ConfigurationError(
      "profile.probeProfileId must be 3-64 lowercase letters, digits, underscores, or hyphens",
    );
  }
}
