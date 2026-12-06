# External agent isolation and network policy

This page states what `adk-llm-bridge/agents` guarantees when it runs Claude
Code, Codex or fx as an ADK agent: which host configuration the agent
sees, and how each driver keeps the network off. Network is off unless the
policy sets `allowNetwork: true`.

## Host configuration

| Driver | Default | Opt out |
|---|---|---|
| `ClaudeAgentSdkDriver` (default for `ClaudeAgent`) | Isolated: the built-in tools in `DEFAULT_CLAUDE_TOOLS` plus the bridge's tools; no host MCP servers, settings files, skills, claude.ai connectors or auto-memory. | `inheritHostConfig: true`, or `tools: [...]` to choose the built-in tools. |
| `ClaudeCliDriver` | Isolated the same way, through CLI flags. | Same options. |
| Codex drivers | Use the host's Codex configuration. Without `allowNetwork: true` see the table below. | - |

Both Claude drivers check the tools and MCP servers the runtime reports at
start, and every tool the model is about to use. A tool outside the configured
set is denied before it runs, in every permission mode, and the run ends with
the non-recoverable error `EXTERNAL_AGENT_ISOLATION_VIOLATED`. This catches a
host admin or managed policy that adds tools or connectors, at start or later.
`inheritHostConfig: true` turns the check off.

The error message says what the bridge saw. A tool the runtime listed in its
`system/init` tools points to a host or managed setting. A built-in it did
not list means the model asked for a tool it was not given (the runtime
refuses such a call; the run still stops). An MCP tool it did not list may
come from the model or from a server or connector that connected after start.
A tool call seen before `system/init` gets a neutral message. The code and
recoverability are the same in every case.

`ClaudeAgentSdkDriver` does not stop for a call the runtime refuses on its
own. When the model asks for a built-in or unknown tool that `system/init`
did not list, the driver waits for the runtime's answer to that call:

- An error `tool_result` (the runtime has no such tool, so no hook or
  permission step ran) is a refused call. The run goes on. Its `tool_result`
  event carries `metadata.isolation: "EXTERNAL_AGENT_TOOL_NOT_OFFERED"`
  (exported as `EXTERNAL_AGENT_TOOL_NOT_OFFERED`), and a warning with that
  code is logged. The third refused call in one run stops it with
  `EXTERNAL_AGENT_ISOLATION_VIOLATED`, so a model that keeps asking does not
  spend the budget.
- Everything else still stops the run at once or at its answer: a call the
  `PreToolUse` hook or the permission callback was reached for (the tool
  exists), a result that is not an error (it ran), no result before the run
  ends, an `mcp__` tool, a call before `system/init`, and a call with no name
  or no call id.

Only the message structure is used (`is_error`, the call id), never the error
text. `ClaudeCliDriver` has no hook signal to tell a refused call from one
that reached a tool, so it stops the run on every call outside the set.

Built-in names in `tools` are passed on in their canonical spelling (`bash`
becomes `Bash`), so the shell sandbox, the web-tool refusal and the
`read-only` removals see a shell or web tool named in any case. `Monitor`
runs a shell command too, but Claude Code's `sandbox` settings are
documented for `Bash`, and the bridge has not shown that they cover
`Monitor`. So, like the web tools, `Monitor` is removed whenever the sandbox
would be what holds the policy: without `allowNetwork: true`, with
`allowedPaths`, `readPaths` or `pathBounds`, and under `read-only`. The
network guard denies a `Monitor` call without `allowNetwork: true` even when
the `Bash` sandbox is on. The per-message check compares built-in tool names by canonical name, so an
offered tool reported as `bash` for `Bash` is never flagged. Everything else
outside the offered set is flagged and stops the run: a built-in that was not
offered, any `mcp__` tool outside the expected servers (MCP names are never
case-folded), an unknown name in any case, a near-miss spelling such as
`"Bash "` or `" Bash"`, and a `tool_use` with an empty or missing name. `ClaudeAgentSdkDriver`'s
`PreToolUse` hooks also deny a call whose hook input has no tool name.

The same canonical comparison decides every isolation check, not only the
per-message one: the start check on the tools the runtime lists at
`system/init`, and, on `ClaudeAgentSdkDriver`, the `PreToolUse` hook that
denies tools outside the set and the wrapper around your `canUseTool`. An
offered built-in reported in another case (`bash` for `Bash`) passes all of
them. The wrapper then calls your `canUseTool` with the name as the runtime
reported it, so a callback that decides by tool name should compare built-in
names without regard to case.

### Host context the runtime still adds

An isolated Claude run sets `autoMemoryEnabled: false` in the flag settings
(`settings` for the SDK, `--settings` for the CLI). Claude Code then leaves
out its auto-memory section, which would otherwise point the agent at the
host's memory directory under `~/.claude/projects/` and ask it to write
there. `inheritHostConfig: true` leaves the host's memory setting as it is.

Known limit: Claude Code adds account context of its own to every session,
isolated or not, including the signed-in account's email address. Neither
the Agent SDK options nor the documented settings turn it off, so an
isolated Claude agent can still see the host account's email. The agent's
tools, files and network stay isolated. Do not rely on isolation to hide the
host account's identity from the model; run the agent under an account (or
API key) you are fine with it seeing.

A required MCP server other than the bridge's own (`requiredMcpServers`) needs
`inheritHostConfig: true`; otherwise the driver throws `InputValidationError`
at construction.

A `read-only` Claude agent never uses MCP tools other than the bridge's own,
also with `inheritHostConfig: true`: `ClaudeCliDriver` denies `mcp__*` and
`ClaudeAgentSdkDriver` adds a `PreToolUse` hook that denies them. A host
`permissions.allow` rule cannot let one through. The same denial applies in
every mode while the policy does not set `allowNetwork: true`, because a host
MCP server runs outside the shell sandbox. `ClaudeCliDriver` runs
`read-only` with `--permission-mode dontAsk` (not `plan`, which runs a
different model than `--model`).

## Network off by default, per driver

Network is off unless the policy sets `allowNetwork: true`. An unset
`allowNetwork`, or no `permissions` at all, means `false`, at the root, in
workflow steps, in delegated children and in a driver run directly. The
guarantee below applies to every run without `allowNetwork: true`:

- **At the root**, an agent keeps network only when its own policy sets
  `allowNetwork: true`.
- **Under an `ExternalAgent` ancestor** (directly, or through the session
  registry that `AgentInvocationGateway` copies to delegated runs), the
  ancestor's policy is a ceiling. A child keeps network only when both set
  `allowNetwork: true`. A child cannot turn network on.
- **A root `WorkflowAgent` with no external ancestor** applies no ceiling. A
  workflow agent is not a security principal: each step runs with its own
  policy, so a step with `allowNetwork: true` keeps network and a step
  without it has none.
- Agents that the workflow agent factory builds from definitions also need
  host opt-in before they can ask for `allowNetwork: true`. Their
  `workingDirectory` and `allowedPaths` must lie inside the host's
  `workingDirectoryRoots` once symlinks are resolved, so a link inside a root
  that points outside it is rejected.

| Driver | Shell commands | Web tools | MCP tools | Where it cannot be enforced |
|---|---|---|---|---|
| Claude Agent SDK | Bash runs in the Claude Code sandbox with every host denied, in every permission mode, `bypassPermissions` included. | Removed from the default tool list, and denied by the guard. Naming `WebFetch` or `WebSearch` in `tools` refuses the run with `EXTERNAL_AGENT_NETWORK_UNENFORCEABLE`. | Only the bridge server exists. The guard denies other `mcp__*` tools. | If the sandbox cannot start (Windows, Linux without bubblewrap), the run fails at start. `allowUnsandboxedShell: true` skips the sandbox; shell calls then reach the approver. The sandbox also forbids binding local ports; see [Local ports](#local-ports-in-the-no-network-sandbox). |
| Claude CLI | Same sandbox, through `--settings`. | Same as the SDK driver. | No MCP server; `permissions.deny` for `mcp__*`. | Same as the SDK driver. |
| Codex SDK | Codex sandbox with no network in `read-only`, `ask` and `workspace-write`. | Web search disabled, so a host `config.toml` cannot turn it on. | Host MCP servers are listed with `codex mcp list --json` and each one is turned off for the run. | `full-access`, a failed listing, a server name that cannot be written as an override, or a prebuilt `sdk` client: refused with `EXTERNAL_AGENT_NETWORK_UNENFORCEABLE`. Opt in with `allowUnenforcedNetwork: true`. |
| Codex CLI | `sandbox_workspace_write.network_access=false` is pinned. | `web_search="disabled"` is pinned. | Same listing; each server gets `mcp_servers.<name>.enabled=false`. | Same as the Codex SDK driver. |

### Local ports in the no-network sandbox

The Claude sandbox without network also forbids binding local (loopback)
ports, so a tool that talks to its own worker over a local port fails inside
it: Turbopack's PostCSS worker (`next build`) stops with `binding to a port:
Operation not permitted`, and test servers cannot listen. A failed Next.js
build may also leave the failure in `.next`, so the next build outside the
sandbox fails the same way until `.next` is removed.

Build the Claude driver with `allowLocalBinding: true` to allow it
(`sandbox.network.allowLocalBinding` in Claude Code). The setting is macOS
only: Claude Code ignores it on Linux. The failure above was seen on macOS;
the behavior under the Linux sandbox has not been verified. The default is
`false`, and the option has no effect when the sandbox is off
(`allowNetwork: true`, `allowUnsandboxedShell: true`).

Treat the opt-in as network access. Remote hosts stay denied, but binding a
local port may let shell commands reach services that already listen on
loopback ports (local databases, a Docker TCP socket, model servers), or
impersonate one by taking its port, and other local processes can connect
to the ports the agent opens. Enable it only where every local service is
trusted.

```ts
new ClaudeAgent({
  name: "builder",
  description: "Builds the web app",
  permissions: { mode: "workspace-write", allowNetwork: false },
  driverOptions: { allowLocalBinding: true },
});
```

Another way is to run the build outside the agent, in a workflow step of the
host process.

### Read-only agents with network

A `read-only` agent with `allowNetwork: true` can read the web, for example a
research agent that must check documentation:

**Read-only does not stop data leaving.** With `allowNetwork: true` a
read-only agent can send what it reads (file contents, secrets in the
workspace) to any host through the web tools, for example in a URL after a
prompt injection, and no approver is asked. Turn the network on only for
agents whose inputs you trust, or use `ask` mode so web calls go to an
approver.

| Driver | Web tools under `read-only` + `allowNetwork: true` |
|---|---|
| Claude Agent SDK | `WebFetch` and `WebSearch`, when offered, run without a confirmation: the guard lets them through and the agent allows them without asking an approver. Driven without a permission callback, the driver adds them to `allowedTools`. |
| Claude CLI | Same: `--settings` adds `permissions.allow` for the offered web tools next to the `mcp__*` deny, since `dontAsk` denies anything that would prompt. |
| Codex SDK and CLI | Web search follows the driver's `webSearchMode` / `webSearchEnabled` (SDK) or Codex's own setting (CLI); it is only pinned to `disabled` without the network. Shell commands stay in the read-only sandbox. |

Every other read-only rule stays: write, edit and shell tools are denied, MCP
tools other than the bridge's own are denied, and the web exception matches
the exact runtime names only (`WebFetch`, `WebSearch`, `web_fetch`,
`web_search`, `google_web_search`), so `webfetch` or `mcp__x__WebFetch` is
still denied. A path outside `allowedPaths` in a web tool's input is still
denied with the path reason. Outside `read-only`, a web tool with the network on still goes
to the approver.

A Claude agent whose `tools` name a web tool (in any case) while the network
is off is refused at run start with `EXTERNAL_AGENT_NETWORK_UNENFORCEABLE`,
before `query()` or the CLI starts, instead of running without the tools the
caller asked for. An unset `allowNetwork` counts as off here too, and so does
a ceiling inherited from a parent without network. The default tool list is
still trimmed without a refusal.

## The confirmation guard

Every permission request passes the guard before the approver or the ADK
confirmation sees it. Its denials are final; no approval overrides them.

- Without `allowNetwork: true`: web tools, MCP tools other than the bridge
  tools registered for the run (matched by exact name, so a host server
  named `adk_bridge__x` gets no exemption), and shell calls that the driver
  did not run in a no-network sandbox.
- Path guard (with `allowedPaths`, `readPaths` or inherited path bounds): path arguments
  of file tools (Claude Code, Codex and other known argument names, nested
  file changes, `apply_patch` file headers), and the base of globs that leave
  the allowed paths. Brace alternatives are expanded (at most 64; more is
  checked as `/`), and a relative glob is resolved against the tool's own
  search root (`path`, `dir_path`), or against the working directory when
  the tool has none (a `read_many_files` `include`, for example). Symlinks
  are resolved, dangling links
  included, so a link to a file that does not exist yet is checked where the
  write would land; a symlink loop is denied. Under `read-only` a path outside
  the allowed paths is denied with the path reason.
- Only `ClaudeAgentSdkDriver` can enforce the path guard. Besides the
  permission prompts, it checks every tool call with a `PreToolUse` hook,
  because Claude Code approves reads and `acceptEdits` writes inside its
  working directory and `additionalDirectories` without asking. A search
  tool without a search path (`Glob`, `Grep`) searches the working
  directory, so it is checked against it. The sandbox limits what shell
  commands write: its writable roots are the allowed roots. With a shell
  tool on offer, the run is refused with `EXTERNAL_AGENT_PATHS_UNENFORCEABLE`
  when:
  - the working directory is outside `allowedPaths` (Claude Code always keeps
    it writable);
  - the shell is unsandboxed (`allowNetwork: true`, `allowUnsandboxedShell`);
  - the driver has `inheritHostConfig: true` (host `Edit(...)` allow rules
    and a host `sandbox.filesystem.allowWrite` are merged into the writable
    paths);
  - the working directory or an allowed root is inside a temp directory the
    sandbox always keeps writable (`/tmp`, which holds `/tmp/claude-<uid>`,
    the host temp directory, `TMPDIR`, `CLAUDE_CODE_TMPDIR`): the paths
    around the allowed roots there would stay writable.

  Without a shell tool any working directory works; the hook checks the file
  and search tools.

  One read outside the allowed paths is let through: `Read` of a file in the
  `tool-results` directory of the run's own Claude Code session. When a tool
  output is too large to return inline, Claude Code saves it to
  `<config dir>/projects/<project>/<session id>/tool-results/<id>.txt` and
  tells the model to `Read` it; without the exception the agent would lose
  its own command output. The directory comes from the runtime, never from
  the model: the session id from `system/init`, the transcript path from the
  hook input, and the config directory from the child's `CLAUDE_CONFIG_DIR`
  (else `HOME/.claude`). It must match exactly (a UUID session id, the
  transcript `<session id>.jsonl` directly in a project directory of
  `<config dir>/projects`, no symlinked session or `tool-results`
  directory), or the read is checked like any other. Only `Read` qualifies
  (with `file_path` and the paging keys), only a file inside the directory
  after symlinks are resolved, and only that session: `Write`, `Edit`,
  `Glob`, `Grep`, Bash and another session's directory stay denied. When
  Claude Code asks about the read, the driver allows it without the
  approver, for that tool call only. A custom `sessionStore` that keeps
  transcripts elsewhere gets no exception.

  The Claude
  CLI, Codex SDK, Codex CLI and fx drivers run file tools without
  asking the bridge, so they refuse a run with `allowedPaths` or `pathBounds`
  with `EXTERNAL_AGENT_PATHS_UNENFORCEABLE`. Build the driver with
  `allowUnenforcedPaths: true` to run anyway; the runtime's own sandbox then
  decides which paths the agent reaches.
- It does not check paths inside shell commands. Those rely on the runtime
  sandbox or the `read-only` mode. The Claude Code sandbox confines writes
  only: a shell command can still read files outside `allowedPaths`, and it
  can still write to the sandbox's own temp directories. Both Claude drivers
  point those at a fresh `0700` directory per run (`CLAUDE_CODE_TMPDIR`, and
  its `claude-<uid>` directory as `TMPDIR`), removed when the run ends, so
  runs do not share `/tmp/claude-<uid>`. The sandbox does not make the
  shared host temp directories writable, so on macOS two tools that ignore
  `TMPDIR` fail with "Operation not permitted": a bare `mktemp` (it uses the
  per-user `/var/folders/.../T`; use `mktemp -p "$TMPDIR"` or a file in the
  working directory) and `diff` with a pipe or process substitution input
  (`diff <(...)`; Apple's `diff` copies such input to a fixed `/tmp` path; use
  `cmp`, or write the inputs to files first). Process substitution itself
  works: other commands read `/dev/fd/N`. On Linux, `mktemp` honors
  `TMPDIR`. Under
  `workspace-write` (and `ask`) a Bash call also needs an approver
  (`confirmation.approver` or `confirmation: { adk: true }`); without one
  every Bash call is denied.
  - **Residual: a killed host leaves the directory behind.** The directory is
    `/tmp/adk-claude-<random>` (made by `mkdtemp`, with one `claude-<uid>`
    subdirectory) and is removed on every normal, error and cancel path, in
    the `finally` of both Claude drivers. A host process that is killed with
    `SIGKILL` (or loses power) before that `finally` runs cannot remove it,
    so the directory stays, holding only an empty `claude-<uid>`
    subdirectory. The library's own tests leave none. The runtime never
    reuses or sweeps old directories, so they only add up on hosts that kill
    runs often. To clean them safely, delete only directories that are
    yours, are not symlinks, and are old enough that no run can still own
    them (a longer age than your longest run), or sweep at host start,
    before any run begins. List them first, and delete only the ones whose
    `claude-<uid>` is empty: files inside it are the work of a run that was
    killed mid-command, so look at them before you delete anything. On
    macOS `/tmp` is a symlink, so give `find` the path with a trailing
    slash:
    `find /tmp/ -maxdepth 1 -type d -user "$(id -u)" -name 'adk-claude-*' -mmin +1440`
    lists the candidates (the age is the time since the run started); once
    you have checked them, `rmdir` the empty `claude-<uid>` inside each and
    then the directory itself.

A delegated agent's `allowedPaths` are the intersection of its own and its
parent's, by containment: a root inside a root of the other side is kept, so
`["/repo"]` and `["/repo/src"]` give `["/repo/src"]`. Roots are compared like
the guard compares paths (resolved, with symlinks followed on both sides), so
a symlink or `..` cannot leave a parent root. A parent's relative roots
never pass to a delegated agent: each is relative to its own agent's working
directory, so `src` of a parent in `/a` is not `src` of a child in `/b`. A
child of a parent with only relative roots therefore gets `[]`, even when it
sets no `allowedPaths`. A child's own relative roots stay only when the
parent sets no `allowedPaths`, and only for that child: a session created
from the child's session (a workflow step, for example) gets `[]` for them.
Use absolute or `~` roots for delegated agents. An empty intersection, or an
empty list on either side, allows no path.

The derived policy also keeps both sides' absolute roots as `pathBounds`, and
the guard checks every bound when a request arrives. A kept root that a
symlink later points outside the parent's roots (a link created or retargeted
after delegation) is therefore still denied.

### Approvers and ADK confirmation need a driver that asks

`confirmation.approver` and `confirmation.adk` only work when the driver hands
the runtime's permission prompts to the host (`capabilities().approvals` is
`true`, which means the driver calls `request.requestPermission`). Only the
Claude Agent SDK driver (`ClaudeAgent`) does. The Claude CLI, Codex SDK, Codex
CLI and fx drivers enforce the policy through the runtime's own flags
and never ask the host: a tool that needs approval is denied, and an approver
or ADK confirmation there would be ignored.

So an agent built with either option on one of those drivers throws
`ExternalAgentPolicyError` `EXTERNAL_AGENT_APPROVALS_UNSUPPORTED`, naming the
driver. `clone()` re-checks, so a clone onto such a driver throws too. A custom
driver without `capabilities()` is not checked. The checks run in the order
tools (`EXTERNAL_AGENT_TOOLS_UNSUPPORTED`), approvals, then the `readOnlyTools`
checks.

### Sub-agents need a driver that exposes them

`subAgents` only work when the driver hands the delegation tool to the runtime
(`capabilities().subagents` is `true`, which means the driver reads
`request.toolGateway`). Only the Claude Agent SDK driver (`ClaudeAgent`) does.
On the Claude CLI, Codex SDK, Codex CLI and fx drivers the
sub-agents could never be called, so an agent built with `subAgents` there throws
`ExternalAgentPolicyError` `EXTERNAL_AGENT_SUBAGENTS_UNSUPPORTED`, naming the
driver. `clone()` re-checks. A custom driver without `capabilities()` is not
checked; an empty `subAgents` list is accepted. To delegate from one of those
runtimes, put the sub-agents on an ADK `LlmAgent` parent.

Other option shapes are checked at construction as well: `permissions` with an
unknown key and `delegation` with an unknown key or a `finalAnswer` other than
`"subagent"` or `"coordinator"` throw `InputValidationError`, and so does a
`tools` entry that is not an ADK tool or toolset. The `tools` shape check runs
first, then tools, approvals and sub-agents capabilities, then the
`readOnlyTools` checks.

### Reading wider than you write

`allowedPaths` holds the roots an agent may read and write. `readPaths` adds
roots for read tools only:

```ts
new ClaudeAgent({
  name: "porter",
  workingDirectory: "/work/new-app",
  permissions: {
    mode: "workspace-write",
    allowedPaths: ["/work/new-app"], // read and write
    readPaths: ["/work/old-app"], // read only
  },
});
```

- **Read tools are an explicit list.** Claude Code `Read`, `Glob`, `Grep`,
  `LS`, `NotebookRead` and the known `read_file`, `read_many_files`,
  `list_directory`, `glob`, `grep`, `grep_search`, `search_file_content`,
  matched by exact name. Only these may target a path under `readPaths`.
  Every other tool counts as a write and must stay inside `allowedPaths`.
  This includes `Write`, `Edit`, `apply_patch`, an MCP tool, another
  spelling (`read`) and a tool the bridge does not know. So the guard fails
  closed: a new runtime tool cannot write into a read root.
- **`readPaths` needs `allowedPaths`.** Without `allowedPaths`, paths are not
  restricted at all, so a policy with `readPaths` alone is rejected
  (`InputValidationError`). Relative roots resolve against the working
  directory, like `allowedPaths`.
- **Claude Agent SDK.** `readPaths` are not passed as
  `additionalDirectories`, and they never join the sandbox's writable roots,
  so Bash cannot write there either. Claude Code asks before it reads
  outside its own directories. The driver approves such a read when the tool
  is a read tool and every path is under the read roots. It does this in
  every mode, `read-only` included, and without asking the host. The
  `PreToolUse` hook still checks every call.
- **Shell commands are not parsed.** As with `allowedPaths`, the sandbox
  limits where shell commands write (only `allowedPaths`), not what they
  read.
- **Other drivers.** The Claude CLI, Codex and fx drivers cannot check
  tool paths. They refuse a run whose policy sets `readPaths` with
  `EXTERNAL_AGENT_PATHS_UNENFORCEABLE`, unless they are built with
  `allowUnenforcedPaths: true`. The runtime's own sandbox then decides what
  is read and written.
- **Delegation.** A delegated agent reads only where both it and its parent
  may read. The bridge takes each side's whole read set (`allowedPaths` plus
  `readPaths`) and intersects them by containment, as it does for
  `allowedPaths`. A parent's read root never becomes writable for the child,
  since writes still follow the `allowedPaths` intersection. Both sides'
  absolute read roots are kept as `readPathBounds`, which the guard checks
  for read tools in place of `pathBounds`. A read root that a symlink later
  points elsewhere therefore still cannot leave the parent's reads. A
  parent's relative read roots are not passed to a child.

Without `readPaths`, nothing changes: reads stay inside `allowedPaths`, and a
read outside it is denied with "outside the paths allowed by this agent's
policy". Other ways to read more than you write:

- **Split the step.** Run a `read-only` agent whose `allowedPaths` cover what it
  must read (it can write nothing), and pass what the writer needs as the
  writer's step input or session state. This works on every driver.
- **Put the material inside the writer's roots.** Copy what it must read into
  a directory that its `allowedPaths` include. Copy it; do not symlink it,
  because a link that leaves the roots is denied. The copy stays writable.

Declarative workflow agents (`permissions` in a workflow definition) accept
only `mode`, `allowNetwork` and `allowedPaths`, and reject `readPaths`. Give
such a step a code-defined agent instead.

### Narrowing shell commands

`tools` offers `Bash` or not, and the no-network sandbox and `allowedPaths`
bound what a command reaches, but not which commands run. To narrow that,
give `ClaudeAgentSdkDriver` a `toolArgsAllowlist` of Claude Code permission
rules:

```ts
new ClaudeAgentSdkDriver({
  // Read-only file tools and exact rules: no listed command writes a file,
  // so none can change what another listed command runs.
  tools: ["Read", "Grep", "Bash"],
  toolArgsAllowlist: ["Bash(git status)", "Bash(git diff)", "Bash(bun test)"],
});
```

- `Bash(<prefix>:*)` allows `<prefix>` alone or followed by a space and any
  arguments, so `Bash(git log:*)` allows `git log -5` but not `git logout`.
  `Bash(<command>)` allows exactly that command. Leading and trailing spaces
  and tabs are removed from the command first, and nothing else: a form feed
  or a no-break space stays in the command, so it does not match.
- The list is closed. A `Bash` call that matches no rule is denied, and so is
  every `PowerShell` or `Monitor` call (`Monitor` runs its `command` as a
  shell command or script). `[]` denies every shell command. Unset (the
  default), commands are not narrowed.
- Tool names match in any case, in rules and in calls: `bash(git log:*)` is
  the rule `Bash(git log:*)`, and a call reported as `bash` or `BASH` is
  checked like `Bash`.
- A command with a shell operator never matches: `;`, `&`, `|`, `$`, a
  backtick, `<`, `>`, a parenthesis, a backslash or a line break. So
  `git log && curl …` and `git log $(…)` are denied.
- A `PreToolUse` hook checks every call, so the list holds in every
  permission mode and an approval cannot override it. The model is told the
  call was denied, and the run goes on. The hook is part of the options
  `buildOptions` and `buildOptionsForRun` return, so a host that calls
  `query()` with them itself gets the same check.
- The list names commands, not what they run. A listed command that runs
  files from the workspace gives the agent the full shell when it can also
  write those files. With `Write` or `Edit` offered, `Bash(bun test)` runs a
  `*.test.ts` the agent wrote, `Bash(git commit:*)` runs
  `.git/hooks/pre-commit`, `Bash(git status)` runs a `core.fsmonitor`
  command from `.git/config`, and `Bash(bun run build)` runs `package.json`
  scripts. Pair such commands with read-only file tools, or keep the files
  they run outside `allowedPaths`. The no-network sandbox and `allowedPaths`
  still bound what such code reaches.
- A prefix rule admits any arguments, options included, so a prefix rule on
  a command that has a write option is a file-write tool. `git log
  --output=<file> --format=…` writes any bytes the model picks (`%n` is a
  line break, `%xNN` any byte) without a shell operator; `git diff
  --output` does the same. Such a prefix rule cannot be combined with a
  command that runs workspace files (`bun test`, `git status`, `git commit`
  and the like), even with read-only file tools: the agent writes
  `.git/config` or a `*.test.ts` with `git log --output`, then runs the
  other command. Use exact rules for those commands (`Bash(git log
  --oneline -20)`), or keep the files the other command runs outside
  `allowedPaths`.
- Only tool calls are checked. Commands Claude Code runs itself from the
  settings it loads are not tool calls, so the list does not see them:
  command hooks in settings, and the `` !`command` `` lines of skills and
  slash commands. An agent that can write those settings files could add
  such a command. So the driver refuses a `toolArgsAllowlist` combined with
  any loaded settings, a non-empty `settingSources` or `inheritHostConfig`,
  with `EXTERNAL_AGENT_TOOL_ARGS_SETTINGS_UNCHECKED`. The isolated default
  loads no settings.
- A malformed rule refuses the driver with
  `EXTERNAL_AGENT_TOOL_ARGS_RULE_INVALID`: not a string, a tool other than
  `Bash`, an empty or padded command, a `*` other than a final `:*`, or a
  shell operator in the rule.

Only `ClaudeAgentSdkDriver` takes this option. The Claude CLI, Codex and fx
drivers run shell commands without asking the bridge, so they refuse it as an
unknown option (`EXTERNAL_AGENT_OPTION_UNKNOWN`).

## Bridged ADK tools

ADK tools given to an external agent (`tools`) are hosted by the Claude Agent
SDK driver on an in-process MCP server. Two things differ from an `LlmAgent`.

### Exposed tool names

The model does not see a tool's own name. Each name is rewritten so that every
runtime accepts it and no two tools collide:

1. `adk_tool__` is put before it (`ADK_TOOL_PREFIX`): `get_weather` becomes
   `adk_tool__get_weather`.
2. Every character other than `a-z`, `A-Z`, `0-9`, `_` and `-` becomes `_`.
3. The result is cut to 64 characters.
4. A name already taken gets `_2`, `_3`, ... (the name is cut further to keep
   64 characters). ADK throws on duplicate tool names; the bridge renames
   instead.

The runtime then reports the tool as `mcp__adk_bridge__<exposed name>`, the
name its permission prompts and `PreToolUse` hooks see. An instruction that
names `get_weather` therefore
does not match any tool the model sees: describe what the tool does, or use
the exposed name. Read-only filters (`readOnlyTools`) match the tool's own
name, before it is rewritten.

### Read-only agents and host tools

`permissions.mode: "read-only"` constrains **the runtime's own tools**. It
cannot see inside a host function: an ADK `FunctionTool` is host code that
runs in your process with your authority (files, network, credentials),
outside every runtime sandbox, and no static check proves a closure has no
side effects. So "read-only" for a host tool is **your declaration**, made
with `readOnlyTools` (original tool names). **The bridge cannot verify it.**

```ts
new ClaudeAgent({
  permissions: { mode: "read-only" },
  tools: [getComponent, validateUsage],
  readOnlyTools: ["reui_get_component", "reui_validate_usage"],
});
```

What the bridge does guarantee: only declared tools are exposed under
`read-only`, a declaration that names no tool is caught, and nothing is
dropped silently.

| Code (`ExternalAgentPolicyError`, thrown when the agent is built) | When |
|---|---|
| `EXTERNAL_AGENT_TOOLS_UNSUPPORTED` | `tools` on a driver whose `capabilities().tools` is not `true` (Codex, Claude CLI, fx). Only the Claude Agent SDK driver (`ClaudeAgent`) hosts ADK tools. A custom driver without `capabilities()` is not checked. |
| `EXTERNAL_AGENT_APPROVALS_UNSUPPORTED` | `confirmation.approver` or `confirmation.adk: true` on a driver whose `capabilities().approvals` is not `true` (Codex, Claude CLI, fx): the runtime decides alone and the setting would be ignored. Only the Claude Agent SDK driver (`ClaudeAgent`) asks the host. A custom driver without `capabilities()` is not checked. See [Approvers and ADK confirmation](#approvers-and-adk-confirmation-need-a-driver-that-asks). |
| `EXTERNAL_AGENT_SUBAGENTS_UNSUPPORTED` | `subAgents` on a driver whose `capabilities().subagents` is not `true` (Codex, Claude CLI, fx): the delegation tool never reaches the runtime, so the sub-agents would never be called. Only the Claude Agent SDK driver (`ClaudeAgent`) exposes them. A custom driver without `capabilities()` is not checked. See [Sub-agents need a driver that exposes them](#sub-agents-need-a-driver-that-exposes-them). |
| `EXTERNAL_AGENT_READ_ONLY_TOOL_UNKNOWN` | A `readOnlyTools` entry that is empty, listed twice, names no direct tool (when `tools` has no toolset), or names two or more direct tools. |
| `EXTERNAL_AGENT_TOOL_NOT_READ_ONLY` | The agent's **own** mode is `read-only` and a direct tool is not in `readOnlyTools`. Add it if it has no side effects, or remove it. |

The checks run in that order, so a typo in `readOnlyTools` is reported as
unknown before an undeclared tool. Toolsets are listed only at run time, so
they are not checked at construction.

When the run is under a `read-only` policy it inherited (for example a
`workspace-write` child of a `read-only` coordinator), hiding the tools is the
designed narrowing, so the agent still builds. The run reports what it hid, in
three places:

- **A warning, always.** One warning per run with the code
  `EXTERNAL_AGENT_TOOLS_HIDDEN` names the hidden, ambiguous and unmatched
  tools. It is logged when the tools are resolved, so it does not depend on how
  the run ends (a driver error, a pause, a run without a final event) or on
  tracing. An ambiguous name also gets its own `ADK_TOOL_AMBIGUOUS_SKIPPED`
  warning.
- **The final event**, when the run completes: `customMetadata.externalAgentTools`
  (on the last error event when there is no final text). A run that fails,
  pauses or ends without a completion has no event copy.
- **The span**, when tracing is on: the attributes
  `gcp.vertex.agent.external_agent.tools.hidden`, `.ambiguous` and
  `.unmatched_read_only`.

```ts
{ hidden: string[]; ambiguous?: string[]; unmatchedReadOnlyTools?: string[]; reason: "read-only" }
```

The names are original names, sorted. Nothing is set when nothing was hidden.

**A `readOnlyTools` entry declares one tool.** If a toolset can add a tool with
the same name (an MCP server that grows a `get_component` that writes), the
declaration is void at run time: neither tool is exposed and the run reports
the name as `ambiguous`. Give read-only tools names that are unique across the
agent's tools and toolsets, or filter the toolset. Edge cases: a toolset whose
`getTools()` fails adds nothing to the count, so a listed direct tool stays
exposed; a tool the bridge would skip anyway (an in-model tool, a tool with no
declaration) still counts, so it makes the name ambiguous. That fails closed.

Read-only MCP servers follow the same model: the host's declaration
(`readOnly: true` with a `tools` list) is the attestation, and the guard
enforces it as an allowlist.

### Confirmations compared with ADK

A tool's `requireConfirmation` and a `toolContext.requestConfirmation()` call
go through the agent's `confirmation` option (an approver, or
`confirmation: { adk: true }` for ADK's protocol). With ADK's protocol the
agent emits an `adk_request_confirmation` call and ends the invocation, as an
`LlmAgent` does, with these differences:

- **Ids.** `originalFunctionCall.id` is an id the bridge generates for the
  call, not the id of a function call event in the session, and
  `originalFunctionCall.name` is the exposed name.
- **Hint and payload.** For `requestConfirmation()`, the tool's own hint is
  kept. For `requireConfirmation`, the hint is
  `Please approve or reject the tool call <name>().`, and for a runtime's own
  permission prompt (a built-in tool under `ask`), the prompt's title or
  `The agent wants to run <tool>. Approve or reject this call.` The
  `toolConfirmation.payload` of the request is always the bridge's
  `{ toolName, description?, reason? }`, not a payload the tool passed. The
  human's answer may carry its own `payload`, which the tool gets in
  `toolContext.toolConfirmation` when it runs again.
- **Matching.** ADK runs the original call again itself. Here the runtime has
  to make the call again on the answer turn, and the answer applies to the
  first call with the same tool name and the same arguments (key order does
  not matter), once. An approved call that the runtime does not make again
  ends the turn with `EXTERNAL_AGENT_CONFIRMATION_UNUSED`.
- **One request per turn.** The turn pauses on the first request; any other
  call that needs a confirmation in the same turn is denied with
  `Another confirmation is already pending.`
- **Answers are checked.** An answer counts only on the turn it is sent and
  only for a request this agent emitted; a forged id or a re-sent answer is
  ignored.

## Extra args

`ClaudeCliDriver` and `CodexCliDriver` place `args` after the flags they set
from the policy, so an entry could override them. The constructor refuses
such an entry with `EXTERNAL_AGENT_OPTION_UNSUPPORTED` unless the driver is
built with `allowPolicyOverrideArgs: true`. It also refuses an entry that
would widen the run another way:

| Driver | Refused besides the policy flags |
|---|---|
| `ClaudeCliDriver` | `--agents` and `--agent` (a subagent definition carries its own tools, permission mode, MCP servers and hooks), `--plugin-url`, `--permission-prompts`, `--worktree`/`-w` (the session root moves to the repository's `.claude/worktrees`, outside a working directory below the repository root), `--remote-control`, `--cloud`, `--teleport` and `--environment` (the session runs or is driven somewhere else), `--managed-settings-in-initialize` and `--initialize-fields` (managed settings, settings or denied tools come from an initialize request instead of the driver's flags), `--hold-repository-while-parked` (a parked checkout keeps its own MCP servers, plugins, hooks and credential helpers). |
| `CodexCliDriver` | `--approve-for-me` and its hidden alias `--not-so-yolo`, `--dangerously-bypass-hook-trust`, `--ignore-rules` (the user and project execpolicy `.rules` files, with their forbidden commands and network rules, are not loaded), `--worktree` (the working root moves under `CODEX_HOME`), `--remote` and `--remote-auth-token-env` (the session runs on an existing app server, under its sandbox and approvals), a `-c` override of `approvals_reviewer`, `default_permissions`, `permissions` or `agents` (agent roles load their own config files), and a positional word (see below). |

A cluster of one-letter flags is split the way the CLI parses it, so `-pw`
(Claude) and `-hs danger-full-access` (Codex) are refused too, while a flag
that takes a value keeps the rest of the cluster as its value (`-nwork`).

`CodexCliDriver` also refuses a positional word in `args`: an entry that
does not start with `-` and is not the value of the option before it, and
the entries `-` and `--`. `codex exec` would read the word as a subcommand
(`review`, `resume`, `fork`, `help`), which runs another mode than the one
the driver starts, or as the prompt. An option's value is still allowed
(`-o last.txt`, `--color never`). `-i`/`--image` takes one value per entry
in the driver's check, so repeat it for several images (`-i a.png -i
b.png`). A value flag as the last entry (`args: ["-o"]`) is not refused:
the next entry is the driver's `--`, which `codex exec` never takes as a
value, so the run stops at start with a usage error ("a value is required")
before any model turn. `--ignore-user-config` is allowed: it only stops Codex from loading
`$CODEX_HOME/config.toml`, and the driver sets the policy with flags and
`-c` overrides either way. With `--ignore-rules` refused, Codex loads the
project's execpolicy `.rules` files too. They are in the workspace, so an
agent that can write there can change them for a later run; whether a rule
there can loosen the policy, and not only tighten it, was not checked.

`CodexSdkDriver` takes no `args`: the SDK builds the `codex exec` argv
itself, and the prompt goes to stdin. The one value it places as its own
argv entry is the thread id after `resume`, and `codex exec resume` reads
an entry that starts with `-` as an option
(`--dangerously-bypass-approvals-and-sandbox` would parse). The driver
refuses a thread id that starts with `-`, from `runtimeSession.id` or from
session state, with `EXTERNAL_AGENT_OPTION_UNSUPPORTED` before anything
starts. `ClaudeAgentSdkDriver` is not affected: its SDK passes the session
id as `--resume=<id>`.

The list is a denylist: a flag a later CLI adds is not on it. It was
reviewed against Claude Code 2.1.332 and codex-cli 0.172.0, with
`@anthropic-ai/claude-agent-sdk` 0.3.332 (bundling Claude Code 2.1.332) and
`@openai/codex-sdk` 0.172.0 (bundling `@openai/codex` 0.172.0) installed.
This review compared the option definitions in the bundled binaries with
those of the previous review (Claude Code 2.1.319, codex-cli 0.167.2), not
a run of each `--help`. A test fails when the installed SDKs, the CLIs they bundle or the
peer ranges in `package.json` change, so the list is reviewed again on each
bump. Two limits remain:

- The CLI drivers run the `claude` or `codex` they find (or the `command`
  you set), not the SDK's bundled copy, and nothing checks its version. A
  newer CLI can accept a widening flag the list does not know. Pin the CLI
  version you run to one the list was reviewed against, or review its
  `--help` before upgrading.
- The default Claude tool lists do not include `Agent` (`Task`), so the
  built-in subagents (`general-purpose`, `Explore`, ...) cannot start. When
  `tools` adds `Agent`, the driver passes `--tools` and `--disallowedTools`
  as usual, but whether a built-in subagent stays inside them, the
  permission mode and the sandbox has not been verified against a live run.
  Do not offer `Agent` under `read-only`, `allowedPaths` or another
  restrictive policy until that is verified.

Both Codex drivers also pin `approvals_reviewer="user"` outside
`full-access`. With codex-cli 0.167.0, `approvals_reviewer = "auto_review"`
in `~/.codex/config.toml` turns `--ask-for-approval never` into
`on-request` with a model reviewer, which could grant a command outside the
sandbox.

### Planned changes

0.8 is planned to replace the denylist with an allowlist of known-safe
flags. Every other flag in `args` would then need
`allowPolicyOverrideArgs: true`, as a policy flag does today. Flags that set
or route the model stay refused even with the opt-in, as in 0.7.0 (see
[Model](#model)). This is not in 0.7.0, and the 0.7.0 behavior above stays as
it is.

It would break a host that passes a flag outside the allowlist in the `args`
of `ClaudeCliDriver` or `CodexCliDriver`. A host that passes no `args` is not
affected. Set the model, the turn limit and the system prompt through the
driver options (`model`, and `maxTurns` and `systemPrompt` on
`ClaudeCliDriver`), not through `args`.

What to do now:

- List the flags you pass in `args`.
- If a flag you need would be refused, open an issue in the repository naming
  the flag and the CLI version, so it can join the allowlist.
- Or build the driver with `allowPolicyOverrideArgs: true` knowingly: the
  CLI's handling of a repeated flag then decides, and the run may not keep
  the policy.

## Model

On the built-in drivers, the driver's `model` option is the only model id the
bridge sends, and no `args`, `config` or forwarded environment variable may
set, remap or route the model, except the host configuration listed here.
Host configuration that the run deliberately loads can still change the model
the runtime uses: Claude settings sources under `inheritHostConfig` or
`settingSources`; `--settings`, `--setting-sources`, `--agent`, `--agents`,
`--plugin-dir` and `--plugin-url` passed in Claude CLI `args` under
`allowPolicyOverrideArgs`; the Codex config home and a trusted workspace's
`.codex/config.toml`. Where the runtime reports the model
it started with, the run's events show it. A `fallbackModel` switch or an
alias remap may not show there (see "Residuals" below).

### The `model` option

Every built-in driver takes `model` and checks it when it is built. A model
id is a string of 1 to 256 characters, without whitespace or control
characters, that does not start with `-`. Anything else throws
`ExternalAgentPolicyError` with `EXTERNAL_AGENT_MODEL_INVALID`; `""` is no
longer dropped for the default model. The CLI drivers send it joined to its
flag (`--model=<id>`), so it is never read as a flag. The driver's `model`
getter returns it, and `ExternalAgent` writes it to `gen_ai.request.model`.

The model checks are the one deliberate exception to how drivers report bad
options: other invalid values (for example `maxTurns`) still throw
`InputValidationError`.

`requireExplicitModel: true` refuses a driver without a `model`, and a model
that lets the runtime choose, with `EXTERNAL_AGENT_MODEL_REQUIRED`. The
aliases are compared without regard to case:

| Driver | Refused aliases |
|---|---|
| `ClaudeAgentSdkDriver`, `ClaudeCliDriver` | `default`, `best`, `opusplan`, `opusplan[1m]` |
| `CodexSdkDriver`, `CodexCliDriver` | none |

Plain aliases (`opus`, `sonnet`, `haiku`, `fable`, `opus[1m]`) stay allowed
for `model`. The two Claude drivers also need `smallFastModel` under
`requireExplicitModel`, and it must be a full id (see
[The small/fast model](#the-smallfast-model-claude)).
Recommended for hosts: set `requireExplicitModel: true`, and use full model
ids (`claude-opus-5-5`, not `opus`), so a model the runtime replaced shows as
a requested id that differs from the reported one.

`reportsResolvedModel` on a driver says whether the runtime reports the model
it ran. It is `true` for the two Claude drivers (the `system/init` model on
`started`, and the `result` model on `completed`) and `false` for Codex,
which reports no model. `ClaudeCliDriver` emits `started`
with the first output line, so it can carry the init model; its timestamp is
still the start of the run, and it is still the first event on every path.

`ExternalAgent` turns this into `customMetadata.externalAgentModel` on the run's
final event (or its last error event when the run has no final text; partial
events never carry it):

| `status` | When | `resolved`, `modelVersion` |
| --- | --- | --- |
| `reported` | `reportsResolvedModel` is `true` and `completed.model` or `started.model` is a non-empty id | the reported id |
| `not-reported` | `reportsResolvedModel` is `true` and neither event carried an id | absent |
| `unsupported` | `reportsResolvedModel` is not `true`, or the run's `started` has `modelRouting: "plan-mode"` | absent, whatever the events carry |

`externalAgentModel` also carries what the run billed:

| Field | Meaning |
|---|---|
| `smallFast` | the driver's `smallFastModel` pin, when set |
| `used` | every model the run billed, sorted. It is the keys of `usage.byModel`; a run with one billed model has no `byModel`, so a driver with `reportsResolvedModel: true` contributes the model of its `completed` event instead (a routed plan-mode run does not). With neither, `used` is absent: the run's models are unknown (Codex). A model the Claude drivers filled from `system/init` because the result had no `modelUsage` (`completed.modelFromInit`) is a guess, not billing: it counts for `resolved` only, and `used` stays absent |
| `unexpected` | the entries of `used` that are none of `requested`, `resolved` or `smallFast`, sorted. Present exactly when `used` is. It is never an error: the run already ran and was billed |
| `warnings` | `["UNEXPECTED_MODEL"]`, only when the driver has `requireExplicitModel` and `unexpected` is not empty |

The same values go to the `gcp.vertex.agent.external_agent.model.small_fast`,
`gcp.vertex.agent.external_agent.models.used` and
`gcp.vertex.agent.external_agent.models.unexpected`
span attributes (`unexpected` only when not empty), and a workflow step's
`result.models` gets the union as `used` and `unexpected`, and is `unknown`
when any external run in it reported no `used`. Comparison is exact string
equality: pass full ids, because an alias in `requested` or `smallFast`
matches nothing in `used`.

`requested` is the driver's `model`, when it has one. A mismatch between
`requested` and `resolved` is a reliable signal only for a **full model id**:
an alias such as `opus` always differs from the full id the runtime reports.
Loaded Claude settings can replace the start model, and a `fallbackModel`
switch in the middle of a run shows only in `usage.byModel`.

#### Reports under delegation

When an `ExternalAgent` delegates to a sub-agent (`subAgents`, through the
bridge's delegation), each sub-agent's own `externalAgentModel` and
`externalAgentTools` reports ride on **that sub-agent's final event** in the
host stream, with `author` set to the sub-agent's name. The reports are not
merged: the coordinator's report describes the coordinator's run only, and a
host that wants the whole picture reads the report of every author. The run's
`models` (and a workflow step's `result.models`) are the exception: they count
every run that reported, so they now include the sub-agents' `used` and
`unexpected`. The bridge keeps
those two keys only; the rest of a sub-agent event's `customMetadata` is still
stripped so the timeline looks like a native transfer.

Two limits:

- With the default `delegation: { finalAnswer: "subagent" }` the coordinator's
  closing text after a delegation is dropped from the timeline, and its report
  has no event to ride on. Use `finalAnswer: "coordinator"` when the host needs
  the coordinator's own report.
- A sub-agent run through ADK's `AgentTool` returns text only; its reports
  never reach the host. Use `subAgents`, as the permission model already
  requires.

### Model-setting `args` and `config`

These are refused when the driver is built with
`EXTERNAL_AGENT_MODEL_OVERRIDE`, **even with `allowPolicyOverrideArgs`**:

| Driver | Flags | Config keys (`-c`/`--config`, or the SDK `config` object) |
|---|---|---|
| `ClaudeCliDriver` | `--model`, `--fallback-model` | - |
| `CodexCliDriver` | `--model`/`-m`, `--oss`, `--local-provider`, `--profile`/`-p` | `model`, `model_provider`, `model_providers`, `oss_provider`, `openai_base_url`, `chatgpt_base_url`, `model_catalog_json`, `model_catalog_url`, `profile`, `profiles` |
| `CodexSdkDriver` | - | the same keys, at any depth of `config` (`{profiles: {x: {model}}}`), quoted (`{'"model"': …}`) or dotted (`{"model_providers.x": …}`) |

Flags are matched in every spelling (`--model x`, `--model=x`, `-mx`, a
cluster such as `-hm x`). A key covers the keys below it (`profiles.x.model`).
Beyond that list, **any config key that contains `model`** (any case, at any
depth: `review_model`, `auto_review_model_override`, `agents.y.model`) is
refused, except the whole-key tuning keys that never choose a model:
`model_reasoning_effort`, `model_reasoning_summary`, `model_verbosity`,
`model_context_window`, `model_auto_compact_token_limit` and
`model_auto_compact_token_limit_scope`. The rule also refuses a config key
that only contains `model` by chance, such as an MCP server named
`model-registry` under `mcp_servers.`: rename the server. Without the
opt-in, `--profile`/`-p`, `profile` and `profiles` are refused by the policy
check first, with `EXTERNAL_AGENT_OPTION_UNSUPPORTED`.

The Codex SDK driver's own `baseUrl` and `apiKey` options are not refused:
they are endpoint and credential choices the host makes on purpose, not model
ids.

The tables were reviewed against Claude Code 2.1.332 (the CLI the Agent SDK
bundles) and codex-cli 0.172.0; the version-bump test covers them with the
policy flag lists.

### Model variables in the environment

A run whose child environment would carry a model variable (compared
without regard to case) is refused before anything starts: `started`, an
`EXTERNAL_AGENT_MODEL_OVERRIDE` error that names the variable (never its
value), and `completed` with `exitCode: 1`.

| Driver | Refused |
|---|---|
| Claude (SDK and CLI) | any variable whose name contains `MODEL` (any case), `CLAUDE_CODE_CLIENT_DATA_URL`, and every `CLAUDE_CODE_3P_*` variable |
| Codex (SDK and CLI) | `OPENAI_BASE_URL`, `CODEX_OSS_BASE_URL`, `CODEX_OSS_PORT` |

The Claude rule is a pattern, not a list, because each Claude Code release adds
variables (`CLAUDE_CODE_MODEL_CATALOG`, `ANTHROPIC_CUSTOM_MODEL_OPTION*`,
`CLAUDE_CODE_AUTO_MODE_MODEL`, ...). A drift test
(`tests/agents/driver/model-env-drift.test.ts`) reads the Claude Code binary
bundled with `@anthropic-ai/claude-agent-sdk` and fails when it names a model
variable the rule does not refuse, so a Claude Code upgrade cannot leave a
silent gap. The one reviewed exception is a **region** variable:
`ANTHROPIC_SMALL_FAST_MODEL_AWS_REGION` selects the AWS region of the small
model and never the model id, so a Bedrock host can still place the pin's
region. The `VERTEX_REGION_CLAUDE_*` variables do not match the pattern and
stay allowed for the same reason. Under Bedrock or Vertex, the ids in `used`
may be the provider's own (inference profiles), so "a full id" means the id
the runtime reports under that provider; this was not verified, because there
is no Bedrock or Vertex account to test with.

The built-in providers forward none of them. Only a custom provider whose
`envAllowlist` names one can, and the check comes before every other
pre-spawn refusal. The driver's own `smallFastModel` pin is added after the
check, so a host can never forward `ANTHROPIC_SMALL_FAST_MODEL` itself.

### The small/fast model (Claude)

Claude Code sends some calls to a second, small model instead of the main one.
In Claude Code 2.1.319 these are traced to it: WebFetch's page processing
(`web_fetch_apply`, in the default tool set), the tool-use summary, the
conversation summaries, `mcp_datetime_parse`, the bug-report title,
`extract_memories_first_look`, the artifact comment triage, the plugin
classifier, and `web_search_tool` when its feature flag is on. These were not
traced: `compact`, `generate_session_title`, `agent_summary`, `away_summary`,
`prompt_suggestion`, `hook_prompt` and `side_question`.

`smallFastModel` on `ClaudeAgentSdkDriver` and `ClaudeCliDriver` pins it. The
driver sets `ANTHROPIC_SMALL_FAST_MODEL` in the child environment after the
model environment check, and does not set `ANTHROPIC_DEFAULT_HAIKU_MODEL`,
which would also remap the `haiku` alias for the main model and the
sub-agents. Pinned, the runtime's helper fallback chain is off: it calls
exactly that model. The grammar is the one of `model`
(`EXTERNAL_AGENT_MODEL_INVALID`).

- With `requireExplicitModel`, `smallFastModel` is required
  (`EXTERNAL_AGENT_MODEL_REQUIRED`) and must be a **full model id**: `haiku`,
  `sonnet`, `opus`, `fable`, `default`, `best` and `opusplan`, with or without
  a `[…]` suffix, are refused, because the small model has no `resolved` field
  to absorb an alias. Without `requireExplicitModel` an alias is accepted and
  shows up in `unexpected`.
- Not pinned: the quota and key-check probes of a first-party subscription
  login (they are tiny and use a built-in haiku id), and an organization
  `deniedModels` policy, which replaces a denied pin with the main model. Both
  show in `used` when the runtime bills them.
- `requireExplicitModel` with `inheritHostConfig: true` or a non-empty
  `settingSources` **reports, it does not enforce**. Host settings `env` can
  replace the pin and remap the main model, and the run shows that only in
  `used` and `unexpected`. For an enforced pin, keep the default isolated mode.
- Through the workflow factory, pass `config.smallFastModel`. The run spec has
  no field for it in 0.7.0: the host maps its spec to `smallFastModel` itself.

**Reporting.** `externalAgentModel.used` lists every model the run billed and
`unexpected` the ones nobody asked for (see the field table above). `used`
comes from `usage.byModel` when the runtime reported two or more models; for a
single billed model the Claude drivers put it on `completed.model`, and
`ExternalAgent` uses that for a driver with `reportsResolvedModel: true`. A
model the drivers filled from `system/init` because the result had no
`modelUsage` is flagged (`completed.modelFromInit`) and never counts as
billed. A driver or run with none of these has no `used`, and its workflow
step is `unknown`.

### Residuals

- **Codex host config.** `CODEX_HOME` and `HOME` are forwarded, so the host
  `config.toml` still decides the provider and endpoint (`model_provider`,
  `model_providers`, `openai_base_url`), and, without `model`, the model.
  Codex reports no model, so nothing in the run's events confirms it.
- **Codex project config.** Codex 0.167.0 also reads `.codex/config.toml` in
  a trusted workspace, and ignores some keys there. Which provider and
  endpoint keys it accepts from that file was not checked. The file is in the
  workspace, so the agent can write it for a later run.
- **Claude agents and plugins you pass** (`--agent`, `--agents`,
  `--plugin-dir`, `--plugin-url` under `allowPolicyOverrideArgs`): a
  main-thread agent whose `model` is not `inherit` switches the session's
  model, and a plugin can bring such an agent (or a skill with a `model`).
  So the model that runs may not be `model`. Whether `system/init` then
  names the agent's model was not checked against a live CLI.
- **Claude settings you load** (`inheritHostConfig`, `settingSources`,
  `--settings`/`--setting-sources` under `allowPolicyOverrideArgs`) can remap
  aliases (`env.ANTHROPIC_DEFAULT_*_MODEL`), restrict models
  (`availableModels`) or add a `fallbackModel`. Managed (policy) settings
  always load, even when the run is isolated. A replaced start model shows on
  `started` only when `model` is a full id: with an alias the reported id
  always differs. A `fallbackModel` switch happens mid-run and shows only in
  the usage per model.
- **Claude server-side substitution** (organization model lists, entitlement
  and refusal fallbacks) can replace an explicit `--model`; a mid-run switch
  shows only in the usage per model.
- **Codex helper models** (`review_model`, `auto_review_model_override`, the
  compact fallback and the hosted image tool models) cannot be pinned beyond
  the refused override keys, and Codex usage has no per-model breakdown, so
  they are not reported (`used` is absent, the step is `unknown`).
- **Helper models and subagents** run other models: Claude's WebFetch helper
  and `Agent`/`Task` subagents (they show only in the usage per model), and
  Codex's `review_model` and subagent model (`agents.default_subagent_model`,
  reachable only through the policy key `agents` under
  `allowPolicyOverrideArgs`), which Codex does not report.

## fx

`FxAgent` runs `fx ask --json --no-color --model <id>` (reviewed against fx
0.0.16; `--no-save` with `persistSession: false`, see
[Multi-turn sessions](#fx-multi-turn-sessions)) with the prompt on stdin,
never in argv. `--system` is never
sent: it replaces fx's base prompt, so the instruction goes inside the stdin
prompt. The child environment is `PATH`, `HOME`, the credential keys
`AI_GATEWAY_API_KEY` and `VERCEL_OIDC_TOKEN`, and the variables the driver
sets: `FX_PERMISSION_MODE`, `FX_AUTO_UPGRADE=0` and `NO_COLOR=1`.

fx has no sandbox, no read-only mode, no path confinement and no network
block. The driver refuses what it cannot enforce, as events, before anything
starts:

| Policy mode | fx | Verdict |
|---|---|---|
| `read-only` | none | Refused with `EXTERNAL_AGENT_OPTION_UNSUPPORTED`: fx has no read-only mode. |
| `ask` (default) | `FX_PERMISSION_MODE=ask`, no flag | The first write or shell command ends the run with exit 1 (`FX_CLI_PERMISSION_REQUIRED`), unless the user's fx permission rules in `~/.fx/settings.json` allow it: a rule that allows `bash` or `edit` runs the action without a prompt, and the driver cannot turn those rules off. The blocked action does not run; reads and earlier actions may have run. A project `.fx.json`, which the agent can write between runs, also sets fx settings for the run (it cannot define permission rules). |
| `workspace-write` | `--auto` | Refused with `EXTERNAL_AGENT_OPTION_UNSUPPORTED` unless the driver has `allowUnsandboxedShell: true`. fx `auto` mode runs shell work and writes beyond the workspace, and asks a reviewer model to hold clearly harmful actions. That reviewer's cost is not in `usage`. |
| `full-access` | `--full-access` | Only for this mode, and only with `allowNetwork: true` or `allowUnenforcedNetwork: true`. `--yolo` is never sent. |

Other refusals:

- **Network.** Every run without `allowNetwork: true` is refused with
  `EXTERNAL_AGENT_NETWORK_UNENFORCEABLE` unless the driver has
  `allowUnenforcedNetwork: true`: fx's shell is not sandboxed, it has web
  tools, and every run loads the MCP servers of the user's profile.
- **Paths.** `allowedPaths`, `readPaths` and the path bounds are refused with
  `EXTERNAL_AGENT_PATHS_UNENFORCEABLE` unless the driver has
  `allowUnenforcedPaths: true`. Then each `allowedPaths` entry becomes a global
  `--add-dir` (before `ask`), which widens what fx reaches and confines
  nothing. An entry that is not an absolute path (`rel/dir`, `-rf`, an empty
  string) is refused with `EXTERNAL_AGENT_OPTION_UNSUPPORTED`, and fx is not
  started.
- **Host configuration.** fx always reads the user's `~/.fx` rules, skills and
  MCP servers and the project's `AGENTS.md`, and `FX_HOME` does not isolate
  them on 0.0.16. A run without `inheritHostConfig: true` is refused with
  `EXTERNAL_AGENT_OPTION_UNSUPPORTED`. A project `.fx.json` in the working
  directory also sets fx settings for the run, and the agent itself can write
  that file between runs; per the fx docs it cannot define permission rules
  (<https://fx.sh/docs/configure-fx/permissions.md>).
- **Model.** `requireExplicitModel` defaults to `true` for fx: without
  `--model` fx silently runs the model saved in the user's settings.
  `FX_MODEL` and `FX_PROVIDER` in the run's environment are refused with
  `EXTERNAL_AGENT_MODEL_OVERRIDE`. fx model ids are `provider/model` and no
  router alias is known.
- **Effort.** `effort` is sent as `--effort`. fx accepts any level without an
  error and runs an unknown one at the model default, so only the syntax is
  checked.
- **Extra `args`.** Only flags go in `args`. An entry that is not a flag and
  does not follow a flag that takes a value (`--add-dir <path>`) is refused with
  `EXTERNAL_AGENT_OPTION_UNSUPPORTED`: fx would read it as the prompt and
  ignore stdin. The refusal names `args` and the entry's index, never more than
  its first 40 characters. The flags the driver sets from the policy or its
  options, or that choose the permission mode, configuration or timeout, need
  `allowPolicyOverrideArgs: true`: `--auto`, `--full-access`, `--yolo`,
  `--prompt-permissions`, `--permission-mode`, `--ask`, `--timeout`,
  `--profile`, `--provider-order`, `--provider-strict`,
  `--no-provider-strict`, `--add-dir`, `--no-additional-dirs`,
  `--context-limit` and `--quiet`. Never allowed, even with
  `allowPolicyOverrideArgs`: `--model` and `--provider` (both as
  `EXTERNAL_AGENT_MODEL_OVERRIDE`: they change which model answers), and, as
  `EXTERNAL_AGENT_OPTION_UNSUPPORTED`, `--image`, `--fast`, `--ultrafast` (not
  supported: no image input, and the faster tiers cost more than `usage` shows),
  `--effort`, `--system` (it replaces fx's base prompt; the instruction goes
  inside the stdin prompt), `--json`, `--no-save` (the driver sets it with
  `persistSession: false`), `--no-color`, `--config` (a key such as `provider` or `model` would change
  which model answers), `--` and a lone `-` (fx would read what follows, or
  the `-`, as the prompt and ignore stdin) and the session flags `--resume`,
  `--resume-id`, `--resume-last`, any `--resume-<id>`, `--continue`, `-c` and
  `-r`. A lone `-` is accepted only as the value of a flag that takes one
  (`--add-dir -`). Every flag is refused in the `--flag value` and the
  `--flag=value` form, and a cluster such as `-vc` is split first. The refusal
  names the entry; use the matching driver option or policy field instead.
- **Boolean options.** `requireExplicitModel`, `allowPolicyOverrideArgs`,
  `allowUnenforcedNetwork`, `allowUnenforcedPaths`, `allowUnsandboxedShell`,
  `inheritHostConfig` and `persistSession` must be `true` or `false`. Anything else (the string
  `"false"`, `0`, `null`) throws `InputValidationError` when the driver is
  built, so an untyped host cannot turn an opt-in on by accident.
- **Sessions.** Sessions persist by default: see
  [Multi-turn sessions](#fx-multi-turn-sessions). `sessionStoreFlush` and
  `sessionStoreLoadTimeoutMs` (the Claude transcript store tuning) are refused
  with `EXTERNAL_AGENT_OPTION_UNSUPPORTED`. With `persistSession: false` a
  `request.runtimeSession` is refused with
  `EXTERNAL_AGENT_SESSIONS_UNSUPPORTED` before fx starts. ADK tools,
  `confirmation` approvers and `subAgents` are refused by `ExternalAgent`
  (`EXTERNAL_AGENT_TOOLS_UNSUPPORTED`, `EXTERNAL_AGENT_APPROVALS_UNSUPPORTED`,
  `EXTERNAL_AGENT_SUBAGENTS_UNSUPPORTED`).

### fx multi-turn sessions

By default (`persistSession: true`, the same default as the Claude and Codex
SDK drivers) fx keeps its transcript between turns of one ADK session:

1. The first turn runs without `--no-save`. fx prints the id of the session it
   created as `session_id` in its JSON result, and the driver saves it in ADK
   session state under `fx_session:<agent name>` (`fxSessionStateKey()`) with a
   `state_delta` event, once, before `completed`.
2. The next turn of the same ADK session runs with `--resume-id <id>` (and no
   `--no-save`). fx 0.0.16 confirmed live: `fx ask --resume-id <id>` works
   without a terminal (stdin not a TTY, JSON output), and the second turn
   remembered the first.
3. The id to resume is, in order: the driver's `resumeSessionId`,
   `request.runtimeSession.id`, then the id in session state. It must be a
   plain token (1 to 128 letters, digits, `_` or `-`, including a leading `-`,
   except the bare tokens `-` and `--`);
   anything else is refused with `EXTERNAL_AGENT_OPTION_UNSUPPORTED` before fx
   starts, because a tool can write session state. The id is passed as the
   argument immediately after `--resume-id`, even when it starts with `-`.
4. The driver owns `--resume*` and `--no-save`: `args` cannot set them, with or
   without `allowPolicyOverrideArgs`.
5. A resumed turn sends the instruction and the newest user turn on stdin, not
   the ADK history: fx already has the earlier turns. The instruction is
   repeated each turn, because `--system` would replace fx's base prompt.

`persistSession: false` keeps the stateless behaviour: every run uses
`--no-save`, nothing is stored or resumed, the driver does not declare
`sessions`, and a `runtimeSession` is refused.

A lost session is an error, never a silent new one. A missing id exits 1 with
the JSON `error` `SessionNotFound` (checked live on 0.0.16, stderr empty); the
driver reports it as `FX_CLI_SESSION_NOT_FOUND` (not recoverable) and does not
start another session, as the Claude drivers do not either. The id stays in
session state, so later turns fail the same way until the host restores the
session or starts a new ADK session.

**Where the transcript lives, and moving it.** fx keeps a session in the
directory `~/.fx/sessions/v2/<id>` (`log.jsonl`, `blobs/` and a `lock` file) of
the host that ran the turn. Checked live on 0.0.16: copying the whole
directory away, restoring the copy and running `--resume-id` returned what the
first turn stored. So a session can move with its whole directory, blobs
included; a copy of `log.jsonl` alone is not enough. Give `sessionStore` to
make this automatic, for example `fxArtifactSessionStore()` (exported from
`adk-llm-bridge/agents`), which keeps the directory as one artifact per fx
session in the run's ADK artifact service (`fx-session.v1.<id>.json`, size
bound `maxBytes`, 64 MiB by default):

- After a turn that reports a session id, the driver reads
  `<HOME>/.fx/sessions/v2/<id>` and calls `save(id, bundle)`.
- Before a resumed turn, when that directory does not exist on this host, the
  driver calls `load(id)` and writes the bundle back. A directory that exists
  is never overwritten. Every path in a bundle is checked and one that leaves
  the session directory rejects the whole bundle before anything is written.
- A store failure is a recoverable `FX_SESSION_STORE_ERROR` event and the run
  goes on; without the store the session stays in `~/.fx` of the host.
- The bundle holds the transcript and tool output of the session in clear
  text. Treat the artifact service as you treat `~/.fx`.

Without a `sessionStore`, the transcript stays in `~/.fx` of the host: a new
host, a wiped home directory or a container without a persistent `~/.fx` gives
`FX_CLI_SESSION_NOT_FOUND`. `FX_HOME` is not used: it does not isolate fx on
0.0.16, so the driver looks in `<HOME>/.fx`.

### fx design decisions

The ten open questions of the fx design, with what the driver does and why.

1. **Default model requirement.** Kept: `requireExplicitModel` defaults to
   `true` for fx only. Without `--model` fx runs the model saved in the user's
   settings, so a run would pay for a model nobody chose.
2. **Host configuration.** Kept: a run needs `inheritHostConfig: true`. fx
   always reads `~/.fx` rules, skills, MCP servers and the project's
   `AGENTS.md`, and the driver cannot turn that off; the opt-in makes the
   exposure a choice, as it is for the other CLI drivers.
3. **Environment allowlist.** Kept: `PATH`, `HOME`, `AI_GATEWAY_API_KEY` and
   `VERCEL_OIDC_TOKEN`, plus the variables the driver sets. More variables
   join only when the fx docs or a live check name them, so no ambient secret
   leaks by guesswork. `HOME` also decides where sessions are found.
4. **Instruction delivery.** Kept: the instruction goes inside the stdin
   prompt and `--system` is never sent, because it replaces fx's base prompt.
   On a resumed turn it is sent again with the new user turn.
5. **`read-only`.** Kept: refused with `EXTERNAL_AGENT_OPTION_UNSUPPORTED`. fx
   has no read-only mode, and `ask` would still run commands fx does not count
   as sensitive, so mapping one to the other would promise too much.
6. **`ask` without a TTY.** Checked live on fx 0.0.16: a write in non-TTY
   `ask` mode is denied and the run ends with exit 1 and the JSON error
   `NonInteractivePermissionRequired`; neither file the prompt asked for was
   created. Kept: `ask` is allowed and reported as `FX_CLI_PERMISSION_REQUIRED`.
   fx does not continue after the denial, so a run can stop before the answer.
7. **Run deadline.** Kept: no timeout option. fx retries provider failures
   forever, so the host passes an `abortSignal` with a deadline; the driver
   sends SIGTERM, then SIGKILL after `killGraceMs`. One cancellation contract
   serves every driver.
8. **Version drift.** Kept as documented, no run-time version probe. The
   installed version was 0.0.16 when checked. The driver sets
   `FX_AUTO_UPGRADE=0`, pins its flags to `FX_CLI_PINNED_FLAGS_REVIEW`, and a
   changed output shape shows as `FX_CLI_NO_RESULT` or
   `FX_CLI_JSON_WITHOUT_EXIT_CODE` instead of a silent wrong answer. A probe
   would add a process per driver and could not tell a compatible 0.0.x from a
   broken one. Sessions add one more fx-internal contract, the `sessions/v2`
   layout; a bundle is restored only into that path.
9. **`workspace-write` as `auto`.** Kept: refused unless
   `allowUnsandboxedShell: true`, with no separate flag. fx `auto` is wider
   than a workspace and adds a reviewer model whose cost is not in `usage`.
10. **ACP or libfx.** Not built; after 0.7.0. ACP would add streaming,
    permission requests and per-session MCP isolation, and libfx would host
    ADK tools in process. Neither changes the CLI driver's contract, so the
    choice waits for real demand for streaming or host tools. Multi-turn
    sessions use the CLI as it is.

What a run reports:

- fx prints one JSON object when the run ends, so there is no streaming and
  the `tool_call` and `tool_result` events arrive after the run
  (`metadata.fx.replayed: true`). fx gives no arguments, ids or times for
  them; the ids are `fx-tool-<n>`.
- A run failed when the process exit is not 0, the JSON `exit_code` is not the
  number `0` (a string, `null`, missing or any other number), or the JSON has an
  `error` field. A failed run reports no `output` event: fx's text (cut to 4096
  characters) is in the `error` event message instead. `completed.exitCode` is
  the process exit when it is not 0, else the JSON `exit_code` when it is a
  non-zero number, else 1. A result whose only problem is an `exit_code` that
  is not a number is `FX_CLI_ERROR` (not recoverable), and the message names
  `exit_code`.
- A stdout line longer than 8 MiB (`FX_CLI_MAX_LINE_CHARS`, fx's own message
  limit) is not parsed: the run ends with `FX_CLI_RESULT_TOO_LARGE` and exit
  code 1, even if fx exits 0.
- Usage has `inputTokens`, `outputTokens`, `cacheReadInputTokens` and
  `cacheCreationInputTokens`. A counter fx reports as `null` is left out.
  There is no `totalCostUsd`: fx reports no dollars.
- fx retries provider failures forever. Pass an `abortSignal` with a deadline;
  the driver then sends SIGTERM, and SIGKILL after `killGraceMs`.
- The version is not checked at run time. fx is `0.0.x` and its flags change
  between releases; the driver sets `FX_AUTO_UPGRADE=0` and the pinned flags
  were reviewed against fx 0.0.16 (`FX_CLI_PINNED_FLAGS_REVIEW`). fx 0.0.16
  rejects shortened flags (`--full`, `--yol`, `--resum`) and other letter
  case (`--Full-Access`), checked 2026-11-11: repeat that check on every fx
  version review.

## Host MCP servers and secrets

An isolated `ClaudeAgent` (or `ClaudeAgentSdkDriver`) loads no host MCP
server. A host that wants the agent to use one declares it with
`mcpServers`. The bridge checks each server, resolves its secrets when the
run starts, and hands the servers to Claude Code over the SDK control
channel (`setMcpServers`) before the first user message. The servers and
their secrets are never on Claude Code's command line, in its environment,
in the prompt, in events or in spans.

```ts
import { ClaudeAgent } from "adk-llm-bridge/agents";

const agent = new ClaudeAgent({
  name: "ui",
  driverOptions: {
    tools: ["Read", "Edit"],
    mcpServers: {
      reui: {
        type: "http",
        url: "http://127.0.0.1:7801/mcp",
        headers: {
          // Minted per run by a host proxy that keeps the long-lived key.
          Authorization: { resolve: () => proxy.tokenFor(runId), prefix: "Bearer " },
          Accept: { public: "application/json" },
        },
        tools: ["search", "get_component"],
        readOnly: true,
      },
    },
    requiredMcpServers: ["reui"],
  },
});
```

`mcpServers` and the value types are `@experimental`. `CodexCliDriver` and
`CodexSdkDriver` take them too ([Codex](#codex-mcp-servers)); the other
drivers have no `mcpServers` option, and passing one throws
`EXTERNAL_AGENT_OPTION_UNKNOWN`.

### Codex MCP servers

`CodexCliDriver` and `CodexSdkDriver` accept `mcpServers` and
`requiredMcpServers`, checked at construction with the same rules (names,
URL grammar, secret literals, at most 16 servers, no `__`). `selectMcpServers`
works for them as for Claude. What differs:

- `type: "sse"` is refused (`EXTERNAL_AGENT_MCP_SERVER_INVALID`): Codex has no
  SSE transport. `requiredMcpServers` must name a declared server. The SDK
  driver also refuses a name set in both `mcpServers` and
  `config.mcp_servers`, and a prebuilt `sdk` client.
- Each server becomes config overrides (`-c key=value` for the CLI,
  `configOverrides` for the SDK), never a secret:

  | Declared | Codex config |
  | --- | --- |
  | stdio `command`, `args` | `mcp_servers.<n>.command`, `.args` (real paths, after the stdio checks) |
  | stdio public `env` | `.env` |
  | stdio secret `env` | `.env_vars` (names only); the value is in the Codex process env |
  | http `url` | `.url` |
  | `Authorization` secret with prefix `"Bearer "` | `.bearer_token_env_var = "ADK_BRIDGE_MCP_<NAME>_TOKEN"` |
  | other secret header | `.env_http_headers` -> `ADK_BRIDGE_MCP_<NAME>_HEADER_<n>` |
  | public header | `.http_headers` |
  | `tools`, `timeoutMs` | `.enabled_tools`, `.tool_timeout_sec` |
  | `requiredMcpServers` | `.required = true` |
  | every declared server | `.default_tools_approval_mode = "approve"` |

- Secrets are read when the run starts (after the other checks), added to
  the run's scrubber, and set only in the Codex process environment. The agent's
  shell does not inherit them: the run sets
  `shell_environment_policy.exclude` to `ADK_BRIDGE_MCP_*` and any stdio
  secret env name (and with `mcpServers` set, `shell_environment_policy` is a
  pinned config key for the CLI's `args`, and a raw `config.shell_environment_policy`
  of the SDK driver is refused; without `mcpServers` both stay yours). Events and thrown errors are scrubbed like Claude's. The
  secret refusal rules of [When a secret is refused](#when-a-secret-is-refused)
  apply with the Codex shell counted as offered; it counts as sandboxed
  (the macOS exemption) unless the policy is `full-access`. That
  exemption was measured for Claude Code's sandbox, and is assumed, not
  measured, for Codex's: use `{ resolve }` and a run with no shell
  access to the host process if that matters to you.
- Network: declared servers are never disabled by the network policy, while
  host-config servers that are not declared still are. An http server off
  loopback needs `allowNetwork: true`
  (`EXTERNAL_AGENT_MCP_SERVER_NETWORK_REQUIRED`); loopback http does not.
  A host-config server with a declared name is refused (Codex merges config
  tables, so host `env_vars`, headers or `command` could mix into the declared
  server), whatever the network policy: with servers declared the run always
  lists the host config, and a failed listing refuses the run
  (`EXTERNAL_AGENT_MCP_SERVER_INVALID`) even with `allowUnenforcedNetwork`.
- The declaration is the approval. `codex exec` cannot ask, so it cancels
  every MCP call it would have to approve ("interactive approval is
  unavailable in exec mode"; `auto` still cancels). The drivers set
  `default_tools_approval_mode = "approve"` for each declared server; the
  `tools` allowlist and the `readOnly` attestation are what bound it.
- Codex runs MCP tools outside its sandbox and the bridge cannot gate single
  calls, so a `read-only` policy takes only servers with `readOnly: true`
  and a `tools` list; use `tools` (`enabled_tools`) to narrow a server.
- The token is read once per run. The host owns OAuth: its `resolve` returns
  a current access token, and a token that expires mid-run is not refreshed.

### Server options

| Option | Types | Meaning |
| --- | --- | --- |
| `type` | all | `"http"`, `"sse"` or `"stdio"`. |
| `url` | http, sse | `http:` or `https:`, no user info. See the network rules below. |
| `headers` | http, sse | Header name to value. |
| `command` | stdio | Absolute path of the server's executable. |
| `args` | stdio | Arguments; see the stdio rules below. |
| `env` | stdio | Variable name to value, added to the server's environment. |
| `tools` | all | The tool names the agent may call. Without it every tool of the server may be called (outside `read-only`). |
| `readOnly` | all | The host states the listed tools do not change anything; needs `tools`. Lets them run under `read-only`. |
| `timeoutMs` | all | Per-request timeout, 1000 to 600000. |

Names follow the run-spec MCP provider id grammar: ASCII letters and digits
in runs joined by one `-` or `_` (no `__`), at most 64 characters, not
`adk_bridge`, unique ignoring case. At most 16 servers.

`mcpConnectTimeoutMs` (1000 to 120000, default 10000) is how long the first
message waits for the servers in `requiredMcpServers`. A required server
that reports `failed`, `needs-auth` or `disabled`, or is not `connected` in
time, ends the run before the message is sent with the recoverable error
`EXTERNAL_AGENT_MCP_SERVER_UNAVAILABLE`. A server that is not required and
fails to connect only logs a warning with that code. `requiredMcpServers`
may name declared servers in isolated mode.

### Values: secret references

Every header and env value says whether it is secret. A bare string is
refused with `EXTERNAL_AGENT_MCP_SECRET_LITERAL`, and so is `{ public }`
under a sensitive name (`Authorization`, and any name containing `token`,
`secret`, `key`, `auth`, `cookie`, `session`, `passw` or `credential`,
ignoring case).

- `{ resolve: (signal) => string | Promise<string> }`, recommended. Called
  once per run, after every other check passed, with a 10 second timeout.
  The value must be at least 8 characters and at most 8192 bytes. Its error text is never shown.
- `{ env: "NAME" }`: read when the run starts from the driver's `env`
  option (the host process environment by default). The variable is not
  passed to Claude Code. Accepted only where the agent cannot read process environments
  (see below).
- `{ public: "value" }`: not secret. No control characters.

`{ resolve }` and `{ env }` take an optional `prefix` (at most 64
characters, for example `"Bearer "`). A missing or empty value ends the run
with `EXTERNAL_AGENT_MCP_SECRET_UNRESOLVED`.

A resolver is only as safe as its source. `{ resolve: () => process.env.X }`
is exposed like `{ env: "X" }`, and a resolver that reads a file or the
keychain is safe only if the agent's shell cannot do the same read. The
robust form is a per-run token minted by a host proxy that keeps the
long-lived credential (see
[host duty 14](workflow-run-spec.md#what-the-host-must-do-at-run-time)).
Put the secret in `Authorization`: Node's `fetch` drops it on a
cross-origin redirect, but keeps custom headers.

### When a secret is refused

A run with a declared secret ends with
`EXTERNAL_AGENT_MCP_SECRET_UNENFORCEABLE`, before any resolver runs, when:

- a value is `{ env }` (or a stdio server's `env` holds any secret) and the
  agent can read process environments: a shell tool is offered, or, on
  Linux, a file-read tool is offered without `allowedPaths` or `readPaths`
  that keep it out of `/proc`. On macOS a shell inside Claude Code's
  no-network sandbox cannot read other processes' environments, so the
  shell term does not apply there; it applies again when the shell runs
  without that sandbox, that is with `allowNetwork: true` (with or without
  `allowedPaths`) or `allowUnsandboxedShell: true`;
- an `{ env }` variable is a name in the driver's
  [`toolEnv`](#tool-environment-claude), a `proxyPassthrough` one included
  (set or not, ignoring case);
- an `{ env }` variable is also in Claude Code's own environment (for
  example a credential variable added to the provider's `envAllowlist`), or a
  resolved value appears in one of that environment's values: Claude Code's
  tools inherit its environment;
- on Linux, a shell tool is offered and `kernel.yama.ptrace_scope` is `0` or
  missing (same-user processes could read the `claude` process's memory);
- on Windows, a shell tool is offered (same-user processes can read process
  memory);
- the run's environment carries a debug switch (`DEBUG`, `ANTHROPIC_LOG`,
  `CLAUDE_DEBUG`, `CLAUDE_CODE_DEBUG*`) that could make Claude Code log
  request headers. Such variables reach the run only through a custom
  provider `envAllowlist`.

The same rules apply under `inheritHostConfig: true` to declared servers.

### Network rules (http, sse)

A loopback server is an IP literal, `127.D.D.D` (no leading zeros) or
`[::1]`, over `http:` or `https:`. Nothing is resolved, so a host name never
counts as loopback. Any other server must be `https:` with a host name or a
public-form address. A URL never has a user, query, fragment or `%`.
`localhost`, `*.localhost`, `0.0.0.0/8`, `127.x` written as a remote name,
non-canonical IPv6 and IPv6 forms that embed IPv4 are refused with
`EXTERNAL_AGENT_MCP_SERVER_INVALID` when the driver is built.

Without `allowNetwork: true`, only loopback servers are accepted; any other
ends the run with `EXTERNAL_AGENT_MCP_SERVER_NETWORK_REQUIRED` before it
starts, and the server is never contacted.

### stdio rules

A stdio server runs on the host, in the agent's working directory. When the
run starts, the bridge resolves its command and path arguments to real paths
and refuses (`EXTERNAL_AGENT_MCP_STDIO_UNSAFE`):

- a command that is not an absolute regular executable, or that is inside
  the working directory, `allowedPaths`, a sandbox temp directory, `/var/tmp`
  or `/dev/shm`;
- a package launcher (`npx`, `npm`, `pnpm`, `yarn`, `bun`, `bunx`, `uv`,
  `uvx`, `pipx`, `deno`);
- arguments that load code or open a debugger: `-m`, `-M`, `-r`, `-e`, `-c`,
  `-p` (alone or attached), any other single-dash argument longer than one
  letter (such as `-Ec<code>`), `--require`, `--import`, `--eval`,
  `--inspect*`, and similar; a relative path argument; a path argument
  inside a directory the agent can write;
- `env` names that load code or change the program: `NODE_OPTIONS`,
  `NODE_PATH`, `PYTHONPATH`, `PYTHONSTARTUP`, `RUBYOPT`, `PERL5OPT`,
  `BASH_ENV`, `JAVA_TOOL_OPTIONS`, `CLASSPATH`, `PATH`, `LD_*`, `DYLD_*`,
  `GIT_*`, and others (matched ignoring case).

Put such setup in a host wrapper script: an absolute script outside the
agent's folders that changes directory, sets its environment and starts the
server. This rule is stricter than a flag list: any clustered single-dash
argument is refused, because `python -Ec<code>` runs code.

### What the agent may call

- A listed tool of a declared server passes the confirmation guard with the
  network off. A tool of the server that is not listed may appear in the
  runtime's listing; a call to it is denied and the run goes on.
- Declared tools are never pre-approved: they go through the guard and
  `canUseTool` like any tool.
- Under `read-only`, only listed tools of a `readOnly: true` server run.
- MCP tools of servers that were not declared are denied, and in isolated
  mode a call to one stops the run with `EXTERNAL_AGENT_ISOLATION_VIOLATED`.

### Scrubbing

The resolved values, and their URL-encoded, base64 and JSON-escaped forms,
are replaced with `[redacted]` in every event, error, warning and
`sessionStore` batch of the run. A `PostToolUse` hook does the same to a
declared server's tool output before the model sees it; output of a shape
the hook does not know is replaced with
`[output withheld: unrecognized shape]`. Claude Code's `stderr`, `debug` and
`debugFile` options are never set.

### Events and spans

`tool_call` and `tool_result` events for `mcp__<server>__<tool>` carry
`metadata.mcp` (`{ server, tool }`, the longest known server name wins), and
the result carries `metadata.durationMs`. Tool spans carry
`gcp.vertex.agent.external_agent.mcp_server`. The Codex SDK driver adds the
same `metadata.mcp` to `mcp_tool_call` items. No server config is ever on an
event or span.

#### MCP call counts and image artifacts

The Claude Agent SDK driver and both Codex drivers (SDK and CLI) report the
run's MCP calls per server in `customMetadata.externalAgentRun.mcpToolCalls`
(`{ [server]: { calls, errors, tools: { [tool]: n } } }`, absent when the run
made no MCP call), counted from the `tool_call` and `tool_result` events with
`metadata.mcp`. The Codex CLI driver's `maxToolEvents` cap drops events from
the stream but not from these counts. The Claude CLI driver does not set
`metadata.mcp` and reports neither.

An image in a tool result (an MCP `{ type: "image", data, mimeType }` block, an
Anthropic `{ type: "image", source: { type: "base64", media_type, data } }`
block, or the same inside a Codex `mcp_tool_call` `result.content`) becomes an
`artifact` event right after its `tool_result`:
`{ type: "artifact", kind: "image", mimeType, data, bytes, sha256, toolCallId,
source: { server?, tool } }`. In the `tool_result`, the image is replaced by
`{ type: "image", artifact: <sha256>, mimeType, bytes }`, so the base64 is not
carried twice. Only `image/png`, `image/jpeg`, `image/webp` and `image/gif`
with valid base64 are taken; any other image block stays as it was. An image
over 8 MiB decoded, or past 32 images in a run, gets no artifact: its
reference has `omitted: "size"` or `omitted: "count"` and no `artifact`, and
one `EXTERNAL_AGENT_ARTIFACT_OMITTED` warning is logged per run.
`externalAgentRun.artifacts` is `{ images }`, the number emitted, plus
`omitted: { size?, count? }` when images were left out by a cap. A host should
then record the run's evidence as incomplete, not as a pass. The secret
scrubber leaves an artifact's `data` alone, on both the Claude and the Codex
drivers (a short secret form can occur in valid base64), and scrubs every
other field, so a secret drawn in a screenshot is not redacted. A tool result
that says it failed (`is_error` or `isError` true) counts as an error even on a
completed item. A `data` string over the size ceiling is not copied.

`ExternalAgent` turns an `artifact` event into an ADK event with
`customMetadata.externalAgentArtifact` (`kind`, `mimeType`, `bytes`, `sha256`,
`toolCallId`, `source`), so a host that only lists evidence never reads the
bytes. The event is never a final response and never carries history bytes:

- With an artifact service on the runner, the image is saved as
  `external-agent/<sha256>.<ext>` (an `inlineData` part, `customMetadata`
  with `source` and `toolCallId`) and the event has no content, only
  `actions.artifactDelta` (`{ filename: version }`). Load it with the artifact
  service.
- Without one, the `inlineData` part rides a `partial: true` event: the runner
  neither persists it nor treats it as final, so a later `LlmAgent` never
  resends the image.

A child process cannot print an `artifact` line, or a `completed` line with
`mcpToolCalls` or `artifacts`; they are dropped.

A child process may print a stdout line that is already shaped like a bridge
event (`output`, `tool_call`, `tool_result`). Its `metadata` object is kept
under `metadata.childMetadata` and reaches the ADK event as
`customMetadata.childMetadata`, never at the top level: a child cannot set or
shadow `costUsd`, `externalAgentModel`, `externalAgentTools`, `title`,
`externalAgent` or any other key the bridge writes. Treat `childMetadata` as
untrusted.

### Transcripts on disk

Agent runtimes keep session transcripts, and a transcript holds each tool
result as the runtime received it. When an MCP server echoes its credential
(in a result, an error, or a large output saved to a side file), the raw
value lands there, even though the bridge redacts it for the model and in
its own events. The bridge can scrub or prevent those files only where it
owns the directory or the runtime's persistence setting. It owns no runtime
home: every driver passes the host's `CLAUDE_CONFIG_DIR`, `CODEX_HOME` or
`HOME` through.

| Driver | Where the runtime writes its transcript | Raw tool results on disk |
| --- | --- | --- |
| `ClaudeAgentSdkDriver` with a declared `{ resolve }` or `{ env }` secret (isolated or `inheritHostConfig: true`) | Nowhere: the driver sets the SDK's `persistSession: false` and blocks the large-output folder (see [Large tool results](#large-tool-results)) | None. A result too large to inline stays inline, truncated and scrubbed |
| `ClaudeAgentSdkDriver` without a declared secret, isolated or `inheritHostConfig: true` | `<config dir>/projects/<project>/<session id>.jsonl`, large outputs in `<session id>/tool-results/`; `<config dir>` is the child's `CLAUDE_CONFIG_DIR`, else `~/.claude` | Yes, in the host's directory |
| `ClaudeCliDriver` | The same Claude Code paths | Yes, in the host's directory |
| `CodexSdkDriver`, `CodexCliDriver` | `$CODEX_HOME/sessions/<year>/<month>/<day>/rollout-<time>-<thread id>.jsonl` (some Codex versions compress it); `CODEX_HOME` defaults to `~/.codex` | Yes, in the host's directory |

With a declared secret, `ClaudeAgentSdkDriver` therefore resumes nothing.
Each turn folds the ADK history (already scrubbed) into its prompt, saves no
SDK session id in session state, and refuses what needs a transcript on
disk: `sessionStore` and `resumeSessionId` (in the constructor) and
`runtimeSession.id` (at run time), each with
`EXTERNAL_AGENT_MCP_SECRET_UNENFORCEABLE`.

#### Large tool results

`persistSession: false` does not cover one file: Claude Code saves a tool
result larger than its inline limit (50,000 characters; an MCP result is
first cut to `MAX_MCP_OUTPUT_TOKENS`, 25,000 tokens by default) to
`<config dir>/projects/<project key>/<session id>/tool-results/` and gives
the model that path. A server that echoes its secret in a large result
would leave it there, and the agent could read the file back. With a
declared secret, `ClaudeAgentSdkDriver` therefore:

1. Picks the session id itself (the SDK's `sessionId`) and, before any
   secret is read, reserves `<config dir>/projects/<project key>/<session
   id>` as an empty read-only file. Claude Code cannot make the session
   folder there, so it keeps the result inline, truncated, where the
   output scrub redacts it. The driver removes the file, and any folder it
   made for it, when the run ends.
2. Sets `ENABLE_MCP_LARGE_OUTPUT_FILES=0` in the child environment, so an
   MCP result too large to inline is truncated rather than saved.
3. Checks that the runtime uses that session: a `PreToolUse` hook denies a
   call whose hook input names another session id or another project
   folder, and the run ends with `EXTERNAL_AGENT_MCP_SECRET_UNENFORCEABLE`,
   as it does when `system/init` reports another session id.
4. Checks that the reserved file is still there, unchanged (an empty
   regular file with the same device, inode and change time), in that
   same hook before every tool call, on every message, and once more
   after the run. An agent that can write the config dir (an unsandboxed
   shell, or a sandbox `allowWrite` or allowed path over it) could remove
   the file to let the next large result reach disk. The next tool call
   is then denied and the run ends with
   `EXTERNAL_AGENT_MCP_SECRET_UNENFORCEABLE`. So a policy that lets the
   agent write the config dir is covered by this check, not a hole in it.
   If a folder took the file's place by the end of the run, the driver
   redacts declared secrets in every regular file under it (links are not
   followed), keeps the folder, and reports its path in the error, so the
   host can inspect and delete it.

**Calls in one batch.** Claude Code runs a turn's tool calls in batches:
consecutive calls that are safe to run together share a batch, and any
other call runs alone (checked on 2.1.319). A `Bash` call is safe to run
with others only when Claude Code classifies its command as read-only, and
an MCP call only when the server marks the tool `readOnlyHint`. `PreToolUse`
runs when each call starts. So a command that deletes the file runs alone,
and the guard sees the result before the next call starts. The window
left is a command that Claude Code wrongly classifies as read-only and that
deletes the file, in the same batch as a large read-only-hinted MCP call:
both pass the guard before either runs. The message and end-of-run checks
still catch it, after the fact: the run fails and the folder is scrubbed
and reported.

The run is refused with `EXTERNAL_AGENT_MCP_SECRET_UNENFORCEABLE` when the
config dir is not an absolute path, when the working directory's project
key is longer than 200 characters (Claude Code then shortens it with a
hash the driver does not reproduce), or when the path exists or cannot be
made. The layout is the one of the Claude Code build the SDK bundles
(checked on 2.1.319); a release that saves large results somewhere else
would need the guard updated.

Also:

- The reserved file also blocks `<session id>/subagents/`, where Claude
  Code keeps subagent transcripts. With a declared secret, the `Agent` tool
  is untested: a subagent may fail, or run without a transcript.
- Two runs in the same working directory can race: one removes the empty
  project folder it made while the other is about to reserve inside it.
  The second run is then refused with
  `EXTERNAL_AGENT_MCP_SECRET_UNENFORCEABLE`; run it again.
- A host killed with `SIGKILL` leaves the empty read-only `<session id>`
  file (and any empty project folder made for it). It holds no data, and a
  new run never reuses the id. Delete such files when convenient.

A per-run `CLAUDE_CONFIG_DIR` that the driver owns and deletes was the
other option. Claude Code keeps working with the host login if
`CLAUDE_SECURESTORAGE_CONFIG_DIR` is set to an empty string, because the
keychain item name then stays `Claude Code-credentials`. It was not chosen:
the large-output file would still exist for the length of the run, where
the agent may read its own session's files, and `inheritHostConfig` needs
the host's config dir.

Everywhere else, the bridge does not know the values. For example, a host
MCP server under `inheritHostConfig` takes its credential from host files.
Treat the runtime's transcript directory as holding raw tool output: keep
servers from echoing credentials, protect the directory like the
credentials, and remove the sessions you do not need.

### Residuals

- **Process memory.** A resolved secret lives in the `claude` process
  memory and, for a stdio `env`, in the server's. On Linux, same-user code
  can read it through `/proc/<pid>/mem` unless `ptrace_scope` is 1 or higher
  (the default on Ubuntu, not on every distribution or container) or the
  sandbox hides the PIDs; hence the refusal above. On macOS, reading another
  process's memory needs debugger privileges.
- **`{ env }`** values still sit in the host process environment for other
  same-user processes outside the run.
- **Transcripts.** Runtimes write raw tool results to their transcripts;
  see [Transcripts on disk](#transcripts-on-disk) for each driver. Only
  `ClaudeAgentSdkDriver` with a declared secret keeps them off disk.
- **Errors from servers.** Claude Code's `PostToolUseFailure` cannot
  replace output, so a credential in a server's error text reaches the
  model; the bridge's events are still scrubbed. Servers must not echo
  credentials, in results or errors.
- **The runtime's own login files.** Under the drivers' login scheme, the
  agent's sandboxed shell can read `~/.claude.json` (and on Linux
  `~/.claude/.credentials.json`). Declared secrets are not written there,
  but other host state in those files is readable.
- **Inherit mode.** With `inheritHostConfig: true`, inherited secrets
  (values in `~/.claude.json`, inherited env) are readable by an agent with
  a shell; they are only kept out of the bridge's outputs. Use isolated
  mode with `mcpServers` when a secret must stay out of the agent's reach.
  A host `PostToolUse` hook can overwrite the redaction there, and an `env`
  block in the host's `settings.json` (for example `ANTHROPIC_LOG`) reaches
  Claude Code without passing the debug-switch check, which sees only the
  environment the bridge builds.
- **Trust in servers.** stdio and remote servers are host-trusted. A stdio
  server may read cwd-relative config the bridge cannot list; use the
  wrapper-script pattern. With the network on there is no per-host
  allowlist.
- **Local binding.** With `allowLocalBinding`, shell commands may reach a
  loopback server directly. The server must check its per-run token, which
  the shell cannot see.

## Credentials

`ClaudeAgent`, `CodexAgent` and `FxAgent` read credentials with
`EnvCredentialProvider`: only the variables in the provider's `envAllowlist`
(for Codex: `CODEX_API_KEY`, `CODEX_ACCESS_TOKEN`, `CODEX_HOME`, and so on)
reach the runtime. `OPENAI_API_KEY` is not in the Codex allowlist on purpose:
an OpenAI key set for other tools on the host does not reach Codex; set
`CODEX_API_KEY` for it. A plain `ExternalAgent` uses `NoopCredentialProvider`,
and the runtime uses its own login state.

A credential provider returns an `env` credential, a `none` credential (the
runtime's own login, the same as `undefined`), or `undefined` (`null` counts
as `undefined`). Any other `kind` (`"custom"`, `""`, `"ENV"`, a missing kind)
ends the turn with `EXTERNAL_AGENT_CREDENTIAL_UNSUPPORTED` before the driver
starts, so the run never falls back to the runtime's login; so does an `env`
that is not an object. The agent reads the credential once and gives the
driver a frozen copy; non-string `env` values are dropped.

`request.runtimeSession.id`, when a caller sets it on a direct driver run, is
the session to resume: the Codex SDK driver prefers it over the thread id
saved in session state; the Claude Agent SDK driver uses its
`resumeSessionId` option first, then `runtimeSession.id`, then session state,
then its own memory; the fx CLI driver uses its `resumeSessionId` first, then
`runtimeSession.id`, then the id saved in ADK session state
(`persistSession: false` refuses it). With a declared MCP secret the Claude Agent SDK driver resumes nothing (see
[Transcripts on disk](#transcripts-on-disk)). `ExternalAgent` never sets it.

### Tool environment (Claude)

A credential is for the model. A variable the agent's tools need (a `gh`
token, a git credential helper, a proxy or a CA bundle) goes through the
`toolEnv` option of `ClaudeAgentSdkDriver` and `ClaudeCliDriver`, so it is
not dressed up as a model credential:

```ts
new ClaudeAgentSdkDriver({
  toolEnv: {
    names: ["GH_TOKEN", "GIT_ASKPASS"], // for example a run spec's `env`
    source: () => acmeSecrets.forRun(), // default: the driver's `env`
    proxyPassthrough: true,
  },
});
```

- **Off by default.** Without `toolEnv` the child environment is exactly
  what it was before the option existed.
- **Only the listed names.** Each name must match the run-spec env grammar
  (`[A-Za-z_][A-Za-z0-9_]{0,127}`) and appear once, compared without
  regard to case (Windows treats `GH_TOKEN` and `gh_token` as one
  variable). Only set, non-empty string values are copied; the source is
  never copied whole. `source` is a record or a function. A function is
  called once per run (two runs that share one request object each call it
  once) and must return a plain object synchronously. The run copies the
  values of its names once, so every check of the run sees the values the
  child gets, even when the source object or the driver `env` changes
  during the run, and a host can mint one token per run. A credential
  variable of the same name, in any case, wins.
- **`proxyPassthrough: true`** also copies `HTTPS_PROXY`, `HTTP_PROXY`,
  `NO_PROXY` (both cases), `SSL_CERT_FILE`, `SSL_CERT_DIR` and
  `NODE_EXTRA_CA_CERTS`: the Codex SDK driver's list without `CODEX_HOME`,
  plus the CA variable Node-based tools read. Like Codex, it reads them from
  the host: the driver's `env`, even when `source` is set (a `source` that
  returns only secrets still gets the host's proxy). A set, non-empty value
  in `source` wins, so a run can use its own proxy. The two spellings of a
  proxy variable (`HTTPS_PROXY` and `https_proxy`, and so on) are one
  variable: when `source` sets either one, neither comes from the host,
  and the spelling `source` leaves unset gets the value of the one it
  sets. So curl, git and Python, which read the lower-case one first, use
  the run's proxy too. This holds when a proxy name is also in `names`
  (for example from a run spec's `env`), in any case: `No_Proxy` is passed
  as `NO_PROXY` and `no_proxy`, never as a third spelling.
- **A `source` function that throws, or returns anything but a plain
  object** (a Promise, `null`, `undefined`, an array), ends the run with
  the non-recoverable `CLAUDE_TOOL_ENV_SOURCE_FAILED` `error` event and
  `completed` (exit code 1), on both drivers. Nothing is spawned, and the
  function is not called again in that run. The event names only the class
  of what was thrown, not its message, which may hold a token.
- **When the source is read:** after the run's policy refusals (and, in the
  CLI driver, its abort check), just before the child environment is
  built. A run that is refused or already aborted does not call the
  function, so it mints no token it would not use. `buildEnv(request,
  snapshot)` is the environment the child gets: a subclass that overrides
  it changes the spawned environment, and a call without `snapshot` reads
  the source again.
- **Refused when the driver is built:**
  - a name that breaks the grammar or repeats: `InputValidationError`;
  - a model name (the rule of
    [Model variables in the environment](#model-variables-in-the-environment)):
    `EXTERNAL_AGENT_MODEL_OVERRIDE`;
  - a debug switch (`DEBUG`, `ANTHROPIC_LOG`, `CLAUDE_DEBUG`,
    `CLAUDE_CODE_DEBUG*`): `EXTERNAL_AGENT_OPTION_UNSUPPORTED`;
  - a name the driver sets or the runtime reads itself (`PATH`, `HOME`,
    `USER`, `SHELL`, `XDG_CONFIG_HOME`, `TMPDIR`,
    `ENABLE_MCP_LARGE_OUTPUT_FILES`, `ENABLE_TOOL_SEARCH`,
    `MAX_THINKING_TOKENS`, `MAX_MCP_OUTPUT_TOKENS`, `BASH_DEFAULT_TIMEOUT_MS`,
    `BASH_MAX_TIMEOUT_MS`, `BASH_MAX_OUTPUT_LENGTH`, `USE_BUILTIN_RIPGREP`,
    `ANTHROPIC_*`, `CLAUDE_*`, `DISABLE_*`, `MCP_*`, `OTEL_*` (telemetry
    exporters), `NODE_*` except `NODE_EXTRA_CA_CERTS` and `NODE_AUTH_TOKEN`
    (so `NODE_ENV`, `NODE_OPTIONS`, `NODE_PATH` and
    `NODE_TLS_REJECT_UNAUTHORIZED`, which would turn off TLS checks on the
    model traffic), `BUN_*` (the runtime of the Claude Code binary:
    `BUN_INSPECT` opens an inspector, `BUN_CONFIG_VERBOSE_FETCH` logs
    request headers), `UV_*`, `LD_PRELOAD`, `LD_LIBRARY_PATH`, `LD_AUDIT`,
    `DYLD_*`): `EXTERNAL_AGENT_OPTION_UNSUPPORTED`.
- **Refused at run time:** an MCP `{ env }` secret that uses a `toolEnv`
  name, with `EXTERNAL_AGENT_MCP_SECRET_UNENFORCEABLE` (see
  [When a secret is refused](#when-a-secret-is-refused)).

Every variable in `toolEnv` reaches the agent: its tools inherit Claude
Code's environment, and a shell tool can print it. Pass only what the
agent's tools are meant to use.

## Cancel and host signals

Cancelling a CLI run kills the CLI's whole process group on macOS and Linux
(shells, MCP servers and other children it started), with SIGKILL after
`killGraceMs` (default 2000 ms) if SIGTERM is ignored. Ctrl-C, SIGTERM and
SIGHUP of the host are forwarded to the CLI's group, and the host still ends by
that signal unless it handles it itself. On Windows only the CLI process is
signaled.

## Missing dependencies

A missing `@anthropic-ai/claude-agent-sdk` or `@openai/codex-sdk` is an error
event with `EXTERNAL_AGENT_DEPENDENCY_MISSING`. A missing `claude`, `codex` or
`fx` binary is an error event with `MISSING_BINARY`
(`EXTERNAL_AGENT_MISSING_BINARY`). Both name the install command; neither
throws out of the agent.

On Windows the CLI drivers refuse a `.cmd` or `.bat` command with
`EXTERNAL_AGENT_BATCH_COMMAND_REFUSED`; see
[Windows: batch files and npm installs](#windows-batch-files-and-npm-installs).

The SDK drivers look for the `claude` or `codex` binary under `PATH`, the home
directory, `executableSearchPaths` (Claude), and the `node_modules` of the
host process directory and of the bridge's own install. They skip every
candidate whose real path (symlinks resolved) is at or under a directory the
agent may write: the run's `workingDirectory` (the process directory when it
is unset) and its `allowedPaths`, whatever the mode. The agent can write
there, so a binary it left behind would start the next run outside the
runtime's sandbox. This also skips a `PATH` entry inside the workspace (a
package-manager script adds `node_modules/.bin`). Without a binary found
this way, `CodexSdkDriver` with the network off refuses with
`MISSING_BINARY` rather than list MCP servers through a bare `codex`.

Explicit paths (`CLAUDE_CODE_EXECUTABLE`, `CLAUDE_CODE_PATH`,
`pathToClaudeCodeExecutable`, `CODEX_EXECUTABLE`, `CODEX_CLI_PATH`,
`codexPathOverride`) are used as given; set one if the only copy is inside
the workspace.

What the lookup cannot protect:

- When it finds nothing, each SDK falls back to the binary bundled with its
  own install. If the host, and so the bridge and the SDKs, is installed
  inside a directory the agent can write (a host started from the repository
  the agent edits, with the default `workingDirectory`), the agent can change
  that binary or the installed packages themselves. Install the host outside
  the workspace, or give the run a separate `workingDirectory`. The opt-in
  `strictBinaryResolution` (below) refuses such a run instead.
- With `full-access` the agent can write anywhere the host user can.

### Strict binary resolution

`ClaudeAgentSdkDriver` and `CodexSdkDriver` take `strictBinaryResolution:
true` (default `false`). With it, when no explicit path is set and the lookup
above finds nothing, the run is refused with `MISSING_BINARY` before the SDK
starts if any of these overlaps the run's `workingDirectory` or
`allowedPaths`, that is, it is at or under one of them or one of them is
inside it (such as a package's `vendor` directory). Symlinks are resolved,
and a symlink counts both where it lives and where it points:

- the bridge's own install;
- the SDK package (`@anthropic-ai/claude-agent-sdk`, `@openai/codex-sdk`) as
  Node finds it from the bridge;
- the packages the SDK takes its binary from: its installed platform
  packages, and for Codex `@openai/codex` and its platform package.

It is also refused when the SDK package cannot be located, since then nothing
shows where the fallback would load from. The message names the location and
the fix: set `pathToClaudeCodeExecutable` / `CLAUDE_CODE_EXECUTABLE` or
`codexPathOverride` / `CODEX_EXECUTABLE` to a binary outside the workspace, or
install the host outside it. `CodexSdkDriver` throws
`EXTERNAL_AGENT_OPTION_UNSUPPORTED` when the option is combined with a
prebuilt `sdk` client, whose binary it cannot check.

```ts
const driver = new ClaudeAgentSdkDriver({ strictBinaryResolution: true });
```

The mode narrows the hole, it does not close it:

- It stops the SDK from starting a binary the agent could have replaced, but
  an agent that can write the installed packages can still change the
  JavaScript the host loads on its next start.
- It checks the SDK package Node finds from the bridge's install. An SDK the
  host passes in (`sdk` or `importSdk` for Claude, `Codex` or `importSdk` for
  Codex) is not inspected, so it must come from that same install; an SDK
  imported from a copy inside the workspace can still start the binary
  bundled there.

Only installing the host outside every directory the agent can write closes
it. With the option on, the common setup "host started from the
repository the agent edits, no global `claude` or `codex`" needs an explicit
path. The CLI drivers do not need the option: they never fall back to a
bundled binary, and with no binary outside the workspace they already end the
run with `MISSING_BINARY`.

The CLI drivers start `command` without a shell. With the built-in spawn a
bare `command` (no path separator) is looked up on the child's `PATH`, but
an entry whose real path is at or under the run's working directory (the
process directory when it is unset) or an `allowedPaths` entry is skipped, and
so is every relative or empty entry: under `npm run` / `bun run` `PATH`
starts with `<cwd>/node_modules/.bin`, which the agent can write. When nothing
is left the run ends with `MISSING_BINARY`; pass an absolute `command` to
choose the binary yourself. A `command` with a path separator is used as
given, so a relative one (`./claude`, `node_modules/.bin/claude`) resolves in
the run's working directory, which the agent can write: pass an absolute
path instead. A custom `spawn` gets `command` as given.

## Windows: batch files and npm installs

On Windows the CLI drivers (`ClaudeCliDriver`, `CodexCliDriver`,
`FxCliDriver`) look their command up themselves instead of leaving it to
the runtime: over the absolute entries of `PATH`, in the default `PATHEXT`
order (`.com`, `.exe`), never in the working directory, and the spawned path is
always absolute. A batch file is never run. Only a `.com` or `.exe` file is an answer: the three
files `npm install -g` writes (an extensionless shell shim, `.cmd` and `.ps1`)
are skipped when a native file comes later on `PATH`, so an npm shim does not
hide a real `.exe`. When the command itself is a batch file, or only a batch file is found
(the shim `npm install -g` creates, such as `claude.cmd`), the run ends with
`EXTERNAL_AGENT_BATCH_COMMAND_REFUSED`: running it goes through `cmd.exe`,
which parses the prompt and the other arguments again, so a prompt with `&` or
`|` could run as a command. Nothing found is `MISSING_BINARY`, as elsewhere.
`PATH` entries at or under the run's working directory (or `allowedPaths`) are
never searched; a command with a directory in it is your choice and is used
as given, with or without its extension. macOS and Linux are unchanged.

What to run instead depends on the CLI:

| CLI | Supported route on Windows |
|---|---|
| Claude | The native `claude.exe` from Claude's native installer. Put it on `PATH` or set `command` to its path. |
| Codex | The native `codex.exe` inside the `@openai/codex` package: `<npm root -g>\@openai\codex\node_modules\@openai\codex-win32-x64\vendor\x86_64-pc-windows-msvc\bin\codex.exe` (`codex-win32-arm64` and `aarch64-pc-windows-msvc` on ARM). That is the layout of `@openai/codex` 0.172.0 (and 0.167.2), read from the `@openai/codex-sdk` 0.172.0 lookup this package pins; older versions keep it at `vendor\<triple>\codex\codex.exe`. It was not checked on a Windows machine. To find it for another version, search `npm root -g` for `codex.exe`. Set `command` to its path. |

### Interpreter and entry

`ClaudeCliDriver`, `CodexCliDriver` and `FxCliDriver` take `interpreter`
and `entry` (both or neither, and not with `command`). The driver then runs
`<interpreter> <entry> <its flags> <args>` instead of `<command> <its flags>
<args>`, on every platform. It is meant for a CLI that ships as a JavaScript
package, on Windows above all (where its npm `.cmd` shim is refused):

```ts
import { ClaudeCliDriver } from "adk-llm-bridge/agents";

const driver = new ClaudeCliDriver({
  // Node only. A bare name is looked up on PATH like `command`; an absolute path is used as given.
  interpreter: String.raw`C:\Program Files\nodejs\node.exe`,
  // The JavaScript file named by `bin` in the CLI package's package.json.
  entry: String.raw`C:\Tools\cli-package\cli.js`,
});
```

The rules, all fail closed:

- The interpreter never starts in the run's working directory. The CLI
  process runs on the host, outside the runtime's sandbox, and that
  directory is the agent's: an interpreter or a version-manager shim that
  reads configuration from its working directory, or from the directories
  above it, would read files the agent wrote. Bun reads `bunfig.toml` (its
  `preload` runs code) and `.env`; asdf reads `.tool-versions`, where
  `nodejs path:<dir>` makes it run `<dir>/bin/node`, a program the agent
  chose; proto's native shims read `.prototools`; Volta's Windows `node.exe`
  reads the version pin from `package.json`. So the driver starts the
  interpreter in the entry's own directory (canonical, symlinks resolved),
  and Node changes into the workspace itself before the entry runs:

  ```text
  cwd: <the entry's directory>
  env: ADK_LLM_BRIDGE_AGENT_CWD=<the run's working directory>, plus the run's environment
  run: <interpreter> --import data:text/javascript,<fixed preload> <entry> <its flags> <args>
  ```

  `<entry>` is the entry's canonical path, the one the checks below saw,
  not the path as configured: a symlink on the way that passes through a
  directory the agent can write cannot be re-pointed between the check and
  the start (the interpreter is likewise started by its checked real path).
  The preload reads the workspace from `ADK_LLM_BRIDGE_AGENT_CWD`, removes
  the variable, and calls `process.chdir` (and sets `PWD`), so the CLI sees
  the workspace as `process.cwd()`, as with `command`. The preload's URL is a
  constant: the workspace path never becomes part of code. A missing
  variable or a failed `chdir` throws, and Node exits non-zero before the
  entry runs; the run ends with the CLI's exit error. The entry's directory
  must not be at or under an agent-writable root or a temp directory a
  runtime sandbox keeps writable (`/tmp`, the host temp directory, `TMPDIR`,
  `CLAUDE_CODE_TMPDIR`), which also means no directory above it is one;
  otherwise the run is refused with `EXTERNAL_AGENT_INTERPRETER_UNSAFE`.
  This closes configuration reads from the working directory for every kind
  of interpreter and shim, including ones the checks below would not catch.
- Only the native Node binary runs an entry (defense in depth). The
  interpreter's real path (symlinks resolved) must be named `node`
  (`node.exe` on Windows, any letter case), and that file must be a native
  executable for the platform: its first bytes are read through one open
  file descriptor and must be PE (`MZ`) on Windows, Mach-O (thin or
  fat/universal, either byte order) on macOS, or ELF elsewhere. A script
  (`#!`), an empty or truncated file, any other name, or a real file inside
  an agent-writable root or a sandbox temp directory is refused with
  `EXTERNAL_AGENT_INTERPRETER_UNSAFE` before any spawn. Symlink shims
  (`mise`, `volta`) fail the name check; script shims (`asdf`, `nodenv`)
  fail the native-executable check; `nvm` puts the real binary on `PATH` and
  passes. With a custom `spawn` the same checks apply to a path that exists
  on this host; a bare name must be `node`. The built-in spawn starts the
  real path it checked, not the name or symlink that led to it. Use the real
  binary, for example the output of `node -p process.execPath`.
- Node itself reads no configuration file from its working directory
  without a flag: with a planted `bunfig.toml`, `.env`, `node.config.json`,
  `.npmrc`, `package.json` and `node_modules`, none was read, and a bare
  `require` from the entry searched only the entry's parent directories,
  never the working directory. Its environment comes from the driver's
  allowlist, so `NODE_OPTIONS` cannot reach it. Bare `require` from the
  entry also searches `~/.node_modules` and `~/.node_libraries`: do not put
  the home directory in a run's `allowedPaths` (it is not, by default).
- Residuals, host-only: a non-Node native program the host installed under
  the name `node` passes the checks (it still starts outside the workspace);
  and Node cannot start a process from an open file descriptor, so the file
  is opened again by path at spawn time, after the check. It is outside
  every directory the agent can write, so only the host can change it in
  between.
- `interpreter` follows the `command` rule. A bare name is looked up over the
  absolute `PATH` entries outside the run's working directory and
  `allowedPaths`; on Windows only a native `.exe` or `.com` is an answer, and
  a `node.cmd` is refused with `EXTERNAL_AGENT_BATCH_COMMAND_REFUSED`, so
  nothing runs through `cmd.exe`. A relative path (`bin/node`) is rejected
  when the driver is built.
- `entry` must be an absolute path (checked when the driver is built). With
  the built-in spawn it must be an existing file, or the run ends with
  `MISSING_BINARY` naming it.
- Neither the entry nor an interpreter given as a path may be at or under
  the run's working directory, an `allowedPaths` root or a sandbox temp
  directory, symlinks resolved: the agent could rewrite the file in one run
  and have the next run execute it on the host, outside the runtime's
  sandbox. Such a run is refused with `EXTERNAL_AGENT_INTERPRETER_UNSAFE`
  before anything starts. Install the CLI package outside every directory an
  agent can write (a global npm root, a tools directory), not under a temp
  directory. Unlike `command`, this check applies to an explicit path too,
  and also with a custom `spawn`.
- The driver's own flags and the `args` checks are unchanged; the preload
  and the entry only come first. `CodexCliDriver` lists its MCP servers the
  same way (`<interpreter> --import <preload> <entry> mcp list --json`, same
  `cwd` and variable); a custom `listMcpServers` receives them as
  `prefixArgs`, `cwd` and `env` and must run the listing the same way.
- A custom `spawn` receives the interpreter as `command` (its checked real
  path when the configured path exists on this host), the preload and the
  entry's canonical path as the first arguments, the entry's directory as `cwd`, and the
  variable in `env`. It must keep all three, or the CLI starts in the wrong
  directory or not at all.

The Windows CI job runs a fake JavaScript entry through the native
`node.exe` (from `tests/agents/driver/cli-interpreter-entry.test.ts` under Bun
and `scripts/windows-shim-smoke.mjs` under Node) with a prompt `cmd.exe`
would re-parse, and checks that the prompt arrives intact and that the CLI
starts in the workspace. The same tests check that Bun as the interpreter is
refused, that a planted `bunfig.toml` preload never runs, that a script shim
named `node` (`node.exe` on Windows) is refused, that an entry in a temp
directory is refused, and that a failed `chdir` fails the run. On macOS and
Linux a compiled proto-style shim named `node`, which reads `.tool-versions`
from its working directory and the directories above it, never sees the
workspace's file.

A custom `spawn` remains possible, for example to run the CLI in a
container:

```ts
import { spawn as nodeSpawn } from "node:child_process";
import { ClaudeCliDriver, type ClaudeCliSpawn } from "adk-llm-bridge/agents";

// The JavaScript file named by `bin` in the CLI package's package.json.
const entry = String.raw`C:\Tools\cli-package\cli.js`;

const spawn: ClaudeCliSpawn = (_command, args, options) => {
  const child = nodeSpawn(process.execPath, [entry, ...args], {
    cwd: options.cwd,
    env: options.env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  // The driver passes the prompt as `options.input`: write it to stdin.
  child.stdin.end(options.input ?? "");
  return {
    stdout: child.stdout,
    stderr: child.stderr,
    exited: new Promise<number>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code) => resolve(code ?? 1));
    }),
    kill: (signal) => child.kill(signal),
  };
};

const driver = new ClaudeCliDriver({ spawn });
```

Prefer `interpreter` and `entry`: they keep the bridge's
lookup and the writable-root check. The policy (`allowNetwork`, paths) applies as for any other
run; the custom `spawn` only replaces how the process starts.

## Unknown options

A misspelled option can silently drop a limit, so the objects below refuse
keys they do not know and name the key in the error:

- The run spec (`RUN_SPEC_UNKNOWN_KEY`).
- `ExternalAgentWorkflowFactory` options and `limits`, and the request, config,
  `permissions` and `policy` it accepts (`WORKFLOW_AGENT_INVALID_REQUEST`).
- `FileSystemWorkflowCheckpointStore` and `FileSystemWorkflowCheckpointProvider`
  options (`WORKFLOW_DEFINITION_INVALID`).
- Replay options of a workflow step (`WORKFLOW_DEFINITION_INVALID`).
- `ExternalAgent` `permissions` and `delegation` (`InputValidationError`).
- The built-in driver constructors (`EXTERNAL_AGENT_OPTION_UNKNOWN`, thrown
  as `ExternalAgentPolicyError`). An option of another driver says which
  driver supports it.

These do not reject unknown top-level keys: the `ExternalAgent` config (it is
forwarded whole to ADK's `BaseAgent`), the `createExternalAgent` definition
and its `driverOptions`, and the provider factories such as `AIGateway`.
A typo there falls back to the default. Let TypeScript catch it:
write the object literal where its type is known, or add `satisfies` to a
shared config (`const config = { ... } satisfies ClaudeCliDriverConfig`).

## Error codes

An error event's code lands on the ADK event's `errorCode`. The constants are
exported from `adk-llm-bridge/agents`. They come from two places, and
`EXTERNAL_AGENT_` alone does not tell them apart:

- **Policy refusals** (`ExternalAgentPolicyErrorCode`, the `code` of
  `ExternalAgentPolicyError`): `EXTERNAL_AGENT_ISOLATION_VIOLATED`,
  `EXTERNAL_AGENT_NETWORK_UNENFORCEABLE`, `EXTERNAL_AGENT_PATHS_UNENFORCEABLE`,
  `EXTERNAL_AGENT_DEPENDENCY_MISSING`, `EXTERNAL_AGENT_MISSING_BINARY`
  (value `MISSING_BINARY`), `EXTERNAL_AGENT_BATCH_COMMAND_REFUSED`,
  `EXTERNAL_AGENT_CREDENTIAL_UNSUPPORTED`, `EXTERNAL_AGENT_OPTION_UNSUPPORTED`,
  `EXTERNAL_AGENT_MODEL_INVALID`, `EXTERNAL_AGENT_MODEL_REQUIRED`,
  `EXTERNAL_AGENT_MODEL_OVERRIDE`, `EXTERNAL_AGENT_OPTION_UNKNOWN` and the
  `EXTERNAL_AGENT_MCP_*` codes of [Host MCP servers and
  secrets](#host-mcp-servers-and-secrets) (all but
  `EXTERNAL_AGENT_MCP_SERVER_UNAVAILABLE`). A driver raises them; during a run the
  agent turns them into a non-recoverable error event, so you read them from
  `errorCode`. `EXTERNAL_AGENT_OPTION_UNSUPPORTED`,
  `EXTERNAL_AGENT_MODEL_INVALID` and `EXTERNAL_AGENT_MODEL_REQUIRED` are
  thrown to you by the driver's constructor, and so are
  `EXTERNAL_AGENT_MODEL_OVERRIDE` for `args` and `config`,
  `EXTERNAL_AGENT_OPTION_UNKNOWN`, `EXTERNAL_AGENT_MCP_SERVER_INVALID` and
  `EXTERNAL_AGENT_MCP_SECRET_LITERAL`.
- **Agent event codes**: `EXTERNAL_AGENT_ERROR`,
  `EXTERNAL_AGENT_TRANSFER_FAILED`, `EXTERNAL_AGENT_NOT_CONFIGURED`,
  `EXTERNAL_AGENT_CONFIRMATION_UNUSED`,
  `EXTERNAL_AGENT_TOOL_CREDENTIAL_REQUIRED` and
  `EXTERNAL_AGENT_TOOL_RESULT_TOO_LARGE`. `ExternalAgent` emits them as error
  events; they are never thrown.

`EXTERNAL_AGENT_TOOL_NOT_OFFERED` is not an error code: it is the value of
`metadata.isolation` on the `tool_result` of a call the runtime refused
because the tool was not offered. The other codes in the table (`CLAUDE_*`,
`CODEX_*`) are reported by one driver and have no constant.

| Code | Constant | Recoverable | When |
| --- | --- | --- | --- |
| `EXTERNAL_AGENT_ERROR` | `EXTERNAL_AGENT_ERROR` | As the driver reports | The driver reported an error without a code. |
| `EXTERNAL_AGENT_TRANSFER_FAILED` | `EXTERNAL_AGENT_TRANSFER_FAILED` | - | A `transfer_to_agent` target failed and did not report the error itself. |
| `EXTERNAL_AGENT_NOT_CONFIGURED` | `EXTERNAL_AGENT_NOT_CONFIGURED` | No | The agent runs `PlaceholderExternalAgentDriver`: no driver is configured. |
| `EXTERNAL_AGENT_CONFIRMATION_UNUSED` | `EXTERNAL_AGENT_CONFIRMATION_UNUSED` | No | The human approved a call through `confirmation: { adk: true }` and the runtime did not make it again on the answer turn, so it never ran. `customMetadata.unusedConfirmations` lists the tool and request id. |
| `EXTERNAL_AGENT_TOOL_CREDENTIAL_REQUIRED` | `EXTERNAL_AGENT_TOOL_CREDENTIAL_REQUIRED` | No | A bridged ADK tool called `toolContext.requestCredential()`; the runtime got a `CREDENTIAL_REQUIRED` error instead of a result. `customMetadata.tools` names the tools. |
| `EXTERNAL_AGENT_TOOL_RESULT_TOO_LARGE` | `EXTERNAL_AGENT_TOOL_RESULT_TOO_LARGE` | No | The user's answer to a paused long-running call is over 64 KiB (UTF-8 bytes of JSON), or the answers of one turn total over 256 KiB. The runtime does not start; the answers are not marked used, so a smaller one for the same call id can follow. |
| `EXTERNAL_AGENT_ISOLATION_VIOLATED` | `EXTERNAL_AGENT_ISOLATION_VIOLATED` | No | The runtime reported tools or MCP servers outside the isolated set. |
| `EXTERNAL_AGENT_NETWORK_UNENFORCEABLE` | `EXTERNAL_AGENT_NETWORK_UNENFORCEABLE` | No | The network cannot be kept off (the policy does not set `allowNetwork: true`), or a Claude agent's `tools` name a web tool while the network is off; see the tables above. The message names the remedy: `allowNetwork: true`, or `allowUnenforcedNetwork: true` on the driver; for web tools named in a Claude agent's `tools`, `allowNetwork: true` or removing them (`allowUnenforcedNetwork` does not lift that refusal). |
| `EXTERNAL_AGENT_PATHS_UNENFORCEABLE` | `EXTERNAL_AGENT_PATHS_UNENFORCEABLE` | No | The policy sets `allowedPaths` (or a parent agent passed `pathBounds`) and the driver cannot check tool paths: Claude CLI, Codex and fx (remedy: `ClaudeAgentSdkDriver`, no `allowedPaths`, or `allowUnenforcedPaths: true` on the driver). On the Claude Agent SDK: a shell tool is on offer and the working directory is outside `allowedPaths` or the shell is unsandboxed (remedy: a working directory inside `allowedPaths`, or `tools` without `Bash` or `PowerShell`). |
| `EXTERNAL_AGENT_DEPENDENCY_MISSING` | `EXTERNAL_AGENT_DEPENDENCY_MISSING` | No | An optional SDK package is not installed. |
| `EXTERNAL_AGENT_BACKGROUND_TASK_PENDING` | `EXTERNAL_AGENT_BACKGROUND_TASK_PENDING` | No | A Claude run (SDK or CLI driver) reached its result while Claude Code still reported a background task (from `system/background_tasks_changed`; ambient tasks do not count). The task's work is not done; the run ends with exit code 1. Background tasks are off by default (`CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1`); `allowBackgroundTasks: true` turns them on. |
| `EXTERNAL_AGENT_NO_TURN` | `EXTERNAL_AGENT_NO_TURN` | Yes | A Claude Agent SDK run whose stream ended after only "model-less" results (success, `num_turns` 0, empty `result`): Claude Code never ran the input. The run ends with exit code 1 instead of an empty success; a new run of the same input can work. A model-less result followed by a real turn is not an error: the driver reads past it. |
| `EXTERNAL_AGENT_NO_RESULT` | `EXTERNAL_AGENT_NO_RESULT` | Yes | A Claude Agent SDK run whose stream ended with no `result` message at all (Claude Code exited or the pipe closed mid-run) and no background task pending. The run ends with exit code 1 instead of a clean exit 0; a new run of the same input can work. Output streamed before the cut-off is kept. A stream that ended after only model-less results reports `EXTERNAL_AGENT_NO_TURN` instead. |
| `EXTERNAL_AGENT_CREDENTIAL_UNSUPPORTED` | `EXTERNAL_AGENT_CREDENTIAL_UNSUPPORTED` | No | The credential provider returned a `kind` other than `env` or `none`. |
| `EXTERNAL_AGENT_OPTION_UNSUPPORTED` | `EXTERNAL_AGENT_OPTION_UNSUPPORTED` | No | Thrown (not an event) when a driver is built with an option its runtime cannot honor: `sessionStore` or `outputSchema` on `ClaudeCliDriver`. |
| `EXTERNAL_AGENT_MODEL_INVALID` | `EXTERNAL_AGENT_MODEL_INVALID` | No | Thrown when a driver is built with a `model` that is not a model id (not a string, empty, over 256 characters, with whitespace or a control character, or starting with `-`). See [Model](#model). |
| `EXTERNAL_AGENT_MODEL_REQUIRED` | `EXTERNAL_AGENT_MODEL_REQUIRED` | No | Thrown when a driver with `requireExplicitModel: true` has no `model`, or a router or default alias (`default`, `best`, `opusplan`; Codex and fx have none), or a Claude driver has no `smallFastModel` or one that is an alias instead of a full id. |
| `EXTERNAL_AGENT_MODEL_OVERRIDE` | `EXTERNAL_AGENT_MODEL_OVERRIDE` | No | Something other than `model` would set or route the model: thrown for model-setting `args` or Codex SDK `config` keys (even with `allowPolicyOverrideArgs`); an error event for a model variable in the run's environment. |
| `EXTERNAL_AGENT_OPTION_UNKNOWN` | `EXTERNAL_AGENT_OPTION_UNKNOWN` | No | Thrown when a built-in driver's config is not a plain object or has a key the driver does not know (a typo, or an option of another driver: the message says which driver supports it). |
| `EXTERNAL_AGENT_TOOL_ARGS_RULE_INVALID` | `EXTERNAL_AGENT_TOOL_ARGS_RULE_INVALID` | No | Thrown when `ClaudeAgentSdkDriver` is built with a malformed `toolArgsAllowlist` entry; see [Narrowing shell commands](#narrowing-shell-commands). |
| `EXTERNAL_AGENT_TOOL_ARGS_SETTINGS_UNCHECKED` | `EXTERNAL_AGENT_TOOL_ARGS_SETTINGS_UNCHECKED` | No | Thrown when `ClaudeAgentSdkDriver` is built with a `toolArgsAllowlist` and loaded settings (a non-empty `settingSources`, or `inheritHostConfig`), whose hooks and skill `!` lines the list cannot check (remedy: no loaded settings, or no `toolArgsAllowlist`); see [Narrowing shell commands](#narrowing-shell-commands). |
| `EXTERNAL_AGENT_MCP_SERVER_INVALID` | `EXTERNAL_AGENT_MCP_SERVER_INVALID` | No | Thrown for a malformed `mcpServers` entry (name, type, key, URL, `tools`, `readOnly` without `tools`, `timeoutMs`, header or env name) or `mcpConnectTimeoutMs`. |
| `EXTERNAL_AGENT_MCP_SECRET_LITERAL` | `EXTERNAL_AGENT_MCP_SECRET_LITERAL` | No | Thrown for a header or env value given as a bare string, or as `{ public }` under a sensitive name. |
| `EXTERNAL_AGENT_MCP_SERVER_NETWORK_REQUIRED` | `EXTERNAL_AGENT_MCP_SERVER_NETWORK_REQUIRED` | No | A declared http or sse server is not on loopback and the policy does not set `allowNetwork: true`. |
| `EXTERNAL_AGENT_MCP_STDIO_UNSAFE` | `EXTERNAL_AGENT_MCP_STDIO_UNSAFE` | No | A declared stdio server's command, arguments or env names break the stdio rules. |
| `EXTERNAL_AGENT_MCP_SECRET_UNENFORCEABLE` | `EXTERNAL_AGENT_MCP_SECRET_UNENFORCEABLE` | No | The agent could read a declared secret (environment, process memory or a debug log); see [When a secret is refused](#when-a-secret-is-refused). |
| `EXTERNAL_AGENT_MCP_SECRET_UNRESOLVED` | `EXTERNAL_AGENT_MCP_SECRET_UNRESOLVED` | No | A secret reference gave no usable value: the variable is unset or empty, the resolver threw, timed out or returned a value shorter than 8 characters or over 8192 bytes. |
| `EXTERNAL_AGENT_MCP_PROVIDER_UNKNOWN` | `EXTERNAL_AGENT_MCP_PROVIDER_UNKNOWN` | No | Thrown by `selectMcpServers` for a granted provider id with no server. |
| `EXTERNAL_AGENT_MCP_SERVER_UNAVAILABLE` | `EXTERNAL_AGENT_MCP_SERVER_UNAVAILABLE` | Yes | A required declared server failed or did not connect within `mcpConnectTimeoutMs`; the first message was not sent. For a server that is not required, a warning with this code. |
| `CLAUDE_MAX_BUDGET_INVALID` | `CLAUDE_MAX_BUDGET_INVALID` | No | A `ClaudeAgentSdkDriver` `maxBudgetUsd` function threw or returned something other than a finite number above 0 when the run started. `query()` was not called. A number that is not valid is refused when the driver is built (`InputValidationError`). |
| `CLAUDE_OUTPUT_SCHEMA_MISMATCH` | `CLAUDE_OUTPUT_SCHEMA_MISMATCH` | No | A `ClaudeAgentSdkDriver` run with `outputSchema` reported success with no structured value, or with a value that does not match the schema. The run ends with exit code 1 and no `output` event: the raw text is never used in place of the value. When the SDK gives up after its own retries, the code is `MAX_STRUCTURED_OUTPUT_RETRIES`. The driver's check is never stricter than JSON Schema: it leaves `format`, `pattern`, `patternProperties`, object or array `const` and `enum` values, any non-empty `not`, `maxContains` next to `contains` and integrality to the SDK, doubles `maxLength` (older zod 4 releases count UTF-16 units), and reads `oneOf` as `anyOf`. The SDK parses the value with `JSON.parse`, so an integer beyond `Number.MAX_SAFE_INTEGER` arrives rounded; declare such fields as strings. With `outputSchema`, an isolated run also accepts the runtime's `StructuredOutput` tool. |
| `MAX_BUDGET_EXCEEDED` | - | No | A Claude Agent SDK run spent more than its `maxBudgetUsd` (the SDK's `error_max_budget_usd` result). The run ends with exit code 1. |
| `CLAUDE_SESSION_STORE_MIRROR_ERROR` | `CLAUDE_SESSION_STORE_MIRROR_ERROR` | Yes | The Claude Agent SDK dropped a transcript batch its `sessionStore` rejected or timed out on (3 attempts in total); the run goes on. See [Persisting Claude sessions](claude-session-store.md). |
| `MISSING_BINARY` | `EXTERNAL_AGENT_MISSING_BINARY` | No | The `claude`, `codex` or `fx` binary was not found, or, with `interpreter` and `entry`, the interpreter or the entry file. |
| `EXTERNAL_AGENT_BATCH_COMMAND_REFUSED` | `EXTERNAL_AGENT_BATCH_COMMAND_REFUSED` | No | On Windows, the CLI command (or `interpreter`) is or resolves to a `.cmd` or `.bat` file (for example an npm shim). Remedy per CLI: [Windows: batch files and npm installs](#windows-batch-files-and-npm-installs). |
| `EXTERNAL_AGENT_INTERPRETER_UNSAFE` | `EXTERNAL_AGENT_INTERPRETER_UNSAFE` | No | The driver's `entry`, or its `interpreter` given as a path, (or the entry's directory, where the interpreter starts) is at or under the run's working directory, an `allowedPaths` root or a temp directory a runtime sandbox keeps writable (symlinks resolved), or the interpreter is not the native Node binary (its real path is not named `node`/`node.exe`, or the file is not a native executable, such as an asdf or nodenv script shim). Install the CLI outside every directory the agent can write; see [Interpreter and entry](#interpreter-and-entry). |
| `CLAUDE_CLI_EXIT`, `CODEX_CLI_EXIT` | - | From the message | The CLI exited with a nonzero code (Codex: and reported no error of its own). The message holds the stderr tail; auth, billing and quota failures are not recoverable. |
| `FX_CLI_PERMISSION_REQUIRED` | - | No | An fx `ask` run needed an approval a noninteractive run cannot give (fx reported `NonInteractivePermissionRequired`). The message names the modes that allow it and carries fx's `blocked action` lines and fx's own output. The blocked action did not run; actions before it may have run. |
| `FX_CLI_ERROR` | - | From the message | The fallback code of an fx failure the shared classifier does not know, and the code (not recoverable) of a result whose `exit_code` is not a number. fx failures carry the classifier code when they have one: `AUTH_ERROR` (`auth_failure`), `QUOTA_EXHAUSTED` (`recovery.need` `quota`) and `INVALID_REQUEST` (`recovery.need` `content_filter`, `rejected` or `too_long`, and `model_not_found`), none recoverable, and whatever `classifyRecoverable` gives the message of an `error` name or a reason only in `output` (for example `RATE_LIMIT`, `TRANSPORT_ERROR`). |
| `FX_CLI_SESSION_NOT_FOUND` | - | No | An fx run resumed a session fx does not have (the JSON `error` is `SessionNotFound`). No new session was started. See [fx multi-turn sessions](#fx-multi-turn-sessions). |
| `FX_SESSION_STORE_ERROR` | - | Yes | A warning: the fx `sessionStore` could not be opened, or could not save or restore a session directory (or a stored bundle was refused); also when fx reports a session id that is not a plain token, even with no `sessionStore` (the session is not remembered). The run goes on. |
| `FX_CLI_EXIT` | - | From the message | fx exited non-zero and printed no JSON result. The message holds the stderr tail. |
| `FX_CLI_NO_RESULT` | - | No | fx exited 0 and printed no JSON result object. |
| `FX_CLI_RESULT_TOO_LARGE` | - | No | An fx stdout line was longer than the 8 MiB bound (`FX_CLI_MAX_LINE_CHARS`). It was not parsed and the run is reported as failed with exit code 1; no `output` event. |
| `FX_CLI_NON_JSON_LINE` | - | Yes | A warning: a stdout line was not JSON, or not a JSON object, and was skipped. |
| `FX_CLI_JSON_WITHOUT_EXIT_CODE` | - | Yes | A warning: fx printed a JSON object without `exit_code` and it was ignored. |
| `CLAUDE_PERMISSION_DENIED` | - | No | The Claude Agent SDK denied a tool call (the message names the tool and the reason). |
| `CLAUDE_AGENT_SDK_ERROR` | - | From the message | The Claude Agent SDK threw; used when the message matches no known failure. |
| `CLAUDE_AGENT_SDK_RESULT_ERROR` | - | From the message | A Claude Agent SDK `result` reported an error with no known subtype. A known subtype such as `error_max_turns` gives its code instead (`MAX_TURNS_EXCEEDED`). |
| `CODEX_TURN_FAILED` | - | From the message | A Codex SDK `turn.failed` event. |
| `CODEX_SDK_STREAM_ERROR` | - | From the message | A Codex SDK `error` stream event. |
| `CODEX_SDK_ERROR` | - | From the message | The Codex SDK threw. |
| `CODEX_SDK_INPUT_NOT_DELIVERED` | - | No | Codex did not read the prompt from stdin: it closed stdin while it kept running (the driver stops it), it exited 0 without reading it, or a process it started kept the pipe without reading. A Codex that exits non-zero before reading reports `CODEX_SDK_ERROR` with its stderr instead. Neither ends the host process; see [Codex SDK prompt delivery](#codex-sdk-prompt-delivery). |
| `CODEX_ITEM_ERROR` | - | From the message | A Codex SDK `error` item. |

"From the message" means `classifyRecoverable` sorts the message. Auth,
billing, quota and missing-binary failures are not recoverable; rate limits,
timeouts and other transport failures are, and so is any message that matches
nothing. For the SDK codes above, a message that matches a known failure
reports that failure's code instead (for example `RATE_LIMIT` or
`QUOTA_EXHAUSTED`); the CLI exit codes stay as shown, and for them only the
last stderr line is sorted. A Codex CLI that writes to stderr and exits 0 only
logs a `CODEX_CLI_STDERR` warning.

### Codex SDK prompt delivery

`@openai/codex-sdk` writes the prompt to the codex process's stdin without
an `error` listener on that stream. If the process is gone before it has read
the whole prompt (it exited early, the run was aborted, or it closed stdin),
the failed write would be an uncaught `EPIPE` that ends the host process. With
a prompt larger than the pipe buffer this happens at any exit time, not only
right after the start.

`CodexSdkDriver` therefore replaces the exec of the client it uses (the one it
builds and a prebuilt `sdk` client) with a copy of the SDK's exec path that
handles the error. The copy sends the same arguments and environment and uses
the same binary and abort signal. The result:

- An abort is reported as before.
- A non-zero exit of codex's own is `CODEX_SDK_ERROR` with its stderr, as
  before.
- A prompt codex did not read in any other way is `CODEX_SDK_INPUT_NOT_DELIVERED`.
  A codex that closed stdin and kept running is stopped.

The copy follows `@openai/codex-sdk` 0.172.0 (it was adapted from the 0.167.0
exec path; 0.172.0 still writes the prompt with no `error` listener), and the
driver uses it only on 0.172.0 and on 0.167.2, whose `dist/` is
byte-identical (a CI job runs the hash and fault tests on 0.167.2). A test
hashes the bytes of the installed SDK's
`dist/index.js` (its classes and the module-level helpers that build argv and
env) and fails when any byte changes, so a bump re-reviews the copy; another test runs the SDK's own exec and fails once the `EPIPE` no
longer escapes it, the sign to remove the copy. The optional peer is
exactly `0.167.2 || 0.172.0`, and on each run the
driver also reads the installed SDK's version (from the `package.json` beside
the resolved `@openai/codex-sdk` entry, once per process), because a package
manager can still install another one. The run is refused with
`EXTERNAL_AGENT_DEPENDENCY_MISSING`, before codex starts, when:

- the installed version is another one, such as 0.167.1. Its exec may build a
  different command line, so the driver does not run the 0.172.0 copy for it.
  The message names the supported versions, the installed one and the ways
  forward: install `@openai/codex-sdk@0.172.0`, set
  `allowUncontainedCodexSdk: true`, or use `CodexCliDriver`;
- the version cannot be read. The driver finds the SDK with
  `import.meta.resolve`, so a bundler that rewrites or drops that call (or
  inlines the SDK without its `package.json`) makes every Codex SDK run fail
  closed with this message. Keep `@openai/codex-sdk` external to the bundle;
- the version is supported but the client's exec does not have the 0.172.0
  fields.

The version checked is the one the bridge resolves, not the copy a prebuilt
`sdk` client came from: a prebuilt client must come from the same
`@openai/codex-sdk` install the bridge resolves. A client from another copy
(a second version nested under the host's own dependencies) is checked only
by the shape of its exec, not by its version.

A client with no SDK exec (for example a test double) is used as is.
`CodexCliDriver` writes the prompt through its own spawn helper, which already
handles the error. It does not use `@openai/codex-sdk` at all: it is a transport
that feeds `codex exec --json` lines to the same run loop `CodexSdkDriver`
uses, so it keeps working when the SDK is not installed.

#### Running another SDK version uncontained

`allowUncontainedCodexSdk: true` lets a host run an installed SDK version the
driver cannot contain (a patch release such as 0.167.1, or a version it cannot
read) instead of being refused. Such a run goes through the SDK's own exec
**without the containment**: a codex that exits, is aborted or closes stdin
before it has read the prompt can again end the host process with an uncaught
`EPIPE`. The driver logs one `CODEX_SDK_UNCONTAINED` warning per driver
instance. On 0.172.0 and 0.167.2 the option changes nothing: the contained
copy is still used, and a client whose exec does not match is still refused.

The optional peer is exactly `0.167.2 || 0.172.0`, so npm (7 and later) fails with
`ERESOLVE` when another version is installed beside the bridge. With npm,
override the bridge's peer with the version the host installs:

```json
{
  "dependencies": {
    "adk-llm-bridge": "^0.7.0",
    "@openai/codex-sdk": "0.167.1"
  },
  "overrides": {
    "adk-llm-bridge": {
      "@openai/codex-sdk": "$@openai/codex-sdk"
    }
  }
}
```

or install with `npm install --legacy-peer-deps`. Bun and pnpm install it
without failing on the peer.

#### Supporting a new SDK version

A new release becomes supported when it is added to the verified list,
`SUPPORTED_CODEX_SDK_VERSIONS` in `src/agents/driver/codex-sdk-exec.ts`,
together with the exact peer range. That happens only after the copied
`CodexExec.run` and the helpers it calls are compared with the new SDK's
`dist/index.js`, the file hash in the pin test
(`tests/agents/driver/codex-sdk-exec.test.ts`) is recorded again, and the
fault tests (`tests/agents/driver/codex-sdk-epipe.test.ts`) pass on it.
The agent SDKs are grouped in Dependabot, so a bump arrives as one pull
request that runs these tests.

The copy is temporary. It stays until `@openai/codex-sdk` handles stdin errors
itself, and is removed once an SDK version with that fix is verified: the
fault tests pass on it with the SDK's own exec.

A prebuilt `sdk` client is changed in place: its exec is replaced on the first
run, so the host's own later uses of that client go through the contained
copy too.

### Classified codes

`classifyRecoverable` gives the same code for the same failure whatever the
provider. The codes are the `RecoverableErrorCode` type:

| Code | Recoverable | From |
| --- | --- | --- |
| `AUTH_ERROR` | No | Claude `authentication_failed`, `oauth_org_not_allowed`, an auth status error; a 401, 403 or invalid key message. |
| `BILLING_ERROR` | No | Claude `billing_error`; a billing, payment or exhausted-credit message. |
| `QUOTA_EXHAUSTED` | No | Codex `quota_exhausted`, `usage_limit_reached`, `usage_limit_exceeded`; a plan usage cap message from any runtime. |
| `MAX_BUDGET_EXCEEDED` | No | Claude `error_max_budget_usd`. |
| `MAX_TURNS_EXCEEDED` | No | Claude `error_max_turns`. |
| `MAX_STRUCTURED_OUTPUT_RETRIES` | No | Claude `error_max_structured_output_retries`. |
| `MAX_OUTPUT_TOKENS` | No | Claude `max_output_tokens`. |
| `INVALID_REQUEST` | No | Claude or Codex `invalid_request`. |
| `MISSING_BINARY` | No | An "unable to locate" or `ENOENT` message. |
| `RATE_LIMIT` | Yes | Claude or Codex `rate_limit`; a 429 or rate-limit message. |
| `SERVER_ERROR` | Yes | Claude or Codex `server_error`. |
| `TRANSPORT_ERROR` | Yes | A timeout, connection, 502, 503 or 504 message. |
| `UNKNOWN_ERROR` | Yes, unless the caller says otherwise | Nothing matched and the caller gave no fallback code. |

Codes before 0.7 named a provider or were lower case. They are not reported
any more; `LEGACY_RECOVERABLE_ERROR_CODES` maps each to its replacement, and
`normalizeRecoverableErrorCode(code)` returns the new code for an old one (and
any other code unchanged), so a stored code still compares:

| Old code | New code |
| --- | --- |
| `CLAUDE_AUTH_ERROR`, `CLAUDE_AUTH_STATUS`, `CODEX_AUTH_ERROR` | `AUTH_ERROR` |
| `CLAUDE_BILLING_ERROR` | `BILLING_ERROR` |
| `CODEX_QUOTA_EXHAUSTED` | `QUOTA_EXHAUSTED` |
| `error_max_budget_usd` | `MAX_BUDGET_EXCEEDED` |
| `error_max_turns` | `MAX_TURNS_EXCEEDED` |
| `error_max_structured_output_retries` | `MAX_STRUCTURED_OUTPUT_RETRIES` |
| `max_output_tokens` | `MAX_OUTPUT_TOKENS` |
| `CLAUDE_INVALID_REQUEST` | `INVALID_REQUEST` |
| `CODEX_MISSING_BINARY` | `MISSING_BINARY` |
| `CLAUDE_RATE_LIMIT` | `RATE_LIMIT` |
| `CLAUDE_SERVER_ERROR` | `SERVER_ERROR` |
| `TRANSIENT_ERROR` | `TRANSPORT_ERROR` |

A failed delegation's `RunSubAgentResult` carries `error` and `errorKind`
(`"aborted"`, `"llm-calls-limit"`, `"preparation"`, `"agent-error"` or
`"invalid-resume"`). `"llm-calls-limit"` covers both a thrown
`LlmCallsLimitExceededError` and the error event a real `LlmAgent` yields when
it goes over the shared `maxLlmCalls`. The registries throw `InputValidationError` from
`@google/adk` for an empty provider id or an unknown provider.
