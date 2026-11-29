/**
 * Lets a test load an example's source files. The examples are standalone
 * projects that depend on the published `adk-llm-bridge`, so the repository
 * install does not link it for them; these mocks resolve the package's
 * entries to this checkout's source instead. Every other import of an example
 * (`@google/adk`, the Codex SDK, ...) resolves from the root `node_modules`.
 *
 * Bun resolves a `mock.module` specifier from the file that calls it and keys
 * the mock by the resolved path when there is one. Inside the root package,
 * the self-reference resolves `adk-llm-bridge` to `dist/` once it is built,
 * so the mock would not match the example's import (which cannot resolve).
 * This directory's `package.json` ends that package scope, and the root
 * `node_modules` has no `adk-llm-bridge`: the specifiers never resolve from
 * here, so the mocks are keyed by the bare names an example imports, with or
 * without `dist/`.
 */

import { mock } from "bun:test";

/**
 * Resolves `adk-llm-bridge`, `adk-llm-bridge/agents` and
 * `adk-llm-bridge/workflows` to `src/`. Call it before the first import of an
 * example file.
 */
export function resolveBridgeToSource(): void {
  mock.module("adk-llm-bridge", () => import("../../../src/index.js"));
  mock.module(
    "adk-llm-bridge/agents",
    () => import("../../../src/agents/index.js"),
  );
  mock.module(
    "adk-llm-bridge/workflows",
    () => import("../../../src/workflows/index.js"),
  );
}
