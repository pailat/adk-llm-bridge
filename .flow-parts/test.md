# zamqm4a9 test writer (mechanical checks)

Workspace: write-test/a1, HEAD addbf41. No test files changed. Nothing committed.

## Setup

- `bun` was not on PATH and not installed. `sudo` needs a password, so the Arch `bun` package
  could not be installed system-wide. I installed Bun 1.4.4 for this user only, with the official
  installer (`curl -fsSL https://bun.sh/install | bash -s -- bun-v1.4.4`), into `~/.bun`.
  1.4.4 matches the version in the red evidence. Nothing else on the machine was changed.
- Node: v26.13.1 (`/usr/bin/node`). No `node_modules`; the contract test imports only Node
  builtins and `scripts/node-test/register.mjs`, so it runs without installing dependencies.

## 1. Three runs of `bun test tests/tooling/node-test-spawn.test.ts`

| run | result        | bun-reported time | wall time |
|-----|---------------|-------------------|-----------|
| 1   | 11 pass, 0 fail, 52 expect() | 1363 ms | 1.37 s |
| 2   | 11 pass, 0 fail, 52 expect() | 1316 ms | 1.32 s |
| 3   | 11 pass, 0 fail, 52 expect() | 1321 ms | 1.32 s |

All three exit 0. Per-test times from the JUnit reporter (three runs each):

- process launch (6 tests): 0.066–0.128 s for the four quick cases, about 0.51–0.55 s for the
  two cases that run the 20 s sleeps with a 200 ms time limit (killed early) and the exit/signal case.
- source (5 tests): under 0.3 ms each.

## 2. Timeout question (60 s per launch case, 30 s per shim child)

Answer: the limits leave enough room. Do not change them.

Evidence:
- Unloaded: slowest launch case 0.55 s against a 60 s limit (about 110x). Each case runs
  several shim children, so one child takes well under 0.55 s against its 30 s limit (at least 55x).
- Under load: 32 busy-loop processes on 16 cores (2x oversubscription), two runs.
  The slowest case took 2.26 s and 2.34 s. That is about 26x under 60 s and at least about 13x under 30 s per child.
- The 20 s sleeps in the test never count toward the wall time: the 200 ms `timeout` kills them first.

If a limit ever needs to change, the evidence supports a 60 s case limit as is. The 30 s child limit is
the tighter one, but it still has room under 2x load. Any change belongs to the owner's contract test, which I did not edit.

## 3. Callers of Bun.spawn / Bun.spawnSync that pass a non-string, a string, or an empty list

Search: `grep` for `Bun\.spawn(Sync)?` over `tests/`, plus a multi-line pass and a check for
spawn calls with a variable or object command. Every match was inspected.

Result: no caller passes a string command, an empty list, a non-string program, or a non-string
argument. Nothing needed repair, and no test relies on the old behaviour.

Every call uses an array literal of strings, or a `cmd` array (object form). Helpers are typed `string`/`string[]`:
- `tests/utils/fixtures/runtime.ts:16,44` `quietFlags: string[]`, `preloadArgs(): string[]`
- `tests/workflows/storage/events/jsonl-event-exporter-processes.test.ts:50-56` `spawnScript(script: string, ...args: string[])`
- `tests/workflows/storage/sqlite-checkpoint/fixtures/checkpoint-worker.ts:85` `JSON.stringify(args)` gives a string
- `tests/tooling/changelog-fragments.test.ts:411` `git(...args: string[])`

Call sites (file:line):
- tests/agents/permission-registry.test.ts:113
- tests/agents/session-store/sqlite-session-store.test.ts:310
- tests/docs/keyless-example.test.ts:41
- tests/providers/custom/registry.test.ts:16 (object form, `cmd` array)
- tests/tooling/changelog-fragments.test.ts:411, 419, 562, 618
- tests/tooling/node-test-spawn.test.ts:30, 88, 123, 134, 146, 147, 165, 243-254 (owner's contract test, intentional cases: shell option, missing program; not edited)
- tests/utils/sqlite-database.test.ts:165, 683, 1055
- tests/utils/sqlite-open-while-locked.test.ts:47
- tests/workflows/storage/adapters/span-export-processor.test.ts:568
- tests/workflows/storage/events/event-export-pipeline.test.ts:1115
- tests/workflows/storage/events/jsonl-event-exporter-processes.test.ts:56, 355, 642
- tests/workflows/storage/packaging.test.ts:48
- tests/workflows/storage/registry.test.ts:741
- tests/workflows/storage/sqlite-checkpoint/fixtures/checkpoint-worker.ts:85
- tests/workflows/storage/sqlite-checkpoint/sqlite-checkpoint-store.test.ts:198
- tests/workflows/storage/sqlite-events/fixtures/event-worker.ts:91
- tests/workflows/storage/sqlite-events/sqlite-event-exporter.test.ts:602

Not checked further: `spawn` calls through `controller.spawn(...)` in tests/workflows/tasks/controller.test.ts
and `spawn` from `node:child_process`. Neither is `Bun.spawn`, so the shim does not touch them.

## Not done

- No full `bun run ci` or full test suite run; this task covered the contract test and the mechanical caller check only.
- No commit (git directory is read-only per instructions).
