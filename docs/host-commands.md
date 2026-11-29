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

// On each call.
const resolved = resolveHostCommand({
  contract: test,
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
refused too. No issue message holds a param value.

| Code | When |
|------|------|
| `HOST_COMMAND_INVALID` | The contract breaks a rule above |
| `HOST_COMMAND_PARAM_UNKNOWN` | A request param the contract does not declare |
| `HOST_COMMAND_PARAM_MISSING` | A required param is absent |
| `HOST_COMMAND_PARAM_INVALID` | A value of the wrong type, outside its enum, range or format, with a leading `-` or a control character |
| `HOST_COMMAND_CWD_UNAVAILABLE` | The run has no directory for the cwd, such as no lane |
| `HOST_COMMAND_PINS_INVALID` | The stored pins are not a pin set |
| `HOST_COMMAND_UNPINNED` | The run did not pin the command |
| `HOST_COMMAND_REMOVED` | The run pinned a command the host no longer has |
| `HOST_COMMAND_VERSION_CHANGED` | The contract version changed |
| `HOST_COMMAND_PIN_CHANGED` | The contract digest changed |
| `HOST_COMMAND_PROGRAM_CHANGED` | The program's version or digest changed, or only one side has a program record |

The values of `envNames` are the secrets to give
[`scanForLeaks`](agent-result-schemas.md#post-run-leak-scan) after the step.
