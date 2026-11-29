import { spawnSubprocess } from "../../agents/driver/spawn.js";
import type { WorkflowErrorCode } from "../contracts.js";
import type { WorkflowEvent } from "../events.js";

/** Code of {@link OwnerNotifierError}: the notifier or hook config is invalid. */
export const OWNER_NOTIFIER_INVALID = "OWNER_NOTIFIER_INVALID";

/** A notifier or {@link OwnerNotificationHook} config is invalid. */
export class OwnerNotifierError extends Error {
  /** Always {@link OWNER_NOTIFIER_INVALID}. */
  readonly code = OWNER_NOTIFIER_INVALID;

  constructor(message: string) {
    super(`${OWNER_NOTIFIER_INVALID}: ${message}`);
    this.name = "OwnerNotifierError";
  }
}

/** Code of {@link OwnerNoticeDeliveryError}: a notice was not delivered. */
export const OWNER_NOTICE_UNDELIVERED = "OWNER_NOTICE_UNDELIVERED";

/** A `command` or `webhook` notifier did not deliver a notice. */
export class OwnerNoticeDeliveryError extends Error {
  /** Always {@link OWNER_NOTICE_UNDELIVERED}. */
  readonly code = OWNER_NOTICE_UNDELIVERED;

  constructor(message: string) {
    super(`${OWNER_NOTICE_UNDELIVERED}: ${message}`);
    this.name = "OwnerNoticeDeliveryError";
  }
}

/** The error code that ends an aborted run; it settles as `cancelled`. */
const ABORTED: WorkflowErrorCode = "WORKFLOW_ABORTED";

/** Fields of every {@link OwnerNotice}. */
export interface OwnerNoticeBase {
  /** The owner the hook was configured with. */
  owner: string;
  /** Execution the notice is about. */
  executionId: string;
  /** Workflow of the execution. */
  workflowId: string;
  /** Workflow version of the execution. */
  workflowVersion: string;
  /** Epoch milliseconds of the event, or of the stall check. */
  at: number;
}

/** A step waits for a person: an answer resumes it. */
export interface OwnerNeedNotice extends OwnerNoticeBase {
  /** Notice discriminator. */
  kind: "need";
  /** The waiting step. */
  stepId: string;
  /** The waiting agent. */
  agentName: string;
  /** Attempt of the waiting step. */
  attempt: number;
  /** What the agent waits for. */
  waitingFor: "input" | "credential" | "confirmation" | "long-running";
  /** Function-call ids to answer. */
  functionCallIds: readonly string[];
}

/** The execution ended. */
export interface OwnerSettledNotice extends OwnerNoticeBase {
  /** Notice discriminator. */
  kind: "settled";
  /** How it ended. */
  status: "completed" | "failed" | "cancelled";
}

/** The execution emitted no event for a while and has not ended. */
export interface OwnerStalledNotice extends OwnerNoticeBase {
  /** Notice discriminator. */
  kind: "stalled";
  /** Milliseconds since the execution's last event. */
  idleMs: number;
}

/**
 * What an owner is told.
 *
 * @remarks
 * Ids, statuses and times only: never prompts, outputs, answers or errors,
 * which can hold secrets.
 */
export type OwnerNotice =
  | OwnerNeedNotice
  | OwnerSettledNotice
  | OwnerStalledNotice;

/** Delivers an {@link OwnerNotice}. */
export interface OwnerNotifier {
  /** `false` when the notifier sends nothing; the hook then skips every notice. Absent means `true`. */
  readonly enabled?: boolean;
  /**
   * Sends one notice.
   *
   * @param notice - The notice.
   * @throws Any error when it was not delivered; the built-in notifiers
   * throw {@link OwnerNoticeDeliveryError} with code
   * `OWNER_NOTICE_UNDELIVERED`. The hook reports it as `failed`.
   */
  notify(notice: OwnerNotice): Promise<void>;
}

/** No notifications; the default. */
export interface NoOwnerNotifierConfig {
  /** Config discriminator. */
  kind: "none";
}

/**
 * Runs a command per notice, with the notice as JSON on stdin.
 *
 * @remarks
 * No shell: `command` is the program and `args` its arguments. The command
 * gets `env` as its whole environment, nothing inherited.
 */
export interface CommandOwnerNotifierConfig {
  /** Config discriminator. */
  kind: "command";
  /** Program to run. */
  command: string;
  /** Its arguments. */
  args?: readonly string[];
  /**
   * The command's whole environment.
   *
   * @defaultValue `{ PATH }` of this process
   */
  env?: Readonly<Record<string, string>>;
  /**
   * Milliseconds before the command is killed and the notice fails.
   *
   * @defaultValue `10000`
   */
  timeoutMs?: number;
}

/**
 * POSTs each notice as JSON to a URL.
 *
 * @remarks
 * The URL must be `https:`, or `http:` on a loopback host, with no
 * credentials in it. Redirects are not followed.
 */
export interface WebhookOwnerNotifierConfig {
  /** Config discriminator. */
  kind: "webhook";
  /** Where the notices go. */
  url: string;
  /** Extra request headers, for example an authorization header. */
  headers?: Readonly<Record<string, string>>;
  /**
   * Milliseconds before the request is aborted and the notice fails.
   *
   * @defaultValue `10000`
   */
  timeoutMs?: number;
  /**
   * The fetch to use.
   *
   * @defaultValue `globalThis.fetch`
   */
  fetch?: (input: string, init?: RequestInit) => Promise<Response>;
}

/** Config of {@link createOwnerNotifier}. */
export type OwnerNotifierConfig =
  | NoOwnerNotifierConfig
  | CommandOwnerNotifierConfig
  | WebhookOwnerNotifierConfig;

const DEFAULT_TIMEOUT_MS = 10_000;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Creates the notifier a config names.
 *
 * @param config - `none` (the default), `command` or `webhook`.
 * @returns The notifier.
 * @throws {@link OwnerNotifierError} with code `OWNER_NOTIFIER_INVALID` for
 * an invalid config.
 */
export function createOwnerNotifier(
  config: OwnerNotifierConfig = { kind: "none" },
): OwnerNotifier {
  switch (config.kind) {
    case "none":
      return { enabled: false, notify: async () => {} };
    case "command":
      return commandNotifier(config);
    case "webhook":
      return webhookNotifier(config);
    default:
      throw new OwnerNotifierError(
        `unknown notifier kind ${JSON.stringify((config as { kind?: unknown }).kind)}.`,
      );
  }
}

function timeoutOf(value: number | undefined): number {
  const timeout = value ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isFinite(timeout) || timeout <= 0) {
    throw new OwnerNotifierError("timeoutMs must be a finite number above 0.");
  }
  return timeout;
}

function commandNotifier(config: CommandOwnerNotifierConfig): OwnerNotifier {
  if (
    typeof config.command !== "string" ||
    config.command.trim().length === 0
  ) {
    throw new OwnerNotifierError("a command notifier needs a command.");
  }
  const command = config.command;
  const args = [...(config.args ?? [])];
  const env = { ...(config.env ?? { PATH: process.env.PATH ?? "" }) };
  const timeoutMs = timeoutOf(config.timeoutMs);
  return {
    enabled: true,
    async notify(notice) {
      const child = spawnSubprocess(command, args, {
        env,
        input: JSON.stringify(notice),
      });
      // Read and drop the output: an unread pipe could block the command, and
      // a closed one could fail its writes.
      void discard(child.stdout);
      void discard(child.stderr);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timedOut = new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), timeoutMs);
      });
      try {
        const code = await Promise.race([child.exited, timedOut]);
        if (code === "timeout") {
          child.kill("SIGKILL");
          throw new OwnerNoticeDeliveryError(
            `the notifier command timed out after ${timeoutMs} ms`,
          );
        }
        if (code !== 0) {
          throw new OwnerNoticeDeliveryError(
            `the notifier command exited with ${code}`,
          );
        }
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

function webhookNotifier(config: WebhookOwnerNotifierConfig): OwnerNotifier {
  let url: URL;
  try {
    url = new URL(config.url);
  } catch {
    throw new OwnerNotifierError("the webhook url is not a URL.");
  }
  const loopback = LOOPBACK_HOSTS.has(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw new OwnerNotifierError(
      "the webhook url must be https:, or http: on a loopback host.",
    );
  }
  if (url.username !== "" || url.password !== "") {
    throw new OwnerNotifierError(
      "the webhook url must not hold credentials; send them in headers.",
    );
  }
  const target = url.href;
  const headers = { ...(config.headers ?? {}) };
  const timeoutMs = timeoutOf(config.timeoutMs);
  const send = config.fetch ?? ((input, init) => globalThis.fetch(input, init));
  return {
    enabled: true,
    async notify(notice) {
      const response = await send(target, {
        method: "POST",
        headers: requestHeaders(headers),
        body: JSON.stringify(notice),
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
      // Free the connection; the body is never read.
      await response.body?.cancel().catch(() => {});
      if (!response.ok) {
        throw new OwnerNoticeDeliveryError(
          `the webhook answered ${response.status}`,
        );
      }
    },
  };
}

/** What {@link OwnerNotificationHook} did with one notice. */
export interface OwnerNotificationResult {
  /** `sent`, `skipped` (see `reason`) or `failed` (the notifier threw). */
  status: "sent" | "skipped" | "failed";
  /** Kind of the notice. */
  kind: OwnerNotice["kind"];
  /** Execution of the notice. */
  executionId: string;
  /**
   * Why it was skipped (`disabled`: no notifier; `no-owner`: no owner
   * configured; `duplicate`: this need was already sent), or the error
   * message of a failure.
   */
  reason?: string;
}

/** Config of {@link OwnerNotificationHook}. */
export interface OwnerNotificationHookConfig {
  /** Who is notified. Without it (or when blank) nothing is sent. */
  owner?: string;
  /**
   * How notices are sent: a config for {@link createOwnerNotifier} or a
   * notifier of your own.
   *
   * @defaultValue `{ kind: "none" }`
   */
  notifier?: OwnerNotifierConfig | OwnerNotifier;
  /**
   * Milliseconds without an event after which a running execution is stalled.
   *
   * @defaultValue `900000` (15 minutes)
   */
  stallAfterMs?: number;
  /**
   * At most one stall notice per execution in this many milliseconds.
   *
   * @defaultValue `3600000` (one hour)
   */
  stallWindowMs?: number;
  /**
   * Clock returning epoch milliseconds, for stall checks.
   *
   * @defaultValue `Date.now`
   */
  now?: () => number;
  /** Called when a notice fails; errors it throws are ignored. */
  onError?: (error: unknown, notice: OwnerNotice) => void;
}

/** Executions and needs remembered at most; the oldest are dropped first. */
const MAX_TRACKED = 10_000;

interface ActiveExecution {
  workflowId: string;
  workflowVersion: string;
  lastEventAt: number;
}

/**
 * Tells a run's owner when a step needs them, when the run settled, and when
 * it stalled.
 *
 * @remarks
 * Feed it every {@link WorkflowEvent} of the executions it watches with
 * {@link OwnerNotificationHook.observe}: a `step_waiting` sends a `need`
 * notice (once per step attempt and call ids in this hook, so a replayed
 * event is not sent twice). A `workflow_completed` (a run that completed)
 * sends a `settled` notice with status `completed`, and an `error` (a run
 * that failed or was aborted; the runtime emits no `workflow_completed`
 * then) one with status `cancelled` for the code `WORKFLOW_ABORTED`, else
 * `failed`; the error message is never sent. A nested workflow forwards its
 * events under its parent's execution id, so the first workflow seen for an
 * execution is its root, until the execution settles (a pause keeps it):
 * the end (`workflow_completed`, `error`, `workflow_waiting`) of another
 * workflow under that id is only activity, and the root's end alone
 * settles the execution. Feed the execution's events from its start, so the
 * root is seen first. Call
 * {@link OwnerNotificationHook.checkStalled} on a timer: an execution with
 * no event for `stallAfterMs` that has neither ended nor paused waiting
 * gets a `stalled` notice, at most one per `stallWindowMs`, a pause and
 * resume included. A check skips an execution that ended or had an event
 * while it was sending an earlier notice, and one that an overlapping check
 * is already reporting.
 *
 * Off by default: with no notifier, or no owner, nothing is sent. A failed
 * notice is reported in the result and to `onError`, never thrown, so it
 * never stops a run. Memory is bounded: the hook remembers the last 10000
 * executions and needs.
 */
export class OwnerNotificationHook {
  readonly #owner: string | undefined;
  readonly #notifier: OwnerNotifier;
  readonly #stallAfterMs: number;
  readonly #stallWindowMs: number;
  readonly #now: () => number;
  readonly #onError: OwnerNotificationHookConfig["onError"];
  readonly #active = new Map<string, ActiveExecution>();
  /**
   * The root workflow of each execution not settled yet: the first one
   * seen. Kept across a pause, so a resumed turn that a nested workflow
   * speaks first in keeps its root.
   */
  readonly #roots = new Map<
    string,
    Pick<ActiveExecution, "workflowId" | "workflowVersion">
  >();
  readonly #lastStallNotice = new Map<string, number>();
  /**
   * Needs asked, by execution and call ids: the workflow and step that asked
   * first, and the attempts it asked on.
   */
  readonly #needsSent = new Map<
    string,
    { origin: string; attempts: Set<number> }
  >();

  /**
   * Creates a hook; with no notifier or no owner it sends nothing.
   *
   * @param config - Owner, notifier and stall timings.
   * @throws {@link OwnerNotifierError} with code `OWNER_NOTIFIER_INVALID` for
   * an invalid notifier config or stall timing.
   */
  constructor(config: OwnerNotificationHookConfig = {}) {
    const owner = config.owner?.trim();
    this.#owner = owner === undefined || owner.length === 0 ? undefined : owner;
    const notifier = config.notifier;
    this.#notifier =
      notifier !== undefined && "notify" in notifier
        ? notifier
        : createOwnerNotifier(notifier);
    this.#stallAfterMs = positive(
      config.stallAfterMs ?? 15 * 60_000,
      "stallAfterMs",
    );
    this.#stallWindowMs = positive(
      config.stallWindowMs ?? 60 * 60_000,
      "stallWindowMs",
    );
    this.#now = config.now ?? Date.now;
    this.#onError = config.onError;
  }

  /**
   * Tracks one event and sends the notice it calls for.
   *
   * @param event - An event of a watched execution.
   * @returns What was done with the notice, or `undefined` when the event
   * calls for none.
   */
  async observe(
    event: WorkflowEvent,
  ): Promise<OwnerNotificationResult | undefined> {
    const at = Number.isFinite(event.timestamp) ? event.timestamp : this.#now();
    const owner = this.#owner ?? "";
    const common = {
      owner,
      executionId: event.executionId,
      workflowId: event.workflowId,
      workflowVersion: event.workflowVersion,
      at,
    };
    const ending =
      event.type === "workflow_completed" ||
      event.type === "error" ||
      event.type === "workflow_waiting";
    if (ending && this.#isNested(event)) {
      // A nested workflow runs under its parent's execution id: its end is
      // activity of the parent, which has not ended.
      this.#touch(event, at);
      return undefined;
    }
    switch (event.type) {
      case "workflow_completed": {
        this.#forget(event.executionId);
        const status = event.summary.status;
        if (status === "waiting") return undefined;
        return this.#send({ ...common, kind: "settled", status });
      }
      case "error": {
        // A failed or aborted run ends with this event, not with a
        // workflow_completed. The error message can hold secrets: only its
        // code decides the status.
        this.#forget(event.executionId);
        const status = event.error?.code === ABORTED ? "cancelled" : "failed";
        return this.#send({ ...common, kind: "settled", status });
      }
      case "workflow_waiting":
        // Paused for a person, not stalled: the step_waiting already asked.
        // The stall window is kept, so a quick resume gets no second notice
        // inside it.
        this.#active.delete(event.executionId);
        return undefined;
      case "step_waiting": {
        this.#touch(event, at);
        // One question, however many nesting levels forward it: the parent's
        // delegating step reports the nested step's call ids under the same
        // execution id. Only the step that asked first may ask again, on a
        // new attempt.
        const key = [
          event.executionId,
          ...[...event.functionCallIds].sort(),
        ].join("\u0000");
        const origin = [event.workflowId, event.stepId].join("\u0000");
        const asked = this.#needsSent.get(key);
        if (
          asked !== undefined &&
          (asked.origin !== origin || asked.attempts.has(event.attempt))
        ) {
          return {
            status: "skipped",
            reason: "duplicate",
            kind: "need",
            executionId: event.executionId,
          };
        }
        // Reserved before the send, so the forwarded copy observed while it
        // is in flight is a duplicate; a failed send frees it again.
        const record = asked ?? { origin, attempts: new Set<number>() };
        record.attempts.add(event.attempt);
        remember(this.#needsSent, key, record);
        const result = await this.#send({
          ...common,
          kind: "need",
          stepId: event.stepId,
          agentName: event.agentName,
          attempt: event.attempt,
          waitingFor: event.kind,
          functionCallIds: [...event.functionCallIds],
        });
        if (result.status !== "sent") {
          record.attempts.delete(event.attempt);
          if (record.attempts.size === 0) this.#needsSent.delete(key);
        }
        return result;
      }
      default:
        this.#touch(event, at);
        return undefined;
    }
  }

  /**
   * Sends a `stalled` notice for each quiet execution.
   *
   * @param now - Epoch milliseconds; defaults to the configured clock.
   * @returns One result per execution that was stalled and outside its
   * stall window.
   */
  async checkStalled(now = this.#now()): Promise<OwnerNotificationResult[]> {
    const results: OwnerNotificationResult[] = [];
    for (const [executionId, execution] of [...this.#active]) {
      // Settled, paused or active again since the snapshot (while an
      // earlier notice of this check was being sent): not stalled.
      if (this.#active.get(executionId) !== execution) continue;
      const idleMs = now - execution.lastEventAt;
      if (!(idleMs >= this.#stallAfterMs)) continue;
      const last = this.#lastStallNotice.get(executionId);
      if (last !== undefined && now - last < this.#stallWindowMs) continue;
      // Reserved before the send, so a check that overlaps it skips this
      // execution.
      const reservation = this.#reserveStallWindow(executionId, now);
      const result = await this.#send({
        kind: "stalled",
        owner: this.#owner ?? "",
        executionId,
        workflowId: execution.workflowId,
        workflowVersion: execution.workflowVersion,
        at: now,
        idleMs,
      });
      // A failed notice is tried again on the next check, unless the
      // execution was forgotten or reserved again meanwhile.
      if (
        result.status === "failed" &&
        this.#lastStallNotice.get(executionId) === reservation.at
      ) {
        if (reservation.previous === undefined) {
          this.#lastStallNotice.delete(executionId);
        } else {
          this.#lastStallNotice.set(executionId, reservation.previous);
        }
      }
      results.push(result);
    }
    return results;
  }

  #reserveStallWindow(
    executionId: string,
    at: number,
  ): { at: number; previous: number | undefined } {
    const previous = this.#lastStallNotice.get(executionId);
    // Newest last, so the bound drops the oldest windows first.
    this.#lastStallNotice.delete(executionId);
    this.#lastStallNotice.set(executionId, at);
    while (this.#lastStallNotice.size > MAX_TRACKED) {
      const oldest = this.#lastStallNotice.keys().next().value as string;
      this.#lastStallNotice.delete(oldest);
    }
    return { at, previous };
  }

  async #send(notice: OwnerNotice): Promise<OwnerNotificationResult> {
    const result = { kind: notice.kind, executionId: notice.executionId };
    if (this.#notifier.enabled === false) {
      return { status: "skipped", reason: "disabled", ...result };
    }
    if (this.#owner === undefined) {
      return { status: "skipped", reason: "no-owner", ...result };
    }
    try {
      await this.#notifier.notify(notice);
      return { status: "sent", ...result };
    } catch (error) {
      try {
        this.#onError?.(error, notice);
      } catch {
        // An observer that throws must not turn a notice into a failed run.
      }
      return {
        status: "failed",
        reason: error instanceof Error ? error.message : String(error),
        ...result,
      };
    }
  }

  /** An event of a workflow other than the execution's root (the first one seen). */
  #isNested(event: WorkflowEvent): boolean {
    const root = this.#roots.get(event.executionId);
    return root !== undefined && root.workflowId !== event.workflowId;
  }

  #touch(event: WorkflowEvent, at: number): void {
    const active = this.#active.get(event.executionId);
    let root = this.#roots.get(event.executionId);
    if (root === undefined) {
      root = {
        workflowId: event.workflowId,
        workflowVersion: event.workflowVersion,
      };
      remember(this.#roots, event.executionId, root);
    }
    this.#active.delete(event.executionId);
    this.#active.set(event.executionId, {
      ...root,
      lastEventAt: Math.max(at, active?.lastEventAt ?? at),
    });
    while (this.#active.size > MAX_TRACKED) {
      const oldest = this.#active.keys().next().value as string;
      this.#active.delete(oldest);
      this.#lastStallNotice.delete(oldest);
    }
  }

  #forget(executionId: string): void {
    this.#active.delete(executionId);
    this.#roots.delete(executionId);
    this.#lastStallNotice.delete(executionId);
  }
}

/** The configured headers, with the JSON content type whatever their case. */
function requestHeaders(headers: Readonly<Record<string, string>>): Headers {
  const result = new Headers(headers);
  result.set("content-type", "application/json");
  return result;
}

async function discard(
  stream: ReadableStream<Uint8Array> | null,
): Promise<void> {
  if (!stream) return;
  try {
    const reader = stream.getReader();
    while (!(await reader.read()).done) {
      // Dropped.
    }
  } catch {
    // The stream ended with the process.
  }
}

function positive(value: number, name: string): number {
  if (!Number.isFinite(value) || value <= 0) {
    throw new OwnerNotifierError(`${name} must be a finite number above 0.`);
  }
  return value;
}

function remember<T>(map: Map<string, T>, key: string, value: T): void {
  map.set(key, value);
  if (map.size > MAX_TRACKED) {
    map.delete(map.keys().next().value as string);
  }
}
