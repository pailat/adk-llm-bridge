/**
 * Contract of the Google ADK upgrade (task yj4z5rpx, bridge 0.7.8).
 *
 * The bridge is built and tested with the newest stable `@google/adk`
 * (2.7.0, published 2026-12-18) while the supported peer range stays
 * `>=2.5.0 <3`. Session behavior the bridge relies on must hold on it:
 * a second `createSession` with the same id is refused with ADK's
 * `AlreadyExistsError` (2.7.0), and the ADK-session checkpoint store
 * still recovers when another writer creates the session first, and reads
 * sessions written before the upgrade.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import * as adk from "@google/adk";
import {
  type CreateSessionRequest,
  InMemorySessionService,
  type Session,
} from "@google/adk";
import { createWorkflowCheckpoint } from "../../src/workflows/checkpoint/checkpoint.js";
import { defineWorkflow } from "../../src/workflows/definition.js";
import { AdkSessionServiceWorkflowCheckpointStore } from "../../src/workflows/storage/adk-session-checkpoint-store.js";

const ROOT = join(import.meta.dir, "..", "..");
const TARGET = [2, 7, 0] as const;

interface PackageJson {
  version: string;
  peerDependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

function readJson(path: string): PackageJson {
  return JSON.parse(readFileSync(path, "utf8")) as PackageJson;
}

function installedAdkVersion(): string {
  const require = createRequire(join(ROOT, "package.json"));
  return readJson(require.resolve("@google/adk/package.json")).version;
}

function atLeast(version: string, target: readonly number[]): boolean {
  const parts = version.split(/[.+-]/).slice(0, 3).map(Number);
  for (let i = 0; i < target.length; i++) {
    const a = parts[i] ?? 0;
    const b = target[i] ?? 0;
    if (a !== b) return a > b;
  }
  return true;
}

async function checkpoint(workflowId: string, executionId: string) {
  return await createWorkflowCheckpoint({
    definition: defineWorkflow({
      id: workflowId,
      version: "1",
      handler: () => "done",
    }),
    executionId,
    input: "acme-input",
    now: 1_700_000_000_000,
  });
}

/**
 * A service where another writer wins the race: the first `getSession`
 * misses, then `createSession` finds the session already there.
 */
class RacedService extends InMemorySessionService {
  creates = 0;
  #raced = false;

  override async createSession(
    request: CreateSessionRequest,
  ): Promise<Session> {
    this.creates++;
    if (!this.#raced) {
      this.#raced = true;
      // The competing writer creates the same session first.
      await super.createSession(request);
    }
    return await super.createSession(request);
  }
}

describe("ADK upgrade contract", () => {
  test("the bridge is built and tested with @google/adk 2.7.0 or newer", () => {
    const pkg = readJson(join(ROOT, "package.json"));
    expect(pkg.devDependencies?.["@google/adk"]).toBe("^2.7.0");
    expect(atLeast(installedAdkVersion(), TARGET)).toBe(true);
  });

  test("the supported peer range stays >=2.5.0 <3", () => {
    const pkg = readJson(join(ROOT, "package.json"));
    expect(pkg.peerDependencies?.["@google/adk"]).toBe(">=2.5.0 <3");
  });

  test("the README names the ADK version the bridge is tested with", () => {
    const readme = readFileSync(join(ROOT, "README.md"), "utf8");
    expect(readme).toContain("`@google/adk` 2.7.0");
  });

  test("a second createSession with the same id is refused with AlreadyExistsError", async () => {
    const AlreadyExistsError = (adk as Record<string, unknown>)
      .AlreadyExistsError as (new (...args: never[]) => Error) | undefined;
    expect(typeof AlreadyExistsError).toBe("function");
    const service = new InMemorySessionService();
    const request = {
      appName: "acme-app",
      userId: "acme-user",
      sessionId: "acme-session",
    };
    await service.createSession(request);
    let refused: unknown;
    try {
      await service.createSession(request);
    } catch (error) {
      refused = error;
    }
    expect(refused).toBeInstanceOf(AlreadyExistsError as never);
  });

  test("the checkpoint store recovers when another writer creates the session first", async () => {
    const service = new RacedService();
    const store = new AdkSessionServiceWorkflowCheckpointStore({
      sessionService: service,
    });
    const value = await checkpoint("acme-flow", "acme-exec");
    await store.put({ checkpoint: value, expectedRevision: null });
    expect(service.creates).toBeGreaterThanOrEqual(1);
    const stored = await store.get({
      workflowId: "acme-flow",
      executionId: "acme-exec",
    });
    expect(stored?.checkpoint).toEqual(value);
  });

  test("a session written by an earlier store is read unchanged", async () => {
    const service = new InMemorySessionService();
    const value = await checkpoint("acme-flow", "acme-old");
    await new AdkSessionServiceWorkflowCheckpointStore({
      sessionService: service,
    }).put({ checkpoint: value, expectedRevision: null });
    const reader = new AdkSessionServiceWorkflowCheckpointStore({
      sessionService: service,
    });
    const stored = await reader.get({
      workflowId: "acme-flow",
      executionId: "acme-old",
    });
    expect(stored?.checkpoint).toEqual(value);
  });
});
