# Part A: scripts/node-test/register.mjs

- Header comment (lines 8-10): added the launch rule.
- New `launchOf(command, api)` and `typeOfValue(value)` (before `bunSpawn`): throw a `TypeError` naming position and type, never the value, when the command is not an array, is empty, has a non-string entry, or has an empty program. It returns `{ file, args }`.
- `bunSpawn` and `bunSpawnSync` call `launchOf` first and pass `shell: false` explicitly. The other forwarded options are unchanged.
- Why: CodeQL alert 14; the list is validated before any process starts, and no shell is ever used.
- Note: CONTRACT.md could not be read (blocked by the read policy); I worked from the test file and the task text.
