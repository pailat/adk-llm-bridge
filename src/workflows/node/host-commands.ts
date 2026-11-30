import { createHash } from "node:crypto";
import { closeSync, openSync, readSync } from "node:fs";
import { basename, isAbsolute } from "node:path";
import { canonicalDigestSync } from "../internal/canonical-hash-node.js";
import {
  hiddenCharacterProblem,
  traversalAliasProblem,
} from "../internal/path-readings.js";
import { portablePathProblem } from "../internal/portable-path.js";

const PINS_SCHEMA = "adk-llm-bridge.host-command-pins/v1";
const ID_PATTERN = /^[a-z][a-z0-9-]{0,63}$/u;
const VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9.+_-]{0,63}$/u;
const ENV_NAME_PATTERN = /^[A-Z_][A-Z0-9_]{0,127}$/u;
const PARAM_NAME_PATTERN = /^[a-z][A-Za-z0-9_]{0,63}$/u;
const IDENTIFIER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const BARE_PROGRAM_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9._+-]{0,127}$/u;
const DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/u;
const SLOT_PATTERN = /\{([^{}]*)\}/gu;
const MAX_ARGV = 64;
const MAX_ARGV_ELEMENT = 512;
const MAX_PARAMS = 32;
const MAX_ENUM = 64;
const MAX_ENV_NAMES = 32;
const MAX_STRING_VALUE = 1_024;
const MAX_PROGRAM_VERSION = 256;
const PROGRAM_READ_CHUNK = 1024 * 1024;
const DEFAULT_MAX_PROGRAM_BYTES = 1024 * 1024 * 1024;

/**
 * Symbolic working directories of a host command, resolved per run: the
 * project root, the lane's worktree, or the run's own directory.
 *
 * @experimental
 */
export type HostCommandCwd = "project-root" | "lane-worktree" | "run-dir";

const CWDS: ReadonlySet<string> = new Set<HostCommandCwd>([
  "project-root",
  "lane-worktree",
  "run-dir",
]);

/**
 * A typed param of a host command. A string is closed: it takes an `enum`
 * of config-fixed values or a `format`, never a regex from the contract, so
 * no value can start with `-` and become an option.
 *
 * @remarks
 * Formats: `relative-path` (a canonical portable path below the cwd, no
 * `..`, no hidden characters) and `identifier` (letters, digits, `.`, `_`
 * and `-`, starting with a letter or digit, at most 128 characters). Every
 * string value is refused with a leading `-`, a control character or over
 * 1,024 characters. A param is `required`, or has a `default`, when an
 * argv slot uses it.
 *
 * @experimental
 */
export type HostCommandParam =
  | {
      readonly type: "string";
      readonly enum: readonly string[];
      readonly required?: boolean;
      readonly default?: string;
    }
  | {
      readonly type: "string";
      readonly format: "relative-path" | "identifier";
      readonly required?: boolean;
      readonly default?: string;
    }
  | {
      readonly type: "integer";
      readonly minimum: number;
      readonly maximum: number;
      readonly required?: boolean;
      readonly default?: number;
    }
  | {
      readonly type: "boolean";
      readonly required?: boolean;
      readonly default?: boolean;
    };

/**
 * A command the host may run for a workflow step: an argv template, a
 * symbolic cwd and env names only. The child process inherits nothing else.
 *
 * @experimental
 */
export interface HostCommandContract {
  /** Lowercase id: a letter, then letters, digits and `-`, at most 64. */
  readonly id: string;
  /**
   * Version of the contract, bumped by its owner on each change, such as
   * `1.2.0`: letters, digits, `.`, `+`, `_` and `-`, at most 64.
   */
  readonly version: string;
  /**
   * The argv, never a shell string. `argv[0]` is a literal program: a bare
   * name looked up on the host's `PATH`, or an absolute path. Other
   * elements may hold `{param}` slots; a filled element stays one element,
   * so a value never adds or splits arguments. Braces are only for slots.
   */
  readonly argv: readonly string[];
  /** The typed params, by name. */
  readonly params?: Readonly<Record<string, HostCommandParam>>;
  /** The symbolic working directory. */
  readonly cwd: HostCommandCwd;
  /**
   * Names of the host env variables the child receives; the values come
   * from the host, never from the contract or a request. Upper case, at
   * most 32 names.
   */
  readonly envNames: readonly string[];
}

/**
 * Codes of the issues the host-command functions return.
 *
 * @remarks
 * - `HOST_COMMAND_INVALID`: the contract breaks a rule of
 *   {@link HostCommandContract}.
 * - `HOST_COMMAND_PARAM_UNKNOWN`, `HOST_COMMAND_PARAM_MISSING`,
 *   `HOST_COMMAND_PARAM_INVALID`: a request param is not declared, a
 *   required one is absent, or a value has the wrong type, is outside the
 *   enum, range or format, starts with `-` or holds a control character.
 * - `HOST_COMMAND_CWD_UNAVAILABLE`: the run has no directory for the cwd,
 *   such as `lane-worktree` with no lane, or the directory is empty,
 *   relative or holds a control character.
 * - `HOST_COMMAND_PINS_INVALID`: a stored pin set is not one.
 * - `HOST_COMMAND_UNPINNED`: the run did not pin the command.
 * - `HOST_COMMAND_REMOVED`: the run pinned a command the host no longer has.
 * - `HOST_COMMAND_VERSION_CHANGED`: its contract version changed.
 * - `HOST_COMMAND_PIN_CHANGED`: its contract digest changed.
 * - `HOST_COMMAND_PROGRAM_CHANGED`: its program's version or digest
 *   changed, or one side has a program record and the other not, or the
 *   file at the resolved program path, or at an absolute `argv[0]`, no
 *   longer has the pinned digest.
 * - `HOST_COMMAND_PROGRAM_UNRESOLVED`: the resolved program path is
 *   missing for a pinned program run by bare name, is not absolute, is not
 *   the contract's program, or the pinned program file cannot be read.
 *
 * @experimental
 */
export const HOST_COMMAND_ISSUE_CODES = Object.freeze([
  "HOST_COMMAND_INVALID",
  "HOST_COMMAND_PARAM_UNKNOWN",
  "HOST_COMMAND_PARAM_MISSING",
  "HOST_COMMAND_PARAM_INVALID",
  "HOST_COMMAND_CWD_UNAVAILABLE",
  "HOST_COMMAND_PINS_INVALID",
  "HOST_COMMAND_UNPINNED",
  "HOST_COMMAND_REMOVED",
  "HOST_COMMAND_VERSION_CHANGED",
  "HOST_COMMAND_PIN_CHANGED",
  "HOST_COMMAND_PROGRAM_CHANGED",
  "HOST_COMMAND_PROGRAM_UNRESOLVED",
] as const);

/**
 * Code of a host-command issue.
 *
 * @experimental
 */
export type HostCommandIssueCode = (typeof HOST_COMMAND_ISSUE_CODES)[number];

/**
 * One problem with a host command, its pins or a request to run it.
 *
 * @experimental
 */
export interface HostCommandIssue {
  /** What is wrong; see {@link HOST_COMMAND_ISSUE_CODES}. */
  readonly code: HostCommandIssueCode;
  /** The command id, when known. */
  readonly commandId?: string;
  /** Where, such as `argv.2` or `params.path`; empty for the whole value. */
  readonly path: string;
  /** What is wrong, for people. Holds no param value. */
  readonly message: string;
}

/**
 * The program a command runs, as the host recorded it: a version the host
 * read (such as the output of `--version`) and the digest of its file
 * ({@link hostProgramDigest}).
 *
 * @experimental
 */
export interface HostCommandProgram {
  /** At most 256 characters, no control characters. */
  readonly version: string;
  /** `sha256:` and 64 lowercase hex digits. */
  readonly digest: string;
}

/**
 * A command as the host has it now: its contract and its program record.
 *
 * @experimental
 */
export interface HostCommandEntry {
  /** The contract. */
  readonly contract: HostCommandContract;
  /**
   * The program record. Required: each call hashes the file it spawns
   * against it, so a replaced binary is refused.
   */
  readonly program: HostCommandProgram;
}

/**
 * What a run recorded about one command.
 *
 * @experimental
 */
export interface HostCommandPin {
  /** The command id. */
  readonly id: string;
  /** The contract version. */
  readonly version: string;
  /** {@link hostCommandDigest} of the contract. */
  readonly digest: string;
  /** The program record. */
  readonly program: HostCommandProgram;
}

/**
 * The host commands a run pinned when it started; store it with the run.
 *
 * @experimental
 */
export interface HostCommandPins {
  /** Always `adk-llm-bridge.host-command-pins/v1`. */
  readonly schema: typeof PINS_SCHEMA;
  /** One pin per command, sorted by id. */
  readonly commands: readonly HostCommandPin[];
}

/**
 * Result of {@link validateHostCommand} and {@link checkHostCommandPins}.
 *
 * @experimental
 */
export interface HostCommandCheck {
  /** `true` when there is no issue. */
  readonly ok: boolean;
  /** The issues, in the order found. */
  readonly issues: readonly HostCommandIssue[];
}

/**
 * The real directories of a run, absolute.
 *
 * @experimental
 */
export interface HostCommandDirs {
  /** For `project-root`. */
  readonly projectRoot: string;
  /** For `lane-worktree`; absent when the run has no lane. */
  readonly laneWorktree?: string;
  /** For `run-dir`; absent when the run has none. */
  readonly runDir?: string;
}

/**
 * Input of {@link resolveHostCommand}.
 *
 * @experimental
 */
export interface ResolveHostCommandInput {
  /** The id of the command to run. */
  readonly commandId: string;
  /**
   * Every command the host has now, with its program record. Every pin of
   * the run is checked against them on each call, as
   * {@link checkHostCommandPins} does.
   */
  readonly entries: readonly HostCommandEntry[];
  /**
   * The absolute path the host resolved `argv[0]` to, such as after its own
   * `PATH` lookup: its base name must be a bare `argv[0]`, or it must equal
   * an absolute one. It becomes `argv[0]` of the command, so the child does
   * not look the program up again with the env it gets, and its digest is
   * checked against the pinned program record. Required when `argv[0]` is
   * a bare name.
   */
  readonly programPath?: string;
  /** The run's pins, as stored when it started. */
  readonly pins: unknown;
  /** The request's params, by name. */
  readonly params: Readonly<Record<string, unknown>>;
  /** The run's directories. */
  readonly dirs: HostCommandDirs;
  /** The host env; only the contract's `envNames` are copied out of it. */
  readonly hostEnv: Readonly<Record<string, string | undefined>>;
}

/**
 * A command ready to spawn. Spawn `argv` in `cwd` with exactly `env` (do
 * not merge the parent's env) and no shell.
 *
 * @experimental
 */
export interface ResolvedHostCommand {
  /** The command id. */
  readonly id: string;
  /** The filled argv. */
  readonly argv: readonly string[];
  /** The real working directory. */
  readonly cwd: string;
  /** The contract's env names the host env has, with their values. */
  readonly env: Readonly<Record<string, string>>;
  /** The checked params, defaults filled, to record with the call. */
  readonly params: Readonly<Record<string, string | number | boolean>>;
  /** The run's pin the command matched, to record with the call. */
  readonly pin: HostCommandPin;
}

/**
 * Result of {@link resolveHostCommand}.
 *
 * @experimental
 */
export type ResolveHostCommandResult =
  | { readonly ok: true; readonly command: ResolvedHostCommand }
  | { readonly ok: false; readonly issues: readonly HostCommandIssue[] };

/**
 * Checks a host command contract.
 *
 * @remarks
 * Refused, as `HOST_COMMAND_INVALID`: unknown keys (a `pattern` too, since
 * the contract takes no regex), a bad id or version, an empty or long argv,
 * a program that is a slot, a shell string or a relative path, a control
 * character or a stray brace in argv, a slot with no param, a slot param
 * that is neither required nor defaulted, a free string param (no `enum`,
 * no `format`), an enum value or default that a request could not pass, an
 * unknown cwd, and bad or repeated env names.
 *
 * @param contract - The value to check, as read from the host config.
 * @returns Whether it is a valid contract, and every issue.
 *
 * @experimental
 */
export function validateHostCommand(contract: unknown): HostCommandCheck {
  const issues: HostCommandIssue[] = [];
  const add = (path: string, message: string): void => {
    issues.push({
      code: "HOST_COMMAND_INVALID",
      ...(isRecord(contract) && typeof contract.id === "string"
        ? { commandId: contract.id }
        : {}),
      path,
      message,
    });
  };
  if (!isRecord(contract)) {
    add("", "a host command contract must be an object");
    return { ok: false, issues };
  }
  unknownKeys(
    contract,
    ["id", "version", "argv", "params", "cwd", "envNames"],
    "",
    add,
  );
  if (typeof contract.id !== "string" || !ID_PATTERN.test(contract.id)) {
    add("id", "must be a lowercase id of at most 64 characters");
  }
  if (
    typeof contract.version !== "string" ||
    !VERSION_PATTERN.test(contract.version)
  ) {
    add("version", "must be 1 to 64 letters, digits, `.`, `+`, `_` or `-`");
  }
  const params = validateParams(contract.params, add);
  validateArgv(contract.argv, params, add);
  if (typeof contract.cwd !== "string" || !CWDS.has(contract.cwd)) {
    add("cwd", "must be project-root, lane-worktree or run-dir");
  }
  validateEnvNames(contract.envNames, add);
  return { ok: issues.length === 0, issues };
}

/**
 * Digest of a host command contract, the value a run pins.
 *
 * @remarks
 * `sha256:` and the hex SHA-256 of the canonical JSON of the contract's
 * fields (id, version, argv, params, cwd, env names), so key order does not
 * matter and any change to the template, a param, the cwd or the env names
 * changes it.
 *
 * @param contract - A valid contract.
 * @returns The digest.
 * @throws TypeError when the contract is not valid.
 *
 * @experimental
 */
export function hostCommandDigest(contract: HostCommandContract): string {
  assertValid(contract);
  return canonicalDigestSync({
    id: contract.id,
    version: contract.version,
    argv: contract.argv,
    params: contract.params ?? {},
    cwd: contract.cwd,
    envNames: contract.envNames,
  });
}

/**
 * Pins the host commands a run may use, when it starts.
 *
 * @remarks
 * Records, per command, its id, contract version and digest, and its
 * program record. Store the result with the run and pass it back to
 * {@link checkHostCommandPins} when a worker claims the run and to
 * {@link resolveHostCommand} on each call: a command that changed since is
 * refused. The result is plain JSON.
 *
 * @param entries - The commands, with their program records.
 * @returns The pins, sorted by id.
 * @throws TypeError when a contract or a program record is not valid or
 * missing, or two entries share an id.
 *
 * @experimental
 */
export function pinHostCommands(
  entries: readonly HostCommandEntry[],
): HostCommandPins {
  const seen = new Set<string>();
  const commands = entries.map((entry) => {
    const pin = pinOf(entry);
    if (seen.has(pin.id)) {
      throw new TypeError(`pinHostCommands: id ${pin.id} repeats`);
    }
    seen.add(pin.id);
    return pin;
  });
  commands.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { schema: PINS_SCHEMA, commands };
}

/**
 * Checks a run's pins against the host's commands now, such as when a
 * worker claims the run.
 *
 * @remarks
 * Each pinned command must still exist with the same contract version,
 * digest and program record. Commands the host has but the run did not pin
 * are ignored here; {@link resolveHostCommand} refuses them. A contract that
 * is no longer valid is a `HOST_COMMAND_PIN_CHANGED`. Call it to refuse a
 * claim early; {@link resolveHostCommand} runs the same check on each call.
 *
 * @param pins - The pins stored with the run, as read back.
 * @param entries - The host's commands now.
 * @returns Whether every pin holds, and the issues in pin order.
 *
 * @experimental
 */
export function checkHostCommandPins(
  pins: unknown,
  entries: readonly HostCommandEntry[],
): HostCommandCheck {
  const parsed = parsePins(pins);
  if (parsed === undefined) {
    return { ok: false, issues: [pinsInvalid()] };
  }
  const issues = pinsDrift(parsed, entriesById(entries));
  return { ok: issues.length === 0, issues };
}

/**
 * Turns a request to run a pinned host command into the argv, cwd and env
 * to spawn.
 *
 * @remarks
 * The command must be in the run's pins, and every pinned command must
 * still be in `entries` unchanged since (version, digest and program
 * record): the claim check of {@link checkHostCommandPins} runs on each
 * call, so a run whose pins no longer hold, because a command was removed
 * or changed, gets no command at all. Each param is checked against its type:
 * unknown params, missing required ones, wrong types, values outside the
 * enum, range or format, and strings with a leading `-` or a control
 * character are refused; defaults are filled. Each `{slot}` is replaced in
 * its own element. The cwd is the run's directory for the symbolic cwd,
 * which must be absolute. The env holds only the contract's env names that
 * the host env has, so a bare `argv[0]` is never spawned as is, since the
 * child would look it up on whatever `PATH` it gets: pass `programPath`,
 * which becomes `argv[0]` and whose digest is checked against the pinned
 * program record. An absolute `argv[0]` is hashed even without
 * `programPath`. Every pin has a program record, so the file spawned is
 * always hashed. A param set to `undefined` is absent. No issue message
 * holds a param value or an unknown param name.
 *
 * The file is hashed here and run later by the host, so a file replaced in
 * between runs unchecked: keep the program where the agent cannot write,
 * and spawn right after this returns.
 *
 * @param input - The command id, the host's commands, the run's pins, the
 * params, the run's directories and the host env.
 * @returns The command to spawn, or the issues.
 *
 * @experimental
 */
export function resolveHostCommand(
  input: ResolveHostCommandInput,
): ResolveHostCommandResult {
  const { commandId } = input;
  const parsed = parsePins(input.pins);
  if (parsed === undefined) {
    return { ok: false, issues: [pinsInvalid(commandId)] };
  }
  const pin = parsed.commands.find((candidate) => candidate.id === commandId);
  if (pin === undefined) {
    return {
      ok: false,
      issues: [
        {
          code: "HOST_COMMAND_UNPINNED",
          commandId,
          path: "",
          message: `the run did not pin ${commandId}`,
        },
      ],
    };
  }
  const byId = entriesById(input.entries);
  const drift = pinsDrift(parsed, byId);
  if (drift.length > 0) return { ok: false, issues: drift };
  // The pin held, so the entry exists and its contract is the valid one pinned.
  const contract = (byId.get(commandId) as HostCommandEntry).contract;

  const issues: HostCommandIssue[] = [];
  const declared = contract.params ?? {};
  const values: Record<string, string | number | boolean> = {};
  const request = isRecord(input.params) ? input.params : {};
  // A request key is untrusted, maybe a pasted secret: count, never name it.
  const unknown = Object.keys(request).filter(
    (name) => !Object.hasOwn(declared, name),
  ).length;
  if (unknown > 0) {
    issues.push({
      code: "HOST_COMMAND_PARAM_UNKNOWN",
      commandId: contract.id,
      path: "params",
      message: `the request has ${unknown} param${unknown === 1 ? "" : "s"} ${contract.id} does not declare`,
    });
  }
  for (const [name, spec] of Object.entries(declared)) {
    // An own property set to `undefined` is absent, so the default fills it.
    const requested = Object.hasOwn(request, name) ? request[name] : undefined;
    const value = requested === undefined ? spec.default : requested;
    if (value === undefined) {
      if (spec.required === true) {
        issues.push(
          paramIssue(
            "HOST_COMMAND_PARAM_MISSING",
            contract.id,
            name,
            "is required",
          ),
        );
      }
      continue;
    }
    const problem = paramValueProblem(spec, value);
    if (problem !== undefined) {
      issues.push(
        paramIssue("HOST_COMMAND_PARAM_INVALID", contract.id, name, problem),
      );
      continue;
    }
    values[name] = value as string | number | boolean;
  }

  const cwd = cwdOf(contract.cwd, input.dirs);
  if (cwd === undefined) {
    issues.push({
      code: "HOST_COMMAND_CWD_UNAVAILABLE",
      commandId: contract.id,
      path: "cwd",
      message: `the run has no directory for ${contract.cwd}`,
    });
  }
  if (issues.length > 0 || cwd === undefined) return { ok: false, issues };
  const program = programOf(contract, pin, input.programPath);
  if (typeof program !== "string") return { ok: false, issues: [program] };

  const argv = contract.argv.map((element, index) =>
    index === 0
      ? program
      : element.replace(SLOT_PATTERN, (_slot, name: string) =>
          String(values[name]),
        ),
  );
  for (const [index, element] of argv.entries()) {
    // A negative integer in a slot that starts its element reads as an option.
    if (element.startsWith("-") && !contract.argv[index]?.startsWith("-")) {
      issues.push({
        code: "HOST_COMMAND_PARAM_INVALID",
        commandId: contract.id,
        path: `argv.${index}`,
        message: "a filled argument must not start with `-`",
      });
    }
  }
  if (issues.length > 0) return { ok: false, issues };
  const env: Record<string, string> = {};
  for (const name of contract.envNames) {
    const value = input.hostEnv[name];
    if (typeof value === "string") env[name] = value;
  }
  return {
    ok: true,
    command: { id: contract.id, argv, cwd, env, params: values, pin },
  };
}

/**
 * Digest of a program file, for {@link HostCommandProgram}.
 *
 * @remarks
 * `sha256:` and the hex SHA-256 of the file's bytes, read in 1 MiB chunks,
 * at most `maxBytes` of them. Pass the path the host will run, after its
 * own `PATH` lookup; symlinks are followed.
 *
 * @param path - Path to the program file.
 * @param options - `maxBytes`: the largest file it hashes, 1 GiB by
 * default.
 * @returns The digest.
 * @throws The file system error when the file cannot be read, a
 * `RangeError` when it is over `maxBytes`, and a `TypeError` when
 * `maxBytes` is not a positive integer.
 *
 * @experimental
 */
export function hostProgramDigest(
  path: string,
  options: { readonly maxBytes?: number } = {},
): string {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_PROGRAM_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw new TypeError(
      "hostProgramDigest: maxBytes must be a positive integer",
    );
  }
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(PROGRAM_READ_CHUNK);
  const fd = openSync(path, "r");
  try {
    let total = 0;
    for (;;) {
      const read = readSync(fd, buffer, 0, buffer.length, null);
      if (read === 0) break;
      total += read;
      if (total > maxBytes) {
        throw new RangeError(
          `hostProgramDigest: the program is over ${maxBytes} bytes`,
        );
      }
      hash.update(buffer.subarray(0, read));
    }
  } finally {
    closeSync(fd);
  }
  return `sha256:${hash.digest("hex")}`;
}

type Add = (path: string, message: string) => void;

/**
 * Whether `value` holds an ASCII or Latin-1 control character, or DEL: a
 * terminal or a parser downstream may act on them.
 */
function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function unknownKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  prefix: string,
  add: Add,
): void {
  for (const key of Object.keys(value)) {
    if (allowed.includes(key)) continue;
    add(
      `${prefix}${key}`,
      key === "pattern"
        ? "a regex is not accepted; use an enum or a format"
        : "is not a field of a host command",
    );
  }
}

function validateParams(
  value: unknown,
  add: Add,
): ReadonlyMap<string, Record<string, unknown>> {
  const params = new Map<string, Record<string, unknown>>();
  if (value === undefined) return params;
  if (!isRecord(value)) {
    add("params", "must be an object");
    return params;
  }
  const entries = Object.entries(value);
  if (entries.length > MAX_PARAMS) {
    add("params", `must have at most ${MAX_PARAMS} params`);
  }
  for (const [name, spec] of entries) {
    const path = `params.${name}`;
    if (!PARAM_NAME_PATTERN.test(name)) {
      add(
        path,
        "a param name is a lowercase letter, then letters, digits or `_`",
      );
      continue;
    }
    if (!isRecord(spec)) {
      add(path, "must be an object");
      continue;
    }
    params.set(name, spec);
    if (spec.required !== undefined && typeof spec.required !== "boolean") {
      add(`${path}.required`, "must be a boolean");
    }
    switch (spec.type) {
      case "string":
        validateStringParam(spec, path, add);
        break;
      case "integer":
        unknownKeys(
          spec,
          ["type", "minimum", "maximum", "required", "default"],
          `${path}.`,
          add,
        );
        if (
          !Number.isSafeInteger(spec.minimum) ||
          !Number.isSafeInteger(spec.maximum) ||
          (spec.minimum as number) > (spec.maximum as number)
        ) {
          add(path, "an integer param needs integer minimum <= maximum");
        } else if (
          spec.default !== undefined &&
          paramValueProblem(spec as HostCommandParam, spec.default) !==
            undefined
        ) {
          add(`${path}.default`, "is not a value the param accepts");
        }
        break;
      case "boolean":
        unknownKeys(spec, ["type", "required", "default"], `${path}.`, add);
        if (spec.default !== undefined && typeof spec.default !== "boolean") {
          add(`${path}.default`, "must be a boolean");
        }
        break;
      default:
        add(`${path}.type`, "must be string, integer or boolean");
    }
  }
  return params;
}

function validateStringParam(
  spec: Record<string, unknown>,
  path: string,
  add: Add,
): void {
  const hasEnum = spec.enum !== undefined;
  const hasFormat = spec.format !== undefined;
  unknownKeys(
    spec,
    ["type", hasEnum ? "enum" : "format", "required", "default"],
    `${path}.`,
    add,
  );
  if (!hasEnum && !hasFormat) {
    add(
      path,
      "a string param needs an enum or a format, so a value cannot become an option",
    );
    return;
  }
  if (hasEnum) {
    if (
      !Array.isArray(spec.enum) ||
      spec.enum.length === 0 ||
      spec.enum.length > MAX_ENUM ||
      new Set(spec.enum).size !== spec.enum.length
    ) {
      add(`${path}.enum`, `must be 1 to ${MAX_ENUM} distinct strings`);
      return;
    }
    for (const [index, member] of spec.enum.entries()) {
      if (typeof member !== "string" || stringProblem(member) !== undefined) {
        add(`${path}.enum.${index}`, "must be a string a request could pass");
      }
    }
  } else if (spec.format !== "relative-path" && spec.format !== "identifier") {
    add(`${path}.format`, "must be relative-path or identifier");
    return;
  }
  if (
    spec.default !== undefined &&
    paramValueProblem(spec as HostCommandParam, spec.default) !== undefined
  ) {
    add(`${path}.default`, "is not a value the param accepts");
  }
}

function validateArgv(
  value: unknown,
  params: ReadonlyMap<string, Record<string, unknown>>,
  add: Add,
): void {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_ARGV) {
    add("argv", `must be 1 to ${MAX_ARGV} strings`);
    return;
  }
  for (const [index, element] of value.entries()) {
    const path = `argv.${index}`;
    if (
      typeof element !== "string" ||
      element.length === 0 ||
      element.length > MAX_ARGV_ELEMENT
    ) {
      add(path, `must be a string of 1 to ${MAX_ARGV_ELEMENT} characters`);
      continue;
    }
    if (hasControlCharacter(element)) {
      add(path, "must not hold a control character");
      continue;
    }
    const slots = [...element.matchAll(SLOT_PATTERN)].map(
      (match) => match[1] as string,
    );
    if (element.replace(SLOT_PATTERN, "").match(/[{}]/u) !== null) {
      add(path, "a brace is only for a `{param}` slot");
    }
    if (index === 0) {
      if (slots.length > 0) {
        add(path, "the program may not be a slot");
      } else if (!isAbsolute(element) && !BARE_PROGRAM_PATTERN.test(element)) {
        add(
          path,
          "the program is a bare name or an absolute path, never a shell string",
        );
      }
      continue;
    }
    for (const slot of slots) {
      const spec = params.get(slot);
      if (spec === undefined) {
        add(path, `slot {${slot}} is not a declared param`);
      } else if (spec.required !== true && spec.default === undefined) {
        add(path, `slot {${slot}} needs a required param or a default`);
      }
    }
  }
}

function validateEnvNames(value: unknown, add: Add): void {
  if (!Array.isArray(value) || value.length > MAX_ENV_NAMES) {
    add("envNames", `must be at most ${MAX_ENV_NAMES} names`);
    return;
  }
  const seen = new Set<string>();
  for (const [index, name] of value.entries()) {
    if (typeof name !== "string" || !ENV_NAME_PATTERN.test(name)) {
      add(`envNames.${index}`, "must be an upper-case env name, not a value");
    } else if (seen.has(name)) {
      add(`envNames.${index}`, "repeats");
    } else {
      seen.add(name);
    }
  }
}

function stringProblem(value: string): string | undefined {
  if (value.length === 0) return "must not be empty";
  if (value.length > MAX_STRING_VALUE) {
    return `must be at most ${MAX_STRING_VALUE} characters`;
  }
  if (value.startsWith("-")) return "must not start with `-`";
  if (hasControlCharacter(value)) return "must not hold a control character";
  return undefined;
}

function paramValueProblem(
  spec: HostCommandParam,
  value: unknown,
): string | undefined {
  switch (spec.type) {
    case "string": {
      if (typeof value !== "string") return "must be a string";
      const problem = stringProblem(value);
      if (problem !== undefined) return problem;
      if ("enum" in spec) {
        return spec.enum.includes(value)
          ? undefined
          : "is not one of the allowed values";
      }
      if (spec.format === "identifier") {
        return IDENTIFIER_PATTERN.test(value)
          ? undefined
          : "is not an identifier";
      }
      const pathProblem =
        portablePathProblem(value, { canonical: true }) ??
        hiddenCharacterProblem(value) ??
        traversalAliasProblem(value);
      return pathProblem === undefined ? undefined : `path ${pathProblem}`;
    }
    case "integer":
      if (!Number.isSafeInteger(value)) return "must be an integer";
      return (value as number) < spec.minimum ||
        (value as number) > spec.maximum
        ? `must be from ${spec.minimum} to ${spec.maximum}`
        : undefined;
    case "boolean":
      return typeof value === "boolean" ? undefined : "must be a boolean";
  }
}

function paramIssue(
  code: HostCommandIssueCode,
  commandId: string,
  name: string,
  problem: string,
): HostCommandIssue {
  return {
    code,
    commandId,
    path: `params.${name}`,
    message: `param ${name} ${problem}`,
  };
}

function assertValid(contract: HostCommandContract): void {
  const check = validateHostCommand(contract);
  if (!check.ok) {
    const first = check.issues[0] as HostCommandIssue;
    throw new TypeError(
      `Host command contract is not valid: ${first.path || "contract"} ${first.message}`,
    );
  }
}

function programProblem(program: unknown): boolean {
  return (
    !isRecord(program) ||
    Object.keys(program).some((key) => key !== "version" && key !== "digest") ||
    typeof program.version !== "string" ||
    program.version.length === 0 ||
    program.version.length > MAX_PROGRAM_VERSION ||
    hasControlCharacter(program.version) ||
    typeof program.digest !== "string" ||
    !DIGEST_PATTERN.test(program.digest)
  );
}

function pinOf(entry: HostCommandEntry): HostCommandPin {
  const digest = hostCommandDigest(entry.contract);
  // Without a record the file spawned would never be hashed.
  if (programProblem(entry.program)) {
    throw new TypeError(
      `pinHostCommands: the program record of ${entry.contract.id} is missing or not valid`,
    );
  }
  return {
    id: entry.contract.id,
    version: entry.contract.version,
    digest,
    program: { version: entry.program.version, digest: entry.program.digest },
  };
}

function entriesById(
  entries: readonly HostCommandEntry[],
): Map<string, HostCommandEntry> {
  const byId = new Map<string, HostCommandEntry>();
  for (const entry of entries) {
    if (isRecord(entry.contract) && typeof entry.contract.id === "string") {
      byId.set(entry.contract.id, entry);
    }
  }
  return byId;
}

/** Every pin checked against the host's commands now, in pin order. */
function pinsDrift(
  pins: HostCommandPins,
  byId: ReadonlyMap<string, HostCommandEntry>,
): HostCommandIssue[] {
  const issues: HostCommandIssue[] = [];
  for (const pin of pins.commands) {
    const entry = byId.get(pin.id);
    if (entry === undefined) {
      issues.push({
        code: "HOST_COMMAND_REMOVED",
        commandId: pin.id,
        path: "",
        message: `the run pinned ${pin.id}, which the host no longer has`,
      });
      continue;
    }
    issues.push(...pinDrift(pin, entry));
  }
  return issues;
}

function parsePins(value: unknown): HostCommandPins | undefined {
  if (
    !isRecord(value) ||
    value.schema !== PINS_SCHEMA ||
    !Array.isArray(value.commands)
  ) {
    return undefined;
  }
  const seen = new Set<string>();
  for (const pin of value.commands) {
    if (
      !isRecord(pin) ||
      typeof pin.id !== "string" ||
      !ID_PATTERN.test(pin.id) ||
      seen.has(pin.id) ||
      typeof pin.version !== "string" ||
      !VERSION_PATTERN.test(pin.version) ||
      typeof pin.digest !== "string" ||
      !DIGEST_PATTERN.test(pin.digest) ||
      programProblem(pin.program)
    ) {
      return undefined;
    }
    seen.add(pin.id);
  }
  return value as unknown as HostCommandPins;
}

function pinsInvalid(commandId?: string): HostCommandIssue {
  return {
    code: "HOST_COMMAND_PINS_INVALID",
    ...(commandId === undefined ? {} : { commandId }),
    path: "",
    message: "the run's host command pins are not a valid pin set",
  };
}

function pinDrift(
  pin: HostCommandPin,
  entry: HostCommandEntry,
): HostCommandIssue[] {
  const issues: HostCommandIssue[] = [];
  const issue = (code: HostCommandIssueCode, message: string): void => {
    issues.push({ code, commandId: pin.id, path: "", message });
  };
  if (entry.contract.version !== pin.version) {
    issue(
      "HOST_COMMAND_VERSION_CHANGED",
      `${pin.id} is at version ${String(entry.contract.version)}, the run pinned ${pin.version}`,
    );
  }
  let digest: string | undefined;
  try {
    digest = hostCommandDigest(entry.contract);
  } catch {
    digest = undefined;
  }
  if (digest !== pin.digest) {
    issue(
      "HOST_COMMAND_PIN_CHANGED",
      `the contract of ${pin.id} changed since the run pinned it`,
    );
  }
  // A host value read back as untyped JSON may lack its record.
  const program: unknown = entry.program;
  const same =
    isRecord(program) &&
    program.version === pin.program.version &&
    program.digest === pin.program.digest;
  if (!same) {
    issue(
      "HOST_COMMAND_PROGRAM_CHANGED",
      `the program of ${pin.id} changed since the run pinned it`,
    );
  }
  return issues;
}

/**
 * The program to spawn: the host's resolved path when given, checked
 * against `argv[0]`; otherwise an absolute `argv[0]` itself. A bare
 * `argv[0]` needs the resolved path. The file at that path is always hashed
 * against the pinned program digest.
 */
function programOf(
  contract: HostCommandContract,
  pin: HostCommandPin,
  programPath: string | undefined,
): string | HostCommandIssue {
  const literal = contract.argv[0] as string;
  const unresolved = (message: string): HostCommandIssue => ({
    code: "HOST_COMMAND_PROGRAM_UNRESOLVED",
    commandId: contract.id,
    path: "programPath",
    message,
  });
  let path: string;
  if (programPath === undefined) {
    // A bare name would be looked up on whatever `PATH` the child gets.
    if (!isAbsolute(literal)) {
      return unresolved(
        `${contract.id} runs a program by bare name; pass the path the host resolved`,
      );
    }
    // The path is known, so the file is hashed against the pin.
    path = literal;
  } else {
    if (
      typeof programPath !== "string" ||
      !isAbsolute(programPath) ||
      hasControlCharacter(programPath)
    ) {
      return unresolved("the program path must be absolute");
    }
    const matches = isAbsolute(literal)
      ? programPath === literal
      : basename(programPath) === literal;
    if (!matches) {
      return unresolved(
        `the program path is not the program of ${contract.id}`,
      );
    }
    path = programPath;
  }
  let digest: string;
  try {
    digest = hostProgramDigest(path);
  } catch {
    return unresolved(`the program of ${contract.id} cannot be read`);
  }
  if (digest !== pin.program.digest) {
    return {
      code: "HOST_COMMAND_PROGRAM_CHANGED",
      commandId: contract.id,
      path: "programPath",
      message: `the program file of ${contract.id} changed since the run pinned it`,
    };
  }
  return path;
}

/**
 * The run's directory for the symbolic cwd, or `undefined` when it is
 * missing, empty, relative or holds a control character: a relative cwd
 * would resolve against the host process's directory, not the run's.
 */
function cwdOf(cwd: HostCommandCwd, dirs: HostCommandDirs): string | undefined {
  const dir =
    cwd === "project-root"
      ? dirs.projectRoot
      : cwd === "lane-worktree"
        ? dirs.laneWorktree
        : dirs.runDir;
  if (typeof dir !== "string" || !isAbsolute(dir) || hasControlCharacter(dir)) {
    return undefined;
  }
  return dir;
}
