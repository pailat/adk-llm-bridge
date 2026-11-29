/**
 * The SDK version jobs in ci.yml must report on the version they claim: the
 * genai canary runs its tests only once @google/genai 3 is installed, and the
 * Claude range legs install an exact version and check it.
 */

import { describe, expect, test } from "bun:test";
import { join } from "node:path";

type Step = { id?: string; name?: string; if?: string; run?: string };
type Workflow = { jobs: Record<string, { steps: Step[] }> };

const workflow = Bun.YAML.parse(
  await Bun.file(
    join(import.meta.dir, "..", "..", ".github/workflows/ci.yml"),
  ).text(),
) as Workflow;

const step = (job: string, name: string): Step => {
  const found = workflow.jobs[job]?.steps.find((s) => s.name?.startsWith(name));
  if (!found) throw new Error(`${job} has no step "${name}"`);
  return found;
};

describe("genai-canary", () => {
  const install = step("genai-canary", "Install the canary @google/adk");

  test("the install step has an id and fails unless genai 3 installed", () => {
    expect(install.id).toBe("genai3");
    expect(install.run).toContain("3.*)");
    expect(install.run).toContain("exit 1");
  });

  test("the tests run only after genai 3 installed", () => {
    const tests = step("genai-canary", "Tests against @google/genai 3");
    expect(tests.if).toContain("!cancelled()");
    expect(tests.if).toContain(`steps.${install.id}.outcome == 'success'`);
  });
});

describe("claude-sdk-range", () => {
  test("installs an exact version and checks it is the one installed", () => {
    const install = step("claude-sdk-range", "Install the range's");
    expect(install.run).toContain("npm view");
    expect(install.run).toContain('"$installed" != "$spec"');
  });
});
