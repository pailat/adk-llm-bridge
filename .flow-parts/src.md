# src: register.mjs and node-test.mjs

Checked against the contract and tests/tooling/node-test-spawn.test.ts.

1. Shell reach: register.mjs:108 and :150 pass `shell: false` literally; options forwarded are only cwd, env, stdio (and timeout/killSignal on sync). A caller `shell` is never read. node-test.mjs:65 has `shell: false`. No exec/execFile/suppression anywhere. OK, unchanged.
2. Shared helper: both paths call `launchOf(command, api)` (:106, :148); neither uses command[0] or command.slice. OK.
3. Argument split/drop/convert: the program and `parts.slice(1)` go to spawn as separate argv entries, with no joining or coercion. OK.
4. Refusal before start: launchOf runs before spawn on both paths. FOUND a gap (register.mjs:85-91 before): `forEach` skips holes in a sparse array, so `[node, , "x"]` passed the check and Node refused it later, with Node's message and not the shim's. CHANGED: launchOf now takes one dense copy (`Array.from`), and a hole reads as undefined and is refused with a shim TypeError. The same snapshot is validated and started, so a getter or mutation cannot change it between check and start.
5. Refusal message: names api, position and type only (typeOfValue). Never a value. OK.
6. Regression: exitCodeOf, the error-to-1 path, timeout, streams, stdin, kill, pid and exited are untouched. OK.
7. Header comment (:8-10) stays true. node-test.mjs header is unchanged and true.

Verification: bun is not installed here and node is 26.13.1 (the runner refuses it), so the contract test was not run. A manual node --import run of the shim showed every bad command (hole, empty list, empty program, string, number) refused with a `Bun.<api>:` TypeError and a normal spawnSync still working.
