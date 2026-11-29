import {
  createDeniedPathMatcher,
  type DeniedPathReason,
  deniedPathReason,
  foldPathSegment,
  STREAM_NAME_PROBLEM,
  streamNameProblem,
} from "../../internal/path-fold.js";
import {
  HIDDEN_CHARACTER_PROBLEM,
  hiddenCharacterProblem,
  traversalAliasProblem,
} from "../../internal/path-readings.js";
import { portablePathProblem } from "../../internal/portable-path.js";
import {
  validateWorkflowPath,
  workflowPathClaimsOverlap,
} from "../../orchestration/json.js";
import {
  type RunSpecIssue,
  type RunSpecIssueCode,
  runSpecIssue,
} from "../issues.js";
import {
  RUN_SPEC_LIMITS,
  type RunRules,
  type RunSpec,
  runSpecWorkspacePath,
} from "../schema.js";

/**
 * Reason text of the shared path grammar, mapped to its issue code.
 *
 * The keys must equal the strings `portablePathProblem` returns; an unknown
 * reason falls back to `RUN_SPEC_PATH_INVALID`.
 */
const PROBLEM_CODES: Readonly<Record<string, RunSpecIssueCode>> = {
  "must be relative": "RUN_SPEC_PATH_ABSOLUTE",
  "must not traverse parent directories": "RUN_SPEC_PATH_TRAVERSAL",
  "must use forward slashes": "RUN_SPEC_PATH_BACKSLASH",
  "must be canonical": "RUN_SPEC_PATH_NOT_CANONICAL",
  "must identify an entry below the root": "RUN_SPEC_PATH_ROOT_NOT_ALLOWED",
};

/**
 * Most units of glob matching work per call: one per name tried against a
 * glob pattern, plus one per pattern part scanned in a full match.
 *
 * @remarks
 * A segment is tried once, or twice when it has trailing dots or spaces (as
 * written and without them). The budget covers one try of every segment of
 * a spec at the plan limits (1,024 paths of 64 segments) against the most
 * glob patterns a rule set may hold (1,024). Second tries and full matches
 * spend more, so such a spec whose segments contain the patterns' literals
 * can run out. A path that would exceed it is denied unchecked, never
 * accepted.
 *
 * @internal
 */
export const MAX_GLOB_MATCH_WORK =
  RUN_SPEC_LIMITS.maxTotalAllowedPaths *
  RUN_SPEC_LIMITS.maxPathSegments *
  RUN_SPEC_LIMITS.maxRuleListEntries;

/** Reason given for a path with more segments than the hard limit. */
const SEGMENTS_PROBLEM = `must have at most ${RUN_SPEC_LIMITS.maxPathSegments} segments`;

interface Entry {
  readonly lane: number;
  readonly index: number;
  readonly folded: string;
  readonly sortKey: string;
}

/**
 * Checks the paths rules of a run spec whose shape is already valid and
 * appends one issue per violation.
 *
 * @remarks
 * Every path must be a canonical portable path below the project root, with
 * at most `RUN_SPEC_LIMITS.maxPathSegments` segments, no `:` (which names an
 * alternate data stream on Windows), no segment matching a
 * denied pattern and no segment shaped like a Windows 8.3 short name
 * (`GIT~1`), which could alias a denied name. The allowed paths of the lanes must not
 * repeat or nest, ignoring case and Unicode compatibility forms (NFKC). A
 * path is also a traversal when a segment would read as `..` after a host
 * strips trailing dots and spaces, maps compatibility characters (NFKC) or
 * separator look-alikes to ASCII, or decodes percent escapes. Overlap also
 * ignores trailing dots and spaces, which Windows ignores in a name; a path
 * with a `:` is refused before the overlap pass, and also reported as denied
 * when its name without the stream suffix is denied. Values are never
 * rewritten; those readings are only compared. Names are folded by the
 * same function as `checkStepWrites`, so a name refused here is refused
 * after a step too.
 *
 * Cost: sorting is `O(p log p)` for `p` paths. Exact patterns are a set
 * lookup. Glob matching first looks for the longest literal part of each
 * pattern in the segment, and is bounded by {@link MAX_GLOB_MATCH_WORK} units
 * per call, whatever the number of distinct segments and host patterns; a path
 * reached after the budget is spent is denied, not accepted unchecked, and
 * the paths after it are not matched against the patterns. Lane ids are compared
 * case-sensitively here; case-only lane id collisions are a graph issue.
 *
 * @param spec - The spec, already shape-checked.
 * @param rules - The host's rules.
 * @param issues - Receives the issues found.
 * @experimental
 */
export function checkPathRules(
  spec: RunSpec,
  rules: RunRules,
  issues: RunSpecIssue[],
): void {
  const denied = createDeniedPathMatcher(
    rules.deniedPathPatterns,
    MAX_GLOB_MATCH_WORK,
  );
  const rootProblem =
    portablePathProblem(spec.projectRoot, {
      canonical: true,
      allowRoot: true,
    }) ??
    hiddenCharacterProblem(spec.projectRoot) ??
    traversalAliasProblem(spec.projectRoot) ??
    streamNameProblem(spec.projectRoot) ??
    segmentsProblem(spec.projectRoot);
  if (rootProblem !== undefined) {
    issues.push(problemIssue(["projectRoot"], "projectRoot", rootProblem));
  }
  const rootDenied =
    rootProblem === undefined || hidesName(rootProblem)
      ? deniedPathReason(spec.projectRoot, denied)
      : undefined;
  if (rootDenied !== undefined) {
    issues.push(deniedIssue(["projectRoot"], "projectRoot", rootDenied));
  }

  const entries: Entry[] = [];
  spec.lanes.forEach((lane, laneIndex) => {
    lane.allowedPaths.forEach((path, index) => {
      const location = ["lanes", laneIndex, "allowedPaths", index];
      const problem =
        portablePathProblem(path, { canonical: true }) ??
        hiddenCharacterProblem(path) ??
        traversalAliasProblem(path) ??
        streamNameProblem(path) ??
        segmentsProblem(path);
      if (problem !== undefined) {
        issues.push(problemIssue(location, "allowed path", problem));
        // A path that only hides a denied name, behind an invisible
        // character or a stream suffix, is reported as both, so the reader
        // sees that it names a secret file.
        const hidden = hidesName(problem)
          ? deniedPathReason(path, denied)
          : undefined;
        if (hidden !== undefined) {
          issues.push(deniedIssue(location, "allowed path", hidden));
        }
        return;
      }
      if (rootProblem === undefined && !joinsValidly(spec.projectRoot, path)) {
        issues.push(
          runSpecIssue(
            "RUN_SPEC_PATH_INVALID",
            location,
            "allowed path joined to projectRoot is not a valid path",
          ),
        );
        return;
      }
      const reason = deniedPathReason(path, denied);
      if (reason !== undefined) {
        issues.push(deniedIssue(location, "allowed path", reason));
      }
      const folded = overlapFold(path);
      entries.push({
        lane: laneIndex,
        index,
        folded,
        sortKey: folded.replaceAll("/", "\u0000"),
      });
    });
  });

  reportOverlaps(spec, entries, issues);
}

function problemIssue(
  path: (string | number)[],
  what: string,
  problem: string,
): RunSpecIssue {
  const code = PROBLEM_CODES[problem] ?? "RUN_SPEC_PATH_INVALID";
  return runSpecIssue(code, path, `${what} ${problem}`);
}

/**
 * Whether a path refused for `problem` can still name a denied entry once
 * the refused part is dropped: an invisible character or a `:` stream suffix.
 */
function hidesName(problem: string): boolean {
  return (
    problem === HIDDEN_CHARACTER_PROBLEM || problem === STREAM_NAME_PROBLEM
  );
}

/** Reports a path with more segments than `RUN_SPEC_LIMITS.maxPathSegments`. */
function segmentsProblem(path: string): string | undefined {
  let segments = 1;
  for (let index = path.indexOf("/"); index !== -1; ) {
    segments += 1;
    if (segments > RUN_SPEC_LIMITS.maxPathSegments) return SEGMENTS_PROBLEM;
    index = path.indexOf("/", index + 1);
  }
  return undefined;
}

function deniedIssue(
  location: (string | number)[],
  what: string,
  reason: DeniedPathReason,
): RunSpecIssue {
  return runSpecIssue(
    "RUN_SPEC_PATH_DENIED",
    location,
    reason === "pattern"
      ? `${what} has a segment that matches a denied path pattern`
      : reason === "short name"
        ? `${what} has a segment that may be a Windows short name (8.3 form), which can alias a denied name`
        : `${what} could not be matched against the denied path patterns within the matching budget; use fewer distinct segments or fewer glob patterns`,
  );
}

function joinsValidly(root: string, path: string): boolean {
  try {
    validateWorkflowPath(runSpecWorkspacePath(root, path));
    return true;
  } catch {
    return false;
  }
}

/** Sorts so an ancestor is followed by its descendants, then sweeps once. */
function reportOverlaps(
  spec: RunSpec,
  entries: Entry[],
  issues: RunSpecIssue[],
): void {
  entries.sort((a, b) => {
    if (a.sortKey !== b.sortKey) return a.sortKey < b.sortKey ? -1 : 1;
    return a.lane - b.lane || a.index - b.index;
  });
  let kept: Entry | undefined;
  for (const entry of entries) {
    if (
      kept !== undefined &&
      workflowPathClaimsOverlap(
        { path: kept.folded, scope: "subtree" },
        { path: entry.folded, scope: "subtree" },
      )
    ) {
      const location = ["lanes", entry.lane, "allowedPaths", entry.index];
      if (kept.lane === entry.lane) {
        issues.push(
          runSpecIssue(
            "RUN_SPEC_PATH_DUPLICATE",
            location,
            `allowed path repeats or nests another path of lane ${laneName(spec, entry.lane)}`,
          ),
        );
      } else {
        issues.push(
          runSpecIssue(
            "RUN_SPEC_PATH_OVERLAP",
            location,
            `allowed path of lane ${laneName(spec, entry.lane)} overlaps a path of lane ${laneName(spec, kept.lane)}`,
          ),
        );
      }
    } else {
      kept = entry;
    }
  }
}

function laneName(spec: RunSpec, lane: number): string {
  return JSON.stringify(spec.lanes[lane]?.taskId ?? lane);
}

/**
 * The overlap key of a path: each segment folded as `checkStepWrites` folds
 * it ({@link foldPathSegment}), so `src/api.`, `src/API `, `src/api::$DATA`
 * and fullwidth `src/ａｐｉ` all name `src/api`.
 */
function overlapFold(path: string): string {
  return path.split("/").map(foldPathSegment).join("/");
}
