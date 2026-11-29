import {
  createDeniedPathMatcher,
  type DeniedPathMatcher,
  deniedPathReason,
  streamNameProblem,
} from "../../workflows/internal/path-fold.js";
import {
  hiddenCharacterProblem,
  traversalAliasProblem,
} from "../../workflows/internal/path-readings.js";
import {
  normalizePortablePath,
  portablePathContains,
  portablePathProblem,
} from "../../workflows/internal/portable-path.js";

/**
 * Units of glob matching work per call, the run spec validator's budget
 * (1,024 paths of 64 segments against 1,024 glob patterns). A path reached
 * once it is spent is refused as denied, never accepted.
 */
const MAX_GLOB_MATCH_WORK = 1_024 * 64 * 1_024;

/**
 * Codes of the refusals {@link checkStepWrites} returns.
 *
 * @remarks
 * Severity `high` (the step fails closed):
 * - `STEP_WRITE_EMPTY_DIFF`: the step changed no file, and the host did not
 *   set `allowEmptyDiff`.
 * - `STEP_WRITE_INVALID`: the path is not a portable relative path, as
 *   `checkChangedPaths` reads it (`..`, an absolute path, a backslash, a
 *   hidden character, a segment a host could read as `..`), or has a `:`,
 *   which names an alternate data stream on Windows.
 * - `STEP_WRITE_DENIED`: a segment of the path, or of its real path, matches
 *   a denied path pattern or is shaped like a Windows 8.3 short name
 *   (`GIT~1`), with the fold the run spec validator uses.
 * - `STEP_WRITE_OUTSIDE_SCOPE`: no owned path covers it.
 * - `STEP_WRITE_REAL_PATH_ESCAPE`: through a symlink, the path lands
 *   outside the project or outside the owned paths, or its real path could
 *   not be resolved.
 *
 * Severity `medium` (a review finding; the step does not fail on it):
 * - `STEP_WRITE_UNCLAIMED`: the step changed the file, but its result does
 *   not list it.
 * - `STEP_WRITE_CLAIMED_UNCHANGED`: the result lists the file, but the step
 *   did not change it.
 *
 * @experimental
 */
export const STEP_WRITE_REFUSAL_CODES = Object.freeze([
  "STEP_WRITE_EMPTY_DIFF",
  "STEP_WRITE_INVALID",
  "STEP_WRITE_DENIED",
  "STEP_WRITE_OUTSIDE_SCOPE",
  "STEP_WRITE_REAL_PATH_ESCAPE",
  "STEP_WRITE_UNCLAIMED",
  "STEP_WRITE_CLAIMED_UNCHANGED",
] as const);

/**
 * Code of a step write refusal.
 *
 * @experimental
 */
export type StepWriteRefusalCode = (typeof STEP_WRITE_REFUSAL_CODES)[number];

/**
 * One problem with the files a step changed or claims it changed.
 *
 * @experimental
 */
export interface StepWriteRefusal {
  /** What is wrong; see {@link STEP_WRITE_REFUSAL_CODES}. */
  readonly code: StepWriteRefusalCode;
  /** `high` fails the step; `medium` is a review finding. */
  readonly severity: "high" | "medium";
  /**
   * The list the path comes from: `actual` (what the host saw change) or
   * `claimed` (what the agent's result lists). `actual` for an empty diff.
   */
  readonly source: "actual" | "claimed";
  /** Index of the path in its list; `-1` for an empty diff. */
  readonly index: number;
  /** The path as the list spelled it; empty for an empty diff. */
  readonly path: string;
  /** What is wrong, for people. */
  readonly message: string;
}

/**
 * Input of {@link checkStepWrites}.
 *
 * @experimental
 */
export interface StepWritesInput {
  /**
   * The paths the step owns, relative to the project root, in canonical form
   * with forward slashes, as in a run spec lane's `allowedPaths`. Each covers
   * the entry it names and everything below it; `.` covers the project.
   */
  readonly owns: readonly string[];
  /** The files the agent's result says it changed, such as `changedPaths`. */
  readonly claimed: readonly string[];
  /**
   * The files the host saw change during the step, relative to the project
   * root. With git, record the commit before the step (`base`) and pass the
   * union of `git diff --name-only --no-renames -z <base>` (working tree),
   * `git diff --cached --name-only --no-renames -z <base>` (index) and
   * `git log --name-only --no-renames -m -z --format= <base>..HEAD` (every
   * commit since `base`, so a change committed and then restored is still
   * seen). For files git does not track, snapshot the untracked and ignored
   * files (`git ls-files --others -z`, path plus content hash) before and
   * after the step and add the paths that appeared, vanished or changed;
   * listing them only after the step would report every pre-existing
   * `node_modules` or `.env` file. A fresh worktree with no untracked or
   * ignored files may skip the snapshot. Not seen either way: writes under
   * `.git/`, files flagged assume-unchanged or skip-worktree, and other refs.
   */
  readonly actual: readonly string[];
  /**
   * The host's denied segment patterns, such as a rule set's
   * `deniedPathPatterns`. Short names are refused even without patterns.
   */
  readonly deniedPathPatterns?: readonly string[];
  /**
   * Whether a step that changed nothing passes.
   *
   * @defaultValue `false`: an empty diff fails closed.
   */
  readonly allowEmptyDiff?: boolean;
  /**
   * Resolves a canonical relative path through its symlinks: the canonical
   * relative path, below the project root, of where a write to it lands, or
   * `undefined` when it lands outside the root or cannot be resolved. A
   * function that throws counts as `undefined`. Use
   * `createStepWriteRealPath(root)` from `adk-llm-bridge/workflows/node`.
   *
   * @defaultValue none: only the paths as written are checked.
   */
  readonly realPath?: (path: string) => string | undefined;
}

/**
 * Result of {@link checkStepWrites}.
 *
 * @experimental
 */
export interface StepWritesCheck {
  /** `false` when any refusal has severity `high`. */
  readonly ok: boolean;
  /**
   * The refusals: first those of the actual files, in order, then those of
   * the claimed files; each path's scope refusal before its mismatch.
   */
  readonly refusals: readonly StepWriteRefusal[];
}

/**
 * Checks, after an agent step, the files it changed against the paths it
 * owns and against the files its result claims.
 *
 * @remarks
 * Each path, actual or claimed, must be a portable relative path covered by
 * an owned path, with no denied or short-name segment, and, with `realPath`,
 * must also land under an owned path once its symlinks are resolved, with
 * no denied segment there. Coverage is exact and case-sensitive, as in
 * `checkChangedPaths`; denied names are matched folded (NFKC, hidden
 * characters dropped, case, trailing dots and spaces, stream suffixes), with
 * the fold the run spec validator applies to a lane's `allowedPaths`. A
 * claimed path outside the owned paths fails the step even if it did not
 * change. An empty diff fails closed unless `allowEmptyDiff` is set. A
 * changed file the result does not list, and a listed file that did not
 * change, are `medium` refusals: a review finding, not a failure. Paths are
 * compared in canonical form, so `./src/a.ts` and `src//a.ts` match.
 *
 * Overlap of owned paths across the parallel lanes of one run is refused
 * earlier, by `validateRunSpec` (`RUN_SPEC_PATH_OVERLAP`).
 *
 * @param input - The owned, claimed and actual paths, and the host rules.
 * @returns Whether the step passes, and every refusal.
 * @throws TypeError when an owned path is not canonical. That is the host's
 * error, not the agent's.
 *
 * @experimental
 */
export function checkStepWrites(input: StepWritesInput): StepWritesCheck {
  const owns = input.owns.map((path) => {
    const problem = portablePathProblem(path, {
      canonical: true,
      allowRoot: true,
    });
    if (problem !== undefined) {
      throw new TypeError(`Owned path ${JSON.stringify(path)} ${problem}`);
    }
    return path;
  });
  const matcher = createDeniedPathMatcher(
    input.deniedPathPatterns ?? [],
    MAX_GLOB_MATCH_WORK,
  );
  const refusals: StepWriteRefusal[] = [];

  if (input.actual.length === 0 && input.allowEmptyDiff !== true) {
    refusals.push({
      code: "STEP_WRITE_EMPTY_DIFF",
      severity: "high",
      source: "actual",
      index: -1,
      path: "",
      message: "the step changed no file",
    });
  }

  const context: CheckContext = {
    owns,
    matcher,
    realPath: input.realPath,
  };
  const actual = input.actual.map((path, index) =>
    checkOne(context, "actual", path, index),
  );
  const claimed = input.claimed.map((path, index) =>
    checkOne(context, "claimed", path, index),
  );
  const actualSet = canonicalSet(actual);
  const claimedSet = canonicalSet(claimed);

  actual.forEach((checked, index) => {
    if (checked.refusal !== undefined) refusals.push(checked.refusal);
    const path = input.actual[index] ?? "";
    if (checked.canonical !== undefined && !claimedSet.has(checked.canonical)) {
      refusals.push({
        code: "STEP_WRITE_UNCLAIMED",
        severity: "medium",
        source: "actual",
        index,
        path,
        message: `${JSON.stringify(path)} changed, but the step's result does not list it`,
      });
    }
  });
  claimed.forEach((checked, index) => {
    if (checked.refusal !== undefined) refusals.push(checked.refusal);
    const path = input.claimed[index] ?? "";
    if (checked.canonical !== undefined && !actualSet.has(checked.canonical)) {
      refusals.push({
        code: "STEP_WRITE_CLAIMED_UNCHANGED",
        severity: "medium",
        source: "claimed",
        index,
        path,
        message: `${JSON.stringify(path)} is listed in the step's result, but did not change`,
      });
    }
  });

  return {
    ok: !refusals.some((refusal) => refusal.severity === "high"),
    refusals,
  };
}

interface CheckContext {
  readonly owns: readonly string[];
  readonly matcher: DeniedPathMatcher;
  readonly realPath: ((path: string) => string | undefined) | undefined;
}

/**
 * The outcome of one path: its canonical form when it passed the grammar
 * (so it can be compared with the other list), and its high refusal, if any.
 */
interface Checked {
  readonly canonical?: string;
  readonly refusal?: StepWriteRefusal;
}

/** Checks one path against the grammar, the denied names and the scope. */
function checkOne(
  context: CheckContext,
  source: "actual" | "claimed",
  path: string,
  index: number,
): Checked {
  const refusal = (
    code: StepWriteRefusalCode,
    reason: string,
  ): StepWriteRefusal => ({
    code,
    severity: "high",
    source,
    index,
    path,
    message: `${JSON.stringify(path)} ${reason}`,
  });
  const problem =
    portablePathProblem(path) ??
    hiddenCharacterProblem(path) ??
    traversalAliasProblem(path);
  if (problem !== undefined) {
    return { refusal: refusal("STEP_WRITE_INVALID", problem) };
  }
  const stream = streamNameProblem(path);
  const canonical = normalizePortablePath(path);
  const denied = deniedPathReason(canonical, context.matcher);
  if (denied !== undefined) {
    return {
      canonical,
      refusal: refusal("STEP_WRITE_DENIED", deniedMessage(denied)),
    };
  }
  if (stream !== undefined) {
    return { refusal: refusal("STEP_WRITE_INVALID", stream) };
  }
  if (!context.owns.some((owned) => portablePathContains(owned, canonical))) {
    return {
      canonical,
      refusal: refusal(
        "STEP_WRITE_OUTSIDE_SCOPE",
        "is outside the owned paths",
      ),
    };
  }
  if (context.realPath === undefined) return { canonical };
  const real = resolveReal(context.realPath, canonical);
  if (real === undefined) {
    return {
      canonical,
      refusal: refusal(
        "STEP_WRITE_REAL_PATH_ESCAPE",
        "resolves outside the project, or its real path cannot be resolved",
      ),
    };
  }
  const realDenied = deniedPathReason(real, context.matcher);
  if (realDenied !== undefined) {
    return {
      canonical,
      refusal: refusal(
        "STEP_WRITE_DENIED",
        `resolves to ${JSON.stringify(real)}, which ${deniedMessage(realDenied)}`,
      ),
    };
  }
  if (
    streamNameProblem(real) !== undefined ||
    !context.owns.some((owned) => portablePathContains(owned, real))
  ) {
    return {
      canonical,
      refusal: refusal(
        "STEP_WRITE_REAL_PATH_ESCAPE",
        `resolves to ${JSON.stringify(real)}, outside the owned paths`,
      ),
    };
  }
  return { canonical };
}

/**
 * The canonical real path the host's resolver returns, or `undefined` when
 * it returns nothing usable or throws.
 */
function resolveReal(
  realPath: (path: string) => string | undefined,
  canonical: string,
): string | undefined {
  let real: string | undefined;
  try {
    real = realPath(canonical);
  } catch {
    return undefined;
  }
  if (typeof real !== "string") return undefined;
  if (
    portablePathProblem(real, { allowRoot: true }) !== undefined ||
    hiddenCharacterProblem(real) !== undefined
  ) {
    return undefined;
  }
  return normalizePortablePath(real, { allowRoot: true });
}

function deniedMessage(reason: "pattern" | "short name" | "unchecked"): string {
  return reason === "pattern"
    ? "has a segment that matches a denied path pattern"
    : reason === "short name"
      ? "has a segment that may be a Windows short name (8.3 form), which can alias a denied name"
      : "could not be matched against the denied path patterns within the matching budget";
}

function canonicalSet(checked: readonly Checked[]): ReadonlySet<string> {
  const set = new Set<string>();
  for (const entry of checked) {
    if (entry.canonical !== undefined) set.add(entry.canonical);
  }
  return set;
}
