### Added

- **`RunSpendLedger`** (`adk-llm-bridge/agents`) keeps one run's cumulative
  spend against its budget, across resumed sessions and host restarts. Record
  each agent run with `ledger.record(runSpendEntryOf(outcome))`: a
  run-scoped cost is added as is, and a session total (a resumed Claude
  session the driver had no baseline for) adds only what the session cost
  since its last recorded session total, which the store keeps. With no
  earlier session total, or one that went down, the whole total counts: the
  ledger may count too much, never too little. The budget fails closed:
  `RunSpendLedger.open` refuses a budget that is missing, `0`, negative or
  not finite (`SPEND_BUDGET_INVALID`), a store that fails to load
  (`SPEND_STORE_UNAVAILABLE`) and a malformed stored state
  (`SPEND_STATE_INVALID`); `remainingUsd()` throws once the budget is spent
  (`SPEND_BUDGET_EXHAUSTED`), once any agent run reported no usable cost, NaN
  included (`SPEND_COST_UNKNOWN`), and after a failed save. Pass
  `ledger.maxBudgetUsd()` as the `ClaudeAgentSdkDriver` `maxBudgetUsd`, so
  each Claude run gets what is left and one that must not start ends with
  `CLAUDE_MAX_BUDGET_INVALID`. `FileSystemRunSpendStore` keeps one JSON file
  per run (written to a temporary file, synced, then renamed);
  `InMemoryRunSpendStore` keeps it in memory.
- **`OwnerNotificationHook`** (`adk-llm-bridge/workflows`) tells a run's
  owner when a step waits for them (`need`, from `step_waiting`, once per
  step attempt and call ids), when the run settled (`settled`, from
  `workflow_completed`) and when it stalled (`stalled`, from `checkStalled()`:
  no event for `stallAfterMs`, at most one notice per `stallWindowMs`, and
  never for a run paused on `workflow_waiting`). It is off by default and
  sends nothing without an `owner`. `createOwnerNotifier` builds the
  notifier: `none`, `command` (no shell, the notice as JSON on stdin, an
  environment of `PATH` only unless `env` is given, killed after
  `timeoutMs`) or `webhook` (a JSON `POST` to an `https:` URL, or `http:` on
  loopback, with no credentials in the URL and no redirects followed). A
  notice holds ids, statuses and times only. A failed notice is returned
  as `failed` and passed to `onError`, never thrown.
