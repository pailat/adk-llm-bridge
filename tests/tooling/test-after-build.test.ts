/**
 * `bun run ci` runs the suite before it builds, so a test that only breaks
 * once `dist/` exists stays green there. The tests that load examples through
 * the examples helper run again after the build (`test:after-build`).
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

const root = join(import.meta.dir, "..", "..");
const scripts: Record<string, string> = JSON.parse(
  readFileSync(join(root, "package.json"), "utf8"),
).scripts;

/** Imports `tests/helpers/example-modules/index.ts` from a test file. */
const HELPER_IMPORT =
  /from "(?:\.{1,2}\/)+(?:helpers\/)?example-modules\/index\.js"/;

/** The test files under `tests/` that import the examples helper. */
function exampleTests(): string[] {
  return readdirSync(join(root, "tests"), { recursive: true })
    .map(String)
    .filter((file) => file.endsWith(".test.ts"))
    .filter((file) =>
      HELPER_IMPORT.test(readFileSync(join(root, "tests", file), "utf8")),
    )
    .map((file) => relative(root, join(root, "tests", file)))
    .map((file) => file.split("\\").join("/"))
    .sort();
}

describe("test:after-build", () => {
  test("runs every test that loads an example, and the helper's own test", () => {
    const listed = (scripts["test:after-build"] ?? "")
      .split(/\s+/)
      .filter((part) => part.endsWith(".test.ts"))
      .map((part) => part.replace(/^\.\//, ""))
      .sort();
    const expected = [
      ...exampleTests(),
      "tests/helpers/example-modules.test.ts",
    ].sort();
    expect(listed).toEqual(expected);
  });

  test("bun run ci runs it after the build", () => {
    const ci = (scripts.ci ?? "").split("&&").map((part) => part.trim());
    const build = ci.indexOf("bun run build");
    expect(build).toBeGreaterThan(-1);
    expect(ci.indexOf("bun run test:after-build")).toBeGreaterThan(build);
  });
});
