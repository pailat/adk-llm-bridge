### Added

- **`RunSpendLedger`** (`adk-llm-bridge/agents`) keeps one run's cumulative
  spend against its budget, across resumed sessions and host restarts. Record
  each agent run with `ledger.record(runSpendEntryOf(outcome))`: a
  run-scoped cost is added as is, and a session total (a resumed Claude
  session the driver had no baseline for) adds only what the session cost
  since its last recorded session total, which the store keeps. With no
  earlier session total, or one that went down, the whole total counts: the
  ledger may count too much, never too little. Delegated sub-agents count
  too: `runExternalAgentOnce` now reports `usage.delegated` (each
  sub-agent run's cost, scope and session id) and `usage.costUnknown`
  (the agent or a sub-agent ran without a usable cost, or a delegated
  external sub-agent ended without a run report: it threw, was aborted or
  timed out, or only reported an error; a delegation to a sequential,
  parallel or loop agent expects a report from every external agent it
  starts, so one it skipped also closes the budget), and the ledger adds
  each delegated cost in its own scope or closes the budget; a delegated
  run without a usable cost is listed in `usage.delegated` without
  `costUsd`. A run that
  `ClaudeAgentSdkDriver` refused with `CLAUDE_MAX_BUDGET_INVALID` before it
  started counts as 0, the agent's own or a delegated sub-agent's, so
  raising the limit reopens the budget. Start each agent run with
  `await ledger.begin()`, which saves the run as open: when its record fails
  to save, or the host dies during the run, the ledger opened after the
  restart counts it as a run of unknown cost, so a lost record never
  reopens the budget. Nothing is
  reserved: Claude runs started in parallel each get the whole remaining
  budget. The budget fails closed:
  `RunSpendLedger.open` refuses a budget that is missing, `0`, negative or
  not finite (`SPEND_BUDGET_INVALID`), a store that fails to load
  (`SPEND_STORE_UNAVAILABLE`) and a malformed stored state
  (`SPEND_STATE_INVALID`); `remainingUsd()` throws once the budget is spent
  (`SPEND_BUDGET_EXHAUSTED`), once any agent run reported no usable cost, NaN
  included (`SPEND_COST_UNKNOWN`), and after a failed save. Pass
  `ledger.maxBudgetUsd()` as the `ClaudeAgentSdkDriver` `maxBudgetUsd`, so
  each Claude run gets what is left and one that must not start ends with
  `CLAUDE_MAX_BUDGET_INVALID`. `FileSystemRunSpendStore` keeps one JSON file
  per run (written to a temporary file, synced, renamed, then the directory
  synced);
  `InMemoryRunSpendStore` keeps it in memory.
- **`OwnerNotificationHook`** (`adk-llm-bridge/workflows`) tells a run's
  owner when a step waits for them (`need`, from `step_waiting`, once per
  question: once per call ids of an execution, however many nested
  workflows forward it, and again only on a new attempt of the step that
  asked), when the run settled (`settled`: `completed`
  from `workflow_completed`; `cancelled` from an `error` event with code
  `WORKFLOW_ABORTED`, else `failed`, never with the error message; a nested
  workflow's end, which shares its parent's execution id, does not settle
  the parent, also after a pause and resume) and when it stalled (`stalled`, from `checkStalled()`: no
  event for `stallAfterMs`, at most one notice per `stallWindowMs` even
  across a pause and resume or overlapping checks, never for a run paused
  on `workflow_waiting` or one that ended or woke during the check). It is
  off by default and
  sends nothing without an `owner`. `createOwnerNotifier` builds the
  notifier: `none`, `command` (no shell, the notice as JSON on stdin, an
  environment of `PATH` only unless `env` is given, killed after
  `timeoutMs`) or `webhook` (a JSON `POST` to an `https:` URL, or `http:` on
  loopback, with no credentials in the URL and no redirects followed). A
  notice holds ids, statuses and times only. The built-in notifiers throw
  `OwnerNoticeDeliveryError` (`OWNER_NOTICE_UNDELIVERED`) for a notice not
  delivered. A failed notice is returned
  as `failed` and passed to `onError`, never thrown.
