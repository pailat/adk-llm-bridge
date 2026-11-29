# Development Guide

This document covers setup, commands, architecture decisions and troubleshooting for contributors. For the contribution workflow, pull requests and project policies, see [CONTRIBUTING.md](CONTRIBUTING.md).

## Project Structure

```
adk-llm-bridge/
├── src/
│   ├── index.ts            # Main entry point, exports the public API
│   ├── config.ts           # Global configuration management
│   ├── constants.ts        # Shared constants
│   ├── types.ts            # Shared types
│   ├── core/               # Base classes, provider definitions, config resolution
│   ├── converters/         # ADK <-> OpenAI request and response conversion
│   ├── providers/          # ai-gateway, openrouter, openai, anthropic, xai, custom
│   ├── agents/             # External agents (Claude, Codex, fx)
│   ├── workflows/          # Workflow engine, control plane, durability
│   ├── runtime/            # Agent invocation gateway
│   └── utils/              # JSON, logging, URI and validation helpers
├── tests/                  # Tests, mirroring src/
├── examples/               # Example projects (see examples/README.md)
├── docs/                   # Guides and references (see docs/README.md)
├── scripts/                # Build checks, comment check, conformance runner
├── bunup.config.ts         # Build config (bunup)
└── dist/                   # Built output (generated)
```

## Development Setup

### Prerequisites

- [Bun](https://bun.sh/) >= 1.4.4
- Node.js >= 22.0.0 (CI tests 22, 24 and 26; `mise.toml` pins 26.13.0 for local dev).
  The tests need a real `node` on `PATH`, even under Bun: the external-agent
  interpreter tests in `tests/agents` start Node processes.

### Initial setup

```bash
git clone https://github.com/pailat/adk-llm-bridge.git
cd adk-llm-bridge
bun install
```

### Available commands

| Command | Description |
|---------|-------------|
| `bun run build` | Build the package to `dist/` and fix the private declarations |
| `bun run test` | Run all tests |
| `bun run test:after-build` | Rerun the tests that load examples, with `dist/` built (`bun run ci` runs it after the build) |
| `bun run typecheck` | Type check `src/` only |
| `bun run typecheck:all` | Type check `src/` and `tests/` |
| `bun run typecheck:conformance` | Type check the runtime conformance runner |
| `bun run typecheck:compat:nodenext` | Build, then type check a NodeNext consumer |
| `bun run check:compat:nodenext` | Type check the NodeNext consumer against the current `dist/` (no build) |
| `bun run lint` | Run the Biome linter (whole repo) |
| `bun run lint:fix` | Auto-fix lint issues |
| `bun run format` | Check formatting |
| `bun run format:fix` | Fix formatting |
| `bun run check` | Biome lint, format and import order (enforced by CI) |
| `bun run check:fix` | Auto-fix lint and formatting |
| `bun run check:comments` | Check the [code comment standard](docs/contributing/comments.md) |
| `bun run check:export-docs` | After a build, check that every public export has a TSDoc summary |
| `bun run check:links` | Check relative links and anchors in Markdown files (offline) |
| `bun run lint:publish` | Check the package with `publint` and `attw` |
| `bun run ci` | Full CI: typechecks, Biome check, comment check, link check, tests, one build, package checks and the NodeNext consumer check on that build |

Run a single test file with `bun test <file>`.

## Running Examples Locally

The examples are standalone projects: each `package.json` depends on the
published `adk-llm-bridge` and `@google/adk`, and the root `package.json` has no
workspaces, so the repository install never links the library into an example.
Inside an example, `bun install` and `bun run web` run it against the published
package.

To run an example against the library in this checkout, install a packed
build. `npm pack` produces what `npm publish` would ship, and npm resolves its
`peerDependencies` to the example's own `@google/adk`, so there is a single
copy. Two copies of `@google/adk` (what a `file:../..` link creates) fail to
type check, because ADK brands its classes with a private symbol:

```
Type 'AnthropicLlm' is not assignable to type 'BaseLlm'.
Property '[BASE_MODEL_SYMBOL]' is missing in type 'AnthropicLlm'
```

Both scripts below work on a temporary copy of the example, so the
repository's example files never change:

```bash
# Install the packed build in a copy of each example (or of the ones named),
# type check it and bundle its entry files. CI runs this with --audit.
bun run check:examples
scripts/check-examples.sh --no-build keyless native-features

# Install the packed build in a copy of one example and start `bun run web`
./scripts/test-example.sh basic-agent-anthropic
```

`npm ls @google/adk` in the copy shows one `@google/adk`, the library's being
`deduped`. `KEEP_EXAMPLES_DIR=1` (or `KEEP_EXAMPLE_DIR=1` for
`test-example.sh`) keeps the temporary directory to look at.

## Architecture Decisions

### ADR 001: Factory Functions vs Registry Pattern

**Context:** Users can create LLM instances two ways:

1. **Factory Functions** (recommended):
   ```typescript
   import { Anthropic } from "adk-llm-bridge";
   const agent = new LlmAgent({ model: Anthropic("claude-sonnet-4-5") });
   ```

2. **Registry Pattern** (for adk-devtools):
   ```typescript
   import { LLMRegistry } from "@google/adk";
   import { AnthropicLlm } from "adk-llm-bridge";
   LLMRegistry.register(AnthropicLlm);
   const agent = new LlmAgent({ model: "claude-sonnet-4-5" });
   ```

**Decision:** Support both, but recommend Factory for most users.

**Rationale:**
- Factory is more explicit and type-safe
- Registry is needed for adk-devtools integration
- Both work correctly in production

### ADR 002: TypeScript Type Compatibility

**Context:** ADK's `BaseLlm` uses a private symbol:

```typescript
// In @google/adk (NOT exported)
const BASE_MODEL_SYMBOL = Symbol.for('google.adk.baseModel');

export abstract class BaseLlm {
  readonly [BASE_MODEL_SYMBOL] = true;
}
```

When there are duplicate `@google/adk` packages, TypeScript sees two different symbols and fails type checking.

**Decision:**
- Factories return specific types (e.g., `AnthropicLlm`), not `any`
- Use `peerDependencies` in package.json (already configured)
- Provide `npm pack` workflow for local testing

**Rejected Alternatives:**
- `return type any` - Loses type safety
- `as unknown as BaseLlm` - Code smell, doesn't solve root cause
- Module augmentation - Doesn't work with `unique symbol`

### ADR 003: Provider Architecture

**Context:** Need to support multiple LLM providers with different APIs.

**Decision:** Three-layer architecture:

```
BaseProviderLlm (abstract)
├── OpenAICompatibleLlm (for OpenAI-format APIs)
│   ├── AIGatewayLlm
│   ├── OpenRouterLlm
│   ├── OpenAILlm
│   ├── XAILlm
│   └── CustomLlm
└── AnthropicLlm (native Anthropic SDK)
```

**Rationale:**
- Most providers use OpenAI-compatible format
- Anthropic has a native SDK with better features
- Easy to add new providers by extending appropriate base

## Debugging

### Enable Debug Logs

`@google/adk` reads no `DEBUG` variable. Set the level in your code:

```typescript
import { LogLevel, setLogLevel } from "@google/adk";

setLogLevel(LogLevel.DEBUG);
```

### Common Issues

**1. "Model not found" error**

Check model patterns in provider constants:

```typescript
// src/providers/anthropic/anthropic-llm.ts
export const ANTHROPIC_MODEL_PATTERNS = [/claude-.*/];
```

ADK's `LLMRegistry` adds `^...$` anchors automatically, so patterns should NOT include them.

**2. Tool calls not working**

Enable request/response logging:

```typescript
// Add to your code temporarily
console.log('Request:', JSON.stringify(llmRequest, null, 2));
```

**3. Streaming issues**

Check if the provider supports streaming and the client handles SSE correctly.

**4. Web UI "Sessions" tab empty / `TypeError: i.sort is not a function`**

Upstream `@google/adk-devtools` bug (not ours): the dev-ui frontend calls `.sort()` on
the paginated `listSessions` response object instead of `response.sessions`. Sessions
still persist; verify via `curl http://localhost:8000/apps/<app>/users/<user>/sessions`
or the `express-server` example. Tracked upstream against `google/adk-js`.

### Running Specific Tests

```bash
# Single file
bun test tests/providers/anthropic/factory.test.ts

# Watch mode
bun test --watch

# With pattern
bun test --grep "Anthropic"
```

## Adding a New Provider

### OpenAI-compatible provider

OpenAI-compatible providers are declarative: a `ProviderDefinition` plus factory
functions.

1. Create `src/providers/my-provider/definition.ts` with a `ProviderDefinition`
   (`id`, `errorPrefix`, `defaultBaseURL`, `envKeys`, `modelPatterns`, ...).
2. Create `src/providers/my-provider/index.ts` that calls `createProviderClass`,
   `createProviderFactory` and `createRegisterFunction`. Copy
   `src/providers/openai/index.ts` as a template.
3. Export the new symbols from `src/index.ts`.
4. Add tests in `tests/providers/my-provider/`.
5. Create an example in `examples/basic-agent-my-provider/`.

### Provider with a native SDK

Extend `BaseProviderLlm` (see `src/providers/anthropic/`) and add request and
response converters for the SDK format. Then follow steps 3 to 5 above.

## Upgrading the agent SDKs

Dependabot groups `@anthropic-ai/claude-agent-sdk`, `@openai/codex-sdk`,
`@google/adk`, `@google/genai` and `@opentelemetry/api` into one weekly pull
request (`agent-sdks` in `.github/dependabot.yml`), so the full CI runs on
the combination. It bumps the devDependencies; the peer ranges in
`package.json` move by hand, when these tests ask:

- `tests/agents/driver/pinned-flags-review.test.ts` fails on any new Claude
  Agent SDK, Codex SDK or bundled CLI version until the `args` denylists in
  `claude-cli.ts`, `codex-cli.ts` and `model.ts` are reviewed against it
  (see [Extra args](docs/external-agent-isolation.md#extra-args)).
- `tests/agents/driver/codex-sdk-exec.test.ts` pins the installed
  `@openai/codex-sdk` version and the SHA-256 of the bytes of its
  `dist/index.js` (the whole module: the `CodexExec`, `Thread` and `Codex`
  classes and the helpers that build argv and env, such as
  `serializeConfigOverrides`, `prependPathDirs` and `findCodexPath`). On a
  change, diff the old and new `dist/index.js`, port what changed into the
  contained copy in `src/agents/driver/codex-sdk-exec.ts`, then record the
  version and the hash again.
- `tests/agents/driver/codex-sdk-epipe.test.ts` runs the SDK's own exec
  against a codex that exits mid-prompt and expects the uncaught `EPIPE`.
  When it fails, the SDK handles stdin errors itself: delete the contained
  copy and use the SDK's exec, keeping `CODEX_SDK_INPUT_NOT_DELIVERED` as the
  mapped error. Until then, the text for the upstream report is in
  [docs/upstream/codex-sdk-stdin-epipe.md](docs/upstream/codex-sdk-stdin-epipe.md).

The `claude-sdk-range` CI job runs the Claude suite on the lowest version the
Claude Agent SDK peer range accepts (0.3.319) and on the latest one inside
it. The development pin follows the latest release; the floor stays. Raising
a peer floor is a breaking change, so it waits for a minor release:
`tests/tooling/peer-floors.test.ts` fails on a 0.7.x version whose peer
ranges no longer accept the floors 0.7.x published, or whose unreleased
fragments have a `Breaking` section. Raise the floor (the peer range and
`sdkPeerRange` in `claude-cli.ts`) only to a version that passes the whole
suite.

### `@google/genai` stays on 2.x

`@google/adk` 2.5.0 and the adk-js `main` branch depend on
`@google/genai` `^2.29.1`, and the bridge passes `@google/genai` types and
objects to ADK, so both must resolve the same major. The peer stays
`>=2.29.1 <3` and the devDependency on the latest 2.x until an ADK release
moves to 3.x. Dependabot ignores `@google/genai` majors for that reason.

The non-blocking `genai-canary` CI job builds ADK `main` with
`@google/genai` 3, installs both in the bridge without saving them, and
writes to the job summary whether ADK builds, whether the bridge type
checks, and which tests fail. The install step fails unless a 3.x
`@google/genai` installed, and the tests run only after it succeeded, so the
results are never from genai 2. Read that summary before moving the peer.

## Release Checklist

Releases are tag-driven: pushing a `vX.Y.Z` tag runs `.github/workflows/release.yml`,
which verifies the tag, runs `bun run ci`, publishes to npm with trusted
publishing and provenance, and creates the GitHub release from `CHANGELOG.md`.

1. Update `version` in `package.json`.
2. Set the `adk-llm-bridge` range in every `examples/*/package.json` to
   `^X.Y.Z` (`tests/docs/examples-dependencies.test.ts` checks it against
   `package.json`). In the same commit, move an example's SDK pin (for
   instance `@openai/codex-sdk`) to a version the previous release does not
   accept, and the README line that names it. Before the release, a copied
   example installs the published bridge, so its pins must stay inside the
   published peer ranges; CI does not catch this because
   `scripts/check-examples.sh` installs the packed tarball of the commit.
3. Assemble the changelog fragments into `CHANGELOG.md`:
   ```bash
   bun scripts/changelog.ts preview      # the notes the release gets
   bun scripts/changelog.ts release X.Y.Z  # --date YYYY-MM-DD, default today
   ```
   It moves the Unreleased entries and every `changes/unreleased/*.md`
   fragment (merged by section, fragments in file name order) under
   `## [X.Y.Z] - date`, adds the `[X.Y.Z]:` link and deletes the fragments.
   A prerelease (`release X.Y.Z-rc.N`) copies the notes instead, keeping the
   Unreleased entries and the fragments, so the final `release X.Y.Z` lists
   them again. Review the result and edit it by hand if needed.
4. Run `bun run ci`.
5. On Linux, run the suite 20 times in a row (about 4 minutes a run):
   ```bash
   bun scripts/flake-audit.ts            # --runs N to change the count
   ```
   It exits 1 if any run is red and names each failing test (file and test
   name), the runs it failed in, and whether it failed in every run or only
   some. A run that has not exited after 15 minutes
   (`FLAKE_AUDIT_RUN_TIMEOUT_S`) is stopped and counted as red. Every run
   must be green. Keep the `dist/` that step 4 built: the tests that load
   an example resolve `adk-llm-bridge` to `src/` with or without it. If a
   test is quarantined (skipped)
   instead of fixed, list it in the release notes.
6. Check the examples against the packed build (see
   [Running Examples Locally](#running-examples-locally)):
   ```bash
   bun run check:examples
   ```
7. Commit everything together on `main`: `chore(release): X.Y.Z`.
8. Create an annotated tag on that commit and push it:
   ```bash
   git tag -a vX.Y.Z -m "vX.Y.Z"
   git push origin main && git push origin vX.Y.Z
   ```
9. Wait for the Release workflow to finish.
10. If a previously published version is broken, deprecate it:
   ```bash
   npm deprecate adk-llm-bridge@<broken> "Broken; upgrade to >=X.Y.Z. See #NN."
   ```

> **Build note:** the package is built with [`bunup`](https://bunup.dev)
> (`bunup.config.ts`).

## Resources

- [Google ADK Documentation](https://google.github.io/adk-docs/)
- [Google ADK GitHub](https://github.com/google/adk-js)
- [OpenAI API Reference](https://platform.openai.com/docs/api-reference)
- [Anthropic API Reference](https://docs.anthropic.com/en/api)
