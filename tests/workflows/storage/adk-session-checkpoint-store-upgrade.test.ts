import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as adk from "@google/adk";
import {
  DatabaseSessionService,
  type GetSessionRequest,
  type Session,
} from "@google/adk";
import { createWorkflowCheckpoint } from "../../../src/workflows/checkpoint/checkpoint.js";
import type { WorkflowCheckpointV1 } from "../../../src/workflows/checkpoint/schema.js";
import { workflowCheckpointRevision } from "../../../src/workflows/checkpoint/store.js";
import { defineWorkflow } from "../../../src/workflows/definition.js";
import {
  AdkSessionServiceWorkflowCheckpointStore,
  DEFAULT_WORKFLOW_CHECKPOINT_APP_NAME,
} from "../../../src/workflows/storage/adk-session-checkpoint-store.js";

// Session-state keys of the store; they are part of the stored data format.
const RECORD_KEY = "adk_llm_bridge_workflow_checkpoint";
const LEASE_KEY = "adk_llm_bridge_workflow_lease";

// AlreadyExistsError is new in ADK 2.7.0; the peer range starts at 2.5.0.
const AlreadyExistsError = (
  adk as unknown as { AlreadyExistsError?: new (message?: string) => Error }
).AlreadyExistsError;

function mikroOrmSqliteResolves(): boolean {
  try {
    Bun.resolveSync("@mikro-orm/sqlite", import.meta.dir);
    return true;
  } catch {
    return false;
  }
}

const dirs: string[] = [];
const services: DatabaseSessionService[] = [];
function fileService(
  url: string,
  ctor: new (url: string) => DatabaseSessionService = DatabaseSessionService,
): DatabaseSessionService {
  const service = new ctor(url);
  services.push(service);
  return service;
}
afterAll(async () => {
  for (const service of services.splice(0)) {
    const orm = (service as unknown as { orm?: { close(): Promise<void> } })
      .orm;
    await orm?.close().catch(() => undefined);
  }
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function tempUrl(name: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "adk-session-upgrade-"));
  dirs.push(dir);
  return `sqlite://${join(dir, name)}`;
}

async function makeCheckpoint(
  executionId: string,
  input = "input",
): Promise<WorkflowCheckpointV1> {
  return await createWorkflowCheckpoint({
    definition: defineWorkflow({
      id: "acme-flow",
      version: "1",
      handler: () => "done",
    }),
    executionId,
    input,
    now: 1_700_000_000_000,
  });
}

/** Its first `getSession` sees no session, as a reader that lost the race does. */
class LateReaderService extends DatabaseSessionService {
  blindReads = 1;
  createSessionErrors: unknown[] = [];

  override async getSession(
    request: GetSessionRequest,
  ): Promise<Session | undefined> {
    if (this.blindReads > 0) {
      this.blindReads -= 1;
      return undefined;
    }
    return await super.getSession(request);
  }

  override async createSession(
    request: Parameters<DatabaseSessionService["createSession"]>[0],
  ): Promise<Session> {
    try {
      return await super.createSession(request);
    } catch (error) {
      this.createSessionErrors.push(error);
      throw error;
    }
  }
}

if (mikroOrmSqliteResolves()) {
  // The first DatabaseSessionService of a process loads the optional driver.
  beforeAll(async () => {
    const warm = new DatabaseSessionService("sqlite://:memory:");
    await warm.getSession({ appName: "warm-up", userId: "u", sessionId: "s" });
    await (warm as unknown as { orm?: { close(): Promise<void> } }).orm
      ?.close()
      .catch(() => undefined);
  }, 120_000);

  describe("AdkSessionServiceWorkflowCheckpointStore on the ADK 2.7.0 session services", () => {
    test.skipIf(AlreadyExistsError === undefined)(
      "a writer that loses the createSession race meets AlreadyExistsError and still saves and reads the checkpoint",
      async () => {
        const url = await tempUrl("race.sqlite");
        const winner = new AdkSessionServiceWorkflowCheckpointStore({
          sessionService: fileService(url),
        });
        const first = await makeCheckpoint("exec-1", "winner");
        await winner.put({ checkpoint: first, expectedRevision: null });

        const lateService = fileService(url, LateReaderService) as
          | LateReaderService
          | DatabaseSessionService;
        const loser = new AdkSessionServiceWorkflowCheckpointStore({
          sessionService: lateService,
        });
        const second = await makeCheckpoint("exec-1", "loser");
        const firstRevision = await workflowCheckpointRevision(first);
        // The loser read no session, so it calls createSession, which throws.
        await loser.put({
          checkpoint: second,
          expectedRevision: firstRevision,
        });

        const errors = (lateService as LateReaderService).createSessionErrors;
        expect(errors).toHaveLength(1);
        expect(AlreadyExistsError).toBeDefined();
        expect(errors[0]).toBeInstanceOf(
          AlreadyExistsError as new (
            message?: string,
          ) => Error,
        );
        const stored = await loser.get({
          workflowId: "acme-flow",
          executionId: "exec-1",
        });
        expect(stored?.checkpoint).toEqual(second);
      },
    );

    test("a checkpoint written by one store is read unchanged by a new store over the same file", async () => {
      const url = await tempUrl("existing.sqlite");
      const checkpoint = await makeCheckpoint("exec-2");
      const writer = new AdkSessionServiceWorkflowCheckpointStore({
        sessionService: fileService(url),
      });
      const put = await writer.put({ checkpoint, expectedRevision: null });
      const reader = new AdkSessionServiceWorkflowCheckpointStore({
        sessionService: fileService(url),
      });
      const stored = await reader.get({
        workflowId: "acme-flow",
        executionId: "exec-2",
      });
      expect(stored?.checkpoint).toEqual(checkpoint);
      expect(stored?.revision).toBe(put.revision);
      expect(stored?.revision).toBe(
        await workflowCheckpointRevision(checkpoint),
      );
    });

    test("the checkpoint and lease state keys survive appendEvent", async () => {
      const url = await tempUrl("keys.sqlite");
      const service = fileService(url);
      const writer = new AdkSessionServiceWorkflowCheckpointStore({
        sessionService: service,
      });
      const lease = await writer.acquireLease({
        workflowId: "acme-flow",
        executionId: "exec-3",
        ownerId: "acme-owner",
        ttlMs: 60_000,
      });
      await writer.put({
        checkpoint: await makeCheckpoint("exec-3"),
        expectedRevision: null,
        fencingToken: lease.fencingToken,
      });
      // Read through a fresh service so nothing comes from a live session.
      const fresh = fileService(url);
      const list = await fresh.listSessions({
        appName: DEFAULT_WORKFLOW_CHECKPOINT_APP_NAME,
      });
      expect(list.sessions).toHaveLength(1);
      const row = list.sessions[0] as Session;
      const session = await fresh.getSession({
        appName: DEFAULT_WORKFLOW_CHECKPOINT_APP_NAME,
        userId: row.userId,
        sessionId: row.id,
      });
      expect(session?.state[RECORD_KEY]).toMatchObject({
        workflowId: "acme-flow",
        executionId: "exec-3",
      });
      expect(session?.state[LEASE_KEY]).toMatchObject({
        ownerId: "acme-owner",
        fencingToken: lease.fencingToken,
      });
    });
  });
} else {
  test.skip("AdkSessionServiceWorkflowCheckpointStore on the ADK 2.7.0 session services (skipped: @mikro-orm/sqlite does not resolve)", () => {});
}
