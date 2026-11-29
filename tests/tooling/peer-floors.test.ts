import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { FRAGMENT_DIR } from "../../scripts/changelog.js";

const ROOT = resolve(import.meta.dir, "../..");
const manifest = JSON.parse(
  readFileSync(join(ROOT, "package.json"), "utf8"),
) as {
  version: string;
  peerDependencies: Record<string, string>;
};

/**
 * The lowest version of each peer a published 0.7.x release accepts. A 0.7.x
 * patch must keep accepting it: raising a floor gives hosts on the old
 * version a peer conflict, which `CONTRIBUTING.md` ships only in a minor
 * release. Move these only together with the version leaving 0.7.
 */
const PUBLISHED_0_7_FLOORS: Record<string, string> = {
  "@anthropic-ai/claude-agent-sdk": "0.3.319",
  "@google/adk": "2.5.0",
  "@google/genai": "2.29.1",
  "@jitl/quickjs-wasmfile-release-sync": "0.32.0",
  "@openai/codex-sdk": "0.167.2",
  "@opentelemetry/api": "1.9.1",
  "quickjs-emscripten-core": "0.32.0",
  zod: "4.0.0",
};

const onPatchLine = manifest.version.startsWith("0.7.");

describe.if(onPatchLine)("0.7.x releases stay additive", () => {
  test("every peer still accepts the floor a published 0.7.x accepted", () => {
    const narrowed = Object.entries(PUBLISHED_0_7_FLOORS)
      .filter(
        ([name, floor]) =>
          !Bun.semver.satisfies(floor, manifest.peerDependencies[name] ?? ""),
      )
      .map(
        ([name, floor]) =>
          `${name} ${manifest.peerDependencies[name]} no longer accepts ${floor}`,
      );
    expect(narrowed).toEqual([]);
  });

  test("no unreleased fragment has a Breaking section", () => {
    const dir = join(ROOT, FRAGMENT_DIR);
    const breaking = readdirSync(dir)
      .filter((file) => file.endsWith(".md"))
      .filter((file) =>
        /^### Breaking\s*$/m.test(readFileSync(join(dir, file), "utf8")),
      );
    expect(breaking).toEqual([]);
  });
});
