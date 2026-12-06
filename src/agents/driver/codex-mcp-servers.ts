/**
 * MCP servers the host declares for a Codex agent (`mcpServers` and
 * `requiredMcpServers` of `CodexCliDriver` and `CodexSdkDriver`): the
 * construction checks, the run-time checks, and the translation of each
 * server into Codex config overrides (`-c key=value`).
 *
 * The shapes and checks are the Claude Agent SDK driver's
 * (`claude-mcp-servers.ts`, `mcp-secrets.ts`); this module only adapts them.
 * Secrets never reach a config override: the host process resolves them, and
 * they travel in the Codex process environment, named by
 * `bearer_token_env_var`, `env_http_headers` or `env_vars`. The agent's shell
 * is told to drop those variables (`shell_environment_policy.exclude`).
 *
 * Internal: not part of the public API.
 */

import type { ExternalAgentRunRequest } from "../external-agent-driver.js";
import {
  type CheckedMcpServer,
  type ClaudeMcpServer,
  checkClaudeMcpServers,
  checkMcpServerNetwork,
  checkStdioServerForRun,
} from "./claude-mcp-servers.js";
import {
  checkMcpSecretsEnforceable,
  hasMcpSecrets,
  mcpSecretHost,
  resolveMcpSecrets,
  type SecretScrubber,
} from "./mcp-secrets.js";
import {
  EXTERNAL_AGENT_MCP_SERVER_INVALID,
  ExternalAgentPolicyError,
} from "./policy-errors.js";
import {
  agentWritableRoots,
  sandboxTempRoots,
  worldWritableTempRoots,
} from "./shared.js";

/** Prefix of the environment variables the bridge makes up for secrets. */
export const CODEX_MCP_ENV_PREFIX = "ADK_BRIDGE_MCP_";

const CLAUDE_LABEL = "ClaudeAgentSdkDriver: ";

/** The MCP options of a Codex driver config. */
export interface CodexMcpServerOptions {
  /** Servers to declare, by name. */
  mcpServers?: Readonly<Record<string, ClaudeMcpServer>>;
  /** Declared servers Codex must start, or the run fails. */
  requiredMcpServers?: readonly string[];
}

/** The options as a driver keeps them after the construction checks. */
export interface CheckedCodexMcpServers {
  servers: readonly CheckedMcpServer[];
  required: ReadonlySet<string>;
}

/**
 * Runs `fn` and rewrites the driver label the shared checks put in their
 * messages (they were written for the Claude driver).
 */
function relabeled<T>(driver: string, fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    throw relabel(driver, error);
  }
}

function relabel(driver: string, error: unknown): unknown {
  if (error instanceof ExternalAgentPolicyError) {
    return new ExternalAgentPolicyError(
      error.code,
      error.message.startsWith(CLAUDE_LABEL)
        ? `${driver}: ${error.message.slice(CLAUDE_LABEL.length)}`
        : error.message,
    );
  }
  return error;
}

function invalid(driver: string, message: string): never {
  throw new ExternalAgentPolicyError(
    EXTERNAL_AGENT_MCP_SERVER_INVALID,
    `${driver}: ${message}`,
  );
}

/** The env-var-safe form of a server name. */
function envName(server: string): string {
  return server.toUpperCase().replaceAll("-", "_");
}

/**
 * Checks `mcpServers` and `requiredMcpServers` when a Codex driver is built.
 *
 * @param driver - The driver name, for messages.
 * @param config - The driver's MCP options.
 * @param rawNames - Names the driver's raw `config.mcp_servers` sets.
 * @returns The checked servers and the required names.
 * @throws ExternalAgentPolicyError `EXTERNAL_AGENT_MCP_SERVER_INVALID` (or
 * the secret literal code) for a bad option, an `sse` server, a name that
 * collides with a raw `config.mcp_servers` entry, or a required name that is
 * not declared.
 */
export function checkCodexMcpOptions(
  driver: string,
  config: CodexMcpServerOptions,
  rawNames: readonly string[] = [],
): CheckedCodexMcpServers {
  const servers = relabeled(driver, () =>
    checkClaudeMcpServers(config.mcpServers),
  );
  const seen = new Map<string, string>();
  for (const server of servers) {
    if (server.type === "sse") {
      invalid(
        driver,
        `MCP server ${server.name} has type "sse", which Codex does not support. Use type "http" (Streamable HTTP) or "stdio".`,
      );
    }
    const key = envName(server.name);
    const clash = seen.get(key);
    if (clash !== undefined) {
      invalid(
        driver,
        `MCP servers ${clash} and ${server.name} differ only by case, "-" or "_", so their bridge environment variables would collide.`,
      );
    }
    seen.set(key, server.name);
    if (rawNames.includes(server.name)) {
      invalid(
        driver,
        `MCP server ${server.name} is set both in mcpServers and in config.mcp_servers. Declare it once.`,
      );
    }
  }
  const requiredInput = config.requiredMcpServers;
  if (
    requiredInput !== undefined &&
    !(
      Array.isArray(requiredInput) &&
      requiredInput.every((name) => typeof name === "string")
    )
  ) {
    invalid(driver, "requiredMcpServers must be an array of server names.");
  }
  const declared = new Set(servers.map((server) => server.name));
  const missing = (requiredInput ?? []).filter((name) => !declared.has(name));
  if (missing.length > 0) {
    invalid(
      driver,
      `requiredMcpServers (${missing.join(", ")}) must name a server in mcpServers.`,
    );
  }
  return { servers, required: new Set(requiredInput ?? []) };
}

/** What a run adds to the Codex process. */
export interface CodexMcpRunPlan {
  /** Config overrides (`key=value`, without the `-c`). */
  overrides: readonly string[];
  /** Environment variables to add to the Codex process (secrets). */
  env: Readonly<Record<string, string>>;
}

const EMPTY_PLAN: CodexMcpRunPlan = Object.freeze({ overrides: [], env: {} });

/**
 * A TOML basic string. JSON string syntax is a subset of it, except that
 * TOML also forbids DEL (0x7F) unescaped; JSON escapes the other control
 * characters.
 *
 * @internal
 */
export function tomlString(value: string): string {
  return JSON.stringify(value).replaceAll("\u007f", "\\u007F");
}

const str = tomlString;

function arr(values: readonly string[]): string {
  return `[${values.map(str).join(",")}]`;
}

function table(entries: readonly (readonly [string, string])[]): string {
  return `{${entries.map(([k, v]) => `${str(k)}=${str(v)}`).join(", ")}}`;
}

/**
 * Checks a run's declared servers, reads their secrets and builds their
 * config overrides and environment.
 *
 * @remarks In order: read-only policies take only servers attested
 * `readOnly`; network (an off-loopback server needs `allowNetwork: true`);
 * stdio command, args and env names; whether the run can keep the secrets
 * from the agent (a Codex shell is always offered; it counts as sandboxed
 * unless the policy is `full-access`); then the secrets are read, every one
 * added to `scrubber`.
 *
 * @param input - The checked servers, the run, the driver's environment (for
 * `{ env }` secrets), the Codex process environment before secrets, and the
 * run's scrubber.
 * @returns The overrides and secret environment; empty without servers.
 * @throws ExternalAgentPolicyError
 */
export async function planCodexMcpRun(input: {
  driver: string;
  mcp: CheckedCodexMcpServers;
  request: ExternalAgentRunRequest;
  driverEnv: Readonly<Record<string, string | undefined>>;
  childEnv: Readonly<Record<string, string>>;
  signal?: AbortSignal;
  scrubber: SecretScrubber;
}): Promise<CodexMcpRunPlan> {
  const { driver, request, mcp } = input;
  const { servers } = mcp;
  if (servers.length === 0) return EMPTY_PLAN;
  const policy = request.permissions;
  try {
    return await plan();
  } catch (error) {
    throw relabel(driver, error);
  }

  async function plan(): Promise<CodexMcpRunPlan> {
    if ((policy?.mode ?? "read-only") === "read-only") {
      const open = servers.find((server) => !server.readOnly);
      if (open) {
        invalid(
          driver,
          `MCP server ${open.name} is not attested readOnly (with a non-empty tools list), and the policy is read-only. Codex runs MCP tools outside its sandbox, so only read-only servers are allowed there.`,
        );
      }
    }
    checkMcpServerNetwork(servers, policy);
    const roots = [
      ...agentWritableRoots(request),
      ...sandboxTempRoots(input.driverEnv),
      ...worldWritableTempRoots(),
    ];
    const stdio = new Map<string, { command: string; args: string[] }>();
    for (const server of servers) {
      if (server.type !== "stdio") continue;
      stdio.set(
        server.name,
        checkStdioServerForRun(
          {
            name: server.name,
            command: server.command,
            ...(server.args ? { args: server.args } : {}),
            envNames: Object.keys(server.env ?? {}),
          },
          roots,
        ),
      );
    }
    checkMcpSecretsEnforceable(servers, {
      platform: mcpSecretHost.platform(),
      shellOffered: true,
      shellSandboxed: policy?.mode !== "full-access",
      fileReadOffered: true,
      policy,
      workingDirectory: request.workingDirectory ?? process.cwd(),
      readPtraceScope: mcpSecretHost.readPtraceScope,
      childEnv: input.childEnv,
    });
    const resolved = await resolveMcpSecrets(servers, {
      env: input.driverEnv,
      childEnv: input.childEnv,
      signal: input.signal ?? new AbortController().signal,
      scrubber: input.scrubber,
    });
    const byName = new Map(resolved.map((server) => [server.name, server]));
    const overrides: string[] = [];
    const env: Record<string, string> = {};
    const excluded = [`${CODEX_MCP_ENV_PREFIX}*`];
    const setEnv = (name: string, value: string): void => {
      if (name in env || name in input.childEnv) {
        invalid(
          driver,
          `The environment variable ${name} for an MCP secret is already in use by the Codex process.`,
        );
      }
      env[name] = value;
    };
    for (const server of servers) {
      const prefix = `mcp_servers.${server.name}`;
      const values = byName.get(server.name);
      if (server.type === "stdio") {
        const real = stdio.get(server.name);
        overrides.push(
          `${prefix}.command=${str(real?.command ?? server.command)}`,
        );
        if (real && real.args.length > 0) {
          overrides.push(`${prefix}.args=${arr(real.args)}`);
        }
        const publicEnv: [string, string][] = [];
        const forwarded: string[] = [];
        for (const [key, value] of Object.entries(server.env ?? {})) {
          const read = values?.env?.[key] ?? "";
          if ("public" in value) {
            publicEnv.push([key, read]);
          } else {
            setEnv(key, read);
            forwarded.push(key);
            excluded.push(key);
          }
        }
        if (publicEnv.length > 0) {
          overrides.push(`${prefix}.env=${table(publicEnv)}`);
        }
        if (forwarded.length > 0) {
          overrides.push(`${prefix}.env_vars=${arr(forwarded)}`);
        }
      } else {
        overrides.push(`${prefix}.url=${str(server.url)}`);
        const publicHeaders: [string, string][] = [];
        const envHeaders: [string, string][] = [];
        let index = 0;
        for (const [key, value] of Object.entries(server.headers ?? {})) {
          const read = values?.headers?.[key] ?? "";
          if ("public" in value) {
            publicHeaders.push([key, read]);
          } else if (
            key.toLowerCase() === "authorization" &&
            value.prefix === "Bearer "
          ) {
            const name = `${CODEX_MCP_ENV_PREFIX}${envName(server.name)}_TOKEN`;
            setEnv(name, read.slice(value.prefix.length));
            overrides.push(`${prefix}.bearer_token_env_var=${str(name)}`);
          } else {
            index++;
            const name = `${CODEX_MCP_ENV_PREFIX}${envName(server.name)}_HEADER_${index}`;
            setEnv(name, read);
            envHeaders.push([key, name]);
          }
        }
        if (publicHeaders.length > 0) {
          overrides.push(`${prefix}.http_headers=${table(publicHeaders)}`);
        }
        if (envHeaders.length > 0) {
          overrides.push(`${prefix}.env_http_headers=${table(envHeaders)}`);
        }
      }
      if (server.tools !== undefined) {
        overrides.push(`${prefix}.enabled_tools=${arr(server.tools)}`);
      }
      if (server.timeoutMs !== undefined) {
        overrides.push(`${prefix}.tool_timeout_sec=${server.timeoutMs / 1000}`);
      }
      if (mcp.required.has(server.name)) {
        overrides.push(`${prefix}.required=true`);
      }
      // `codex exec` cannot ask, so it cancels every MCP call it would have
      // to approve ("interactive approval is unavailable in exec mode";
      // `auto` still cancels). Declaring the server, with its `tools`
      // allowlist and readOnly attestation, is the host's approval.
      overrides.push(`${prefix}.default_tools_approval_mode="approve"`);
    }
    if (hasMcpSecrets(servers)) {
      overrides.push(`shell_environment_policy.exclude=${arr(excluded)}`);
    }
    return { overrides, env };
  }
}

/**
 * Scrubs an event. An `artifact` event's `data` is exempt, as on the Claude
 * path: a short secret form can occur inside valid base64, and replacing it
 * would corrupt the image against its `sha256`. Every other field is scrubbed.
 */
function scrubEvent<T>(scrubber: SecretScrubber, event: T): T {
  if (
    typeof event === "object" &&
    event !== null &&
    (event as { type?: unknown }).type === "artifact" &&
    "data" in event
  ) {
    const { data, ...rest } = event as Record<string, unknown>;
    return { ...scrubber.scrubDeep(rest).value, data } as T;
  }
  return scrubber.scrubDeep(event).value;
}

/**
 * Yields the events of `run` with the scrubber's secrets replaced, and
 * rethrows a failure with its message scrubbed. The scrubber is cleared when
 * the run ends.
 *
 * @param scrubber - The run's scrubber, filled while the run starts.
 * @param run - The run's events.
 */
export async function* scrubbedRun<T>(
  scrubber: SecretScrubber,
  run: AsyncIterable<T>,
): AsyncIterable<T> {
  try {
    for await (const event of run) {
      yield scrubber.active ? scrubEvent(scrubber, event) : event;
    }
  } catch (error) {
    throw scrubber.active ? scrubber.scrubDeep(error).value : error;
  } finally {
    scrubber.clear();
  }
}
