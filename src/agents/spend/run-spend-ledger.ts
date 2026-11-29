import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { fsyncDirectory } from "../../workflows/internal/directory-sync.js";
import { CLAUDE_MAX_BUDGET_INVALID } from "../driver/claude-run-caps.js";
import type { AgentRunOutcome } from "../run-once.js";

/** The run's budget is missing, zero, negative or not a finite number. */
export const SPEND_BUDGET_INVALID = "SPEND_BUDGET_INVALID";
/** The run has spent its whole budget. */
export const SPEND_BUDGET_EXHAUSTED = "SPEND_BUDGET_EXHAUSTED";
/** A recorded agent run reported no usable cost, so the spend is unknown. */
export const SPEND_COST_UNKNOWN = "SPEND_COST_UNKNOWN";
/** The spend store failed to load or save the run's spend. */
export const SPEND_STORE_UNAVAILABLE = "SPEND_STORE_UNAVAILABLE";
/** The stored spend of the run is malformed. */
export const SPEND_STATE_INVALID = "SPEND_STATE_INVALID";

/** Codes of {@link RunSpendError}. */
export type RunSpendErrorCode =
  | typeof SPEND_BUDGET_INVALID
  | typeof SPEND_BUDGET_EXHAUSTED
  | typeof SPEND_COST_UNKNOWN
  | typeof SPEND_STORE_UNAVAILABLE
  | typeof SPEND_STATE_INVALID;

/**
 * Error of a {@link RunSpendLedger}: the run must not spend more.
 *
 * @remarks
 * Branch on `code`. Every code means "stop": the ledger never answers a
 * budget it cannot prove.
 */
export class RunSpendError extends Error {
  /** Stable error code to branch on. */
  readonly code: RunSpendErrorCode;

  constructor(code: RunSpendErrorCode, message: string, cause?: unknown) {
    super(`${code}: ${message}`, cause === undefined ? undefined : { cause });
    this.name = "RunSpendError";
    this.code = code;
  }
}

/** The last session total the ledger saw for one runtime session. */
export interface RunSpendSessionTotal {
  /** Runtime session id, as the driver reported it. */
  sessionId: string;
  /** US dollars the session has cost so far, as far as this run knows. */
  totalUsd: number;
}

/** The persisted spend of one run. */
export interface RunSpendState {
  /** Format version; always `1`. */
  version: 1;
  /** The run this spend belongs to. */
  runId: string;
  /** US dollars counted against the run's budget. */
  spentUsd: number;
  /** Recorded entries with no usable cost (their own or a delegated one). Any value above 0 stops the budget. */
  unknownCostRuns: number;
  /** Per runtime session, the last `"session"`-scoped total recorded. */
  sessions: readonly RunSpendSessionTotal[];
  /**
   * Agent runs started with {@link RunSpendLedger.begin} and not recorded
   * yet. A ledger that opens a state with any counts them as runs of
   * unknown cost: their process died, or their record failed to save.
   * Absent means `0`.
   */
  openRuns?: number;
}

/**
 * Durable storage for {@link RunSpendState}, one entry per run.
 *
 * @remarks
 * One ledger writes a run at a time; the store does not merge writers.
 */
export interface RunSpendStore {
  /**
   * Reads the spend of a run.
   *
   * @param runId - The run.
   * @returns The state, or `undefined` when the run has no spend yet.
   */
  load(runId: string): Promise<RunSpendState | undefined>;
  /**
   * Replaces the spend of a run.
   *
   * @param runId - The run.
   * @param state - The full new state.
   */
  save(runId: string, state: RunSpendState): Promise<void>;
}

/** What one agent run cost, as its driver reported it. */
export interface RunSpendEntry {
  /** US dollars; see `scope`. Missing or not a finite number at or above 0 makes the spend unknown. */
  costUsd?: number;
  /**
   * `"session"` when `costUsd` is the runtime session's total so far (a
   * resumed Claude session the driver had no baseline for), `"run"` or
   * absent when it covers this agent run only.
   */
  scope?: "run" | "session";
  /** The runtime session the agent run used, when the driver reported it. */
  sessionId?: string;
  /**
   * What the sub-agents the run delegated to cost, each in its own scope
   * (see `AgentRunUsage.delegated`). Under a `"run"`-scoped (or unscoped)
   * `costUsd`, which already sums the run-scoped ones, only the
   * `"session"`-scoped ones are added; under a `"session"`-scoped
   * `costUsd`, all are. One without a usable cost makes the spend unknown.
   */
  delegated?: readonly RunSpendDelegatedEntry[];
  /**
   * `true` when a run the entry covers reported no usable cost
   * (`AgentRunUsage.costUnknown`): the spend is then unknown, whatever
   * `costUsd` says.
   */
  costUnknown?: boolean;
}

/** What one delegated sub-agent run cost; see {@link RunSpendEntry.delegated}. */
export interface RunSpendDelegatedEntry {
  /** US dollars, in `scope`. Missing or not a finite number at or above 0 makes the spend unknown. */
  costUsd?: number;
  /** `"session"` for its runtime session's total so far, `"run"` or absent for this run only. */
  scope?: "run" | "session";
  /** Its runtime session, when reported. */
  sessionId?: string;
}

/**
 * Reads the {@link RunSpendEntry} of a {@link runExternalAgentOnce} result.
 *
 * @remarks
 * A run that `ClaudeAgentSdkDriver` refused with `CLAUDE_MAX_BUDGET_INVALID`
 * and that reported no cost, turns, tokens or sub-agent runs never started,
 * so it is read as a cost of 0: recording it does not close the budget for
 * good, and raising the limit opens it again.
 *
 * @param outcome - The result, or any value with its `usage`, `sessionId`
 * and `cause`.
 * @returns The cost, its scope, the session id and the delegated costs that
 * were reported.
 */
export function runSpendEntryOf(
  outcome: Pick<AgentRunOutcome, "usage" | "sessionId"> &
    Partial<Pick<AgentRunOutcome, "cause">>,
): RunSpendEntry {
  const { usage } = outcome;
  if (refusedBeforeStart(outcome)) return { costUsd: 0, scope: "run" };
  const entry: RunSpendEntry = {};
  if (usage.costUsd !== undefined) entry.costUsd = usage.costUsd;
  if (usage.scope !== undefined) entry.scope = usage.scope;
  if (outcome.sessionId !== undefined) entry.sessionId = outcome.sessionId;
  if (usage.delegated !== undefined && usage.delegated.length > 0) {
    entry.delegated = usage.delegated.map(({ costUsd, scope, sessionId }) => ({
      ...(costUsd !== undefined ? { costUsd } : {}),
      ...(scope !== undefined ? { scope } : {}),
      ...(sessionId !== undefined ? { sessionId } : {}),
    }));
  }
  if (usage.costUnknown === true) entry.costUnknown = true;
  return entry;
}

/**
 * A budget refusal with nothing reported: the run never called `query()`.
 * `costUnknown` is then the run's own missing report; any other unknown
 * cost (a delegated one) is a `delegated` entry, which this rules out.
 */
function refusedBeforeStart(
  outcome: Pick<AgentRunOutcome, "usage"> &
    Partial<Pick<AgentRunOutcome, "cause">>,
): boolean {
  const { usage } = outcome;
  return (
    outcome.cause?.code === CLAUDE_MAX_BUDGET_INVALID &&
    usage.costUsd === undefined &&
    usage.turns === undefined &&
    (usage.delegated?.length ?? 0) === 0 &&
    usage.tokens.total === 0 &&
    usage.tokens.input === 0 &&
    usage.tokens.output === 0
  );
}

/** Options of {@link RunSpendLedger.open}. */
export interface RunSpendLedgerOptions {
  /** The run whose agent runs share the budget. */
  runId: string;
  /** Where the spend is kept between processes. */
  store: RunSpendStore;
  /** The run's budget in US dollars: a finite number above 0. */
  limitUsd: number;
}

/**
 * The cumulative spend of one run against its budget, across resumed
 * sessions and host restarts.
 *
 * @remarks
 * Record every agent run of the run with {@link RunSpendLedger.record}. A
 * `"run"`-scoped cost is added as is. A `"session"`-scoped cost (a resumed
 * Claude session reports the session's total so far) adds only what the
 * session cost since the last session total recorded for it, kept in the
 * store so it survives a restart; with no earlier session total, or one that
 * went down, the whole session total is added. Run-scoped costs never serve
 * as that baseline, because a `runExternalAgentOnce` run-scoped cost also
 * holds sub-agents' costs, which a session total does not. So the first
 * session total after run-scoped rounds of the same session counts those
 * rounds again: the ledger may count too much, never too little.
 *
 * Sub-agents the run delegated to are counted from the entry's `delegated`
 * costs, each in its own scope; one that reported no usable cost, or a
 * parent that reported none of its own, makes the spend unknown. A run
 * refused by its budget before it started counts as 0 (see
 * {@link runSpendEntryOf}).
 *
 * The budget fails closed: {@link RunSpendLedger.remainingUsd} throws when
 * the budget is spent, when any agent run reported no usable cost, and when
 * the store failed. Start each agent run with {@link RunSpendLedger.begin},
 * which saves the run as open before it spends: when its record then fails
 * to save, or the host dies during the run, the ledger opened after the
 * restart counts it as a run of unknown cost and the budget stays closed,
 * so a lost record never reopens it. A run recorded without `begin` has no
 * such guard. Pass {@link RunSpendLedger.maxBudgetUsd} as a
 * `ClaudeAgentSdkDriver` `maxBudgetUsd` so each Claude run gets what is left
 * and a run that should not start does not. Nothing is reserved: Claude runs
 * that start in parallel each get the whole remaining budget, so together
 * they can spend more than it. Run them one after another to hold the limit.
 *
 * One ledger per run at a time: two processes writing the same run lose
 * each other's records.
 */
export class RunSpendLedger {
  readonly #runId: string;
  readonly #store: RunSpendStore;
  readonly #limitUsd: number;
  #spentUsd: number;
  #unknownCostRuns: number;
  #openRuns = 0;
  readonly #sessions: Map<string, number>;
  #storeError: unknown;
  #saving: Promise<void> = Promise.resolve();

  private constructor(
    options: RunSpendLedgerOptions,
    state: RunSpendState | undefined,
  ) {
    this.#runId = options.runId;
    this.#store = options.store;
    this.#limitUsd = options.limitUsd;
    this.#spentUsd = state?.spentUsd ?? 0;
    // Runs an earlier ledger began and never recorded: their cost is lost.
    this.#unknownCostRuns =
      (state?.unknownCostRuns ?? 0) + (state?.openRuns ?? 0);
    this.#sessions = new Map(
      (state?.sessions ?? []).map((entry) => [entry.sessionId, entry.totalUsd]),
    );
  }

  /**
   * Loads the run's spend and opens its ledger.
   *
   * @param options - Run, store and budget.
   * @returns The ledger, with the spend recorded so far.
   * @throws {@link RunSpendError} with code `SPEND_BUDGET_INVALID` for a
   * budget that is not a finite number above 0, `SPEND_STORE_UNAVAILABLE`
   * when the store fails to load, and `SPEND_STATE_INVALID` for a malformed
   * stored state.
   */
  static async open(options: RunSpendLedgerOptions): Promise<RunSpendLedger> {
    if (typeof options.runId !== "string" || options.runId.length === 0) {
      throw new TypeError("RunSpendLedger: runId must be a non-empty string.");
    }
    if (!isPositiveFinite(options.limitUsd)) {
      throw new RunSpendError(
        SPEND_BUDGET_INVALID,
        `the budget of run ${options.runId} must be a finite number above 0, got ${String(options.limitUsd)}.`,
      );
    }
    let loaded: unknown;
    try {
      loaded = await options.store.load(options.runId);
    } catch (error) {
      if (error instanceof RunSpendError) throw error;
      throw new RunSpendError(
        SPEND_STORE_UNAVAILABLE,
        `the spend of run ${options.runId} could not be loaded: ${messageOf(error)}.`,
        error,
      );
    }
    const state =
      loaded === undefined
        ? undefined
        : parseRunSpendState(loaded, options.runId);
    return new RunSpendLedger(options, state);
  }

  /** US dollars counted against the budget so far. */
  get spentUsd(): number {
    return this.#spentUsd;
  }

  /** A copy of the current spend, as it is saved. */
  get state(): RunSpendState {
    return {
      version: 1,
      runId: this.#runId,
      spentUsd: this.#spentUsd,
      unknownCostRuns: this.#unknownCostRuns,
      sessions: [...this.#sessions].map(([sessionId, totalUsd]) => ({
        sessionId,
        totalUsd,
      })),
      ...(this.#openRuns > 0 ? { openRuns: this.#openRuns } : {}),
    };
  }

  /**
   * Opens one agent run: checks the budget and saves the run as open, so a
   * record that never gets saved still closes the budget after a restart.
   *
   * @remarks
   * Call it before each agent run and pass the run's
   * {@link runSpendEntryOf} to {@link RunSpendLedger.record} after it,
   * whatever its outcome; each record closes one open run.
   *
   * @returns The budget left, above 0.
   * @throws {@link RunSpendError} with a code of
   * {@link RunSpendLedger.remainingUsd} when the run must not start, and
   * `SPEND_STORE_UNAVAILABLE` when the open run cannot be saved; the budget
   * then stays closed for this ledger.
   */
  async begin(): Promise<number> {
    const remaining = this.remainingUsd();
    this.#openRuns += 1;
    await this.#save();
    return remaining;
  }

  /**
   * US dollars the run may still spend.
   *
   * @returns The budget left, above 0.
   * @throws {@link RunSpendError} with code `SPEND_STORE_UNAVAILABLE` after a
   * failed save, `SPEND_COST_UNKNOWN` when an agent run reported no usable
   * cost, and `SPEND_BUDGET_EXHAUSTED` when nothing is left.
   */
  remainingUsd(): number {
    if (this.#storeError !== undefined) {
      throw new RunSpendError(
        SPEND_STORE_UNAVAILABLE,
        `the spend of run ${this.#runId} could not be saved; the budget is closed.`,
        this.#storeError,
      );
    }
    if (this.#unknownCostRuns > 0) {
      throw new RunSpendError(
        SPEND_COST_UNKNOWN,
        `${this.#unknownCostRuns} agent run(s) of run ${this.#runId} reported no cost; the budget is closed.`,
      );
    }
    const remaining = this.#limitUsd - this.#spentUsd;
    if (!(remaining > 0)) {
      throw new RunSpendError(
        SPEND_BUDGET_EXHAUSTED,
        `run ${this.#runId} spent ${this.#spentUsd} of its ${this.#limitUsd} USD budget.`,
      );
    }
    return remaining;
  }

  /**
   * A `maxBudgetUsd` function for `ClaudeAgentSdkDriver`.
   *
   * @remarks
   * Each Claude run gets {@link RunSpendLedger.remainingUsd}. When that
   * throws, the driver ends the run before it starts with
   * `CLAUDE_MAX_BUDGET_INVALID`.
   *
   * @returns A function that returns the budget left.
   */
  maxBudgetUsd(): () => number {
    return () => this.remainingUsd();
  }

  /**
   * Adds one agent run's cost and saves the run's spend.
   *
   * @remarks
   * The cost counts at once, before the save ends, so a budget read during
   * the save already sees it. Saves run one after another. Closes one run
   * opened with {@link RunSpendLedger.begin}, if any is open.
   *
   * @param entry - What the agent run cost; see {@link runSpendEntryOf}.
   * @returns The saved state.
   * @throws {@link RunSpendError} with code `SPEND_STORE_UNAVAILABLE` when the
   * save fails; the budget then stays closed for this ledger, and for the
   * next one too when the run was opened with `begin`.
   */
  async record(entry: RunSpendEntry): Promise<RunSpendState> {
    this.#apply(entry);
    if (this.#openRuns > 0) this.#openRuns -= 1;
    return this.#save();
  }

  /** Saves the current state after the saves before it. */
  async #save(): Promise<RunSpendState> {
    const state = this.state;
    const save = this.#saving.then(() => this.#store.save(this.#runId, state));
    this.#saving = save.catch(() => {});
    try {
      await save;
    } catch (error) {
      this.#storeError ??= error;
      throw new RunSpendError(
        SPEND_STORE_UNAVAILABLE,
        `the spend of run ${this.#runId} could not be saved: ${messageOf(error)}.`,
        error,
      );
    }
    return state;
  }

  #apply(entry: RunSpendEntry): void {
    let unknown = entry.costUnknown === true;
    if (isNonNegativeFinite(entry.costUsd)) {
      this.#add(entry.costUsd, entry);
    } else {
      unknown = true;
    }
    for (const delegated of entry.delegated ?? []) {
      if (!isNonNegativeFinite(delegated.costUsd)) {
        unknown = true;
        continue;
      }
      // A run-scoped parent cost already sums its run-scoped sub-agents.
      if (entry.scope !== "session" && delegated.scope !== "session") continue;
      this.#add(delegated.costUsd, delegated);
    }
    if (unknown) this.#unknownCostRuns += 1;
  }

  /** Adds one known cost in its scope. */
  #add(cost: number, entry: RunSpendDelegatedEntry): void {
    const sessionId =
      typeof entry.sessionId === "string" && entry.sessionId.length > 0
        ? entry.sessionId
        : undefined;
    if (entry.scope === "session") {
      const known =
        sessionId === undefined ? undefined : this.#sessions.get(sessionId);
      // No known total, or a total that went down (another session under the
      // same id, a fork): count the whole total rather than guess.
      this.#spentUsd +=
        known !== undefined && cost >= known ? cost - known : cost;
      if (sessionId !== undefined) this.#sessions.set(sessionId, cost);
      return;
    }
    // Not a session baseline: it may hold sub-agents' costs too.
    this.#spentUsd += cost;
  }
}

/** {@link RunSpendStore} in process memory; spend does not survive a restart. */
export class InMemoryRunSpendStore implements RunSpendStore {
  readonly #states = new Map<string, string>();

  /** {@inheritDoc RunSpendStore.load} */
  async load(runId: string): Promise<RunSpendState | undefined> {
    const text = this.#states.get(runId);
    return text === undefined ? undefined : (JSON.parse(text) as RunSpendState);
  }

  /** {@inheritDoc RunSpendStore.save} */
  async save(runId: string, state: RunSpendState): Promise<void> {
    this.#states.set(runId, JSON.stringify(state));
  }
}

/** Options of {@link FileSystemRunSpendStore}. */
export interface FileSystemRunSpendStoreOptions {
  /** Directory of the spend files; created when missing. */
  directory: string;
}

/**
 * {@link RunSpendStore} with one JSON file per run, so spend survives a host
 * restart.
 *
 * @remarks
 * The file name is a hash of the run id, so any run id is a safe name. Each
 * save writes a temporary file, flushes it, renames it over the old one and
 * flushes the directory, so a crash leaves the old or the new state, never
 * half of one, and a save that returned is on disk.
 */
export class FileSystemRunSpendStore implements RunSpendStore {
  readonly #directory: string;

  constructor(options: FileSystemRunSpendStoreOptions) {
    if (
      typeof options.directory !== "string" ||
      options.directory.length === 0
    ) {
      throw new TypeError(
        "FileSystemRunSpendStore: directory must be a non-empty string.",
      );
    }
    this.#directory = options.directory;
  }

  /**
   * {@inheritDoc RunSpendStore.load}
   *
   * @throws {@link RunSpendError} with code `SPEND_STATE_INVALID` when the
   * file is not JSON.
   */
  async load(runId: string): Promise<RunSpendState | undefined> {
    let text: string;
    try {
      text = await readFile(this.#file(runId), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    try {
      return JSON.parse(text) as RunSpendState;
    } catch (error) {
      throw new RunSpendError(
        SPEND_STATE_INVALID,
        `the spend file of run ${runId} is not JSON.`,
        error,
      );
    }
  }

  /** {@inheritDoc RunSpendStore.save} */
  async save(runId: string, state: RunSpendState): Promise<void> {
    await mkdir(this.#directory, { recursive: true });
    const file = this.#file(runId);
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      const handle = await open(temporary, "w");
      try {
        await handle.writeFile(`${JSON.stringify(state)}\n`, "utf8");
        // On disk before the rename, so a crash never leaves an empty file.
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(temporary, file);
    } catch (error) {
      await rm(temporary, { force: true });
      throw error;
    }
    // The rename on disk too, so a save that returned survives a power cut.
    await fsyncDirectory(this.#directory);
  }

  #file(runId: string): string {
    const name = createHash("sha256").update(runId, "utf8").digest("hex");
    return join(this.#directory, `${name}.json`);
  }
}

/** Checks a loaded state and returns it, or throws `SPEND_STATE_INVALID`. */
function parseRunSpendState(value: unknown, runId: string): RunSpendState {
  const fail = (reason: string): never => {
    throw new RunSpendError(
      SPEND_STATE_INVALID,
      `the stored spend of run ${runId} is invalid: ${reason}.`,
    );
  };
  if (typeof value !== "object" || value === null) return fail("not an object");
  const record = value as Record<string, unknown>;
  if (record.version !== 1) return fail("unknown version");
  if (record.runId !== runId) return fail("it belongs to another run");
  if (!isNonNegativeFinite(record.spentUsd)) return fail("spentUsd");
  if (!isCount(record.unknownCostRuns)) return fail("unknownCostRuns");
  if (record.openRuns !== undefined && !isCount(record.openRuns)) {
    return fail("openRuns");
  }
  if (!Array.isArray(record.sessions)) return fail("sessions");
  const seen = new Set<string>();
  const sessions: RunSpendSessionTotal[] = [];
  for (const raw of record.sessions as unknown[]) {
    const entry = (
      typeof raw === "object" && raw !== null ? raw : {}
    ) as Record<string, unknown>;
    if (
      typeof entry.sessionId !== "string" ||
      entry.sessionId.length === 0 ||
      seen.has(entry.sessionId) ||
      !isNonNegativeFinite(entry.totalUsd)
    ) {
      return fail("a session entry");
    }
    seen.add(entry.sessionId);
    sessions.push({ sessionId: entry.sessionId, totalUsd: entry.totalUsd });
  }
  return {
    version: 1,
    runId,
    spentUsd: record.spentUsd,
    unknownCostRuns: record.unknownCostRuns,
    sessions,
    ...(record.openRuns !== undefined && record.openRuns > 0
      ? { openRuns: record.openRuns }
      : {}),
  };
}

function isCount(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isPositiveFinite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
