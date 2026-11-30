/**
 * One group of hits of a source: a pattern starting on a line.
 *
 * @internal
 */
export interface CollectedLeakHit<P> {
  /** The pattern found. */
  readonly pattern: P;
  /** The 1-based line where it starts. */
  readonly line: number;
  /** Whether the baseline lists it. */
  readonly known: boolean;
  /** Occurrences in the group. */
  count: number;
}

/**
 * The hits of one source while it is scanned, grouped by pattern and line.
 *
 * @remarks
 * At most `limit` groups are kept, so memory stays bounded whatever the
 * input; an occurrence past the limit is not kept, but {@link add} still
 * says whether it is known, so the caller's counts and gate cover it.
 *
 * @internal
 */
export class LeakHitCollector<P> {
  readonly #limit: number;
  readonly #hits = new Map<string, CollectedLeakHit<P>>();
  #truncated = false;

  /**
   * @param limit - Most groups kept.
   */
  constructor(limit: number) {
    this.#limit = limit;
  }

  /**
   * Adds one occurrence.
   *
   * @param id - The pattern's id, unique per pattern.
   * @param pattern - The pattern.
   * @param line - The 1-based line where the occurrence starts.
   * @param isKnown - Whether the baseline lists a new group; called once
   * per group kept, and for each occurrence past the limit.
   * @returns Whether the occurrence is known.
   */
  add(id: number, pattern: P, line: number, isKnown: () => boolean): boolean {
    const key = `${id}\u0000${line}`;
    const hit = this.#hits.get(key);
    if (hit !== undefined) {
      hit.count += 1;
      return hit.known;
    }
    const known = isKnown();
    if (this.#hits.size < this.#limit) {
      this.#hits.set(key, { pattern, line, known, count: 1 });
    } else {
      this.#truncated = true;
    }
    return known;
  }

  /** Groups kept. */
  get size(): number {
    return this.#hits.size;
  }

  /** Whether an occurrence was left out past the limit. */
  get truncated(): boolean {
    return this.#truncated;
  }

  /**
   * The groups kept, in order of their first occurrence.
   *
   * @returns The groups.
   */
  values(): IterableIterator<CollectedLeakHit<P>> {
    return this.#hits.values();
  }
}
