import { describe, expect, test } from "bun:test";
import { checkStepWrites } from "../../../src/agents/results/step-writes.js";
import {
  createDeniedPathMatcher,
  deniedPathReason,
  foldPathSegment,
  isShortNameSegment,
} from "../../../src/workflows/internal/path-fold.js";
import type { RunSpecIssue } from "../../../src/workflows/spec/issues.js";
import {
  checkPathRules,
  MAX_GLOB_MATCH_WORK,
} from "../../../src/workflows/spec/rules/paths.js";
import { testRules, validSpec } from "../spec/helpers.js";

const DENIED = testRules().deniedPathPatterns;

function denied(path: string): string | undefined {
  return deniedPathReason(
    path,
    createDeniedPathMatcher(DENIED, MAX_GLOB_MATCH_WORK),
  );
}

describe("foldPathSegment", () => {
  test.each([
    [".GIT", ".git"],
    [".g‌it", ".git"],
    [".g​it", ".git"],
    [".git.", ".git"],
    [".git ", ".git"],
    [".git. . ", ".git"],
    ["．git", ".git"],
    [".Git﻿", ".git"],
    [".env::$DATA", ".env"],
    ["ﬁle", "file"],
    ["ſecret", "secret"],
    ["..", ".."],
    [".", "."],
    ["Key", "key"],
  ])("folds %j to %j", (segment, folded) => {
    expect(foldPathSegment(segment)).toBe(folded);
  });

  test("keeps a segment that would fold to nothing as written", () => {
    expect(foldPathSegment("...")).toBe("...");
  });
});

describe("isShortNameSegment", () => {
  test.each(["GIT~1", "git~12", "ENV~1.TXT", "progra~1", "GIT~1.", "Git~1 "])(
    "%j is an 8.3 alias",
    (segment) => {
      expect(isShortNameSegment(segment)).toBe(true);
    },
  );

  test.each(["git", "a~b", "file~x.txt", "very-long-name~1", "notes~draft"])(
    "%j is not an 8.3 alias",
    (segment) => {
      expect(isShortNameSegment(segment)).toBe(false);
    },
  );
});

/**
 * Adversarial paths, each below an allowed subtree, that the validator and
 * the enforcer must both refuse.
 */
const ADVERSARIAL: readonly string[] = [
  "src/api/.env",
  "src/api/nested/.env.local",
  "src/api/nested/.git/config",
  "src/api/.GIT/HEAD",
  "src/api/.g​it/HEAD",
  "src/api/.g‌it/HEAD",
  "src/api/.git./HEAD",
  "src/api/.git /HEAD",
  "src/api/．git/HEAD",
  "src/api/GIT~1/HEAD",
  "src/api/ENV~1.TXT",
  "src/api/.env::$DATA",
  "src/api/.git:stream/HEAD",
  "src/api/a:b",
  "src/api/../../x",
  "src/api/.. /x",
  "src/api/%2e%2e/x",
  "src/api/key.PEM",
  "src/api/．env",
];

describe("deniedPathReason", () => {
  test.each([
    ["src/api/.env", "pattern"],
    ["src/api/.g​it/HEAD", "pattern"],
    ["src/api/.git./HEAD", "pattern"],
    ["src/api/．git/HEAD", "pattern"],
    ["src/api/GIT~1/HEAD", "short name"],
    ["src/api/.env::$DATA", "pattern"],
  ])("%j is denied for %j", (path, reason) => {
    expect(denied(path)).toBe(reason);
  });

  test.each(["src/api/environment", "src/api/.github/ci.yml", "src/a.ts"])(
    "%j is not denied",
    (path) => {
      expect(denied(path)).toBeUndefined();
    },
  );

  test("denies a path whose matching ran out of budget", () => {
    const matcher = createDeniedPathMatcher(["*x*"], 0);
    expect(deniedPathReason("src/a", matcher)).toBe("unchecked");
  });
});

describe("one fold for the validator and the enforcer", () => {
  function specIssues(path: string): RunSpecIssue[] {
    const spec = validSpec();
    const lane = spec.lanes[0];
    if (lane === undefined) throw new Error("validSpec has no lane");
    spec.lanes[0] = { ...lane, allowedPaths: [path] };
    const issues: RunSpecIssue[] = [];
    checkPathRules(spec, testRules(), issues);
    return issues;
  }

  test.each(ADVERSARIAL)("the run spec refuses %j as an owned path", (path) => {
    expect(specIssues(path)).not.toEqual([]);
  });

  test.each(ADVERSARIAL)("the post-step check refuses %j", (path) => {
    const check = checkStepWrites({
      owns: ["src/api"],
      claimed: [path],
      actual: [path],
      deniedPathPatterns: DENIED,
    });
    expect(check.ok).toBe(false);
    expect(check.refusals.some((refusal) => refusal.severity === "high")).toBe(
      true,
    );
  });

  test("lanes whose owned paths differ only by NFKC overlap", () => {
    const spec = validSpec();
    const [first, second] = spec.lanes;
    if (first === undefined || second === undefined) {
      throw new Error("validSpec has fewer than two lanes");
    }
    spec.lanes[0] = { ...first, allowedPaths: ["src/ﬁles"] };
    spec.lanes[1] = { ...second, allowedPaths: ["src/files"] };
    const issues: RunSpecIssue[] = [];
    checkPathRules(spec, testRules(), issues);
    expect(issues.map((issue) => issue.code)).toEqual([
      "RUN_SPEC_PATH_OVERLAP",
    ]);
  });
});
