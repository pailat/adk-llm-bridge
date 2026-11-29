/**
 * `resolveBridgeToSource` must register its mocks under the bare
 * `adk-llm-bridge` specifiers, the ones an example imports, whether or not
 * `dist/` is built. Bun resolves a `mock.module` specifier from the calling
 * file and keys the mock by the resolved path when there is one; from inside
 * this package, the self-reference resolves `adk-llm-bridge` to `dist/` once
 * it exists, and the example's own import (which cannot resolve) then misses
 * the mock.
 */
import { describe, expect, test } from "bun:test";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

const helperDir = dirname(
  fileURLToPath(import.meta.resolve("./example-modules/index.js")),
);

describe("resolveBridgeToSource", () => {
  for (const entry of [
    "adk-llm-bridge",
    "adk-llm-bridge/agents",
    "adk-llm-bridge/workflows",
  ]) {
    test(`${entry} does not resolve from the helper's directory`, () => {
      expect(() => Bun.resolveSync(entry, helperDir)).toThrow();
    });
  }
});
