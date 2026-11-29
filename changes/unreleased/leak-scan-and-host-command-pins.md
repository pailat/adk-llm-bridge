### Added

- **`scanForLeaks({ secrets, sources, baseline })`** (experimental) in
  `adk-llm-bridge/agents/results` scans a run's outputs, transcripts and
  changed files, after an agent step and before its gate, for the exact
  values of its secrets: as is, JSON-escaped (as `JSON.stringify` writes
  it, or with `\uXXXX` for non-ASCII and `\/` for `/`) and percent-encoded
  (as `encodeURIComponent` or a form body with `+` writes it, upper- or
  lowercase hex). One Aho-Corasick pass over the UTF-8 bytes, so the time
  is linear in the input whatever the secrets; sources may be streamed as
  synchronous chunks, per-source and total byte limits bound it, the
  secrets' search forms are bounded at 4 MiB together, and at most
  `maxFindings` hits are kept per source, so memory is bounded too.
  Findings are typed (`LEAK_SCAN_FINDING_CODES`) and hold paths, secret
  names, lines and counts, never a value: source paths are scanned too, a
  value in one is a `LEAK_SECRET_IN_PATH` finding, and findings report the
  path with each value replaced by `[NAME]`. A new hit, or a source not
  read to its end, fails closed (`ok: false`) unless `failClosed: false`;
  a baseline hit is `LEAK_SECRET_KNOWN` and does not gate. See
  [post-run leak scan](docs/agent-result-schemas.md#post-run-leak-scan).
- **Host-command contracts and run pins** (experimental) in
  `adk-llm-bridge/workflows/node`: `validateHostCommand` checks a contract
  (an argv template with typed `{param}` slots, a symbolic cwd and env
  names only; no shell string, no free string param, no regex),
  `pinHostCommands` records per run each command's id, version, contract
  digest (`hostCommandDigest`) and program version and digest
  (`hostProgramDigest`, size-bounded), `checkHostCommandPins` refuses at
  claim a command that changed or was removed, and `resolveHostCommand`
  refuses an unpinned or changed command and bad params (a leading `-`, a
  control character, outside the enum, range or format; unknown ones are
  counted, not named) and returns the argv, cwd and the exact env to spawn
  with. A bare `argv[0]` needs `programPath`, the absolute path the host
  resolved it to, which becomes `argv[0]` and whose digest is checked
  against a pinned program record; an absolute pinned `argv[0]` is hashed
  without it. The run's directory for the cwd must be absolute. Codes are
  in `HOST_COMMAND_ISSUE_CODES`. See [host commands](docs/host-commands.md).
