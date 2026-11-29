# Host commands and run pins

> **Experimental.** Exported from `adk-llm-bridge/workflows/node` (Node only)
> and not released yet (see the CHANGELOG's Unreleased section).

A host command is a program the host runs for a workflow step, such as a
test or lint command. Its contract is an argv template, a symbolic working
directory and env variable **names**: the child process gets the filled
argv, that directory and exactly those variables, and inherits nothing else.
A run pins each command it may use when it starts; a command that changed
since is refused.

## Contract

```ts
import type { HostCommandContract } from "adk-llm-bridge/workflows/node";

const test: HostCommandContract = {
  id: "acme-test",
  version: "1.2.0",
  argv: ["bun", "test", "{path}", "--timeout={timeout}"],
  params: {
    path: { type: "string", format: "relative-path", required: true },
    timeout: { type: "integer", minimum: 1, maximum: 600, default: 30 },
  },
  cwd: "lane-worktree", // or "project-root", "run-dir"
  envNames: ["ACME_API_KEY"],
};
```

`validateHostCommand` checks a contract read from the host config:

- `argv[0]` is a literal program, a bare name or an absolute path, never a
  shell string or a slot. Other elements may hold `{param}` slots, and a
  filled element stays one element. A brace is only for a slot, and argv
  holds no control character.
- A string param takes an `enum` of fixed values or a `format`
  (`relative-path`, `identifier`); a free string, or a `pattern` regex, is
  refused, so a request value cannot become an option. A slot's param is
  required or has a default.
- Env names are upper case, unique, at most 32; the values come from the
  host.

## Pins

```ts
import {
  checkHostCommandPins,
  hostProgramDigest,
  pinHostCommands,
  resolveHostCommand,
} from "adk-llm-bridge/workflows/node";

// When the run starts: store the pins with the run.
const program = {
  version: lintVersionOutput,
  digest: hostProgramDigest("/usr/bin/acme-lint"),
};
const pins = pinHostCommands([{ contract: test }, { contract: lint, program }]);

// When a worker claims the run.
const claim = checkHostCommandPins(storedPins, currentEntries);
if (!claim.ok) refuseClaim(claim.issues);

// On each call. `bun` is a bare name and the child gets no PATH, so the
// host resolves it with its own lookup and passes the absolute path.
const resolved = resolveHostCommand({
  contract: test,
  programPath: hostWhich("bun"), // such as "/usr/local/bin/bun"
  pins: storedPins,
  params: { path: "tests/billing.test.ts" },
  dirs: { projectRoot, laneWorktree, runDir },
  hostEnv,
});
if (resolved.ok) {
  spawn(resolved.command.argv[0], resolved.command.argv.slice(1), {
    cwd: resolved.command.cwd,
    env: resolved.command.env, // exactly this, not merged with process.env
    shell: false,
  });
}
```

A pin records the command id, its contract version, `hostCommandDigest` of
the contract (canonical JSON, so key order does not matter), and the
program record when the host gives one: a version it read and
`hostProgramDigest` of the file it will run. Pins are plain JSON with the
schema `adk-llm-bridge.host-command-pins/v1`.

`resolveHostCommand` refuses a command the run did not pin or that changed,
then checks each param: unknown, missing, wrong type, outside the enum,
range or format, a leading `-` or a control character. A filled element
that would start with `-` (a negative integer in a leading slot) is
refused too. No issue message holds a param value. A param set to
`undefined` counts as absent, so its default fills it.

The child is spawned with exactly `command.env`, so a bare `argv[0]` is
never spawned as is: the child would look it up on whatever `PATH` it gets.
Pass `programPath`, the absolute path the host resolved `argv[0]` to: its
base name must be the bare `argv[0]` (or it must equal an absolute one), it
becomes `argv[0]` of the command, and when the run pinned a program record
its file digest is checked against the pin, so the binary spawned is the
binary pinned. `programPath` is required for every bare `argv[0]`, with a
pinned program record or without. For an absolute `argv[0]` with a pinned
program record, the file at `argv[0]` is hashed even when `programPath` is
omitted. Without a program record only the program's path is bound, not
its bytes: pin a record to refuse a replaced binary. `hostProgramDigest`
hashes at most `maxBytes` (1 GiB) and throws `RangeError` past it. The
run's directory for the cwd must be absolute: an empty or relative one is
refused, since it would resolve against the host process's directory.

An unknown param is reported by count, at path `params`, never by name: a
request key is untrusted and could be a pasted secret.

The program file is hashed when `resolveHostCommand` runs and spawned later
by the host, so a file replaced in between runs unchecked. Keep programs
where the agent cannot write (outside the project root, the lane worktree
and the run directory) and spawn right after `resolveHostCommand` returns.
These are library checks: the host calls `checkHostCommandPins` when a
worker claims a run and `resolveHostCommand` on each call, with the
contract it has now. A command the host no longer has never reaches
`resolveHostCommand`, so the claim check is where a removal is reported.

| Code | When |
|------|------|
| `HOST_COMMAND_INVALID` | The contract breaks a rule above |
| `HOST_COMMAND_PARAM_UNKNOWN` | Request params the contract does not declare, counted, not named |
| `HOST_COMMAND_PARAM_MISSING` | A required param is absent |
| `HOST_COMMAND_PARAM_INVALID` | A value of the wrong type, outside its enum, range or format, with a leading `-` or a control character |
| `HOST_COMMAND_CWD_UNAVAILABLE` | The run has no directory for the cwd, such as no lane, or it is empty, relative or holds a control character |
| `HOST_COMMAND_PINS_INVALID` | The stored pins are not a pin set |
| `HOST_COMMAND_UNPINNED` | The run did not pin the command |
| `HOST_COMMAND_REMOVED` | The run pinned a command the host no longer has |
| `HOST_COMMAND_VERSION_CHANGED` | The contract version changed |
| `HOST_COMMAND_PIN_CHANGED` | The contract digest changed |
| `HOST_COMMAND_PROGRAM_CHANGED` | The program's version or digest changed, only one side has a program record, or the file at `programPath` (or an absolute `argv[0]`) no longer has the pinned digest |
| `HOST_COMMAND_PROGRAM_UNRESOLVED` | `programPath` is missing for a bare program, not absolute, not the contract's program, or the pinned program file is unreadable or over `maxBytes` |

The values of `envNames` are the secrets to give
[`scanForLeaks`](agent-result-schemas.md#post-run-leak-scan) after the step.
