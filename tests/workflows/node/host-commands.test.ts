import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkHostCommandPins,
  HOST_COMMAND_ISSUE_CODES,
  type HostCommandContract,
  type HostCommandIssue,
  hostCommandDigest,
  hostProgramDigest,
  pinHostCommands,
  resolveHostCommand,
  validateHostCommand,
} from "../../../src/workflows/node/index.js";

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

/** Where the host resolved the bare `bun` of {@link TEST}. */
const BUN = "/usr/bin/bun";

const LINT: HostCommandContract = {
  id: "acme-lint",
  version: "3",
  argv: ["/usr/bin/acme-lint", "--mode", "{mode}"],
  params: { mode: { type: "string", enum: ["fast", "full"], default: "fast" } },
  cwd: "project-root",
  envNames: [],
};

const PROGRAM = {
  version: "acme-lint 3.0.1",
  digest: `sha256:${"a".repeat(64)}`,
};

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
    const pins = pinHostCommands([
      { contract: TEST },
      { contract: LINT, program: PROGRAM },
    ]);
    expect(pins).toEqual({
      schema: "adk-llm-bridge.host-command-pins/v1",
      commands: [
        {
          id: "acme-lint",
          version: "3",
          digest: hostCommandDigest(LINT),
          program: PROGRAM,
        },
        { id: "acme-test", version: "1.2.0", digest: hostCommandDigest(TEST) },
      ],
    });
    expect(JSON.parse(JSON.stringify(pins))).toEqual(pins);
  });

  test("refuses a duplicate id when pinning", () => {
    expect(() =>
      pinHostCommands([{ contract: TEST }, { contract: TEST }]),
    ).toThrow(TypeError);
  });

  test("checks at claim: unchanged commands pass", () => {
    const pins = pinHostCommands([
      { contract: TEST },
      { contract: LINT, program: PROGRAM },
    ]);
    expect(
      checkHostCommandPins(pins, [
        { contract: LINT, program: PROGRAM },
        { contract: TEST },
      ]),
    ).toEqual({ ok: true, issues: [] });
  });

  test("checks at claim: a changed template, version, program or a removed command is refused", () => {
    const pins = pinHostCommands([
      { contract: TEST },
      { contract: LINT, program: PROGRAM },
    ]);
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
      { contract: { ...TEST, version: "1.3.0" } },
      { contract: LINT, program: PROGRAM },
    ]);
    expect(codes(bumped.issues)).toEqual([
      "HOST_COMMAND_VERSION_CHANGED",
      "HOST_COMMAND_PIN_CHANGED",
    ]);
  });

  test("a program pinned and now unknown, or unknown and now known, changed", () => {
    const pins = pinHostCommands([{ contract: LINT, program: PROGRAM }]);
    expect(
      codes(checkHostCommandPins(pins, [{ contract: LINT }]).issues),
    ).toEqual(["HOST_COMMAND_PROGRAM_CHANGED"]);
    const unpinned = pinHostCommands([{ contract: LINT }]);
    expect(
      codes(
        checkHostCommandPins(unpinned, [{ contract: LINT, program: PROGRAM }])
          .issues,
      ),
    ).toEqual(["HOST_COMMAND_PROGRAM_CHANGED"]);
  });

  test("a stored record that is not a pin set is refused", () => {
    for (const stored of [
      null,
      { schema: "other", commands: [] },
      {
        schema: "adk-llm-bridge.host-command-pins/v1",
        commands: [{ id: "acme-lint" }],
      },
    ]) {
      expect(
        codes(checkHostCommandPins(stored, [{ contract: LINT }]).issues),
      ).toEqual(["HOST_COMMAND_PINS_INVALID"]);
    }
  });
});

describe("resolveHostCommand", () => {
  const pins = pinHostCommands([
    { contract: TEST },
    { contract: LINT, program: PROGRAM },
  ]);
  const hostEnv = {
    ACME_API_KEY: "acme-test-key-0123456789abcdef",
    ACME_OTHER: "not passed",
    PATH: "/usr/bin",
  };

  test("fills each slot inside its own element and passes only the named env", () => {
    const result = resolveHostCommand({
      contract: TEST,
      programPath: BUN,
      pins,
      params: { path: "tests/billing two.test.ts", timeout: 90 },
      dirs: DIRS,
      hostEnv,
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
    const result = resolveHostCommand({
      contract: TEST,
      programPath: BUN,
      pins,
      params,
      dirs: DIRS,
      hostEnv,
    });
    expect(result.ok).toBe(false);
    if (!result.ok)
      expect(codes(result.issues)).toEqual(["HOST_COMMAND_PARAM_INVALID"]);
  });

  test("refuses an unknown or a missing param, and a value outside the enum", () => {
    const unknown = resolveHostCommand({
      contract: TEST,
      programPath: BUN,
      pins,
      params: { path: "a.ts", shell: "bash" },
      dirs: DIRS,
      hostEnv,
    });
    expect(unknown.ok ? [] : codes(unknown.issues)).toEqual([
      "HOST_COMMAND_PARAM_UNKNOWN",
    ]);
    // A request key is untrusted: it may be a pasted secret, so no issue repeats it.
    const pasted = "acme-pasted-secret-0123456789";
    const leaky = resolveHostCommand({
      contract: TEST,
      programPath: BUN,
      pins,
      params: { path: "a.ts", [pasted]: true },
      dirs: DIRS,
      hostEnv,
    });
    expect(leaky.ok ? [] : leaky.issues).toEqual([
      expect.objectContaining({
        code: "HOST_COMMAND_PARAM_UNKNOWN",
        path: "params",
      }),
    ]);
    expect(JSON.stringify(leaky)).not.toContain(pasted);
    const missing = resolveHostCommand({
      contract: TEST,
      programPath: BUN,
      pins,
      params: {},
      dirs: DIRS,
      hostEnv,
    });
    expect(missing.ok ? [] : codes(missing.issues)).toEqual([
      "HOST_COMMAND_PARAM_MISSING",
    ]);
    const outside = resolveHostCommand({
      contract: LINT,
      program: PROGRAM,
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
    const unpinned = resolveHostCommand({
      contract: { ...LINT, id: "acme-format" },
      params: {},
      pins,
      dirs: DIRS,
      hostEnv,
    });
    expect(unpinned.ok ? [] : codes(unpinned.issues)).toEqual([
      "HOST_COMMAND_UNPINNED",
    ]);
    const changed = resolveHostCommand({
      contract: { ...LINT, argv: ["/usr/bin/acme-lint", "--fix"], params: {} },
      program: PROGRAM,
      params: {},
      pins,
      dirs: DIRS,
      hostEnv,
    });
    expect(changed.ok ? [] : codes(changed.issues)).toEqual([
      "HOST_COMMAND_PIN_CHANGED",
    ]);
    const binary = resolveHostCommand({
      contract: LINT,
      program: { ...PROGRAM, version: "acme-lint 3.0.2" },
      params: {},
      pins,
      dirs: DIRS,
      hostEnv,
    });
    expect(binary.ok ? [] : codes(binary.issues)).toEqual([
      "HOST_COMMAND_PROGRAM_CHANGED",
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
    const offsetPins = pinHostCommands([{ contract: offset }]);
    const negative = resolveHostCommand({
      contract: offset,
      programPath: "/usr/bin/acme",
      pins: offsetPins,
      params: { n: -3 },
      dirs: DIRS,
      hostEnv,
    });
    expect(negative.ok ? [] : negative.issues).toEqual([
      expect.objectContaining({
        code: "HOST_COMMAND_PARAM_INVALID",
        path: "argv.2",
      }),
    ]);
    const positive = resolveHostCommand({
      contract: offset,
      programPath: "/usr/bin/acme",
      pins: offsetPins,
      params: { n: 3 },
      dirs: DIRS,
      hostEnv,
    });
    expect(positive.ok ? positive.command.argv : []).toEqual([
      "/usr/bin/acme",
      "--shift",
      "3",
      "--at=3",
    ]);
  });

  test("an explicit undefined param is absent: the default fills it", () => {
    const result = resolveHostCommand({
      contract: TEST,
      programPath: BUN,
      pins,
      params: { path: "a.ts", timeout: undefined, bail: undefined },
      dirs: DIRS,
      hostEnv,
    });
    expect(result.ok ? result.command.argv : result.issues).toEqual([
      BUN,
      "test",
      "a.ts",
      "--timeout=30",
      "--bail=false",
    ]);
    const required = resolveHostCommand({
      contract: TEST,
      programPath: BUN,
      pins,
      params: { path: undefined },
      dirs: DIRS,
      hostEnv,
    });
    expect(required.ok ? [] : codes(required.issues)).toEqual([
      "HOST_COMMAND_PARAM_MISSING",
    ]);
  });

  test("refuses a lane cwd when the run has no lane", () => {
    const result = resolveHostCommand({
      contract: TEST,
      programPath: BUN,
      pins,
      params: { path: "a.ts" },
      dirs: { projectRoot: DIRS.projectRoot },
      hostEnv,
    });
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
    const result = resolveHostCommand({
      contract: TEST,
      programPath: BUN,
      pins,
      params: { path: "a.ts" },
      dirs: { ...DIRS, laneWorktree },
      hostEnv,
    });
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

  test("spawns the resolved path whose digest the run pinned", () => {
    const file = programFile("acme check v1");
    const program = {
      version: "acme-check 1",
      digest: hostProgramDigest(file),
    };
    const pins = pinHostCommands([{ contract: BARE, program }]);
    const result = resolveHostCommand({
      contract: BARE,
      program,
      programPath: file,
      pins,
      params: {},
      dirs: DIRS,
      hostEnv: {},
    });
    expect(result.ok ? result.command.argv : result.issues).toEqual([
      file,
      "--all",
    ]);
  });

  test("refuses a pinned bare program without its resolved path", () => {
    const program = { version: "acme-check 1", digest: PROGRAM.digest };
    const pins = pinHostCommands([{ contract: BARE, program }]);
    const result = resolveHostCommand({
      contract: BARE,
      program,
      pins,
      params: {},
      dirs: DIRS,
      hostEnv: {},
    });
    expect(result.ok ? [] : codes(result.issues)).toEqual([
      "HOST_COMMAND_PROGRAM_UNRESOLVED",
    ]);
  });

  test("refuses a resolved file whose bytes changed since the pin", () => {
    const file = programFile("acme check v1");
    const program = {
      version: "acme-check 1",
      digest: hostProgramDigest(file),
    };
    const pins = pinHostCommands([{ contract: BARE, program }]);
    writeFileSync(file, "acme check v2");
    const result = resolveHostCommand({
      contract: BARE,
      program,
      programPath: file,
      pins,
      params: {},
      dirs: DIRS,
      hostEnv: {},
    });
    expect(result.ok ? [] : codes(result.issues)).toEqual([
      "HOST_COMMAND_PROGRAM_CHANGED",
    ]);
  });

  test("hashes a pinned absolute program even without its resolved path", () => {
    const file = programFile("acme check v1");
    const absolute = { ...BARE, argv: [file, "--all"] };
    const program = {
      version: "acme-check 1",
      digest: hostProgramDigest(file),
    };
    const pins = pinHostCommands([{ contract: absolute, program }]);
    const run = () =>
      resolveHostCommand({
        contract: absolute,
        program,
        pins,
        params: {},
        dirs: DIRS,
        hostEnv: {},
      });
    const same = run();
    expect(same.ok ? same.command.argv : same.issues).toEqual([file, "--all"]);
    writeFileSync(file, "acme check v2");
    const replaced = run();
    expect(replaced.ok ? [] : codes(replaced.issues)).toEqual([
      "HOST_COMMAND_PROGRAM_CHANGED",
    ]);
    rmSync(file);
    const missing = run();
    expect(missing.ok ? [] : codes(missing.issues)).toEqual([
      "HOST_COMMAND_PROGRAM_UNRESOLVED",
    ]);
  });

  test("refuses a bare program without its resolved path, though no program is pinned", () => {
    const pins = pinHostCommands([{ contract: BARE }]);
    const run = (programPath?: string) =>
      resolveHostCommand({
        contract: BARE,
        ...(programPath === undefined ? {} : { programPath }),
        pins,
        params: {},
        dirs: DIRS,
        hostEnv: { PATH: "/tmp/acme-planted" },
      });
    const bare = run();
    expect(bare.ok ? [] : codes(bare.issues)).toEqual([
      "HOST_COMMAND_PROGRAM_UNRESOLVED",
    ]);
    const resolved = run("/usr/local/bin/acme-check");
    expect(resolved.ok ? resolved.command.argv : resolved.issues).toEqual([
      "/usr/local/bin/acme-check",
      "--all",
    ]);
  });

  test("refuses a path that is relative, unreadable or another program", () => {
    const file = programFile("acme check v1");
    const program = {
      version: "acme-check 1",
      digest: hostProgramDigest(file),
    };
    const pins = pinHostCommands([{ contract: BARE, program }]);
    const run = (programPath: string) =>
      resolveHostCommand({
        contract: BARE,
        program,
        programPath,
        pins,
        params: {},
        dirs: DIRS,
        hostEnv: {},
      });
    for (const path of [
      "bin/acme-check",
      join(dir as string, "missing", "acme-check"),
      join(dir as string, "acme-other"),
    ]) {
      const result = run(path);
      expect(result.ok ? [] : codes(result.issues)).toEqual([
        "HOST_COMMAND_PROGRAM_UNRESOLVED",
      ]);
    }
    const absolute = { ...BARE, argv: ["/usr/bin/acme-check", "--all"] };
    const other = resolveHostCommand({
      contract: absolute,
      programPath: file,
      pins: pinHostCommands([{ contract: absolute }]),
      params: {},
      dirs: DIRS,
      hostEnv: {},
    });
    expect(other.ok ? [] : codes(other.issues)).toEqual([
      "HOST_COMMAND_PROGRAM_UNRESOLVED",
    ]);
  });
});
