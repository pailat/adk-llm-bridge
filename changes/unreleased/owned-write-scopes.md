### Added

- **`checkStepWrites({ owns, claimed, actual })`** in
  `adk-llm-bridge/agents/results` checks, after an agent step, the files the
  host saw change against the paths the step owns (a lane's `allowedPaths`)
  and against the files its result claims. It fails closed
  (`ok: false`) on an empty diff, a changed or claimed file outside the
  owned paths, and a path with a denied or 8.3 short-name segment, a `:` or
  a symlink that lands outside the owned paths; a changed file the result
  does not list, or a listed file that did not change, is a `medium`
  refusal, a review finding. The codes are in `STEP_WRITE_REFUSAL_CODES`.
  `createStepWriteRealPath(root)` in `adk-llm-bridge/workflows/node`
  resolves the paths through their symlinks. See
  [owned write scopes](docs/agent-result-schemas.md#owned-write-scopes).

### Changed

- **One path fold for the run spec and the post-step check**: the run spec's
  path rules and `checkStepWrites` fold names with the same function (NFKC,
  hidden characters dropped, full case fold, trailing dots and spaces and
  `:` stream suffixes ignored), so a name one refuses the other refuses too.
  `validateRunSpec` now also reports `RUN_SPEC_PATH_OVERLAP` for lanes
  whose allowed paths differ only in a compatibility form, such as
  `src/ﬁles` and `src/files`; before, only canonical composition (NFC) was
  folded for overlap.
- **The run spec refuses a `:` in a path**: `validateRunSpec` now reports
  `RUN_SPEC_PATH_INVALID` for an allowed path or `projectRoot` with a `:`
  (an alternate data stream on Windows), as `checkStepWrites` refuses every
  write below such a path. Before, `src/a:b` was accepted and
  `src/api:stream` was only an overlap of `src/api`. A stream spelling of a
  denied name, such as `.env::$DATA`, is still `RUN_SPEC_PATH_DENIED` too.

### Fixed

- **A dangling symlink with `..` no longer resolves beside the link**: the
  permission guard's path resolution (and so `createStepWriteRealPath`)
  expanded a dangling link's target lexically, so `link -> hop/../x`, with
  `hop` pointing outside, resolved next to `hop` instead of outside. A `..`
  inside a symlink's target is now resolved after the links before it, as
  the kernel does, and an entry that cannot be read fails closed. A `..` in
  the requested path itself is still collapsed first, as file tools do.
