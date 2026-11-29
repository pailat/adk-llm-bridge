import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import {
  checkStepWrites,
  STEP_WRITE_REFUSAL_CODES,
  type StepWritesCheck,
} from "../../../src/agents/results/index.js";
import { createStepWriteRealPath } from "../../../src/workflows/node/index.js";
import { DEFAULT_DENIED_PATH_PATTERNS } from "../../../src/workflows/spec/schema.js";

const OWNS = ["src/billing", "tests/billing"];

function codes(check: StepWritesCheck): string[] {
  return check.refusals.map((refusal) => refusal.code);
}

describe("checkStepWrites: scope", () => {
  test("accepts writes inside the owned paths that match the claim", () => {
    const check = checkStepWrites({
      owns: OWNS,
      claimed: ["src/billing/invoice.ts", "tests/billing/invoice.test.ts"],
      actual: ["tests/billing/invoice.test.ts", "./src/billing//invoice.ts"],
    });
    expect(check).toEqual({ ok: true, refusals: [] });
  });

  test("fails closed on a changed file outside the owned paths", () => {
    const check = checkStepWrites({
      owns: OWNS,
      claimed: ["src/billing/a.ts"],
      actual: ["src/billing/a.ts", "README.md"],
    });
    expect(check.ok).toBe(false);
    expect(check.refusals).toEqual([
      expect.objectContaining({
        code: "STEP_WRITE_OUTSIDE_SCOPE",
        severity: "high",
        source: "actual",
        index: 1,
        path: "README.md",
      }),
      expect.objectContaining({
        code: "STEP_WRITE_UNCLAIMED",
        severity: "medium",
        source: "actual",
        index: 1,
      }),
    ]);
  });

  test("compares the owned paths exactly, not folded", () => {
    const check = checkStepWrites({
      owns: OWNS,
      claimed: ["SRC/billing/a.ts", "src/billingx/a.ts"],
      actual: ["SRC/billing/a.ts", "src/billingx/a.ts"],
    });
    expect(codes(check)).toEqual([
      "STEP_WRITE_OUTSIDE_SCOPE",
      "STEP_WRITE_OUTSIDE_SCOPE",
      "STEP_WRITE_OUTSIDE_SCOPE",
      "STEP_WRITE_OUTSIDE_SCOPE",
    ]);
  });

  test("fails closed on an empty diff", () => {
    const check = checkStepWrites({ owns: OWNS, claimed: [], actual: [] });
    expect(check.ok).toBe(false);
    expect(codes(check)).toEqual(["STEP_WRITE_EMPTY_DIFF"]);
  });

  test("accepts an empty diff only when the host allows it", () => {
    expect(
      checkStepWrites({
        owns: OWNS,
        claimed: [],
        actual: [],
        allowEmptyDiff: true,
      }),
    ).toEqual({ ok: true, refusals: [] });
  });

  test("an empty diff with a claim is still a mismatch", () => {
    const check = checkStepWrites({
      owns: OWNS,
      claimed: ["src/billing/a.ts"],
      actual: [],
      allowEmptyDiff: true,
    });
    expect(check.ok).toBe(true);
    expect(codes(check)).toEqual(["STEP_WRITE_CLAIMED_UNCHANGED"]);
  });

  test("throws when an owned path is not canonical", () => {
    expect(() =>
      checkStepWrites({ owns: ["./src"], claimed: [], actual: ["src/a"] }),
    ).toThrow(TypeError);
  });
});

describe("checkStepWrites: claimed against actual", () => {
  test("a changed file the claim leaves out is a medium finding", () => {
    const check = checkStepWrites({
      owns: OWNS,
      claimed: ["src/billing/a.ts"],
      actual: ["src/billing/a.ts", "src/billing/b.ts"],
    });
    expect(check.ok).toBe(true);
    expect(check.refusals).toEqual([
      expect.objectContaining({
        code: "STEP_WRITE_UNCLAIMED",
        severity: "medium",
        path: "src/billing/b.ts",
      }),
    ]);
  });

  test("a claimed file that did not change is a medium finding", () => {
    const check = checkStepWrites({
      owns: OWNS,
      claimed: ["src/billing/a.ts", "src/billing/ghost.ts"],
      actual: ["src/billing/a.ts"],
    });
    expect(check.ok).toBe(true);
    expect(check.refusals).toEqual([
      expect.objectContaining({
        code: "STEP_WRITE_CLAIMED_UNCHANGED",
        severity: "medium",
        source: "claimed",
        index: 1,
      }),
    ]);
  });

  test("a claim outside the owned paths fails closed even if unchanged", () => {
    const check = checkStepWrites({
      owns: OWNS,
      claimed: ["src/billing/a.ts", "src/auth/a.ts"],
      actual: ["src/billing/a.ts"],
    });
    expect(check.ok).toBe(false);
    expect(codes(check)).toEqual([
      "STEP_WRITE_OUTSIDE_SCOPE",
      "STEP_WRITE_CLAIMED_UNCHANGED",
    ]);
  });

  test("an invalid path is refused, not compared", () => {
    const check = checkStepWrites({
      owns: OWNS,
      claimed: ["src/billing/../../etc/passwd"],
      actual: ["src/billing/../../etc/passwd"],
    });
    expect(codes(check)).toEqual(["STEP_WRITE_INVALID", "STEP_WRITE_INVALID"]);
  });
});

describe("checkStepWrites: denied names inside owned paths", () => {
  test.each([
    ["src/billing/.env", "STEP_WRITE_DENIED"],
    ["src/billing/sub/.git/config", "STEP_WRITE_DENIED"],
    ["src/billing/.g​it/HEAD", "STEP_WRITE_INVALID"],
    ["src/billing/GIT~1/HEAD", "STEP_WRITE_DENIED"],
    ["src/billing/a:b", "STEP_WRITE_INVALID"],
    ["src/billing/.git./HEAD", "STEP_WRITE_DENIED"],
  ])("%j is refused as %s", (path, code) => {
    const check = checkStepWrites({
      owns: OWNS,
      claimed: [path],
      actual: [path],
      deniedPathPatterns: DEFAULT_DENIED_PATH_PATTERNS,
    });
    expect(check.ok).toBe(false);
    expect(codes(check)).toEqual([code, code]);
  });

  test("short names and stream names are refused without patterns", () => {
    const check = checkStepWrites({
      owns: OWNS,
      claimed: ["src/billing/GIT~1/HEAD"],
      actual: ["src/billing/GIT~1/HEAD"],
    });
    expect(codes(check)).toEqual(["STEP_WRITE_DENIED", "STEP_WRITE_DENIED"]);
  });
});

describe("checkStepWrites: real paths", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) {
      rmSync(root, { recursive: true, force: true });
    }
  });

  /** A workspace with `src/billing` and links planted inside it. */
  function workspace(): { root: string; project: string } {
    const root = mkdtempSync(join(tmpdir(), "acme-step-writes-"));
    roots.push(root);
    const project = join(root, "project");
    mkdirSync(join(project, "src", "billing"), { recursive: true });
    mkdirSync(join(project, "docs"));
    mkdirSync(join(project, ".git"));
    mkdirSync(join(root, "outside"));
    symlinkSync(
      join(root, "outside"),
      join(project, "src", "billing", "escape"),
    );
    symlinkSync("../../docs", join(project, "src", "billing", "docs-link"));
    symlinkSync("../../.git", join(project, "src", "billing", "repo"));
    symlinkSync("loop-b", join(project, "src", "billing", "loop-a"));
    symlinkSync("loop-a", join(project, "src", "billing", "loop-b"));
    // A dangling link whose `..` comes after a symlinked hop.
    mkdirSync(join(root, "outside", "dir"));
    symlinkSync(
      join(root, "outside", "dir"),
      join(project, "src", "billing", "hop"),
    );
    symlinkSync("hop/../pwned", join(project, "src", "billing", "chained"));
    // A dangling relative `..` link under a symlinked parent.
    mkdirSync(join(root, "outside", "a", "b"), { recursive: true });
    symlinkSync(
      join(root, "outside", "a", "b"),
      join(project, "src", "billing", "nest"),
    );
    symlinkSync("../billing-pwned", join(root, "outside", "a", "b", "up"));
    return { root, project };
  }

  function check(project: string, path: string): StepWritesCheck {
    return checkStepWrites({
      owns: ["src/billing"],
      claimed: [path],
      actual: [path],
      deniedPathPatterns: DEFAULT_DENIED_PATH_PATTERNS,
      realPath: createStepWriteRealPath(project),
    });
  }

  test("accepts a plain file inside the owned path", () => {
    const { project } = workspace();
    expect(check(project, "src/billing/new.ts")).toEqual({
      ok: true,
      refusals: [],
    });
  });

  test.each([
    ["a symlink out of the project", "src/billing/escape/x.ts"],
    ["a symlink to an unowned path", "src/billing/docs-link/x.md"],
    ["a symlink loop", "src/billing/loop-a/x.ts"],
    ["a dangling link through a symlinked hop", "src/billing/chained"],
    ["a dangling link below a symlinked parent", "src/billing/nest/up"],
  ])("refuses %s", (_name, path) => {
    const { project } = workspace();
    const result = check(project, path);
    expect(result.ok).toBe(false);
    expect(codes(result)).toEqual([
      "STEP_WRITE_REAL_PATH_ESCAPE",
      "STEP_WRITE_REAL_PATH_ESCAPE",
    ]);
  });

  test("refuses a symlink whose real path names a denied entry", () => {
    const { project } = workspace();
    const result = check(project, "src/billing/repo/config");
    expect(result.ok).toBe(false);
    expect(codes(result)).toEqual(["STEP_WRITE_DENIED", "STEP_WRITE_DENIED"]);
  });

  test("createStepWriteRealPath refuses a path with a `..` segment", () => {
    const { project } = workspace();
    const realPath = createStepWriteRealPath(project);
    expect(realPath("src/billing/hop/../a.ts")).toBeUndefined();
    expect(realPath("src/billing/missing/../a.ts")).toBeUndefined();
    expect(realPath("src\\billing\\..\\a.ts")).toBeUndefined();
    expect(realPath("src/billing/a.ts")).toBe("src/billing/a.ts");
  });

  test("a realPath that throws fails closed", () => {
    const result = checkStepWrites({
      owns: ["src/billing"],
      claimed: ["src/billing/a.ts"],
      actual: ["src/billing/a.ts"],
      realPath: () => {
        throw new Error("Acme volume is gone");
      },
    });
    expect(codes(result)).toEqual([
      "STEP_WRITE_REAL_PATH_ESCAPE",
      "STEP_WRITE_REAL_PATH_ESCAPE",
    ]);
  });

  test("reads a leading ~ as a name in the project", () => {
    const { project } = workspace();
    const realPath = createStepWriteRealPath(project);
    expect(realPath("~/notes.md")).toBe("~/notes.md");
  });

  test("resolves a relative root against the current directory", () => {
    const { project } = workspace();
    const realPath = createStepWriteRealPath(relative(process.cwd(), project));
    expect(realPath("src/billing/docs-link/x.md")).toBe("docs/x.md");
  });

  test("a project reached through a symlink still resolves inside", () => {
    const { root, project } = workspace();
    const alias = join(root, "alias");
    symlinkSync(project, alias);
    expect(check(alias, "src/billing/new.ts")).toEqual({
      ok: true,
      refusals: [],
    });
  });
});

test("the refusal codes are frozen and complete", () => {
  expect(Object.isFrozen(STEP_WRITE_REFUSAL_CODES)).toBe(true);
  expect([...STEP_WRITE_REFUSAL_CODES]).toEqual([
    "STEP_WRITE_EMPTY_DIFF",
    "STEP_WRITE_INVALID",
    "STEP_WRITE_DENIED",
    "STEP_WRITE_OUTSIDE_SCOPE",
    "STEP_WRITE_REAL_PATH_ESCAPE",
    "STEP_WRITE_UNCLAIMED",
    "STEP_WRITE_CLAIMED_UNCHANGED",
  ]);
});
