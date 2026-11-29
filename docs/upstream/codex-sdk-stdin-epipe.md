# Upstream report: `@openai/codex-sdk` stdin `EPIPE` ends the host process

Prepared for [openai/codex](https://github.com/openai/codex) issues. **Not
posted.** Before posting, check that the bug is still in the latest release
(`tests/agents/driver/codex-sdk-epipe.test.ts`, "the SDK's own exec still
leaves the stdin error uncaught", passes while it is) and that no issue
covers it yet.

Checked on `@openai/codex-sdk` 0.172.0 (its `dist/` is byte-identical to
0.167.2's) under Node 26 and Bun 1.4.4.

---

## Title

TypeScript SDK: `CodexExec.run` has no `error` listener on the child's stdin, so an early codex exit crashes the host with an uncaught `EPIPE`

## What happens

`CodexExec.run` (`sdk/typescript/src/exec.ts`) writes the prompt to the
spawned `codex exec` process and ends stdin:

```js
child.stdin.write(args.input);
child.stdin.end();
```

Nothing listens for `error` on `child.stdin`. When the codex process is gone
before it has read the whole prompt, the pending write fails with `EPIPE`,
the stream emits `error`, and with no listener Node turns it into an uncaught
exception that ends the host process. A server that runs Codex turns for its
users goes down with the turn.

It happens when codex:

- exits at start (a bad flag or config, a missing credential, a crash);
- exits while a prompt larger than the pipe buffer (64 KiB on Linux) is
  still being written, at any time, not only right after the start;
- is aborted through `TurnOptions.signal` before it has read the prompt;
- closes stdin and keeps running (the turn then also waits forever).

`try`/`catch` around `thread.run()` or the `for await` of `runStreamed()`
does not help: the error is not raised on the turn's promise or generator.

## Reproduce

A stub codex that reads 1 byte and exits non-zero:

```sh
mkdir -p /tmp/acme-codex && cat > /tmp/acme-codex/codex <<'SH'
#!/bin/sh
head -c 1 > /dev/null
sleep 0.2
exit 2
SH
chmod +x /tmp/acme-codex/codex
```

```js
// repro.mjs (npm install @openai/codex-sdk@0.172.0)
import { Codex } from "@openai/codex-sdk";

process.on("exit", (code) => console.log("host exit", code));
const codex = new Codex({
  codexPathOverride: "/tmp/acme-codex/codex",
  env: { PATH: "/usr/bin:/bin" },
});
try {
  await codex.startThread().run("x".repeat(1024 * 1024));
} catch (error) {
  console.log("turn failed (expected):", error.message);
}
console.log("still running (never printed)");
```

`node repro.mjs` prints `Error: write EPIPE` with an `Unhandled 'error'
event` trace and exits 1. The `catch` and the last line never run.

## Expected

The turn fails with an error the caller can catch (the exit code and stderr,
as for any other non-zero exit), and the host keeps running.

## Suggested fix

Listen for `error` on `child.stdin` before writing, keep the listener after
the turn (a late `EPIPE` can arrive after the cleanup kills the child), and
report a prompt the child did not read as a turn error:

```js
let inputError = null;
child.stdin.on("error", (err) => {
  inputError ??= err;
  if (child.exitCode === null && child.signalCode === null) child.kill();
});
child.stdin.write(args.input);
child.stdin.end();
// ...after the exit: a non-zero exit is reported as today; an exit 0 with
// inputError set (or stdin not finished) is "codex did not read the prompt".
```

The `stdout` and `stderr` streams of the child have no `error` listener
either; one on each keeps a stream error from ending the host the same way.

## Workaround in use

adk-llm-bridge replaces the client's `exec` with a contained copy of
`CodexExec.run` that adds these listeners, and maps an unread prompt to its
own `CODEX_SDK_INPUT_NOT_DELIVERED` error. It runs the copy only on SDK
versions whose exec it has compared, because `exec` is not a public API.
