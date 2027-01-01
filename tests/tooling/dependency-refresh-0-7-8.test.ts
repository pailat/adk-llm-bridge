/**
 * Contract of the 0.7.8 dependency refresh (every dependency but
 * `@google/adk`). It pins the floors the refresh reached, keeps the
 * Claude Agent SDK peer open to every earlier 0.3.x the 0.7 line accepted,
 * keeps the model-variable refusal for names older Claude Code versions read,
 * and keeps the Codex containment constants, the examples and the workflow
 * pins in step with the manifest.
 */

import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { readFragments } from "../../scripts/changelog.js";
import { CLAUDE_CLI_PINNED_FLAGS_REVIEW } from "../../src/agents/driver/claude-cli.js";
import { CODEX_CLI_PINNED_FLAGS_REVIEW } from "../../src/agents/driver/codex-cli.js";
import {
  CONTAINED_CODEX_SDK_VERSION,
  SUPPORTED_CODEX_SDK_VERSIONS,
} from "../../src/agents/driver/codex-sdk-exec.js";
import {
  CLAUDE_MODEL_ENV_RULE,
  isClaudeModelEnv,
  MODEL_FLAGS_REVIEW,
} from "../../src/agents/driver/model.js";

const ROOT = resolve(import.meta.dir, "../..");

interface Manifest {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
}

const readJson = (path: string): Manifest =>
  JSON.parse(readFileSync(path, "utf8")) as Manifest;

const root = readJson(join(ROOT, "package.json"));

/** The lowest version a `^x.y.z`, `~x.y.z` or exact range admits. */
function floorOf(range: string | undefined): string {
  const match = /^[\^~]?(\d+\.\d+\.\d+)$/.exec(range ?? "");
  if (!match) throw new Error(`not a simple range: ${range}`);
  return match[1] as string;
}

/** Versions published upstream that the refresh must reach (floor of the range). */
const FLOORS: ReadonlyArray<[keyof Manifest, string, string]> = [
  ["dependencies", "openai", "7.83.0"],
  ["dependencies", "@anthropic-ai/sdk", "1.25.0"],
  ["devDependencies", "@anthropic-ai/claude-agent-sdk", "0.3.358"],
  ["devDependencies", "@arethetypeswrong/cli", "0.18.6"],
  ["devDependencies", "@biomejs/biome", "2.6.12"],
  ["devDependencies", "@mikro-orm/sqlite", "7.2.17"],
  ["devDependencies", "@opentelemetry/sdk-trace-base", "2.12.2"],
  ["devDependencies", "typescript", "7.1.2"],
];

describe("root manifest", () => {
  for (const [field, name, floor] of FLOORS) {
    test(`${name} reaches ${floor}`, () => {
      const range = root[field]?.[name];
      expect(Bun.semver.order(floorOf(range), floor)).toBeGreaterThanOrEqual(
        0,
      );
    });
  }

  test("the Claude Agent SDK peer still accepts every earlier 0.3.x of the 0.7 line", () => {
    const peer = root.peerDependencies?.["@anthropic-ai/claude-agent-sdk"];
    expect(peer).toBe(">=0.3.319 <0.4");
    expect(CLAUDE_CLI_PINNED_FLAGS_REVIEW.sdkPeerRange).toBe(peer as string);
    for (const version of ["0.3.319", "0.3.332", "0.3.358"]) {
      expect(Bun.semver.satisfies(version, peer as string)).toBe(true);
    }
  });

  test("@google/genai stays on major 2, the major @google/adk 2 depends on", () => {
    expect(floorOf(root.devDependencies?.["@google/genai"]).startsWith("2.")).toBe(
      true,
    );
    expect(root.peerDependencies?.["@google/genai"]).toBe(">=2.29.1 <3");
  });

  test("@types/bun matches the Bun minor the toolchain pins", () => {
    const mise = readFileSync(join(ROOT, "mise.toml"), "utf8");
    const bun = /^bun\s*=\s*"(\d+\.\d+)\.\d+"/m.exec(mise)?.[1];
    expect(bun).toBeDefined();
    const types = floorOf(root.devDependencies?.["@types/bun"]);
    expect(types.split(".").slice(0, 2).join(".")).toBe(bun as string);
  });
});

describe("Claude Code review markers name the reviewed release", () => {
  test("pinned flags, model flags and model env rule were reviewed on 0.3.358 / 2.1.358", () => {
    expect(CLAUDE_CLI_PINNED_FLAGS_REVIEW.reviewedSdkVersion).toBe("0.3.358");
    expect(CLAUDE_CLI_PINNED_FLAGS_REVIEW.reviewedBundledCliVersion).toBe(
      "2.1.358",
    );
    expect(MODEL_FLAGS_REVIEW.claudeCliVersion).toBe("2.1.358");
    expect(CLAUDE_MODEL_ENV_RULE.review).toContain("2.1.358");
  });
});

describe("model-variable refusal keeps protecting earlier Claude Code versions", () => {
  // Names read by Claude Code 2.1.319 to 2.1.332; a newer binary that no
  // longer names one must not make the bridge pass it through to older ones.
  const REFUSED = [
    "ANTHROPIC_MODEL",
    "ANTHROPIC_DEFAULT_MODEL",
    "ANTHROPIC_DEFAULT_OPUS_MODEL",
    "ANTHROPIC_DEFAULT_SONNET_MODEL",
    "ANTHROPIC_DEFAULT_HAIKU_MODEL",
    "ANTHROPIC_DEFAULT_FABLE_MODEL",
    "ANTHROPIC_SMALL_FAST_MODEL",
    "CLAUDE_CODE_SUBAGENT_MODEL",
    "CLAUDE_CODE_3P_MODEL",
    "CLAUDE_CODE_CLIENT_DATA_URL",
  ];

  test.each(REFUSED)("%s is refused", (name) => {
    expect(isClaudeModelEnv(name)).toBe(true);
    expect(isClaudeModelEnv(name.toLowerCase())).toBe(true);
  });

  test("the region variable older versions read stays an accepted exception", () => {
    expect(CLAUDE_MODEL_ENV_RULE.exceptions).toContain(
      "ANTHROPIC_SMALL_FAST_MODEL_AWS_REGION",
    );
    expect(isClaudeModelEnv("ANTHROPIC_SMALL_FAST_MODEL_AWS_REGION")).toBe(
      false,
    );
  });

  test("the drift test no longer demands that one installed binary names every reviewed name", () => {
    const drift = readFileSync(
      join(ROOT, "tests/agents/driver/model-env-drift.test.ts"),
      "utf8",
    );
    // The unconditional forms that failed on 0.3.358 (PR #187, Claude latest leg).
    expect(drift).not.toMatch(
      /for \(const name of MODELB_NAMES\) expect\(names\.has\(name\)\)\.toBe\(true\)/,
    );
    expect(drift).not.toMatch(
      /for \(const name of CLAUDE_MODEL_ENV_RULE\.exceptions\) \{\s*expect\(names\.has\(name\)\)\.toBe\(true\);/,
    );
  });
});

describe("Codex containment stays in step with the manifest", () => {
  const dev = root.devDependencies?.["@openai/codex-sdk"] as string;
  const peer = root.peerDependencies?.["@openai/codex-sdk"] as string;

  test("the development pin is exact and is the contained version", () => {
    expect(dev).toMatch(/^\d+\.\d+\.\d+$/);
    expect(dev).toBe(CONTAINED_CODEX_SDK_VERSION);
    expect(CODEX_CLI_PINNED_FLAGS_REVIEW.reviewedSdkVersion).toBe(dev);
    expect(CODEX_CLI_PINNED_FLAGS_REVIEW.sdkPeerRange).toBe(peer);
  });

  test("the peer accepts exactly the supported versions", () => {
    const listed = peer.split("||").map((part) => part.trim());
    expect([...listed].sort()).toEqual([...SUPPORTED_CODEX_SDK_VERSIONS].sort());
  });

  test("the CI containment matrix names only supported versions other than the pin", () => {
    const ci = readFileSync(join(ROOT, ".github/workflows/ci.yml"), "utf8");
    const matrix = /codex:\s*\[([^\]]*)\]/.exec(ci)?.[1] ?? "";
    const versions = [...matrix.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    expect(versions.length).toBeGreaterThan(0);
    for (const version of versions) {
      expect(SUPPORTED_CODEX_SDK_VERSIONS).toContain(version as string);
      expect(version).not.toBe(CONTAINED_CODEX_SDK_VERSION);
    }
  });
});

describe("examples follow the root manifest", () => {
  const dirs = readdirSync(join(ROOT, "examples"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);

  for (const dir of dirs) {
    let manifest: Manifest;
    try {
      manifest = readJson(join(ROOT, "examples", dir, "package.json"));
    } catch {
      continue;
    }
    const all = { ...manifest.dependencies, ...manifest.devDependencies };
    test(`${dir} uses the root ranges of shared tools and SDKs`, () => {
      for (const name of [
        "@anthropic-ai/claude-agent-sdk",
        "@types/bun",
        "typescript",
        "zod",
        "@opentelemetry/api",
      ]) {
        if (all[name] === undefined) continue;
        expect(`${name} ${all[name]}`).toBe(
          `${name} ${root.devDependencies?.[name]}`,
        );
      }
      if (all["@openai/codex-sdk"] !== undefined) {
        expect(SUPPORTED_CODEX_SDK_VERSIONS).toContain(
          all["@openai/codex-sdk"] as string,
        );
      }
    });
  }
});

describe("GitHub Actions", () => {
  const dir = join(ROOT, ".github/workflows");
  const files = readdirSync(dir).filter((name) => name.endsWith(".yml"));
  const uses = files.flatMap((file) =>
    readFileSync(join(dir, file), "utf8")
      .split("\n")
      .filter((line) => /^\s*-?\s*uses:/.test(line))
      .map((line) => ({ file, line: line.trim() })),
  );

  test("every action is pinned to a full commit with its version in a comment", () => {
    const loose = uses.filter(
      ({ line }) => !/uses: [\w.-]+\/[\w./-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/.test(line),
    );
    expect(loose).toEqual([]);
  });

  test("the Dependabot #186 bumps are applied", () => {
    const text = uses.map(({ line }) => line).join("\n");
    expect(text).not.toContain("949feb2413d6458794dcd2491c4babbbce0c15c1");
    expect(text).not.toContain("915412ff23e8b7659517e607487dbeae018f2934");
    expect(text).toContain(
      "actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0",
    );
    expect(text).toContain(
      "github/codeql-action/init@819595899d1cfe1cc8699600736abce75d59edb3 # v4.39.6",
    );
  });
});

describe("release notes", () => {
  test("an unreleased fragment records the refresh with upstream sources", () => {
    const fragments = readFragments(ROOT);
    const text = fragments
      .map((fragment) =>
        readFileSync(join(ROOT, "changes/unreleased", fragment.name), "utf8"),
      )
      .join("\n");
    expect(text).toContain("0.3.358");
    expect(text).toContain("#186");
    expect(text).toMatch(/https:\/\/github\.com\/anthropics\/claude-agent-sdk-typescript/);
    expect(text).toMatch(/https:\/\/github\.com\/openai\/codex\/releases/);
  });
});
