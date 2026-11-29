import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveClaudeMaxBudget } from "../../../src/agents/driver/claude-run-caps.js";
import * as agents from "../../../src/agents/index.js";
import {
  FileSystemRunSpendStore,
  InMemoryRunSpendStore,
  RunSpendError,
  RunSpendLedger,
  type RunSpendState,
  type RunSpendStore,
  runSpendEntryOf,
} from "../../../src/agents/spend/run-spend-ledger.js";

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "acme-spend-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

async function codeOf(action: () => unknown): Promise<string | undefined> {
  try {
    await action();
  } catch (error) {
    return error instanceof RunSpendError ? error.code : `other:${error}`;
  }
  return undefined;
}

describe("RunSpendLedger accounting", () => {
  test("run-scoped costs add up", async () => {
    const ledger = await RunSpendLedger.open({
      runId: "acme-run-1",
      store: new InMemoryRunSpendStore(),
      limitUsd: 5,
    });
    await ledger.record({ costUsd: 1.25, scope: "run", sessionId: "s1" });
    await ledger.record({ costUsd: 0.75, scope: "run" });
    expect(ledger.spentUsd).toBeCloseTo(2);
    expect(ledger.remainingUsd()).toBeCloseTo(3);
  });

  test("a resumed session's cumulative total adds only its delta", async () => {
    const ledger = await RunSpendLedger.open({
      runId: "acme-run-2",
      store: new InMemoryRunSpendStore(),
      limitUsd: 10,
    });
    // Each round resumed the session in a new process, so the driver had no
    // baseline and reported the session's total so far.
    await ledger.record({ costUsd: 3, scope: "session", sessionId: "s1" });
    expect(ledger.spentUsd).toBeCloseTo(3);
    await ledger.record({ costUsd: 4.5, scope: "session", sessionId: "s1" });
    expect(ledger.spentUsd).toBeCloseTo(4.5);
    await ledger.record({ costUsd: 5, scope: "session", sessionId: "s1" });
    expect(ledger.spentUsd).toBeCloseTo(5);
  });

  test("run-scoped rounds are no session baseline, so they never under-count", async () => {
    const ledger = await RunSpendLedger.open({
      runId: "acme-run-2b",
      store: new InMemoryRunSpendStore(),
      limitUsd: 10,
    });
    // A run-scoped cost of 1.5: the agent's own 1 plus a sub-agent's 0.5.
    await ledger.record({ costUsd: 1.5, scope: "run", sessionId: "s1" });
    // After a restart the agent's own session total is 3 (1 + 2 new). Taking
    // 1.5 as its baseline would add 1.5 for 2 spent; the whole total counts.
    await ledger.record({ costUsd: 3, scope: "session", sessionId: "s1" });
    expect(ledger.spentUsd).toBeCloseTo(4.5);
    expect(ledger.spentUsd).toBeGreaterThanOrEqual(1.5 + 2);
  });

  test("a session total with no known baseline counts in full (fail closed)", async () => {
    const ledger = await RunSpendLedger.open({
      runId: "acme-run-3",
      store: new InMemoryRunSpendStore(),
      limitUsd: 10,
    });
    await ledger.record({ costUsd: 2, scope: "session", sessionId: "other" });
    await ledger.record({ costUsd: 1, scope: "session" });
    expect(ledger.spentUsd).toBeCloseTo(3);
  });

  test("a session total that went down counts in full", async () => {
    const ledger = await RunSpendLedger.open({
      runId: "acme-run-4",
      store: new InMemoryRunSpendStore(),
      limitUsd: 10,
    });
    await ledger.record({ costUsd: 3, scope: "session", sessionId: "s1" });
    await ledger.record({ costUsd: 1, scope: "session", sessionId: "s1" });
    expect(ledger.spentUsd).toBeCloseTo(4);
  });

  test("runSpendEntryOf reads an AgentRunOutcome", () => {
    expect(
      runSpendEntryOf({
        usage: { costUsd: 0.5, scope: "session", tokens: emptyTokens() },
        sessionId: "s9",
      }),
    ).toEqual({ costUsd: 0.5, scope: "session", sessionId: "s9" });
    expect(runSpendEntryOf({ usage: { tokens: emptyTokens() } })).toEqual({});
  });
});

describe("RunSpendLedger fails closed", () => {
  for (const limitUsd of [
    0,
    -1,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    undefined,
  ]) {
    test(`limit ${String(limitUsd)} is refused`, async () => {
      expect(
        await codeOf(() =>
          RunSpendLedger.open({
            runId: "acme-run",
            store: new InMemoryRunSpendStore(),
            limitUsd: limitUsd as number,
          }),
        ),
      ).toBe("SPEND_BUDGET_INVALID");
    });
  }

  for (const costUsd of [undefined, Number.NaN, -1, Number.POSITIVE_INFINITY]) {
    test(`a cost of ${String(costUsd)} makes the spend unknown`, async () => {
      const ledger = await RunSpendLedger.open({
        runId: "acme-run",
        store: new InMemoryRunSpendStore(),
        limitUsd: 5,
      });
      await ledger.record({ costUsd, scope: "run" });
      expect(await codeOf(() => ledger.remainingUsd())).toBe(
        "SPEND_COST_UNKNOWN",
      );
      expect(ledger.state.unknownCostRuns).toBe(1);
    });
  }

  test("spending the whole budget exhausts it", async () => {
    const ledger = await RunSpendLedger.open({
      runId: "acme-run",
      store: new InMemoryRunSpendStore(),
      limitUsd: 2,
    });
    await ledger.record({ costUsd: 2, scope: "run" });
    expect(await codeOf(() => ledger.remainingUsd())).toBe(
      "SPEND_BUDGET_EXHAUSTED",
    );
  });

  test("cumulative resume costs exhaust the budget", async () => {
    const ledger = await RunSpendLedger.open({
      runId: "acme-run",
      store: new InMemoryRunSpendStore(),
      limitUsd: 3,
    });
    await ledger.record({ costUsd: 1, scope: "session", sessionId: "s1" });
    await ledger.record({ costUsd: 2.5, scope: "session", sessionId: "s1" });
    expect(ledger.remainingUsd()).toBeCloseTo(0.5);
    await ledger.record({ costUsd: 3.1, scope: "session", sessionId: "s1" });
    expect(await codeOf(() => ledger.remainingUsd())).toBe(
      "SPEND_BUDGET_EXHAUSTED",
    );
  });

  test("a store that fails to load refuses to open", async () => {
    const store: RunSpendStore = {
      load: async () => {
        throw new Error("disk gone");
      },
      save: async () => {},
    };
    expect(
      await codeOf(() =>
        RunSpendLedger.open({ runId: "acme-run", store, limitUsd: 5 }),
      ),
    ).toBe("SPEND_STORE_UNAVAILABLE");
  });

  test("a store that returns a malformed state refuses to open", async () => {
    for (const bad of [
      {
        version: 1,
        runId: "acme-run",
        spentUsd: Number.NaN,
        unknownCostRuns: 0,
        sessions: [],
      },
      { version: 1, runId: "acme-run", unknownCostRuns: 0, sessions: [] },
      {
        version: 1,
        runId: "other-run",
        spentUsd: 0,
        unknownCostRuns: 0,
        sessions: [],
      },
      {
        version: 2,
        runId: "acme-run",
        spentUsd: 0,
        unknownCostRuns: 0,
        sessions: [],
      },
    ]) {
      const store: RunSpendStore = {
        load: async () => bad as unknown as RunSpendState,
        save: async () => {},
      };
      expect(
        await codeOf(() =>
          RunSpendLedger.open({ runId: "acme-run", store, limitUsd: 5 }),
        ),
      ).toBe("SPEND_STATE_INVALID");
    }
  });

  test("a failed save rejects record and poisons the budget", async () => {
    const store: RunSpendStore = {
      load: async () => undefined,
      save: async () => {
        throw new Error("read-only");
      },
    };
    const ledger = await RunSpendLedger.open({
      runId: "acme-run",
      store,
      limitUsd: 5,
    });
    expect(await codeOf(() => ledger.record({ costUsd: 1 }))).toBe(
      "SPEND_STORE_UNAVAILABLE",
    );
    expect(await codeOf(() => ledger.remainingUsd())).toBe(
      "SPEND_STORE_UNAVAILABLE",
    );
  });

  test("maxBudgetUsd feeds the Claude driver and fails its run closed", async () => {
    const ledger = await RunSpendLedger.open({
      runId: "acme-run",
      store: new InMemoryRunSpendStore(),
      limitUsd: 2,
    });
    const budget = ledger.maxBudgetUsd();
    expect(resolveClaudeMaxBudget(budget)).toBeCloseTo(2);
    await ledger.record({ costUsd: 1.5, scope: "run" });
    expect(resolveClaudeMaxBudget(budget)).toBeCloseTo(0.5);
    await ledger.record({ costUsd: 0.5, scope: "run" });
    expect(() => resolveClaudeMaxBudget(budget)).toThrow(
      /SPEND_BUDGET_EXHAUSTED/,
    );
  });

  test("concurrent records are all kept", async () => {
    let saved: RunSpendState | undefined;
    const store: RunSpendStore = {
      load: async () => undefined,
      save: async (_runId, state) => {
        await new Promise((resolve) => setTimeout(resolve, 1));
        saved = state;
      },
    };
    const ledger = await RunSpendLedger.open({
      runId: "acme-run",
      store,
      limitUsd: 50,
    });
    await Promise.all(
      Array.from({ length: 10 }, () => ledger.record({ costUsd: 1 })),
    );
    expect(ledger.spentUsd).toBe(10);
    expect(saved?.spentUsd).toBe(10);
  });
});

describe("FileSystemRunSpendStore", () => {
  test("spend survives a host restart", async () => {
    const directory = tempDir();
    const first = await RunSpendLedger.open({
      runId: "acme:run/1",
      store: new FileSystemRunSpendStore({ directory }),
      limitUsd: 4,
    });
    await first.record({ costUsd: 0.5, scope: "run", sessionId: "other" });
    await first.record({ costUsd: 2, scope: "session", sessionId: "s1" });

    // A new process: new store and ledger over the same directory.
    const second = await RunSpendLedger.open({
      runId: "acme:run/1",
      store: new FileSystemRunSpendStore({ directory }),
      limitUsd: 4,
    });
    expect(second.spentUsd).toBeCloseTo(2.5);
    // The session baseline survived too: only the delta is added.
    await second.record({ costUsd: 2.5, scope: "session", sessionId: "s1" });
    expect(second.spentUsd).toBeCloseTo(3);
    expect(second.remainingUsd()).toBeCloseTo(1);
    // No temporary files are left behind.
    expect(readdirSync(directory).every((name) => name.endsWith(".json"))).toBe(
      true,
    );
  });

  test("a missing file is a fresh run", async () => {
    const store = new FileSystemRunSpendStore({ directory: tempDir() });
    expect(await store.load("acme-run")).toBeUndefined();
  });

  test("a corrupt file fails closed", async () => {
    const directory = tempDir();
    const store = new FileSystemRunSpendStore({ directory });
    const ledger = await RunSpendLedger.open({
      runId: "acme-run",
      store,
      limitUsd: 4,
    });
    await ledger.record({ costUsd: 1 });
    const [file] = readdirSync(directory);
    writeFileSync(join(directory, file as string), "{ not json");
    expect(
      await codeOf(() =>
        RunSpendLedger.open({ runId: "acme-run", store, limitUsd: 4 }),
      ),
    ).toBe("SPEND_STATE_INVALID");
  });

  test("a session id of __proto__ is an ordinary key", async () => {
    const directory = tempDir();
    const ledger = await RunSpendLedger.open({
      runId: "acme-run",
      store: new FileSystemRunSpendStore({ directory }),
      limitUsd: 4,
    });
    await ledger.record({
      costUsd: 1,
      scope: "session",
      sessionId: "__proto__",
    });
    const again = await RunSpendLedger.open({
      runId: "acme-run",
      store: new FileSystemRunSpendStore({ directory }),
      limitUsd: 4,
    });
    await again.record({
      costUsd: 1.5,
      scope: "session",
      sessionId: "__proto__",
    });
    expect(again.spentUsd).toBeCloseTo(1.5);
  });
});

test("./agents exports the spend ledger", () => {
  expect(agents.RunSpendLedger).toBe(RunSpendLedger);
  expect(agents.InMemoryRunSpendStore).toBe(InMemoryRunSpendStore);
  expect(agents.FileSystemRunSpendStore).toBe(FileSystemRunSpendStore);
  expect(agents.RunSpendError).toBe(RunSpendError);
  expect(agents.runSpendEntryOf).toBe(runSpendEntryOf);
});

function emptyTokens(): agents.AgentRunUsage["tokens"] {
  return { input: 0, output: 0, cacheRead: 0, total: 0 };
}

describe("RunSpendLedger delegated spend", () => {
  async function fresh(limitUsd = 10): Promise<RunSpendLedger> {
    return RunSpendLedger.open({
      runId: "acme-run-delegated",
      store: new InMemoryRunSpendStore(),
      limitUsd,
    });
  }

  test("a session-scoped parent adds its paid child's run cost", async () => {
    const ledger = await fresh();
    await ledger.record(
      runSpendEntryOf({
        usage: {
          costUsd: 0.2,
          scope: "session",
          tokens: emptyTokens(),
          delegated: [
            {
              agentName: "acme_writer",
              costUsd: 0.1,
              scope: "run",
              sessionId: "sdk-acme-child",
            },
          ],
        },
        sessionId: "sdk-acme-lead",
      }),
    );
    expect(ledger.spentUsd).toBeCloseTo(0.3, 10);
  });

  test("a run-scoped parent adds a session-scoped child by its delta", async () => {
    const ledger = await fresh();
    const round = (childTotal: number) =>
      runSpendEntryOf({
        // The gateway already summed the run-scoped child below.
        usage: {
          costUsd: 0.25,
          scope: "run",
          tokens: emptyTokens(),
          delegated: [
            { agentName: "acme_reader", costUsd: 0.05, scope: "run" },
            {
              agentName: "acme_writer",
              costUsd: childTotal,
              scope: "session",
              sessionId: "sdk-acme-child",
            },
          ],
        },
      });
    await ledger.record(round(0.4));
    expect(ledger.spentUsd).toBeCloseTo(0.65, 10);
    await ledger.record(round(0.6));
    expect(ledger.spentUsd).toBeCloseTo(0.65 + 0.25 + 0.2, 10);
  });

  test("a cost-less child closes the budget", async () => {
    const ledger = await fresh();
    await ledger.record(
      runSpendEntryOf({
        usage: {
          costUsd: 0.2,
          scope: "run",
          tokens: emptyTokens(),
          delegated: [{ agentName: "acme_writer", sessionId: "c1" }],
          costUnknown: true,
        },
      }),
    );
    expect(await codeOf(() => ledger.remainingUsd())).toBe(
      "SPEND_COST_UNKNOWN",
    );
  });

  test("a delegated entry without a cost is unknown even without the flag", async () => {
    const ledger = await fresh();
    await ledger.record({
      costUsd: 0.2,
      scope: "run",
      delegated: [{ scope: "session", sessionId: "c1" }],
    });
    expect(await codeOf(() => ledger.remainingUsd())).toBe(
      "SPEND_COST_UNKNOWN",
    );
  });
});

describe("RunSpendLedger refused runs", () => {
  const refused = {
    usage: { tokens: emptyTokens(), costUnknown: true as const },
    errorKind: "agent-error" as const,
    cause: {
      message: "ClaudeAgentSdkDriver: budget. The run did not start.",
      code: agents.CLAUDE_MAX_BUDGET_INVALID,
    },
  };

  test("a run refused by its budget counts as zero spend", () => {
    expect(runSpendEntryOf(refused)).toEqual({ costUsd: 0, scope: "run" });
  });

  test("a refused run with usage is not zero", () => {
    expect(
      runSpendEntryOf({
        ...refused,
        usage: { ...refused.usage, tokens: { ...emptyTokens(), total: 3 } },
      }).costUsd,
    ).toBeUndefined();
  });

  test("raising the limit reopens a budget after a refused run", async () => {
    const store = new InMemoryRunSpendStore();
    const ledger = await RunSpendLedger.open({
      runId: "acme-run-refused",
      store,
      limitUsd: 1,
    });
    await ledger.record({ costUsd: 1, scope: "run" });
    const agent = new agents.ClaudeAgent({
      name: "acme_coder",
      driverOptions: {
        maxBudgetUsd: ledger.maxBudgetUsd(),
        sdk: {
          query: () => {
            throw new Error("query must not be called");
          },
        },
      },
    });
    const outcome = await agents.runExternalAgentOnce(agent, {
      prompt: "go",
    });
    expect(outcome.cause?.code).toBe(agents.CLAUDE_MAX_BUDGET_INVALID);
    await ledger.record(runSpendEntryOf(outcome));

    const raised = await RunSpendLedger.open({
      runId: "acme-run-refused",
      store,
      limitUsd: 3,
    });
    expect(raised.remainingUsd()).toBeCloseTo(2);
  });
});
