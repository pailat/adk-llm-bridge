# Repository instructions

adk-llm-bridge connects Google ADK to multiple LLM providers (OpenAI, Anthropic, xAI, OpenRouter, AI Gateway), so ADK agents can use 100+ models with multi-agent orchestration, tool calling and streaming. These instructions apply to every coding agent that works in this repository. For more detail, see `DEVELOPMENT.md`, `CONTRIBUTING.md`, `SECURITY.md` and `docs/`.

## Setup

`mise.toml` pins the toolchain: Bun 1.4.4 and Node.js 26.13.0. `package.json` requires Node.js >= 22.0.0 in `engines`.

```bash
mise install
bun install
```

The tests need a real `node` on `PATH`, even when Bun runs them. The external-agent interpreter tests in `tests/agents` start Node processes. `mise install` provides it.

## Architecture

OpenAI-compatible providers use the `ProviderDefinition` pattern in `src/core/`.
They share the request and response converters in `src/converters/` to translate
between ADK and OpenAI formats. Anthropic uses its native SDK and its own
converters in `src/providers/anthropic/`.

To add an OpenAI-compatible provider, follow the xAI example.

1. Create a directory under `src/providers/`. Model the definition on
   `src/providers/xai/definition.ts`. Set the provider ID, endpoint, environment
   variable names, API key requirement and model patterns.
2. Follow `src/providers/xai/index.ts` to create the class, factory and registration
   helpers with `createProviderClass`, `createProviderFactory` and `createRegisterFunction`.
3. Export the public helpers, class and types from `src/index.ts`.

For API keys and base URLs, instance settings take priority over global settings
from `setProviderConfig`, followed by environment variables and provider defaults.

Use `parseJson` from `src/utils/json.ts` for arbitrary JSON and `tryParseJson` for
tool-call arguments. Both preserve integers outside JavaScript's safe range as
strings with their exact digits.

The public entry point in `src/agents/` exports `createExternalAgent` and the
agent registry. The one in `src/workflows/` exports `defineWorkflow` and `WorkflowAgent`.

## Checks

`bun run ci` is the full gate, and the release workflow runs it too. Run it before you hand work over. It runs these steps in order and stops at the first failure:

1. `bun run typecheck:all` type checks `src/` and `tests/` (`tsconfig.test.json`).
2. `bun run typecheck:conformance` type checks `scripts/conformance/run-runtime.ts`.
3. `bun run check` runs Biome lint, format and import order on the whole repo.
4. `bun run check:comments` enforces the comment standard in `docs/contributing/comments.md`.
5. `bun run check:links` checks relative links and anchors in Markdown files, offline.
6. `bun test` runs the whole test suite.
7. `bun run build` builds `dist/` with `bunup`, then runs `scripts/fix-dts-private.ts`.
8. `bun run test:after-build` reruns the four test files that load examples, now with `dist/` built.
9. `bun run check:dist` checks the build: export docs, private declarations, declaration file extensions, file permissions, entry points and notices.
10. `bun run check:compat:nodenext` type checks the NodeNext consumer in `tests/compat/nodenext-consumer` against that `dist/`. It does not rebuild.
11. `bun run lint:publish` runs `publint --strict` and `attw --pack --profile esm-only`.

`bun run ci` builds once. Do not swap step 10 for `bun run typecheck:compat:nodenext`, which builds again.

```bash
bun run ci
```

Quick checks while you work:

```bash
bun run typecheck
bun run check
bun run check:fix
bun run format:fix
bun run lint:fix
```

`bun run check:fix` rewrites files in place. Review the diff afterwards.

`bun run check:export-docs` needs a built `dist/`, so run `bun run build` first.

## Single tests

Run one test file with `bun test <path>`:

```bash
bun test tests/utils/json.test.ts
```

Use a path under `tests/`, which mirrors `src/`. Do not guess paths: list the directory first. Run the whole suite with `bun run test`.

The `bun run test:after-build` files expect a built `dist/`, so run `bun run build` first.

## Security

- Never print, log, commit or pass a secret in a command argument. This covers API keys, tokens and credentials. Read them from the environment.
- Keep `.env`, `.env.local` and `.env.*.local` local. `.gitignore` lists them. Never stage them.
- Use fictional `Acme` data in tests, examples, docs and fixtures. Do not use real names, companies, e-mail addresses or keys.
- Remove API keys from logs and error messages before you share them.
- Report a vulnerability privately, as `SECURITY.md` describes. Do not open a public issue or pull request with the details.
- Do not weaken the permission and sandbox rules of the external agents to make a test pass. `SECURITY.md` names bypassing them as in scope.

## Dependencies

- Install with `bun install` and commit the resulting `bun.lock`. Do not use another package manager or hand-edit the lockfile.
- `mise.toml` pins Bun and Node.js. Change a pin only when the task asks for it, and update `DEVELOPMENT.md` (it names the versions) in the same change.
- `package.json` holds two runtime dependencies, `@anthropic-ai/sdk` and `openai`. Add a new one only when the task needs it.
- `@google/adk`, `@google/genai` and the agent SDKs are peer dependencies with ranges. The peer ranges in `package.json` move by hand, not through Dependabot.
- `@google/genai` stays on 2.x until an ADK release moves to 3.x. Dependabot ignores its major updates (`.github/dependabot.yml`).
- Dependabot opens weekly npm and GitHub Actions pull requests. `agent-sdks` groups `@anthropic-ai/claude-agent-sdk`, `@openai/codex-sdk`, `@google/adk`, `@google/genai` and `@opentelemetry/api` into one pull request. The version-bump review tests in `tests/agents/driver` may fail on it. `DEVELOPMENT.md` explains each one under "Upgrading the agent SDKs".
- Raising a peer floor is a breaking change. `tests/tooling/peer-floors.test.ts` guards it on 0.7.x.
- After any dependency change, run `bun install`, then `bun run ci`.

## Branches

Start a short-lived topic branch from `main`. Use `feature/` for features,
`fix/` for bug fixes, `docs/` for documentation and `chore/` for maintenance.

## Commits

Use Conventional Commits and keep each commit to one logical change.
Never bypass hooks with `--no-verify`. Never force-push.

## Pull requests

Make sure `bun run ci` passes before opening a PR. For user-visible changes,
add a new fragment at `changes/unreleased/<slug>.md` following `CONTRIBUTING.md`.
For changes with no user-visible effect, use the `skip-changelog` label.
Never edit `CHANGELOG.md` in a PR. Use Squash and Merge.

## Releases

Only a maintainer may release from `main`. Follow the release checklist in
`DEVELOPMENT.md`. Pushing a `vX.Y.Z` tag triggers `.github/workflows/release.yml`
to verify the tag, run CI, publish to npm and create the GitHub release.

## Boundaries

Never release, create or push a tag, publish a package, push to `main`,
change credentials or CI secrets, or delete branches without explicit human approval.
