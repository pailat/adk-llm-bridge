# Part B report: `scripts/node-test.mjs`

## What changed
- `scripts/node-test.mjs:65`: added `shell: false,` as the first option of the `spawnSync(process.execPath, [...], {...})` call (lines 61-73). Nothing else in the file changed.

## Why
- The contract's source test (`tests/tooling/node-test-spawn.test.ts`, "the runner starts each Node process with its shell off") requires exactly one `spawnSync(...)` call in this file whose options contain `shell: false`.

## Checks (by reading and grep; no shell tool was available to run the tests)
- The argv stays a list: `[ "--test", "--test-concurrency=1", "--test-reporter=spec", ...files ]`.
- `NODE_OPTIONS` is built as before (line 69-70). The register path is a file URL from `pathToFileURL(...).href`, so spaces are percent-encoded.
- No `exec`, `execFile`, `execSync` or `execFileSync` call in the file. No `shell: true` or string shell option.
- The only template literals are the error message and the `NODE_OPTIONS` value. No command string is built and no shell is reached.
- Header comment (lines 1-14) is still accurate. It says nothing about shells, so I added no sentence.

## Not done
- `bun test tests/tooling/node-test-spawn.test.ts` was not run, because this lane has no shell tool.
- `CONTRACT.md` could not be read: a path policy hook denied the read. I worked from the test file, which encodes the checks for this file.
- Nothing committed. No other file touched.
