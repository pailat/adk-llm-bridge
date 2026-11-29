### Added

- **`scanForLeaks({ secrets, sources, baseline })`** in
  `adk-llm-bridge/agents/results` scans a run's outputs, transcripts and
  changed files, after an agent step and before its gate, for the exact
  values of its secrets (as is, JSON-escaped and percent-encoded with
  upper- or lowercase hex). One
  Aho-Corasick pass over the UTF-8 bytes, so the time is linear in the
  input whatever the secrets; sources may be streamed as chunks, and
  per-source and total byte limits bound it, and at most `maxFindings` hits
  are kept per source, so memory is bounded too. Findings are typed
  (`LEAK_SCAN_FINDING_CODES`) and hold paths, secret names, lines and
  counts, never a value: source paths are scanned too, a value in one is a
  `LEAK_SECRET_IN_PATH` finding, and findings report the path with each
  value replaced by `[NAME]`. A new hit, or a source not read to its end,
  fails closed (`ok: false`) unless `failClosed: false`; a baseline hit is
  `LEAK_SECRET_KNOWN` and does not gate. See
  [post-run leak scan](docs/agent-result-schemas.md#post-run-leak-scan).
- **Host-command contracts and run pins** in
  `adk-llm-bridge/workflows/node`: `validateHostCommand` checks a contract
  (an argv template with typed `{param}` slots, a symbolic cwd and env
  names only; no shell string, no free string param, no regex),
  `pinHostCommands` records per run each command's id, version, contract
  digest (`hostCommandDigest`) and program version and digest
  (`hostProgramDigest`), `checkHostCommandPins` refuses at claim a command
  that changed or was removed, and `resolveHostCommand` refuses an unpinned
  or changed command and bad params (a leading `-`, a control character,
  outside the enum, range or format) and returns the argv, cwd and the
  exact env to spawn with. With `programPath`, the absolute path the host
  resolved `argv[0]` to, the command's `argv[0]` is that path and its
  digest is checked against the pin; it is required for a pinned program
  run by bare name, and an absolute pinned `argv[0]` is hashed without it.
  The run's directory for the cwd must be absolute. Codes are in `HOST_COMMAND_ISSUE_CODES`. See
  [host commands](docs/host-commands.md).
