export type SelectorAbsencePolicy = "UI_CONTRACT_CHANGED" | "VALID_ABSENCE" | "OPTIONAL";
export type SelectorCardinality = "EXACTLY_ONE" | "AT_LEAST_ONE" | "ANY";

export interface SelectorCandidate {
  isVisible(): Promise<boolean>;
  role(): Promise<string | undefined>;
}

export interface SelectorQuery {
  queryAll(selector: string): Promise<readonly SelectorCandidate[]>;
}

export interface VersionedSelectorEntry {
  readonly semantic: string;
  readonly primary: string;
  readonly fallbacks: readonly string[];
  readonly cardinality: SelectorCardinality;
  readonly expectedRole?: string;
  readonly absence: SelectorAbsencePolicy;
  readonly adapterVersion: string;
  readonly lastValidatedObservation: string;
}

export interface ResolvedSelector<TCandidate extends SelectorCandidate = SelectorCandidate> {
  readonly semantic: string;
  readonly selector: string;
  readonly candidates: readonly TCandidate[];
  readonly fallbackUsed: boolean;
}

export type SelectorResolution<TCandidate extends SelectorCandidate = SelectorCandidate> =
  | { readonly status: "RESOLVED"; readonly value: ResolvedSelector<TCandidate> }
  | { readonly status: "ABSENT"; readonly semantic: string }
  | {
      readonly status: "UI_CONTRACT_CHANGED";
      readonly semantic: string;
      readonly reason: string;
    };

function cardinalityMatches(
  candidates: readonly SelectorCandidate[],
  cardinality: SelectorCardinality,
): boolean {
  if (cardinality === "EXACTLY_ONE") return candidates.length === 1;
  if (cardinality === "AT_LEAST_ONE") return candidates.length >= 1;
  return true;
}

export class SelectorRegistry {
  private readonly entriesBySemantic: ReadonlyMap<string, VersionedSelectorEntry>;

  public constructor(entries: readonly VersionedSelectorEntry[]) {
    const indexed = new Map<string, VersionedSelectorEntry>();
    for (const entry of entries) {
      if (indexed.has(entry.semantic)) {
        throw new Error(`Duplicate selector semantic: ${entry.semantic}`);
      }
      if (entry.primary.trim() === "")
        throw new Error(`Selector primary is empty: ${entry.semantic}`);
      if (entry.adapterVersion.trim() === "") {
        throw new Error(`Selector adapterVersion is empty: ${entry.semantic}`);
      }
      indexed.set(
        entry.semantic,
        Object.freeze({ ...entry, fallbacks: Object.freeze([...entry.fallbacks]) }),
      );
    }
    this.entriesBySemantic = indexed;
  }

  public entry(semantic: string): VersionedSelectorEntry {
    const entry = this.entriesBySemantic.get(semantic);
    if (entry === undefined) throw new Error(`Unknown selector semantic: ${semantic}`);
    return entry;
  }

  public async resolve<TCandidate extends SelectorCandidate>(
    query: SelectorQuery,
    semantic: string,
  ): Promise<SelectorResolution<TCandidate>> {
    const entry = this.entry(semantic);
    const selectors = [entry.primary, ...entry.fallbacks];
    let observedCandidates = 0;
    for (let index = 0; index < selectors.length; index += 1) {
      const selector = selectors[index];
      if (selector === undefined) continue;
      const candidates = (await query.queryAll(selector)) as readonly TCandidate[];
      observedCandidates += candidates.length;
      const visible = await Promise.all(candidates.map(async (candidate) => candidate.isVisible()));
      const visibleCandidates = candidates.filter(
        (_, candidateIndex) => visible[candidateIndex] === true,
      );
      if (!cardinalityMatches(visibleCandidates, entry.cardinality)) continue;
      if (entry.expectedRole !== undefined) {
        const roles = await Promise.all(
          visibleCandidates.map(async (candidate) => candidate.role()),
        );
        if (!roles.every((role) => role === entry.expectedRole)) continue;
      }
      if (visibleCandidates.length > 0 || entry.cardinality === "ANY") {
        return {
          status: "RESOLVED",
          value: {
            semantic,
            selector,
            candidates: Object.freeze([...visibleCandidates]),
            fallbackUsed: index > 0,
          },
        };
      }
    }
    if (entry.absence === "VALID_ABSENCE" || entry.absence === "OPTIONAL") {
      return { status: "ABSENT", semantic };
    }
    return {
      status: "UI_CONTRACT_CHANGED",
      semantic,
      reason:
        observedCandidates === 0
          ? "No selector candidate matched"
          : "Selector candidates failed visibility, role, or cardinality validation",
    };
  }
}
