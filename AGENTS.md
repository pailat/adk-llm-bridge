# Repository instructions

adk-llm-bridge connects Google ADK to multiple LLM providers (OpenAI, Anthropic, xAI, OpenRouter, AI Gateway), so ADK agents can use 100+ models with multi-agent orchestration, tool calling and streaming. These instructions apply to every coding agent that works in this repository. For more detail, see `DEVELOPMENT.md`, `CONTRIBUTING.md`, `SECURITY.md` and `docs/`.

## Setup

`mise.toml` pins Bun 1.4.4 and Node.js 26.13.0. Start at the repository root
in a shell where mise is not activated.

```bash
mise install
mise exec -- bun install --frozen-lockfile
```

After `mise install`, run every command in this guide as `mise exec -- <command>`
in that shell. If you activate mise yourself, you can omit the prefix.
The tests need a real `node` on `PATH` because the external-agent interpreter
tests start Node processes.

A plain Bun install can rewrite `bun.lock`. Never omit `--frozen-lockfile`
unless the task changes dependencies.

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
mise exec -- bun run ci
```

Quick checks while you work:

```bash
mise exec -- bun run typecheck
mise exec -- bun run check
mise exec -- bun run check:fix
mise exec -- bun run format:fix
mise exec -- bun run lint:fix
```

`bun run check:fix` rewrites files in place. Review the diff afterwards.

`bun run check:export-docs` needs a built `dist/`, so run `bun run build` first.

## Single tests

Run one test file with `bun test <path>`:

```bash
mise exec -- bun test tests/utils/json.test.ts
```

Use a path under `tests/`, which mirrors `src/`. Do not guess paths: list the directory first. Run the whole suite with `bun run test`.

The `bun run test:after-build` files expect a built `dist/`, so run `bun run build` first.

## Test helpers

Tests mirror `src/` under `tests/` and use `bun:test`. Before you write a test helper of your own, check `tests/helpers/`.

- `tests/helpers/provider-test-helpers.ts` holds shared suites for provider tests. Use `describeProviderRegistration` for the register, `isRegistered` and reset behavior and the stored config. Use `describeProviderFactory` for a provider factory: the instance class, the model and optional settings. Use `describeModelPatterns` to check `supportedModels` against models that must and must not match. Use `describeConnectError` to check that `connect` rejects with "does not support bidirectional streaming". Call them from a provider's test file instead of copying the cases.
- `tests/helpers/env.ts` changes environment variables for a test and restores them afterwards. `useCleanEnv(keys)` deletes the listed variables before each test and restores them after it. Use it when a test reads API keys or base URLs. `withHermeticCodexEnv(fn, { unset })` runs `fn` as on a machine with no Codex setup. `HOME` and `CODEX_HOME` are new empty directories, `PATH` is one empty directory, and `CODEX_HOME`, `CODEX_API_KEY`, `CODEX_ACCESS_TOKEN`, `OPENAI_API_KEY`, `CODEX_EXECUTABLE` and `CODEX_CLI_PATH` are unset. It removes the directories and restores the environment afterwards, even when `fn` throws. Use it for tests that must not see your own Codex login or binary. `fn` must not spawn system tools, because `PATH` has none. Pass `unset` for extra variables, such as the ones an example module reads on import.
- `tests/helpers/fake-logger.ts` exports `captureWarnings()`, which installs a fake ADK logger and returns a spy over its `warn` calls. Use it where a test checks a warning.
- `tests/helpers/partial.ts` exports `fromPartial<T>()`, which types a partial fixture as the full `T`. Use it when a test sets only the fields it reads.
- `tests/helpers/sandbox-test.ts` exports `sandboxTest` (and `sandboxTest.each`) and `SANDBOX_TEST_DEADLINE_MS`. Use it for tests that run a script sandbox. It sets a deadline and starts the watchdog in `tests/helpers/sandbox-watchdog.ts`, which kills the process if the test blocks the host thread. Do not combine it with `test.concurrent`.

## Examples

The projects under `examples/` are standalone. Each depends on the published `adk-llm-bridge`, and the root `package.json` has no workspaces, so a repository install does not link the library into an example. `examples/README.md` lists them, for example `examples/basic-agent-openai`, `examples/basic-agent-anthropic`, `examples/express-server`, `examples/keyless` and `examples/native-features`. No example has a committed lockfile, so do not use `bun install --frozen-lockfile` in one. Inside an example, run a plain `mise exec -- bun install` instead.

Run an example's own commands from its own directory. Bun loads `.env` from the working directory, so a command run from the repository root does not see the example's `.env`.

```bash
cd examples/basic-agent-openai
cp .env.example .env
# Edit .env with your OPENAI_API_KEY
mise exec -- bun install
mise exec -- bun run web
```

To test an example against the library in this checkout, use the scripts. Each one builds and packs the library (`check-examples.sh --no-build` reuses the current `dist/`, so run `bun run build` first in a fresh clone), works on a temporary copy of the example and installs the packed build there. They never change the example files.

```bash
mise exec -- bun run check:examples
mise exec -- scripts/check-examples.sh --no-build keyless native-features
mise exec -- ./scripts/test-example.sh basic-agent-anthropic
```

`bun run check:examples` installs the packed build in a copy of each example, type checks it and bundles its entry files. `scripts/test-example.sh` takes one example name (default `basic-agent-anthropic`). It installs the packed build in a copy, shows that there is one `@google/adk`, then starts the example's `web` script from the copy. It does not type check or bundle. Do not link the library with `file:../..`. It creates two copies of `@google/adk`, and type checking fails. `DEVELOPMENT.md` explains this under "Running Examples Locally".

## Security

- Never print, log, commit or pass a secret in a command argument. This covers API keys, tokens and credentials. Read them from the environment.
- Keep `.env`, `.env.local` and `.env.*.local` local. `.gitignore` lists them. Never stage them.
- Use fictional `Acme` data in tests, examples, docs and fixtures. Do not use real names, companies, e-mail addresses or keys.
- Remove API keys from logs and error messages before you share them.
- Report a vulnerability privately, as `SECURITY.md` describes. Do not open a public issue or pull request with the details. The CodeQL section covers code scanning alerts.
- Do not weaken the permission and sandbox rules of the external agents to make a test pass. `SECURITY.md` names bypassing them as in scope.

## CodeQL

`.github/workflows/codeql.yml` runs CodeQL on every pull request, on every push to `main` (the default branch) and on a weekly schedule (cron `41 3 * * 1`, Mondays at 03:41 UTC). It analyzes `javascript-typescript` with build mode `none`.

When CodeQL raises an alert:

- Fix it at its source or its sink. Validate or encode untrusted input where it enters, or make the dangerous call safe.
- Never dismiss, suppress or silence an alert. Do not add an ignore, and do not weaken the workflow to get a green check.
- If the alert is a real vulnerability, report it privately as `SECURITY.md` describes. Do not put it in a public issue or pull request.

## Dependencies

- Install with `mise exec -- bun install --frozen-lockfile`. Do not use another package manager or hand-edit the lockfile. Only a task that changes dependencies may update `bun.lock`, and it commits the result.
- `mise.toml` pins Bun and Node.js. Change a pin only when the task asks for it, and update `DEVELOPMENT.md` (it names the versions) in the same change.
- `package.json` holds two runtime dependencies, `@anthropic-ai/sdk` and `openai`. Add a new one only when the task needs it.
- `@google/adk`, `@google/genai` and the agent SDKs are peer dependencies. The peer ranges in `package.json` move by hand, not through Dependabot.
- `@google/genai` stays on 2.x until an ADK release moves to 3.x. Dependabot ignores its major updates (`.github/dependabot.yml`).
- Dependabot opens weekly npm and GitHub Actions pull requests. `agent-sdks` groups `@anthropic-ai/claude-agent-sdk`, `@openai/codex-sdk`, `@google/adk`, `@google/genai` and `@opentelemetry/api` into one pull request. The version-bump review tests in `tests/agents/driver` may fail on it. `DEVELOPMENT.md` explains each one under "Upgrading the agent SDKs".
- Raising a peer floor is a breaking change. `tests/tooling/peer-floors.test.ts` guards it on 0.7.x.
- After any dependency change, update `bun.lock` with Bun, check that `mise exec -- bun install --frozen-lockfile` succeeds, then run `bun run ci`.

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

Only a maintainer releases from `main`. An agent never performs any of the
release steps below, never creates or pushes a tag and never publishes.
It may prepare a release pull request only when asked.

The maintainer follows the Release Checklist in `DEVELOPMENT.md`.

1. Set `version` in the root `package.json` to `X.Y.Z`.
2. Set the `adk-llm-bridge` range in every `examples/*/package.json` to
   `^X.Y.Z`. If an example needs an SDK version outside the previous release's
   peer range, update its SDK pin and the README line naming it in this same
   release commit. Until then, copied examples need the published bridge.
3. Run `bun scripts/changelog.ts preview`, then `bun scripts/changelog.ts release X.Y.Z`.
   The script merges Unreleased entries and fragments from `changes/unreleased/`
   by section, reading fragments in filename order. It moves the notes into a
   dated section in `CHANGELOG.md`, adds the version link and deletes the
   fragments. The date defaults to today unless you pass `--date YYYY-MM-DD`.
   For a prerelease, `release X.Y.Z-rc.N` copies the notes and keeps both the
   Unreleased entries and fragments for the final release. Review and edit
   the result as needed.
4. Run `bun run ci` and keep the resulting `dist/` directory.
5. On Linux, run `bun scripts/flake-audit.ts` to run the suite 20 times in a row.
   All 20 runs must pass. A run that exceeds the default 15-minute timeout
   counts as a failure. List any quarantined tests in the release notes.
6. Run `bun run check:examples` against the packed build.
7. Make one commit on `main` with the message `chore(release): X.Y.Z`.
8. Create an annotated tag `vX.Y.Z` on that commit. Push `main` to `origin`,
   then push the tag.
9. Wait for the Release workflow in `.github/workflows/release.yml` to finish.
   Pushing the tag triggers it. It checks that the tag matches the package
   version, the commit is on `main` and the changelog contains that version.
   It runs CI, audits dependencies for high or critical vulnerabilities and
   packs the build. It verifies the tarball name and SHA-256 digest before
   publishing it to npm with trusted publishing and provenance. It uses
   `latest` for final releases and `next` for prereleases. It creates the
   GitHub release from the matching changelog section and marks prereleases.
10. If a previously published version is broken, deprecate it on npm with
    `npm deprecate`. Name the fixed version and link to the issue in the message.

## Boundaries

Never release, create or push a tag, publish a package, push to `main`,
change credentials or CI secrets, or delete branches without explicit human approval.
