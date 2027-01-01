/**
 * Contract for the process launch of the Node test shim
 * (`scripts/node-test/register.mjs`), behind CodeQL alert 14
 * (`js/shell-command-injection-from-environment`): both `Bun.spawn` and
 * `Bun.spawnSync` start the program with its arguments as a list, never
 * through a shell, refuse a command that is not a non-empty list of strings
 * before starting anything, and keep the exit codes, signals and output they
 * report today.
 *
 * The shim defines `Bun` only where Bun is absent, so each case runs in a Node
 * child that loads the shim with `--import`, from a folder whose name holds a
 * space, a quote and a semicolon.
 */
import { afterAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const REGISTER = join(import.meta.dir, "../../scripts/node-test/register.mjs");
const node = Bun.which("node");
const nodeVersion = node
  ? Bun.spawnSync([node, "-p", "process.versions.node"])
      .stdout.toString()
      .trim()
  : "";
const [major = 0, minor = 0] = nodeVersion.split(".").map(Number);
// `registerHooks` (used by the shim) needs Node 22.15 or later.
const canRun = node !== null && (major > 22 || (major === 22 && minor >= 15));

const scratch = mkdtempSync(join(tmpdir(), "node-test-spawn-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** A folder whose name a shell would split or end a command at. */
const odd = join(scratch, "a b'c;d");
mkdirSync(odd, { recursive: true });
const echo = join(odd, "echo args.mjs");
writeFileSync(
  echo,
  "process.stdout.write(JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }));\n",
);
const marker = join(odd, "pwned");

/** Arguments a shell would expand, split, quote or run. */
const TRICKY = [
  "a b",
  "'single'",
  '"double"',
  `$(touch '${marker}')`,
  `\`touch '${marker}'\``,
  `; touch '${marker}'`,
  `&& touch '${marker}'`,
  `| touch '${marker}'`,
  "*",
  "~",
  "$HOME",
  "a\nb",
  "tab\there",
  "",
  "--",
  "-e",
  "ü ✓",
  "back\\slash",
];

/**
 * Runs `body` (the text of an async function that gets `{ node, echo, tricky,
 * marker, odd }`) in a Node child with the shim loaded, and returns what it
 * wrote with `report(value)`.
 */
function inShim(body: string): unknown {
  const script = join(odd, `case-${crypto.randomUUID()}.mjs`);
  writeFileSync(
    script,
    [
      "const input = JSON.parse(process.env.CASE_INPUT);",
      "const report = (value) => process.stdout.write('\\n@@' + JSON.stringify(value) + '@@\\n');",
      `await (async ({ node, echo, tricky, marker, odd }) => {\n${body}\n})(input);`,
    ].join("\n"),
  );
  const result = Bun.spawnSync(
    [
      node as string,
      "--no-warnings",
      `--import=${pathToFileURL(REGISTER).href}`,
      script,
    ],
    {
      cwd: odd,
      env: {
        ...process.env,
        CASE_INPUT: JSON.stringify({
          node,
          echo,
          tricky: TRICKY,
          marker,
          odd,
        }),
      },
      timeout: 30_000,
    },
  );
  const stdout = result.stdout.toString();
  const match = /@@(.*)@@/su.exec(stdout);
  if (result.exitCode !== 0 || !match) {
    throw new Error(
      `shim child exited ${result.exitCode}\n--- stdout ---\n${stdout}\n--- stderr ---\n${result.stderr.toString()}`,
    );
  }
  return JSON.parse(match[1] as string);
}

describe.skipIf(!canRun)("node-test shim: process launch", () => {
  test("Bun.spawnSync passes every argument to the program unchanged", () => {
    const out = inShim(`
      const r = Bun.spawnSync([node, echo, ...tricky], { cwd: odd });
      report({ exitCode: r.exitCode, out: JSON.parse(r.stdout.toString()) });
    `) as { exitCode: number; out: { argv: string[]; cwd: string } };
    expect(out.exitCode).toBe(0);
    expect(out.out.argv).toEqual(TRICKY);
    expect(out.out.cwd).toBe(odd);
    expect(existsSync(marker)).toBe(false);
  }, 60_000);

  test("Bun.spawn passes every argument to the program unchanged", () => {
    const out = inShim(`
      const child = Bun.spawn([node, echo, ...tricky], { cwd: odd });
      const text = await new Response(child.stdout).text();
      report({ exitCode: await child.exited, out: JSON.parse(text) });
    `) as { exitCode: number; out: { argv: string[]; cwd: string } };
    expect(out.exitCode).toBe(0);
    expect(out.out.argv).toEqual(TRICKY);
    expect(out.out.cwd).toBe(odd);
    expect(existsSync(marker)).toBe(false);
  }, 60_000);

  test("a shell option in the options never reaches a shell", () => {
    const out = inShim(`
      const sync = Bun.spawnSync([node, echo, ...tricky], { shell: true });
      const child = Bun.spawn([node, echo, ...tricky], { shell: "/bin/sh" });
      const text = await new Response(child.stdout).text();
      await child.exited;
      report({
        sync: JSON.parse(sync.stdout.toString()).argv,
        async: JSON.parse(text).argv,
      });
    `) as { sync: string[]; async: string[] };
    expect(out.sync).toEqual(TRICKY);
    expect(out.async).toEqual(TRICKY);
    expect(existsSync(marker)).toBe(false);
  }, 60_000);

  test("a program path with spaces, quotes and a semicolon runs as one path", () => {
    // The program itself lives in the odd folder: a copy of nothing but a
    // link to node would need privileges, so run the echo script by its path
    // through node and check node resolved it as one argument.
    const out = inShim(`
      const r = Bun.spawnSync([node, echo, "x"]);
      report(JSON.parse(r.stdout.toString()).argv);
    `);
    expect(out).toEqual(["x"]);
  }, 60_000);

  test("both paths refuse a command that is not a non-empty list of strings, before starting anything", () => {
    const out = inShim(`
      // A program that would leave the marker if it ever started.
      const write = "require('node:fs').writeFileSync(process.argv[1], 'started')";
      const bad = [
        ["string", \`\${node} -e \${write}\`],
        ["empty list", []],
        ["empty program", [""]],
        ["number program", [1]],
        ["non-string argument", [node, "-e", write, marker, 1]],
        ["null argument", [node, "-e", write, marker, null]],
        ["non-string argument first", [node, 7, "-e", write, marker]],
        ["undefined", undefined],
        ["object", { 0: node, 1: "-e", 2: write, 3: marker, length: 4 }],
        // A hole reads as undefined: it must be refused, not started as "undefined".
        ["hole in the arguments", [node, "-e", write, marker, , "x"]],
        ["hole as the program", [, "-e", write, marker]],
      ];
      const values = [node, write, marker, echo];
      const results = [];
      for (const [label, command] of bad) {
        for (const kind of ["spawn", "spawnSync"]) {
          try {
            const r = Bun[kind](command);
            results.push({ label, kind, threw: false, pid: r?.pid ?? null });
          } catch (error) {
            const message = String(error?.message);
            results.push({
              label,
              kind,
              threw: true,
              name: error?.name,
              // The shim's own refusal, not an error Node throws later.
              api: message.startsWith(\`Bun.\${kind}: \`),
              // The refusal names position and type, never a value.
              leaks: values.some((value) => message.includes(value)),
            });
          }
        }
      }
      // Give a process that did start time to leave its marker.
      await Bun.sleep(500);
      report({ results, started: (await import("node:fs")).existsSync(marker) });
    `) as {
      results: {
        label: string;
        kind: string;
        threw: boolean;
        name?: string;
        api?: boolean;
        leaks?: boolean;
      }[];
      started: boolean;
    };
    expect(out.results.length).toBe(22);
    for (const result of out.results) {
      expect({
        ...result,
        name: result.name ?? null,
        api: result.api ?? null,
        leaks: result.leaks ?? null,
      }).toEqual({
        label: result.label,
        kind: result.kind,
        threw: true,
        name: "TypeError",
        api: true,
        leaks: false,
      });
    }
    expect(out.started).toBe(false);
  }, 60_000);

  test("exit codes, signals, output and time limits stay as Bun reports them", () => {
    const out = inShim(`
      const exit3 = Bun.spawnSync([node, "-e", "process.stdout.write('o'); process.stderr.write('e'); process.exit(3)"]);
      const slow = Bun.spawnSync([node, "-e", "setTimeout(() => {}, 20000)"], { timeout: 200 });
      const slowKill = Bun.spawnSync([node, "-e", "setTimeout(() => {}, 20000)"], { timeout: 200, killSignal: "SIGKILL" });
      const child = Bun.spawn([node, "-e", "setTimeout(() => {}, 20000)"]);
      const pidIsNumber = Number.isInteger(child.pid) && child.pid > 0;
      const stderrDefault = child.stderr === undefined;
      child.kill("SIGTERM");
      const killed = await child.exited;
      const missing = Bun.spawn([odd + "/no such program"]);
      const missingExit = await missing.exited;
      const missingSync = Bun.spawnSync([odd + "/no such program"]);
      const piped = Bun.spawn([node, "-e", "process.stdin.pipe(process.stdout)"], { stdin: "pipe" });
      piped.stdin.write("in");
      piped.stdin.end();
      const echoed = await new Response(piped.stdout).text();
      await piped.exited;
      report({
        exit3: { code: exit3.exitCode, success: exit3.success, out: exit3.stdout.toString(), err: exit3.stderr.toString() },
        slow: { timedOut: slow.exitedDueToTimeout, success: slow.success, signal: slow.signalCode },
        slowKill: { timedOut: slowKill.exitedDueToTimeout, signal: slowKill.signalCode },
        pidIsNumber,
        stderrDefault,
        killed,
        missingExit,
        missingSync: { code: missingSync.exitCode, success: missingSync.success },
        echoed,
      });
    `);
    expect(out).toEqual({
      exit3: { code: 3, success: false, out: "o", err: "e" },
      slow: { timedOut: true, success: false, signal: "SIGTERM" },
      slowKill: { timedOut: true, signal: "SIGKILL" },
      pidIsNumber: true,
      stderrDefault: true,
      killed: 143,
      missingExit: 1,
      missingSync: { code: null, success: false },
      echoed: "in",
    });
  }, 60_000);
});

describe("node-test shim: source", () => {
  const source = readFileSync(REGISTER, "utf8");

  test("starts processes only through the argument-list APIs, never a shell", () => {
    expect(source).not.toMatch(/\bexec(Sync)?\s*\(/u);
    expect(source).not.toMatch(/\bexecFile(Sync)?\s*\(/u);
    expect(source).not.toMatch(/shell\s*:\s*(true|["'`])/u);
  });

  test("both spawn paths turn the shell off explicitly", () => {
    const calls = [
      ...source.matchAll(/\b(spawn|spawnSync)\(\s*[^)]*?\{([^}]*)\}/gsu),
    ];
    const kinds = calls.map((call) => call[1]).sort();
    expect(kinds).toEqual(["spawn", "spawnSync"]);
    for (const call of calls) {
      expect(call[2]).toMatch(/\bshell\s*:\s*false\b/u);
    }
  });

  test("both spawn paths go through one launch helper that checks the command", () => {
    const body = (name: string) => {
      const start = source.indexOf(`function ${name}(`);
      expect(start).toBeGreaterThan(-1);
      const next = source.indexOf("\nfunction ", start + 1);
      return source.slice(start, next === -1 ? undefined : next);
    };
    const helpers = (text: string) =>
      new Set(
        [...text.matchAll(/\b(\w+)\(\s*command\b/gu)]
          .map((call) => call[1] as string)
          .filter((name) => !["spawn", "spawnSync"].includes(name)),
      );
    const shared = [...helpers(body("bunSpawn"))].filter((name) =>
      helpers(body("bunSpawnSync")).has(name),
    );
    expect(shared.length).toBe(1);
    expect(source).toMatch(new RegExp(`function ${shared[0]}\\(`, "u"));
    expect(body("bunSpawn")).not.toMatch(/command\[0\]|command\.slice/u);
    expect(body("bunSpawnSync")).not.toMatch(/command\[0\]|command\.slice/u);
  });

  test("the runner starts each Node process with its shell off", () => {
    const runner = readFileSync(
      join(import.meta.dir, "../../scripts/node-test.mjs"),
      "utf8",
    );
    expect(runner).not.toMatch(/\bexec(File)?(Sync)?\s*\(/u);
    const calls = [...runner.matchAll(/\bspawnSync\(([^;]*?)\);/gsu)];
    expect(calls.length).toBe(1);
    expect(calls[0]?.[1]).toMatch(/\bshell\s*:\s*false\b/u);
  });

  test("keeps no CodeQL suppression", () => {
    expect(source).not.toMatch(/codeql\[|lgtm\b|codeql-disable/iu);
  });
});
