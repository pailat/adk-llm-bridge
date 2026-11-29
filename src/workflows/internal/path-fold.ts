/**
 * One fold of path names, and the denied-name match built on it, shared by
 * the run spec's path rules (the validator) and `checkStepWrites` (the
 * enforcer), so a name one refuses the other refuses too.
 *
 * @remarks
 * The module uses no Node built-ins, so the zod-only entries can use it.
 *
 * @packageDocumentation
 */

import { HIDDEN_CHARACTERS, widenedReading } from "./path-readings.js";

/**
 * A segment shaped like a Windows 8.3 short name, such as `GIT~1`,
 * `PROGRA~2` or `ENV~1.TXT`: one to six characters without a dot or a tilde,
 * a tilde and digits, and an optional extension of one to three characters.
 * NTFS can open such a name as an alias of a longer one, and which one
 * depends on the volume, so a pure check cannot tell what it names.
 */
const SHORT_NAME = /^[^.~]{1,6}~[0-9]{1,6}(?:\.[^.]{1,3})?$/u;

/** Longest name before the extension of an 8.3 short name. */
const SHORT_NAME_BASE_LENGTH = 8;

/** Most segment names remembered per matcher, so the memo stays bounded. */
const MAX_REMEMBERED_SEGMENTS = 4_096;

/**
 * Reason given for a path with a `:` in a segment.
 *
 * @internal
 */
export const STREAM_NAME_PROBLEM =
  "must not contain a colon, which names an alternate data stream on Windows";

/**
 * Why a path is denied: a segment matches a pattern, is shaped like a short
 * name, or could not be matched within the work budget.
 *
 * @internal
 */
export type DeniedPathReason = "pattern" | "short name" | "unchecked";

/** A glob pattern split on `*`, with its longest literal part. */
interface Glob {
  readonly parts: readonly string[];
  /** The longest part: a name without it cannot match. */
  readonly literal: string;
}

/**
 * Denied patterns prepared once, for any number of paths.
 *
 * @internal
 */
export interface DeniedPathMatcher {
  /** Folded patterns without `*`, matched by equality. */
  readonly exact: ReadonlySet<string>;
  /** Folded patterns with `*`, prepared for matching. */
  readonly globs: readonly Glob[];
  /**
   * Result per segment name already seen, up to
   * {@link MAX_REMEMBERED_SEGMENTS} names.
   */
  readonly seen: Map<string, boolean>;
  /** Units of glob work left; see {@link createDeniedPathMatcher}. */
  work: number;
  /**
   * Set once a path was reported unchecked: the caller already refuses it,
   * so later paths skip the patterns (short names are still checked).
   */
  exhausted: boolean;
}

/**
 * Case and Unicode fold of a path or a name, used for every comparison.
 *
 * @remarks
 * Hidden characters (controls, format and default-ignorable code points)
 * are dropped, as HFS+ ignores them, then the text is NFKC normalized, so
 * fullwidth `．git` and the ligature `ﬁ` read as `.git` and `fi`.
 * Upper-casing before lower-casing maps characters such as U+017F (long s)
 * to their base letter, as case-insensitive file systems do; `toLowerCase`
 * alone would not.
 *
 * @param value - A path or a pattern.
 * @returns The folded text.
 * @internal
 */
export function foldPath(value: string): string {
  return value
    .replace(HIDDEN_CHARACTERS, "")
    .normalize("NFKC")
    .toUpperCase()
    .toLowerCase()
    .normalize("NFKC");
}

/**
 * {@link foldPath} of one segment, then the name Windows opens: everything
 * from the first `:` and trailing dots and spaces dropped, so `.git.`,
 * `.git ` and `.git::$DATA` all fold to `.git`.
 *
 * @remarks
 * `.` and `..` are kept, and so is a segment that would fold to nothing.
 *
 * @param segment - One path segment.
 * @returns The folded segment.
 * @internal
 */
export function foldPathSegment(segment: string): string {
  const folded = foldPath(segment);
  if (folded === "." || folded === "..") return folded;
  return windowsName(folded) || folded;
}

/**
 * Whether a segment, folded, looks like a Windows 8.3 short name.
 *
 * @param segment - One path segment.
 * @returns `true` for a name such as `GIT~1` or `ENV~1.TXT`.
 * @internal
 */
export function isShortNameSegment(segment: string): boolean {
  const name = windowsName(foldPath(segment));
  return (
    SHORT_NAME.test(name) &&
    (name.split(".")[0] ?? "").length <= SHORT_NAME_BASE_LENGTH
  );
}

/**
 * Reports a path with a `:` in a segment, which Windows reads as an
 * alternate data stream (`a:b` writes the stream `b` of `a`).
 *
 * @param path - A relative path.
 * @returns {@link STREAM_NAME_PROBLEM}, or `undefined`.
 * @internal
 */
export function streamNameProblem(path: string): string | undefined {
  return path.includes(":") ? STREAM_NAME_PROBLEM : undefined;
}

/**
 * A name without its stream suffix and trailing dots and spaces.
 *
 * @param segment - A folded segment.
 * @returns The name as Windows opens it; may be empty.
 * @internal
 */
export function windowsName(segment: string): string {
  const colon = segment.indexOf(":");
  const name = colon === -1 ? segment : segment.slice(0, colon);
  return trimDotsAndSpaces(name);
}

/**
 * A name without trailing dots and spaces.
 *
 * A loop, not `/[. ]+$/`, which backtracks over every run of dots or spaces
 * that does not end the name: quadratic in the run length.
 */
function trimDotsAndSpaces(name: string): string {
  let end = name.length;
  while (end > 0) {
    const last = name.charCodeAt(end - 1);
    if (last !== 0x2e && last !== 0x20) break;
    end -= 1;
  }
  return name.slice(0, end);
}

/**
 * Prepares denied path patterns for {@link deniedPathReason}.
 *
 * @param patterns - Segment patterns; `*` stands for any run of characters
 * inside one segment. Folded with {@link foldPath}.
 * @param work - Units of glob work the matcher may spend over all paths:
 * one per name tried against a glob pattern, plus one per pattern part
 * scanned in a full match. A path reached once it is spent is
 * `"unchecked"`, never accepted.
 * @returns A matcher to reuse for the paths of one check.
 * @internal
 */
export function createDeniedPathMatcher(
  patterns: readonly string[],
  work: number,
): DeniedPathMatcher {
  const exact = new Set<string>();
  const globs: Glob[] = [];
  for (const pattern of patterns) {
    const folded = foldPath(pattern);
    if (!folded.includes("*")) {
      exact.add(folded);
      continue;
    }
    const parts = folded.split("*");
    let literal = "";
    for (const part of parts) if (part.length > literal.length) literal = part;
    globs.push({ parts, literal });
  }
  return { exact, globs, seen: new Map(), work, exhausted: false };
}

/**
 * Tells whether a path is denied: a segment matches a denied pattern, or is
 * shaped like a Windows short name.
 *
 * @remarks
 * Segments are folded with {@link foldPath}. Everything from the first `:`
 * is dropped (NTFS alternate data streams such as `.env::$DATA`), and so are
 * trailing dots and spaces, because some file systems treat `.env.` and
 * `.env ` as `.env`. The short-name check applies whatever the patterns
 * are. A segment that cannot be matched within the matcher's work budget
 * makes the path `"unchecked"`, which callers refuse; the paths after it
 * skip the patterns.
 *
 * The path is checked as written and, when it differs, in the widened
 * reading of the traversal check ({@link widenedReading}), so `src/。env`
 * and `src/%2eenv` are denied like `src/.env`.
 *
 * @param path - A relative path with `/` separators.
 * @param matcher - From {@link createDeniedPathMatcher}.
 * @returns The reason, or `undefined` when the path is not denied.
 * @internal
 */
export function deniedPathReason(
  path: string,
  matcher: DeniedPathMatcher,
): DeniedPathReason | undefined {
  const reason = deniedSegmentsReason(foldPath(path).split("/"), matcher);
  if (reason !== undefined) return reason;
  const visible = path.replace(HIDDEN_CHARACTERS, "");
  const widened = widenedReading(visible);
  if (widened === visible) return undefined;
  return deniedSegmentsReason(foldPath(widened).split("/"), matcher);
}

/** {@link deniedPathReason} for the folded segments of one reading of a path. */
function deniedSegmentsReason(
  segments: readonly string[],
  matcher: DeniedPathMatcher,
): DeniedPathReason | undefined {
  const patterns =
    !matcher.exhausted && (matcher.exact.size > 0 || matcher.globs.length > 0);
  for (const segment of segments) {
    if (segment === "" || segment === ".") continue;
    if (isFoldedShortName(segment)) return "short name";
    if (!patterns) continue;
    let denied = matcher.seen.get(segment);
    if (denied === undefined) {
      denied = segmentDenied(segment, matcher);
      if (denied === undefined) {
        matcher.exhausted = true;
        return "unchecked";
      }
      if (matcher.seen.size < MAX_REMEMBERED_SEGMENTS) {
        matcher.seen.set(segment, denied);
      }
    }
    if (denied) return "pattern";
  }
  return undefined;
}

/** {@link isShortNameSegment} for a segment already folded. */
function isFoldedShortName(segment: string): boolean {
  const name = windowsName(segment);
  return (
    SHORT_NAME.test(name) &&
    (name.split(".")[0] ?? "").length <= SHORT_NAME_BASE_LENGTH
  );
}

/**
 * Whether a folded segment matches a denied pattern, or `undefined` when the
 * glob work budget runs out first.
 */
function segmentDenied(
  segment: string,
  matcher: DeniedPathMatcher,
): boolean | undefined {
  const name = segment.split(":")[0] ?? "";
  const stripped = trimDotsAndSpaces(name);
  if (matcher.exact.has(name) || matcher.exact.has(stripped)) return true;
  const names = stripped === name ? [name] : [name, stripped];
  for (const glob of matcher.globs) {
    for (const candidate of names) {
      matcher.work -= 1;
      if (matcher.work < 0) return undefined;
      if (!candidate.includes(glob.literal)) continue;
      matcher.work -= glob.parts.length;
      if (matcher.work < 0) return undefined;
      if (globMatches(glob.parts, candidate)) return true;
    }
  }
  return false;
}

/** Matches a name against a pattern split on `*`, its only special character. */
function globMatches(parts: readonly string[], name: string): boolean {
  const first = parts[0] ?? "";
  const last = parts[parts.length - 1] ?? "";
  if (name.length < first.length + last.length) return false;
  if (!name.startsWith(first) || !name.endsWith(last)) return false;
  const end = name.length - last.length;
  let from = first.length;
  for (let i = 1; i < parts.length - 1; i += 1) {
    const part = parts[i] ?? "";
    const at = name.indexOf(part, from);
    if (at === -1 || at + part.length > end) return false;
    from = at + part.length;
  }
  return true;
}
