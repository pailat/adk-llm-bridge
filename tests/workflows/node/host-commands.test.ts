import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkHostCommandPins,
  HOST_COMMAND_ISSUE_CODES,
  type HostCommandContract,
  type HostCommandEntry,
  type HostCommandIssue,
  hostCommandDigest,
  hostProgramDigest,
  pinHostCommands,
  type ResolveHostCommandInput,
  resolveHostCommand,
  validateHostCommand,
} from "../../../src/workflows/node/index.js";

/** Program files the tests pin and hash, removed after the file runs. */
const FIXTURES = mkdtempSync(join(tmpdir(), "acme-host-"));
afterAll(() => rmSync(FIXTURES, { recursive: true, force: true }));

function fixture(name: string, bytes: string): string {
  const file = join(FIXTURES, name);
  writeFileSync(file, bytes);
  return file;
}

/** Where the host resolved the bare `bun` of {@link TEST}. */
const BUN = fixture("bun", "acme bun 1.3.0");
const BUN_PROGRAM = { version: "bun 1.3.0", digest: hostProgramDigest(BUN) };

const LINT_PATH = fixture("acme-lint", "acme lint 3.0.1");

const TEST: HostCommandContract = {
  id: "acme-test",
  version: "1.2.0",
  argv: ["bun", "test", "{path}", "--timeout={timeout}", "--bail={bail}"],
  params: {
    path: { type: "string", format: "relative-path", required: true },
    timeout: { type: "integer", minimum: 1, maximum: 600, default: 30 },
    bail: { type: "boolean", default: false },
  },
  cwd: "lane-worktree",
  envNames: ["ACME_API_KEY", "ACME_REGION"],
};

const LINT: HostCommandContract = {
  id: "acme-lint",
  version: "3",
  argv: [LINT_PATH, "--mode", "{mode}"],
  params: { mode: { type: "string", enum: ["fast", "full"], default: "fast" } },
  cwd: "project-root",
  envNames: [],
};

const PROGRAM = {
  version: "acme-lint 3.0.1",
  digest: hostProgramDigest(LINT_PATH),
};

/** The host's commands, as the run pinned them. */
const ENTRIES: readonly HostCommandEntry[] = [
  { contract: TEST, program: BUN_PROGRAM },
  { contract: LINT, program: PROGRAM },
];

const DIRS = {
  projectRoot: "/srv/acme/project",
  laneWorktree: "/srv/acme/worktrees/lane-1",
  runDir: "/srv/acme/runs/run-1",
};

function codes(issues: readonly HostCommandIssue[]): string[] {
  return issues.map((issue) => issue.code);
}

describe("validateHostCommand", () => {
  test("accepts an argv template with typed params, a symbolic cwd and env names", () => {
    expect(validateHostCommand(TEST)).toEqual({ ok: true, issues: [] });
    expect(validateHostCommand(LINT)).toEqual({ ok: true, issues: [] });
  });

  test.each([
    ["a shell string as program", { ...LINT, argv: ["sh -c 'acme'"] }],
    ["a slot as program", { ...TEST, argv: ["{path}"] }],
    ["a relative program path", { ...LINT, argv: ["./bin/acme"] }],
    ["an undeclared slot", { ...LINT, argv: ["acme", "{other}"] }],
    ["a stray brace", { ...LINT, argv: ["acme", "{mode"] }],
    ["a control character", { ...LINT, argv: ["acme", "a\nb"] }],
    [
      "a free string param",
      {
        ...LINT,
        params: { mode: { type: "string", required: true } },
      },
    ],
    [
      "a user regex",
      {
        ...LINT,
        params: {
          mode: {
            type: "string",
            format: "identifier",
            pattern: ".*",
            required: true,
          },
        },
      },
    ],
    [
      "an optional slot without a default",
      { ...LINT, params: { mode: { type: "string", enum: ["fast"] } } },
    ],
    [
      "an enum value with a leading dash",
      {
        ...LINT,
        params: {
          mode: { type: "string", enum: ["--exec"], default: "--exec" },
        },
      },
    ],
    ["an unknown cwd", { ...LINT, cwd: "/tmp" }],
    ["an env value instead of a name", { ...LINT, envNames: ["ACME=1"] }],
    ["a duplicate env name", { ...LINT, envNames: ["ACME_A", "ACME_A"] }],
    ["an unknown key", { ...LINT, shell: true }],
    ["a bad id", { ...LINT, id: "Acme Lint" }],
    ["an empty version", { ...LINT, version: "" }],
  ])("refuses %s", (_label, contract) => {
    const result = validateHostCommand(contract);
    expect(result.ok).toBe(false);
    expect(codes(result.issues)).toContain("HOST_COMMAND_INVALID");
  });

  test("refuses a value that is not an object", () => {
    expect(validateHostCommand("bun test").ok).toBe(false);
    expect(validateHostCommand(null).ok).toBe(false);
  });
});

describe("hostCommandDigest", () => {
  test("is stable across key order and changes with the template", () => {
    const reordered: HostCommandContract = {
      envNames: TEST.envNames,
      cwd: TEST.cwd,
      params: TEST.params,
      argv: TEST.argv,
      version: TEST.version,
      id: TEST.id,
    };
    expect(hostCommandDigest(reordered)).toBe(hostCommandDigest(TEST));
    expect(hostCommandDigest(TEST)).toMatch(/^sha256:[0-9a-f]{64}$/u);
    expect(
      hostCommandDigest({ ...TEST, argv: [...TEST.argv, "--coverage"] }),
    ).not.toBe(hostCommandDigest(TEST));
    expect(hostCommandDigest({ ...TEST, envNames: ["ACME_API_KEY"] })).not.toBe(
      hostCommandDigest(TEST),
    );
  });

  test("throws on an invalid contract", () => {
    expect(() =>
      hostCommandDigest({ ...LINT, argv: [] } as HostCommandContract),
    ).toThrow(TypeError);
  });
});

describe("run pins", () => {
  test("records the command, its version and digest, and the program, sorted by id", () => {
    const pins = pinHostCommands(ENTRIES);
    expect(pins).toEqual({
      schema: "adk-llm-bridge.host-command-pins/v1",
      commands: [
        {
          id: "acme-lint",
          version: "3",
          digest: hostCommandDigest(LINT),
          program: PROGRAM,
        },
        {
          id: "acme-test",
          version: "1.2.0",
          digest: hostCommandDigest(TEST),
          program: BUN_PROGRAM,
        },
      ],
    });
    expect(JSON.parse(JSON.stringify(pins))).toEqual(pins);
  });

  test("refuses a duplicate id when pinning", () => {
    expect(() =>
      pinHostCommands([
        { contract: TEST, program: BUN_PROGRAM },
        { contract: TEST, program: BUN_PROGRAM },
      ]),
    ).toThrow(TypeError);
  });

  test("refuses to pin a command without a program record", () => {
    // Without one the file at `programPath` would never be hashed.
    expect(() =>
      pinHostCommands([{ contract: TEST } as unknown as HostCommandEntry]),
    ).toThrow(TypeError);
  });

  test("checks at claim: unchanged commands pass", () => {
    const pins = pinHostCommands(ENTRIES);
    expect(checkHostCommandPins(pins, [...ENTRIES].reverse())).toEqual({
      ok: true,
      issues: [],
    });
  });

  test("checks at claim: a changed template, version, program or a removed command is refused", () => {
    const pins = pinHostCommands(ENTRIES);
    const check = checkHostCommandPins(pins, [
      {
        contract: { ...LINT, argv: [...LINT.argv, "--fix"] },
        program: { ...PROGRAM, digest: `sha256:${"b".repeat(64)}` },
      },
    ]);
    expect(check.ok).toBe(false);
    expect(check.issues).toEqual([
      expect.objectContaining({
        code: "HOST_COMMAND_PIN_CHANGED",
        commandId: "acme-lint",
      }),
      expect.objectContaining({
        code: "HOST_COMMAND_PROGRAM_CHANGED",
        commandId: "acme-lint",
      }),
      expect.objectContaining({
        code: "HOST_COMMAND_REMOVED",
        commandId: "acme-test",
      }),
    ]);
    const bumped = checkHostCommandPins(pins, [
      { contract: { ...TEST, version: "1.3.0" }, program: BUN_PROGRAM },
      { contract: LINT, program: PROGRAM },
    ]);
    expect(codes(bumped.issues)).toEqual([
      "HOST_COMMAND_VERSION_CHANGED",
      "HOST_COMMAND_PIN_CHANGED",
    ]);
  });

  test("a program pinned and now unknown changed", () => {
    const pins = pinHostCommands([{ contract: LINT, program: PROGRAM }]);
    expect(
      codes(
        checkHostCommandPins(pins, [
          { contract: LINT } as unknown as HostCommandEntry,
        ]).issues,
      ),
    ).toEqual(["HOST_COMMAND_PROGRAM_CHANGED"]);
  });

  test("a stored record that is not a pin set is refused", () => {
    const { program: _program, ...unhashed } = pinHostCommands([
      { contract: LINT, program: PROGRAM },
    ]).commands[0] as unknown as Record<string, unknown>;
    for (const stored of [
      null,
      { schema: "other", commands: [] },
      {
        schema: "adk-llm-bridge.host-command-pins/v1",
        commands: [{ id: "acme-lint" }],
      },
      // A pin without a program record would leave the file unhashed.
      { schema: "adk-llm-bridge.host-command-pins/v1", commands: [unhashed] },
    ]) {
      expect(codes(checkHostCommandPins(stored, ENTRIES).issues)).toEqual([
        "HOST_COMMAND_PINS_INVALID",
      ]);
    }
  });
});

describe("resolveHostCommand", () => {
  const pins = pinHostCommands(ENTRIES);
  const hostEnv = {
    ACME_API_KEY: "acme-test-key-0123456789abcdef",
    ACME_OTHER: "not passed",
    PATH: "/usr/bin",
  };

  function resolve(input: Partial<ResolveHostCommandInput>) {
    return resolveHostCommand({
      commandId: TEST.id,
      entries: ENTRIES,
      programPath: BUN,
      pins,
      params: { path: "a.ts" },
      dirs: DIRS,
      hostEnv,
      ...input,
    });
  }

  test("fills each slot inside its own element and passes only the named env", () => {
    const result = resolve({
      params: { path: "tests/billing two.test.ts", timeout: 90 },
    });
    expect(result).toEqual({
      ok: true,
      command: {
        id: "acme-test",
        argv: [
          BUN,
          "test",
          "tests/billing two.test.ts",
          "--timeout=90",
          "--bail=false",
        ],
        cwd: DIRS.laneWorktree,
        env: { ACME_API_KEY: hostEnv.ACME_API_KEY },
        params: { path: "tests/billing two.test.ts", timeout: 90, bail: false },
        pin: pins.commands[1],
      },
    });
  });

  test.each([
    ["a leading dash", { path: "--exec=rm" }],
    ["a control character", { path: "tests/a\u0000.ts" }],
    ["a traversal", { path: "../outside.ts" }],
    ["an absolute path", { path: "/etc/passwd" }],
    ["a wrong type", { path: "a.ts", timeout: "90" }],
    ["an integer out of range", { path: "a.ts", timeout: 601 }],
    ["a fraction", { path: "a.ts", timeout: 1.5 }],
  ])("refuses a param with %s", (_label, params) => {
    const result = resolve({ params });
    expect(result.ok).toBe(false);
    if (!result.ok)
      expect(codes(result.issues)).toEqual(["HOST_COMMAND_PARAM_INVALID"]);
  });

  test("refuses an unknown or a missing param, and a value outside the enum", () => {
    const unknown = resolve({ params: { path: "a.ts", shell: "bash" } });
    expect(unknown.ok ? [] : codes(unknown.issues)).toEqual([
      "HOST_COMMAND_PARAM_UNKNOWN",
    ]);
    // A request key is untrusted: it may be a pasted secret, so no issue repeats it.
    const pasted = "acme-pasted-secret-0123456789";
    const leaky = resolve({ params: { path: "a.ts", [pasted]: true } });
    expect(leaky.ok ? [] : leaky.issues).toEqual([
      expect.objectContaining({
        code: "HOST_COMMAND_PARAM_UNKNOWN",
        path: "params",
      }),
    ]);
    expect(JSON.stringify(leaky)).not.toContain(pasted);
    const missing = resolve({ params: {} });
    expect(missing.ok ? [] : codes(missing.issues)).toEqual([
      "HOST_COMMAND_PARAM_MISSING",
    ]);
    const outside = resolveHostCommand({
      commandId: LINT.id,
      entries: ENTRIES,
      pins,
      params: { mode: "fast; rm -rf ." },
      dirs: DIRS,
      hostEnv,
    });
    expect(outside.ok ? [] : codes(outside.issues)).toEqual([
      "HOST_COMMAND_PARAM_INVALID",
    ]);
  });

  test("refuses a command that is not pinned or changed since the pin", () => {
    const format = { ...LINT, id: "acme-format" };
    const unpinned = resolve({
      commandId: format.id,
      entries: [...ENTRIES, { contract: format, program: PROGRAM }],
      params: {},
    });
    expect(unpinned.ok ? [] : codes(unpinned.issues)).toEqual([
      "HOST_COMMAND_UNPINNED",
    ]);
    const changed = resolve({
      commandId: LINT.id,
      entries: [
        ENTRIES[0] as HostCommandEntry,
        {
          contract: { ...LINT, argv: [LINT_PATH, "--fix"], params: {} },
          program: PROGRAM,
        },
      ],
      params: {},
    });
    expect(changed.ok ? [] : codes(changed.issues)).toEqual([
      "HOST_COMMAND_PIN_CHANGED",
    ]);
    const binary = resolve({
      commandId: LINT.id,
      entries: [
        ENTRIES[0] as HostCommandEntry,
        { contract: LINT, program: { ...PROGRAM, version: "acme-lint 3.0.2" } },
      ],
      params: {},
    });
    expect(binary.ok ? [] : codes(binary.issues)).toEqual([
      "HOST_COMMAND_PROGRAM_CHANGED",
    ]);
  });

  test("runs the claim check itself: a removed or changed pinned command refuses every call", () => {
    // The host dropped acme-lint since the run pinned it.
    const removed = resolve({ entries: [ENTRIES[0] as HostCommandEntry] });
    expect(removed.ok ? [] : removed.issues).toEqual([
      expect.objectContaining({
        code: "HOST_COMMAND_REMOVED",
        commandId: "acme-lint",
      }),
    ]);
    // Another pinned command's program changed: the run's pins no longer hold.
    const drifted = resolve({
      entries: [
        ENTRIES[0] as HostCommandEntry,
        {
          contract: LINT,
          program: { ...PROGRAM, digest: `sha256:${"c".repeat(64)}` },
        },
      ],
    });
    expect(drifted.ok ? [] : codes(drifted.issues)).toEqual([
      "HOST_COMMAND_PROGRAM_CHANGED",
    ]);
    // The requested command itself is gone.
    const gone = resolve({ entries: [ENTRIES[1] as HostCommandEntry] });
    expect(gone.ok ? [] : gone.issues).toEqual([
      expect.objectContaining({
        code: "HOST_COMMAND_REMOVED",
        commandId: "acme-test",
      }),
    ]);
  });

  test("refuses a filled element that would start with a dash", () => {
    const offset: HostCommandContract = {
      id: "acme-offset",
      version: "1",
      argv: ["acme", "--shift", "{n}", "--at={n}"],
      params: {
        n: { type: "integer", minimum: -5, maximum: 5, required: true },
      },
      cwd: "project-root",
      envNames: [],
    };
    const acme = fixture("acme", "acme 1");
    const entries = [
      {
        contract: offset,
        program: { version: "acme 1", digest: hostProgramDigest(acme) },
      },
    ];
    const offsetPins = pinHostCommands(entries);
    const run = (n: number) =>
      resolve({
        commandId: offset.id,
        entries,
        programPath: acme,
        pins: offsetPins,
        params: { n },
      });
    const negative = run(-3);
    expect(negative.ok ? [] : negative.issues).toEqual([
      expect.objectContaining({
        code: "HOST_COMMAND_PARAM_INVALID",
        path: "argv.2",
      }),
    ]);
    const positive = run(3);
    expect(positive.ok ? positive.command.argv : []).toEqual([
      acme,
      "--shift",
      "3",
      "--at=3",
    ]);
  });

  test("an explicit undefined param is absent: the default fills it", () => {
    const result = resolve({
      params: { path: "a.ts", timeout: undefined, bail: undefined },
    });
    expect(result.ok ? result.command.argv : result.issues).toEqual([
      BUN,
      "test",
      "a.ts",
      "--timeout=30",
      "--bail=false",
    ]);
    const required = resolve({ params: { path: undefined } });
    expect(required.ok ? [] : codes(required.issues)).toEqual([
      "HOST_COMMAND_PARAM_MISSING",
    ]);
  });

  test("refuses a lane cwd when the run has no lane", () => {
    const result = resolve({ dirs: { projectRoot: DIRS.projectRoot } });
    expect(result.ok ? [] : codes(result.issues)).toEqual([
      "HOST_COMMAND_CWD_UNAVAILABLE",
    ]);
  });

  test.each([
    ["empty", ""],
    ["relative", "."],
    ["relative subdirectory", "worktrees/lane-1"],
    ["control character", "/srv/acme/lane\u0000-1"],
  ])("refuses a %s run directory as the cwd", (_label, laneWorktree) => {
    const result = resolve({ dirs: { ...DIRS, laneWorktree } });
    expect(result.ok ? [] : codes(result.issues)).toEqual([
      "HOST_COMMAND_CWD_UNAVAILABLE",
    ]);
  });

  test("every issue code is published", () => {
    expect<string[]>([...HOST_COMMAND_ISSUE_CODES].sort()).toEqual(
      [
        "HOST_COMMAND_CWD_UNAVAILABLE",
        "HOST_COMMAND_INVALID",
        "HOST_COMMAND_PARAM_INVALID",
        "HOST_COMMAND_PARAM_MISSING",
        "HOST_COMMAND_PARAM_UNKNOWN",
        "HOST_COMMAND_PINS_INVALID",
        "HOST_COMMAND_PIN_CHANGED",
        "HOST_COMMAND_PROGRAM_CHANGED",
        "HOST_COMMAND_PROGRAM_UNRESOLVED",
        "HOST_COMMAND_REMOVED",
        "HOST_COMMAND_UNPINNED",
        "HOST_COMMAND_VERSION_CHANGED",
      ].sort(),
    );
  });
});

describe("hostProgramDigest", () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  test("hashes the program file's bytes", () => {
    dir = mkdtempSync(join(tmpdir(), "acme-program-"));
    const file = join(dir, "acme-lint");
    const bytes = Buffer.alloc(3 * 1024 * 1024 + 7, 0x41);
    writeFileSync(file, bytes);
    expect(hostProgramDigest(file)).toBe(
      `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
    );
  });

  test("throws when the program cannot be read", () => {
    expect(() => hostProgramDigest("/nonexistent/acme-lint")).toThrow();
  });

  test("throws past its size limit instead of reading on", () => {
    dir = mkdtempSync(join(tmpdir(), "acme-program-"));
    const file = join(dir, "acme-lint");
    writeFileSync(file, Buffer.alloc(2 * 1024 * 1024 + 1, 0x41));
    expect(() =>
      hostProgramDigest(file, { maxBytes: 2 * 1024 * 1024 }),
    ).toThrow(RangeError);
    expect(hostProgramDigest(file, { maxBytes: 2 * 1024 * 1024 + 1 })).toBe(
      hostProgramDigest(file),
    );
    expect(() => hostProgramDigest(file, { maxBytes: 0 })).toThrow(TypeError);
  });
});

describe("resolveHostCommand: program path", () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  const BARE: HostCommandContract = {
    id: "acme-check",
    version: "1",
    argv: ["acme-check", "--all"],
    cwd: "project-root",
    envNames: [],
  };

  function programFile(bytes: string): string {
    dir = mkdtempSync(join(tmpdir(), "acme-program-"));
    const file = join(dir, "acme-check");
    writeFileSync(file, bytes);
    return file;
  }

  function pinned(contract: HostCommandContract, file: string) {
    const entries = [
      {
        contract,
        program: { version: "acme-check 1", digest: hostProgramDigest(file) },
      },
    ];
    return { entries, pins: pinHostCommands(entries) };
  }

  function run(
    contract: HostCommandContract,
    pinnedRun: ReturnType<typeof pinned>,
    programPath?: string,
  ) {
    return resolveHostCommand({
      commandId: contract.id,
      entries: pinnedRun.entries,
      ...(programPath === undefined ? {} : { programPath }),
      pins: pinnedRun.pins,
      params: {},
      dirs: DIRS,
      hostEnv: { PATH: "/tmp/acme-planted" },
    });
  }

  test("spawns the resolved path whose digest the run pinned", () => {
    const file = programFile("acme check v1");
    const result = run(BARE, pinned(BARE, file), file);
    expect(result.ok ? result.command.argv : result.issues).toEqual([
      file,
      "--all",
    ]);
  });

  test("refuses a bare program without its resolved path", () => {
    const file = programFile("acme check v1");
    const result = run(BARE, pinned(BARE, file));
    expect(result.ok ? [] : codes(result.issues)).toEqual([
      "HOST_COMMAND_PROGRAM_UNRESOLVED",
    ]);
  });

  test("refuses a resolved file whose bytes changed since the pin", () => {
    const file = programFile("acme check v1");
    const pinnedRun = pinned(BARE, file);
    writeFileSync(file, "acme check v2");
    const result = run(BARE, pinnedRun, file);
    expect(result.ok ? [] : codes(result.issues)).toEqual([
      "HOST_COMMAND_PROGRAM_CHANGED",
    ]);
  });

  test("hashes any path that matches by base name, not only the one pinned", () => {
    const file = programFile("acme check v1");
    const pinnedRun = pinned(BARE, file);
    // Same base name elsewhere, other bytes: a planted program.
    const planted = join(dir as string, "planted");
    mkdirSync(planted);
    const other = join(planted, "acme-check");
    writeFileSync(other, "acme check planted");
    const result = run(BARE, pinnedRun, other);
    expect(result.ok ? [] : codes(result.issues)).toEqual([
      "HOST_COMMAND_PROGRAM_CHANGED",
    ]);
  });

  test("hashes an absolute program even without its resolved path", () => {
    const file = programFile("acme check v1");
    const absolute = { ...BARE, argv: [file, "--all"] };
    const pinnedRun = pinned(absolute, file);
    const same = run(absolute, pinnedRun);
    expect(same.ok ? same.command.argv : same.issues).toEqual([file, "--all"]);
    writeFileSync(file, "acme check v2");
    const replaced = run(absolute, pinnedRun);
    expect(replaced.ok ? [] : codes(replaced.issues)).toEqual([
      "HOST_COMMAND_PROGRAM_CHANGED",
    ]);
    rmSync(file);
    const missing = run(absolute, pinnedRun);
    expect(missing.ok ? [] : codes(missing.issues)).toEqual([
      "HOST_COMMAND_PROGRAM_UNRESOLVED",
    ]);
  });

  test("refuses a path that is relative, unreadable or another program", () => {
    const file = programFile("acme check v1");
    const pinnedRun = pinned(BARE, file);
    for (const path of [
      "bin/acme-check",
      join(dir as string, "missing", "acme-check"),
      join(dir as string, "acme-other"),
    ]) {
      const result = run(BARE, pinnedRun, path);
      expect(result.ok ? [] : codes(result.issues)).toEqual([
        "HOST_COMMAND_PROGRAM_UNRESOLVED",
      ]);
    }
    const absolute = { ...BARE, argv: ["/usr/bin/acme-check", "--all"] };
    const other = run(absolute, pinned(absolute, file), file);
    expect(other.ok ? [] : codes(other.issues)).toEqual([
      "HOST_COMMAND_PROGRAM_UNRESOLVED",
    ]);
  });
});
