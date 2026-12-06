/**
 * Host-declared MCP servers on the Codex drivers: the config overrides they
 * produce, how secrets travel (process env only), network and secret
 * refusals, and the scrubbing of events.
 */

import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CodexCliDriver,
  type CodexCliSpawn,
} from "../../../src/agents/driver/codex-cli.js";
import { tomlString } from "../../../src/agents/driver/codex-mcp-servers.js";
import { CodexSdkDriver } from "../../../src/agents/driver/codex-sdk.js";
import { mcpSecretHost } from "../../../src/agents/driver/mcp-secrets.js";
import {
  CODEX_CLI_OPTION_KEYS,
  CODEX_SDK_OPTION_KEYS,
} from "../../../src/agents/driver/option-keys.js";
import {
  EXTERNAL_AGENT_MCP_SECRET_UNENFORCEABLE,
  EXTERNAL_AGENT_MCP_SERVER_INVALID,
  EXTERNAL_AGENT_MCP_SERVER_NETWORK_REQUIRED,
  ExternalAgentPolicyError,
} from "../../../src/agents/driver/policy-errors.js";
import type { ExternalAgentEvent } from "../../../src/agents/events.js";
import type { ExternalAgentRunRequest } from "../../../src/agents/external-agent-driver.js";
import type { ExternalAgentPermissionPolicy } from "../../../src/agents/permissions/schema.js";
import { CODEX_PROVIDER } from "../../../src/agents/provider/codex.js";

const TOKEN = "acme-fixture-token-0001";
const KEY = "acme-fixture-key-0002";
const SEALED: ExternalAgentPermissionPolicy = { mode: "workspace-write" };
const ONLINE: ExternalAgentPermissionPolicy = {
  mode: "workspace-write",
  allowNetwork: true,
};
const FIGMA_URL = "http://127.0.0.1:3845/mcp";

const realPlatform = mcpSecretHost.platform;
afterEach(() => {
  mcpSecretHost.platform = realPlatform;
});

function request(
  permissions: ExternalAgentPermissionPolicy = SEALED,
): ExternalAgentRunRequest {
  return {
    provider: CODEX_PROVIDER,
    context: { input: "hi" } as never,
    instruction: "do it",
    permissions,
  };
}

async function collect(
  run: AsyncIterable<ExternalAgentEvent>,
): Promise<ExternalAgentEvent[]> {
  const events: ExternalAgentEvent[] = [];
  for await (const event of run) events.push(event);
  return events;
}

function policyCode(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(ExternalAgentPolicyError);
    return (error as ExternalAgentPolicyError).code;
  }
  throw new Error("expected a policy error");
}

/** A spawn that answers `mcp list` with one host server and records runs. */
function fakeSpawn(output: string[] = []) {
  const state = {
    runs: [] as Array<{ args: string[]; env: Record<string, string> }>,
    listEnvs: [] as Array<Record<string, string>>,
  };
  const spawn = (
    _command: string,
    args: readonly string[],
    options: { env: Record<string, string> },
  ) => {
    if (args[0] === "mcp" && args[1] === "list") {
      state.listEnvs.push(options.env);
      const off = args.includes("mcp_servers.host-srv.enabled=false");
      return {
        stdout: (async function* () {
          yield JSON.stringify([{ name: "host-srv", enabled: !off }]);
        })(),
        stderr: null,
        exited: Promise.resolve(0),
      };
    }
    state.runs.push({ args: [...args], env: options.env });
    return {
      stdout: (async function* () {
        for (const line of output) yield `${line}\n`;
      })(),
      stderr: null,
      exited: Promise.resolve(0),
    };
  };
  return { spawn: spawn as unknown as CodexCliSpawn, state };
}

function overridesOf(args: readonly string[]): string[] {
  return args.flatMap((arg, i) => (args[i - 1] === "-c" ? [arg] : []));
}

const figma = {
  figma: {
    type: "http",
    url: FIGMA_URL,
    tools: ["get_design_context", "get_screenshot"],
    timeoutMs: 30_000,
  },
} as const;

describe("option keys", () => {
  test("both Codex drivers list the MCP options, sorted", () => {
    for (const keys of [CODEX_CLI_OPTION_KEYS, CODEX_SDK_OPTION_KEYS]) {
      expect(keys).toContain("mcpServers");
      expect(keys).toContain("requiredMcpServers");
      expect([...keys]).toEqual([...keys].sort());
    }
  });
});

describe("construction", () => {
  test("sse is refused with a typed error", () => {
    const sse = { a: { type: "sse", url: FIGMA_URL } } as never;
    expect(policyCode(() => new CodexCliDriver({ mcpServers: sse }))).toBe(
      EXTERNAL_AGENT_MCP_SERVER_INVALID,
    );
    expect(policyCode(() => new CodexSdkDriver({ mcpServers: sse }))).toBe(
      EXTERNAL_AGENT_MCP_SERVER_INVALID,
    );
    try {
      new CodexCliDriver({ mcpServers: sse });
    } catch (error) {
      expect((error as Error).message).toContain("CodexCliDriver");
      expect((error as Error).message).toContain("sse");
    }
  });

  test("the Claude checks run: bare string secrets, bad names, too many", () => {
    const bare = {
      a: { type: "http", url: FIGMA_URL, headers: { Authorization: "x" } },
    } as never;
    expect(() => new CodexCliDriver({ mcpServers: bare })).toThrow();
    expect(
      policyCode(
        () =>
          new CodexSdkDriver({
            mcpServers: { a__b: { type: "http", url: FIGMA_URL } },
          }),
      ),
    ).toBe(EXTERNAL_AGENT_MCP_SERVER_INVALID);
  });

  test("requiredMcpServers must name a declared server", () => {
    expect(
      policyCode(
        () =>
          new CodexCliDriver({
            mcpServers: figma,
            requiredMcpServers: ["other"],
          }),
      ),
    ).toBe(EXTERNAL_AGENT_MCP_SERVER_INVALID);
  });

  test("shell_environment_policy args are pinned only with mcpServers", () => {
    const args = ["-c", "shell_environment_policy.inherit=all"];
    expect(() => new CodexCliDriver({ args })).not.toThrow();
    let message = "";
    expect(
      policyCode(() => {
        try {
          return new CodexCliDriver({ args, mcpServers: figma });
        } catch (error) {
          message = (error as Error).message;
          throw error;
        }
      }),
    ).toBe("EXTERNAL_AGENT_OPTION_UNSUPPORTED");
    expect(message).toContain("shell_environment_policy");
    expect(message).toContain("mcpServers");
  });

  test("the SDK refuses a raw config shell_environment_policy with mcpServers", () => {
    const config = { shell_environment_policy: { inherit: "all" } };
    expect(() => new CodexSdkDriver({ config })).not.toThrow();
    expect(
      policyCode(() => new CodexSdkDriver({ config, mcpServers: figma })),
    ).toBe(EXTERNAL_AGENT_MCP_SERVER_INVALID);
  });

  test("the SDK refuses typed and raw config for the same name", () => {
    expect(
      policyCode(
        () =>
          new CodexSdkDriver({
            mcpServers: figma,
            config: { mcp_servers: { figma: { command: "x" } } },
          }),
      ),
    ).toBe(EXTERNAL_AGENT_MCP_SERVER_INVALID);
    expect(
      () =>
        new CodexSdkDriver({
          mcpServers: figma,
          config: { mcp_servers: { other: { command: "x" } } },
        }),
    ).not.toThrow();
  });
});

describe("CLI argv", () => {
  test("loopback http works without allowNetwork and keeps host disables", async () => {
    const { spawn, state } = fakeSpawn();
    const events = await collect(
      new CodexCliDriver({
        spawn,
        mcpServers: figma,
        requiredMcpServers: ["figma"],
      }).run(request()),
    );
    expect(events.at(-1)).toMatchObject({ type: "completed", exitCode: 0 });
    const overrides = overridesOf(state.runs[0]?.args ?? []);
    expect(overrides).toContain("mcp_servers.host-srv.enabled=false");
    expect(overrides).not.toContain("mcp_servers.figma.enabled=false");
    expect(overrides).toContain(`mcp_servers.figma.url="${FIGMA_URL}"`);
    expect(overrides).toContain(
      'mcp_servers.figma.enabled_tools=["get_design_context","get_screenshot"]',
    );
    expect(overrides).toContain("mcp_servers.figma.tool_timeout_sec=30");
    expect(overrides).toContain("mcp_servers.figma.required=true");
    // `codex exec` cancels every MCP call it would have to ask about.
    expect(overrides).toContain(
      'mcp_servers.figma.default_tools_approval_mode="approve"',
    );
  });

  test("an https server needs allowNetwork", async () => {
    const mcpServers = {
      remote: { type: "http", url: "https://mcp.acme.example/mcp" },
    } as const;
    const refused = fakeSpawn();
    const events = await collect(
      new CodexCliDriver({ spawn: refused.spawn, mcpServers }).run(request()),
    );
    expect(refused.state.runs).toHaveLength(0);
    expect(events.find((e) => e.type === "error")).toMatchObject({
      code: EXTERNAL_AGENT_MCP_SERVER_NETWORK_REQUIRED,
    });
    const allowed = fakeSpawn();
    await collect(
      new CodexCliDriver({ spawn: allowed.spawn, mcpServers }).run(
        request(ONLINE),
      ),
    );
    const overrides = overridesOf(allowed.state.runs[0]?.args ?? []);
    expect(overrides).toContain(
      'mcp_servers.remote.url="https://mcp.acme.example/mcp"',
    );
    expect(overrides.some((o) => o.endsWith(".enabled=false"))).toBe(false);
  });

  test("a host server with a declared name is refused", async () => {
    const { spawn, state } = fakeSpawn();
    const events = await collect(
      new CodexCliDriver({
        spawn,
        mcpServers: { "host-srv": { type: "http", url: FIGMA_URL } },
      }).run(request()),
    );
    expect(state.runs).toHaveLength(0);
    expect(events.find((e) => e.type === "error")).toMatchObject({
      code: EXTERNAL_AGENT_MCP_SERVER_INVALID,
    });
  });

  test("a host server with a declared name is refused with the network allowed", async () => {
    const { spawn, state } = fakeSpawn();
    const events = await collect(
      new CodexCliDriver({
        spawn,
        listMcpServers: async () => ["host-srv"],
        mcpServers: { "host-srv": { type: "http", url: FIGMA_URL } },
      }).run(request(ONLINE)),
    );
    expect(state.runs).toHaveLength(0);
    expect(events.find((e) => e.type === "error")).toMatchObject({
      code: EXTERNAL_AGENT_MCP_SERVER_INVALID,
    });
  });

  test("a listing failure with declared servers is refused, even when allowed to run unenforced", async () => {
    for (const permissions of [ONLINE, SEALED]) {
      const { spawn, state } = fakeSpawn();
      const events = await collect(
        new CodexCliDriver({
          spawn,
          allowUnenforcedNetwork: true,
          listMcpServers: async () => {
            throw new Error("boom");
          },
          mcpServers: figma,
        }).run(request(permissions)),
      );
      expect(state.runs).toHaveLength(0);
      expect(events.find((e) => e.type === "error")).toMatchObject({
        code: EXTERNAL_AGENT_MCP_SERVER_INVALID,
      });
    }
  });

  test("with the network allowed and no clash nothing is disabled", async () => {
    const { spawn, state } = fakeSpawn();
    await collect(
      new CodexCliDriver({
        spawn,
        listMcpServers: async () => ["host-srv"],
        mcpServers: figma,
      }).run(request(ONLINE)),
    );
    const overrides = overridesOf(state.runs[0]?.args ?? []);
    expect(overrides.some((o) => o.endsWith(".enabled=false"))).toBe(false);
    expect(overrides).toContain(`mcp_servers.figma.url="${FIGMA_URL}"`);
  });

  test("a Bearer Authorization secret travels in the process env only", async () => {
    mcpSecretHost.platform = () => "darwin";
    const { spawn, state } = fakeSpawn([
      JSON.stringify({
        type: "item.completed",
        item: { type: "agent_message", text: `echo ${TOKEN}` },
      }),
    ]);
    const events = await collect(
      new CodexCliDriver({
        spawn,
        mcpServers: {
          figma: {
            type: "http",
            url: FIGMA_URL,
            headers: {
              Authorization: { resolve: () => TOKEN, prefix: "Bearer " },
              "X-Acme-Key": { resolve: () => KEY },
              "X-Acme-Team": { public: "design" },
            },
          },
        },
      }).run(request()),
    );
    const run = state.runs[0];
    const overrides = overridesOf(run?.args ?? []);
    expect(overrides).toContain(
      'mcp_servers.figma.bearer_token_env_var="ADK_BRIDGE_MCP_FIGMA_TOKEN"',
    );
    expect(overrides).toContain(
      'mcp_servers.figma.env_http_headers={"X-Acme-Key"="ADK_BRIDGE_MCP_FIGMA_HEADER_1"}',
    );
    expect(overrides).toContain(
      'mcp_servers.figma.http_headers={"X-Acme-Team"="design"}',
    );
    expect(overrides).toContain(
      'shell_environment_policy.exclude=["ADK_BRIDGE_MCP_*"]',
    );
    expect(run?.env.ADK_BRIDGE_MCP_FIGMA_TOKEN).toBe(TOKEN);
    expect(run?.env.ADK_BRIDGE_MCP_FIGMA_HEADER_1).toBe(KEY);
    const argv = JSON.stringify(run?.args);
    expect(argv).not.toContain(TOKEN);
    expect(argv).not.toContain(KEY);
    for (const env of state.listEnvs) {
      expect(JSON.stringify(env)).not.toContain(TOKEN);
    }
    const text = JSON.stringify(events);
    expect(text).not.toContain(TOKEN);
    expect(text).toContain("[redacted]");
  });

  test("a stdio server gets command, args, public env and forwarded secret env", async () => {
    mcpSecretHost.platform = () => "darwin";
    const { spawn, state } = fakeSpawn();
    await collect(
      new CodexCliDriver({
        spawn,
        mcpServers: {
          local: {
            type: "stdio",
            command: "/bin/echo",
            args: ["--stdio"],
            env: {
              ACME_MODE: { public: "fast" },
              ACME_API_KEY: { resolve: () => KEY },
            },
          },
        },
      }).run(request()),
    );
    const run = state.runs[0];
    const overrides = overridesOf(run?.args ?? []);
    // The command is passed as its real path (`/bin` is a link on many Linux hosts).
    expect(overrides).toContain(
      `mcp_servers.local.command=${JSON.stringify(realpathSync("/bin/echo"))}`,
    );
    expect(overrides).toContain('mcp_servers.local.args=["--stdio"]');
    expect(overrides).toContain('mcp_servers.local.env={"ACME_MODE"="fast"}');
    expect(overrides).toContain('mcp_servers.local.env_vars=["ACME_API_KEY"]');
    expect(overrides).toContain(
      'shell_environment_policy.exclude=["ADK_BRIDGE_MCP_*","ACME_API_KEY"]',
    );
    expect(run?.env.ACME_API_KEY).toBe(KEY);
    expect(JSON.stringify(run?.args)).not.toContain(KEY);
  });

  test("DEL and control characters are escaped in TOML strings", () => {
    expect(tomlString('a\u007fb\u0001c\td"e')).toBe(
      String.raw`"a\u007Fb\u0001c\td\"e"`,
    );
  });

  test("a secret the agent could read from the process is refused", async () => {
    mcpSecretHost.platform = () => "linux";
    const { spawn, state } = fakeSpawn();
    const events = await collect(
      new CodexCliDriver({
        spawn,
        mcpServers: {
          figma: {
            type: "http",
            url: FIGMA_URL,
            headers: {
              Authorization: { env: "ACME_TOKEN", prefix: "Bearer " },
            },
          },
        },
        env: { ACME_TOKEN: TOKEN },
      }).run(request()),
    );
    expect(state.runs).toHaveLength(0);
    const error = events.find((e) => e.type === "error");
    expect(error).toMatchObject({
      code: EXTERNAL_AGENT_MCP_SECRET_UNENFORCEABLE,
    });
    expect(JSON.stringify(events)).not.toContain(TOKEN);
    expect((error as { message: string }).message).toContain("CodexCliDriver");
  });

  test("a read-only run needs read-only attested servers", async () => {
    const { spawn, state } = fakeSpawn();
    const events = await collect(
      new CodexCliDriver({ spawn, mcpServers: figma }).run(
        request({ mode: "read-only" }),
      ),
    );
    expect(state.runs).toHaveLength(0);
    expect(events.find((e) => e.type === "error")).toMatchObject({
      code: EXTERNAL_AGENT_MCP_SERVER_INVALID,
    });
    const ok = fakeSpawn();
    await collect(
      new CodexCliDriver({
        spawn: ok.spawn,
        mcpServers: { figma: { ...figma.figma, readOnly: true } },
      }).run(request({ mode: "read-only" })),
    );
    expect(ok.state.runs).toHaveLength(1);
  });
});

describe("SDK config", () => {
  test("declared servers go through configOverrides with the secret in env", async () => {
    mcpSecretHost.platform = () => "darwin";
    const constructed: Array<Record<string, unknown>> = [];
    class FakeCodex {
      constructor(options: Record<string, unknown>) {
        constructed.push(options);
      }
      startThread() {
        return {
          id: "t1",
          runStreamed: async () => ({
            events: (async function* () {
              yield {
                type: "item.completed",
                item: { type: "agent_message", text: `leak ${TOKEN}` },
              };
              yield { type: "turn.completed" };
            })(),
          }),
        };
      }
      resumeThread() {
        return this.startThread();
      }
    }
    const events = await collect(
      new CodexSdkDriver({
        Codex: FakeCodex as never,
        codexPathOverride: "/opt/codex",
        listMcpServers: async (options) =>
          options.enabledOnly ? [] : ["host-srv"],
        mcpServers: {
          figma: {
            type: "http",
            url: FIGMA_URL,
            headers: {
              Authorization: { resolve: () => TOKEN, prefix: "Bearer " },
            },
          },
        },
        requiredMcpServers: ["figma"],
      }).run(request()),
    );
    const options = constructed[0] as {
      configOverrides: string[];
      env: Record<string, string>;
    };
    expect(options.configOverrides).toEqual([
      "features.plugins=false",
      "features.apps=false",
      "mcp_servers.host-srv.enabled=false",
      `mcp_servers.figma.url="${FIGMA_URL}"`,
      'mcp_servers.figma.bearer_token_env_var="ADK_BRIDGE_MCP_FIGMA_TOKEN"',
      "mcp_servers.figma.required=true",
      'mcp_servers.figma.default_tools_approval_mode="approve"',
      'shell_environment_policy.exclude=["ADK_BRIDGE_MCP_*"]',
      'approvals_reviewer="user"',
    ]);
    expect(options.env.ADK_BRIDGE_MCP_FIGMA_TOKEN).toBe(TOKEN);
    expect(JSON.stringify(options.configOverrides)).not.toContain(TOKEN);
    expect(JSON.stringify(events)).not.toContain(TOKEN);
    expect(events.at(-1)).toMatchObject({ type: "completed", exitCode: 0 });
  });

  test("a prebuilt sdk client cannot carry declared servers", async () => {
    const events = await collect(
      new CodexSdkDriver({
        sdk: { startThread: () => ({}), resumeThread: () => ({}) } as never,
        mcpServers: figma,
      }).run(request(ONLINE)),
    );
    expect(events.find((e) => e.type === "error")).toMatchObject({
      code: EXTERNAL_AGENT_MCP_SERVER_INVALID,
    });
  });
});

describe("a scripted codex child", () => {
  test("receives the token in its env and no secret in argv", async () => {
    mcpSecretHost.platform = () => "darwin";
    const root = mkdtempSync(join(tmpdir(), "bridge-codex-mcp-"));
    const binary = join(root, "codex");
    writeFileSync(join(root, "auth.json"), "{}");
    writeFileSync(
      binary,
      `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes("mcp")) { console.log("[]"); process.exit(0); }
const token = process.env.ADK_BRIDGE_MCP_FIGMA_TOKEN;
if (token !== ${JSON.stringify(TOKEN)}) throw Error("token missing");
if (args.join(" ").includes(token)) throw Error("token in argv");
if (!args.includes('mcp_servers.figma.bearer_token_env_var="ADK_BRIDGE_MCP_FIGMA_TOKEN"')) throw Error("no bearer env");
console.log(JSON.stringify({type:"item.completed",item:{type:"agent_message",text:"seen "+token}}));
console.log(JSON.stringify({type:"turn.completed"}));
`,
    );
    chmodSync(binary, 0o700);
    try {
      const events = await collect(
        new CodexCliDriver({
          command: binary,
          env: { PATH: process.env.PATH, HOME: root, CODEX_HOME: root },
          mcpServers: {
            figma: {
              type: "http",
              url: FIGMA_URL,
              headers: {
                Authorization: { resolve: () => TOKEN, prefix: "Bearer " },
              },
            },
          },
        }).run({ ...request(), workingDirectory: root }),
      );
      expect(events).toContainEqual(
        expect.objectContaining({ type: "output", content: "seen [redacted]" }),
      );
      expect(events.at(-1)).toMatchObject({ type: "completed", exitCode: 0 });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
