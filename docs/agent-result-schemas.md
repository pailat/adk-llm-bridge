# Agent result schemas

> **Experimental.** `adk-llm-bridge/agents/results` is new and not released
> yet (see the CHANGELOG's Unreleased section). It needs the optional peer
> `zod` >= 4. Names may change before they are marked
> stable.

The subpath exports standard shapes for what a lane returns, so a host and the
bridge agree on them. Each shape has a versioned id, a frozen JSON Schema and a
zod parser. The schemas are not part of the run spec: `RunSpec` and
`runSpecHash` are unchanged.

## Schemas

| Id | Shape |
|----|-------|
| `implement@1` | `{ status: "done" \| "blocked" \| "failed", summary: string, changedPaths: string[], notes?: string }` |
| `tests@1` | `{ status: "done" \| "blocked" \| "failed", testPaths: string[], failingAsExpected: boolean }` |
| `review@1` | `{ verdict: "approve" \| "request_changes" \| "block", findings: { severity: "high" \| "medium" \| "low", path: string, line?: integer >= 1, summary: string }[] }` |
| `gate@1` | `{ passed: boolean, checks: { id: string, exitCode: integer, durationMs: integer >= 0 }[] }` |

Every object is closed: an unknown key is invalid. A released version never
changes; a new shape gets a new id, such as `implement@2`, next to the old one.

## Use

```ts
import {
  agentResultJsonSchemas,
  checkChangedPaths,
  parseAgentResult,
} from "adk-llm-bridge/agents/results";

// Ask the agent for the shape, for example through Claude Code's --json-schema.
// See "Agent compatibility" below before you pass one to Codex.
const jsonSchema = agentResultJsonSchemas["implement@1"];

// Check what came back.
const parsed = parseAgentResult("implement@1", structuredOutput);
if (!parsed.ok) {
  // parsed.issues: [{ path: ["status"], message: "..." }, ...]
} else {
  const refusals = checkChangedPaths(parsed.value, lane.allowedPaths);
  // [] when every changed path is inside the lane's allowed paths.
}
```

| Export | What it is |
|--------|------------|
| `AGENT_RESULT_SCHEMA_IDS` | The ids, frozen |
| `agentResultJsonSchemas` | JSON Schema per id, with no `$schema`, deeply frozen; each `title` is its id |
| `agentResultSchemas` | zod parser per id |
| `ImplementResultV1Schema`, `TestsResultV1Schema`, `ReviewResultV1Schema`, `GateResultV1Schema` | The zod parsers by name |
| `parseAgentResult(id, value)` | `{ ok: true, value }` or `{ ok: false, issues }`; throws `TypeError` for an unknown id |
| `checkChangedPaths(result \| paths, allowedPaths)` | Refusals for the changed paths no allowed path covers; takes a result with `changedPaths` or a plain list of paths |
| `CHANGED_PATH_REFUSAL_CODES` | `CHANGED_PATH_INVALID`, `CHANGED_PATH_OUTSIDE_ALLOWED_PATHS` |
| `checkStepWrites({ owns, claimed, actual, ... })` | After a step: the files it changed against the paths it owns and the files its result claims; `{ ok, refusals }` |
| `STEP_WRITE_REFUSAL_CODES` | The seven codes of `checkStepWrites`, frozen |
| `scanForLeaks({ secrets, sources, ... })` | After a step: its outputs, transcripts and changed files searched for secret values; `{ ok, findings, counts, ... }`, see [post-run leak scan](#post-run-leak-scan) |
| `LEAK_SCAN_FINDING_CODES` | The four codes of `scanForLeaks`, frozen |

The JSON Schemas are written out by hand and use only `type`, `enum`,
`properties`, `required`, `additionalProperties`, `items` and `minimum`.
`minimum` appears twice: a finding's `line` is at least 1 and a check's
`durationMs` at least 0. They have no length bounds. The parser accepts the same values, except that it
also rejects integers beyond `Number.MAX_SAFE_INTEGER`.

### Agent compatibility

- **No `$schema`.** Each document is valid under draft-07 and 2020-12 and
  names neither. Claude Code checks `--json-schema` with a draft-07 validator
  that rejects a 2020-12 `$schema`, so do not add one.
- **Strict structured output.** Codex's `outputSchema` uses OpenAI strict
  mode, which needs every property listed in `required`. `tests@1` and
  `gate@1` meet it. `implement@1` (`notes`) and `review@1` (a finding's
  `line`) have optional properties, so Codex does not accept them as they
  are.

## Changed paths

`checkChangedPaths` reads the `changedPaths` of a result, such as
`implement@1`, and compares each one with the lane's allowed paths. It also
takes a plain list of paths: a `tests@1` result names its paths `testPaths`,
so pass them as `checkChangedPaths(result.testPaths, lane.allowedPaths)`. A
refusal's `index` is then the path's index in that list.

- An allowed path covers the entry it names and everything below it; `.`
  covers the whole project. `src/billing` covers `src/billing/a.ts` but not
  `src/billing-old/a.ts`.
- A changed path is compared in canonical form, so `./src/a.ts` is `src/a.ts`.
  The comparison is exact and case-sensitive: `src/Billing/a.ts` is outside
  `src/billing`, even on macOS or Windows. Folding case would accept a path
  that is outside the lane on a case-sensitive host.
- A changed path is refused with `CHANGED_PATH_INVALID` when it is:
  - empty or blank, or longer than 4,096 characters;
  - absolute: a leading `/`, or a drive prefix such as `C:` (so `a:b/c` too,
    although it is a valid POSIX name);
  - written with `\`, or contains NUL;
  - has a `..` segment, or names the root;
  - contains a control, format or invisible character (a newline, a bidi
    override, a zero-width mark);
  - has a segment a host could read as `..`: `.. ` or `...` (Windows strips
    trailing dots and spaces), fullwidth dots (NFKC), any percent-encoded
    form once decoded (`%2e%2e`, `..%20`, overlong `%c0%ae`, double-encoded
    `%252e`), ideographic full stops, or `..` between slash look-alikes such
    as U+2215.

  The last two are the checks the run spec applies to allowed paths.
- A path no allowed path covers is refused with
  `CHANGED_PATH_OUTSIDE_ALLOWED_PATHS`.
- The host's denied path patterns (`RunRules.deniedPathPatterns`) and Windows
  8.3 short names such as `GIT~1` are not checked. A host that holds changed
  paths to them uses [`checkStepWrites`](#owned-write-scopes) instead.

Each refusal has the `code`, the `index` in `changedPaths`, the `path` as
written and a `message`, which quotes the path as a JSON string. The host decides what a refusal does to the run. An
allowed path that is not canonical throws `TypeError`, because it is the
host's mistake, not the agent's.

## Owned write scopes

A lane's `allowedPaths` are the paths its step owns: `validateRunSpec`
already refuses two lanes of one run whose paths overlap
(`RUN_SPEC_PATH_OVERLAP`). After the step, the host compares what really
changed with what the step owns and with what its result claims:

```ts
import { checkStepWrites } from "adk-llm-bridge/agents/results";
import { createStepWriteRealPath } from "adk-llm-bridge/workflows/node";

const check = checkStepWrites({
  owns: lane.allowedPaths,
  claimed: parsed.value.changedPaths,
  // What the host saw change since `base`, the commit recorded before the step.
  actual: changedFiles,
  deniedPathPatterns: rules.deniedPathPatterns,
  realPath: createStepWriteRealPath(projectRoot),
});
if (!check.ok) {
  // Fail the step: a refusal with severity "high".
}
// Refusals with severity "medium" are review findings.
```

The check is only as good as `actual`. With git, record the commit before
the step (`base`) and pass the union of these NUL-separated lists:

- `git diff --name-only --no-renames -z <base>`: the working tree against
  `base`;
- `git diff --cached --name-only --no-renames -z <base>`: the index against
  `base`;
- `git log --name-only --no-renames -m -z --format= <base>..HEAD`: every
  file touched by a commit since `base`, so a change that was committed or
  staged and then restored in the working tree is still listed;
- for files git does not track, a snapshot of
  `git ls-files --others -z` (untracked and ignored files) with a content
  hash per path, taken before and after the step: add the paths that
  appeared, vanished or changed. Listing these files only after the step
  would report every pre-existing `node_modules` or local `.env` and fail
  every step. In a fresh worktree with no untracked or ignored files before
  the step, the list after the step is enough.

`--no-renames` lists both sides of a rename, so a file moved from
`src/auth/` into an owned path still reports its removal outside the scope.
A plain `git diff --name-only` fails open: it compares only the working tree
with the index. The recipe still does not see writes under `.git/`, files
flagged assume-unchanged or skip-worktree, or other refs; a host that needs
those must compare them itself.

`realPath` refuses a path with a `..` segment, and follows each `..` inside
a symlink's target after the links before it, as the kernel does, so a
dangling link to `hop/../x` where `hop` points outside the project lands
outside it, not next to `hop`.

Each path, changed or claimed, is checked as `checkChangedPaths` checks it,
and also:

- a segment that matches a denied pattern, or is shaped like an 8.3 short
  name, is refused with `STEP_WRITE_DENIED`. Names are folded as the run
  spec folds a lane's allowed paths: NFKC, hidden characters dropped, case,
  trailing dots and spaces, and everything from a `:`. So `.GIT`, fullwidth
  `．git`, `.git.` and `.env::$DATA` are denied like `.git` and `.env`, even
  inside an owned path (a name with a zero-width character is already
  `STEP_WRITE_INVALID`);
- a `:` anywhere is refused with `STEP_WRITE_INVALID` (on Windows it names an
  alternate data stream), as the run spec refuses it in an allowed path with
  `RUN_SPEC_PATH_INVALID`;
- with `realPath`, the path is resolved through its symlinks, and refused
  with `STEP_WRITE_REAL_PATH_ESCAPE` when it lands outside the project or
  outside the owned paths, or cannot be resolved (a loop, or a resolver that
  throws), and with `STEP_WRITE_DENIED` when its real path has a denied
  name.

| Code | Severity | When |
|------|----------|------|
| `STEP_WRITE_EMPTY_DIFF` | high | Nothing changed, and `allowEmptyDiff` is not set |
| `STEP_WRITE_INVALID` | high | Not a portable relative path, or has a `:` |
| `STEP_WRITE_DENIED` | high | A denied or short-name segment, in the path or its real path |
| `STEP_WRITE_OUTSIDE_SCOPE` | high | No owned path covers it (changed or claimed) |
| `STEP_WRITE_REAL_PATH_ESCAPE` | high | Its real path is outside the project or the owned paths |
| `STEP_WRITE_UNCLAIMED` | medium | Changed, but the result does not list it |
| `STEP_WRITE_CLAIMED_UNCHANGED` | medium | Listed in the result, but did not change |

`ok` is `false` when any refusal is `high`. Owned paths are compared exactly
and case-sensitively, as allowed paths are; an owned path that is not
canonical throws `TypeError`.

## Post-run leak scan

After an agent step and before its gate, `scanForLeaks` looks for the exact
values of the run's secrets (the values of the host env allowlist the step
received) in what the step left behind: its result and artifacts
(`output`), its transcripts (`transcript`) and the files it changed
(`file`, such as the `actual` list of `checkStepWrites`).

```ts
import { scanForLeaks } from "adk-llm-bridge/agents/results";

const scan = scanForLeaks({
  secrets: allowlist.map((name) => ({ name, value: hostEnv[name] ?? "" })),
  sources: [
    { kind: "output", path: "result.json", content: resultText },
    { kind: "transcript", path: "session.jsonl", content: transcriptChunks },
    ...changed.map((path) => ({
      kind: "file" as const,
      path,
      content: readFileSync(join(root, path)),
    })),
  ],
  baseline, // known pre-existing hits: { path, secret, line }
});
if (!scan.ok) stopBeforeGate(scan.findings);
```

Each value is searched as is, escaped inside a JSON string (as
`JSON.stringify` writes it, or with non-ASCII as `\uXXXX` in either hex
case as Python and PHP write it, each with or without `/` escaped as `\/`)
and percent-encoded (as `encodeURIComponent` or a form body with `+` for a
space writes it, in either hex case), over the UTF-8 bytes of each source.
Hex of mixed case within one value is not searched. One Aho-Corasick pass
finds every value at once, so the time is linear in the bytes read, whatever
the secrets. A source can be passed as a synchronous iterable of chunks
(such as a generator over `readSync`); a value split across chunks is still
found, a character split between two text chunks too. Values shorter than
`minSecretLength` (8) are not searched and are listed by name in
`skippedSecrets`. Each source path is scanned too, since the agent names
the files it changes: every finding of a source reports its path with each
value replaced by `[NAME]` (for example `notes/[ACME_API_KEY].txt`), while
the baseline is matched against the original path. The result holds paths,
secret names, lines and counts, never a value.

| Code | Severity | When |
|------|----------|------|
| `LEAK_SECRET_FOUND` | high | A value appears at a path, secret and line the baseline does not list |
| `LEAK_SECRET_KNOWN` | low | The same, listed in the baseline (pre-existing, rotation pending) |
| `LEAK_SECRET_IN_PATH` | high | A value appears in a source's path; the baseline does not apply |
| `LEAK_SCAN_INCOMPLETE` | high | A source was not read to its end: over `maxSourceBytes` (64 MiB), past `maxTotalBytes` (1 GiB), or its content threw |

`ok` is `false` when a finding is `high` and `failClosed` is on (the
default); with `failClosed: false` the findings are the same and `ok` is
`true`. Findings past `maxFindings` (1,000) are dropped and
`findingsTruncated` is set; the scan also keeps at most `maxFindings` hits
per source while reading, so its memory stays bounded however many times a
value repeats. `counts.found`, `counts.known` and the gate still cover
every occurrence, including the dropped ones. More than 256 secrets, a
repeated name, a value over 8 KiB, or searched forms over 4 MiB for all the
secrets together (values whose encoded forms grow several times) throws
`TypeError` before any source is read.
