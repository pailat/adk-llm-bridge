/**
 * Hermetic OpenCode 2 fixtures: a fake client that satisfies the driver's
 * port, records every call and replays a scripted event stream. No socket,
 * process or package is touched.
 */
import type { ExternalAgentEvent } from "../../../src/agents/events.js";

/** One OpenCode 2 event as `event.subscribe()` yields it. */
export interface FixtureEvent {
  id: string;
  type: string;
  data?: Record<string, unknown>;
}

/** A call the fake client received, with its input. */
export interface FixtureCall {
  method: string;
  input?: unknown;
}

/** Options of {@link createFakeOpenCodeClient}. */
export interface FakeClientOptions {
  /** The id `session.create` returns. */
  sessionId?: string;
  /** Events replayed once `session.prompt` is called. */
  events?: FixtureEvent[];
  /** Ids `session.get` knows; any other id rejects. */
  existingSessions?: string[];
  /** Make a method reject with this error. */
  reject?: Partial<Record<string, Error>>;
  /** Leave the stream open after the scripted events (for abort and idle tests). */
  hold?: boolean;
  /** Leave out `permission`. */
  noPermissionApi?: boolean;
}

/** The fake client, the calls it saw and a way to push more events. */
export interface FakeClient {
  client: {
    session: {
      create: (input: unknown, ro?: unknown) => Promise<{ id: string }>;
      get: (input: { sessionID: string }, ro?: unknown) => Promise<{ id: string }>;
      prompt: (input: unknown, ro?: unknown) => Promise<unknown>;
      interrupt: (input: unknown, ro?: unknown) => Promise<unknown>;
      remove: (input: unknown, ro?: unknown) => Promise<void>;
    };
    event: {
      subscribe: (options?: { signal?: AbortSignal }) => AsyncIterable<FixtureEvent>;
    };
    permission?: {
      reply: (input: unknown, ro?: unknown) => Promise<void>;
    };
  };
  calls: FixtureCall[];
  push: (event: FixtureEvent) => void;
  /** Whether the subscription signal the driver passed was aborted. */
  subscriptionAborted: () => boolean;
  /** Count of calls to one method. */
  count: (method: string) => number;
}

/**
 * Builds a fake OpenCode client.
 *
 * @param options - The script.
 * @returns The fake and its call log.
 */
export function createFakeOpenCodeClient(
  options: FakeClientOptions = {},
): FakeClient {
  const sessionId = options.sessionId ?? "ses_fixture_1";
  const calls: FixtureCall[] = [];
  const queue: FixtureEvent[] = [];
  let wake: (() => void) | undefined;
  let prompted = false;
  let subscriptionSignal: AbortSignal | undefined;
  let closed = false;

  const notify = () => {
    const w = wake;
    wake = undefined;
    w?.();
  };
  const push = (event: FixtureEvent) => {
    queue.push(event);
    notify();
  };
  const fail = async (method: string) => {
    const error = options.reject?.[method];
    if (error) throw error;
  };

  const client: FakeClient["client"] = {
    session: {
      async create(input) {
        calls.push({ method: "session.create", input });
        await fail("session.create");
        return { id: sessionId };
      },
      async get(input) {
        calls.push({ method: "session.get", input });
        await fail("session.get");
        if (!options.existingSessions?.includes(input.sessionID)) {
          throw new Error(`session ${input.sessionID} not found`);
        }
        return { id: input.sessionID };
      },
      async prompt(input) {
        calls.push({ method: "session.prompt", input });
        await fail("session.prompt");
        prompted = true;
        for (const event of options.events ?? []) queue.push(event);
        if (!options.hold) closed = true;
        notify();
        return { id: "msg_user_1" };
      },
      async interrupt(input) {
        calls.push({ method: "session.interrupt", input });
        await fail("session.interrupt");
        return { interrupted: true };
      },
      async remove(input) {
        calls.push({ method: "session.remove", input });
        await fail("session.remove");
      },
    },
    event: {
      subscribe(subscribeOptions) {
        calls.push({ method: "event.subscribe", input: subscribeOptions });
        subscriptionSignal = subscribeOptions?.signal;
        subscriptionSignal?.addEventListener("abort", notify, { once: true });
        return {
          async *[Symbol.asyncIterator]() {
            while (true) {
              if (subscriptionSignal?.aborted) return;
              const next = queue.shift();
              if (next) {
                yield next;
                continue;
              }
              if (prompted && closed) return;
              await new Promise<void>((resolve) => {
                wake = resolve;
              });
            }
          },
        };
      },
    },
  };
  if (!options.noPermissionApi) {
    client.permission = {
      async reply(input) {
        calls.push({ method: "permission.reply", input });
        await fail("permission.reply");
      },
    };
  }

  return {
    client,
    calls,
    push,
    subscriptionAborted: () => subscriptionSignal?.aborted === true,
    count: (method) => calls.filter((call) => call.method === method).length,
  };
}

let seq = 0;
/** @returns A unique event id. */
export function eventId(): string {
  seq += 1;
  return `evt_${seq}`;
}

/** Event builders in the OpenCode 2.7.0 wire shape (only the fields the driver reads). */
export const ev = {
  textDelta: (sessionID: string, message: string, ordinal: number, delta: string, id = eventId()): FixtureEvent => ({
    id,
    type: "session.text.delta",
    data: { sessionID, assistantMessageID: message, ordinal, delta },
  }),
  textEnded: (sessionID: string, message: string, ordinal: number, text: string): FixtureEvent => ({
    id: eventId(),
    type: "session.text.ended",
    data: { sessionID, assistantMessageID: message, ordinal, text },
  }),
  toolInputStarted: (sessionID: string, callId: string, name: string): FixtureEvent => ({
    id: eventId(),
    type: "session.tool.input.started",
    data: { sessionID, assistantMessageID: "msg_a", id: callId, name },
  }),
  toolCalled: (sessionID: string, callId: string, input: Record<string, unknown>): FixtureEvent => ({
    id: eventId(),
    type: "session.tool.called",
    data: { sessionID, assistantMessageID: "msg_a", id: callId, input, executed: true },
  }),
  toolSuccess: (sessionID: string, callId: string, texts: string[]): FixtureEvent => ({
    id: eventId(),
    type: "session.tool.success",
    data: {
      sessionID,
      assistantMessageID: "msg_a",
      id: callId,
      content: texts.map((text) => ({ type: "text", text })),
      executed: true,
    },
  }),
  toolFailed: (sessionID: string, callId: string, message: string): FixtureEvent => ({
    id: eventId(),
    type: "session.tool.failed",
    data: {
      sessionID,
      assistantMessageID: "msg_a",
      id: callId,
      error: { type: "ToolError", message },
      executed: true,
    },
  }),
  permissionAsked: (sessionID: string, requestId: string, action: string, resources: string[]): FixtureEvent => ({
    id: eventId(),
    type: "permission.asked",
    data: { id: requestId, sessionID, action, resources },
  }),
  usage: (sessionID: string, cost: number, input: number, output: number): FixtureEvent => ({
    id: eventId(),
    type: "session.usage.updated",
    data: {
      sessionID,
      cost,
      tokens: { input, output, reasoning: 0, cache: { read: 3, write: 4 } },
    },
  }),
  modelSelected: (sessionID: string, providerID: string, id: string): FixtureEvent => ({
    id: eventId(),
    type: "session.model.selected",
    data: { sessionID, model: { id, providerID } },
  }),
  succeeded: (sessionID: string): FixtureEvent => ({
    id: eventId(),
    type: "session.execution.succeeded",
    data: { sessionID },
  }),
  idle: (sessionID: string): FixtureEvent => ({
    id: eventId(),
    type: "session.idle",
    data: { sessionID },
  }),
  failed: (sessionID: string, status: number | undefined, message: string, body?: string): FixtureEvent => ({
    id: eventId(),
    type: "session.execution.failed",
    data: {
      sessionID,
      error: {
        type: "ProviderError",
        message,
        ...(status === undefined ? {} : { status }),
        ...(body === undefined ? {} : { response: { body } }),
      },
    },
  }),
  interrupted: (sessionID: string, reason = "user"): FixtureEvent => ({
    id: eventId(),
    type: "session.execution.interrupted",
    data: { sessionID, reason },
  }),
};

/**
 * Collects a driver's stream.
 *
 * @param stream - The `run()` result.
 * @returns Every event, in order.
 */
export async function collect(
  stream: AsyncIterable<ExternalAgentEvent>,
): Promise<ExternalAgentEvent[]> {
  const events: ExternalAgentEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

/** An ADK-shaped context with user text and an optional saved state. */
export function contextWith(
  text: string | undefined,
  state: Record<string, unknown> = {},
): never {
  return {
    userContent: text === undefined ? undefined : { parts: [{ text }] },
    session: { state },
    agent: { name: "oc" },
  } as never;
}
