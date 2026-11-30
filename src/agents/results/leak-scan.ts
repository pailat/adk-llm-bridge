import { LeakHitCollector } from "./leak-hits.js";

/** Most secrets one scan takes. */
const MAX_SECRETS = 256;
/** Longest secret value one scan takes, in UTF-8 bytes. */
const MAX_SECRET_BYTES = 8_192;
/** Longest secret name. */
const MAX_SECRET_NAME_LENGTH = 128;
/**
 * Most bytes of all the searched forms of all the secrets together, which
 * bounds the automaton's states: 256 values of 8 KiB of plain characters
 * fit, values whose encoded forms grow several times do not.
 */
const MAX_PATTERN_BYTES = 4 * 1024 * 1024;

const DEFAULT_MIN_SECRET_LENGTH = 8;
const DEFAULT_MAX_SOURCE_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_TOTAL_BYTES = 1024 * 1024 * 1024;
const DEFAULT_MAX_FINDINGS = 1_000;

const NEWLINE = 0x0a;

/**
 * Codes of the findings {@link scanForLeaks} returns.
 *
 * @remarks
 * - `LEAK_SECRET_FOUND` (severity `high`): a secret value, raw or in one of
 *   its encodings, appears in a source, at a line the baseline does not
 *   list.
 * - `LEAK_SECRET_KNOWN` (severity `low`): the same, at a path, secret and
 *   line the baseline lists, a known pre-existing hit (rotation pending).
 * - `LEAK_SECRET_IN_PATH` (severity `high`): a secret value, raw or in one
 *   of its encodings, appears in a source's path, such as a changed file
 *   the agent named after it. The baseline does not apply.
 * - `LEAK_SCAN_INCOMPLETE` (severity `high`): a source was not scanned to
 *   its end: it is over the per-source limit, the total limit was reached,
 *   or reading its content threw. What was not read may hold a secret.
 *
 * @experimental
 */
export const LEAK_SCAN_FINDING_CODES = Object.freeze([
  "LEAK_SECRET_FOUND",
  "LEAK_SECRET_KNOWN",
  "LEAK_SECRET_IN_PATH",
  "LEAK_SCAN_INCOMPLETE",
] as const);

/**
 * Code of a leak scan finding.
 *
 * @experimental
 */
export type LeakScanFindingCode = (typeof LEAK_SCAN_FINDING_CODES)[number];

/**
 * What a scanned source is: the agent's output (its result, artifacts), a
 * transcript, or a file the run changed.
 *
 * @experimental
 */
export type LeakScanSourceKind = "output" | "transcript" | "file";

/**
 * Form in which a secret value was found: as is (`raw`), escaped inside a
 * JSON string (`json`: as `JSON.stringify` writes it, or with non-ASCII as
 * `\uXXXX` in either hex case, each with or without `/` as `\/`), or
 * percent-encoded (`url`: as `encodeURIComponent` or a form body with `+`
 * for a space writes it, in either hex case). An encoding equal to another
 * form is not searched twice; hex of mixed case in one value is not
 * searched.
 *
 * @experimental
 */
export type LeakScanEncoding = "raw" | "json" | "url";

/**
 * One source to scan.
 *
 * @experimental
 */
export interface LeakScanSource {
  /** What the source is. */
  readonly kind: LeakScanSourceKind;
  /**
   * Where it is, such as a relative path. It is scanned too: findings
   * report it with each secret value replaced by `[NAME]`.
   */
  readonly path: string;
  /**
   * The content: text (scanned as UTF-8), bytes, or a synchronous iterable
   * of chunks of either, read one at a time, so a large file can be
   * streamed, such as from a generator over `readSync`. A value split
   * across chunks is still found, a character split between two text
   * chunks too. An iterable that throws marks the source incomplete.
   */
  readonly content: string | Uint8Array | Iterable<string | Uint8Array>;
}

/**
 * One secret to look for, such as an entry of the host env allowlist.
 *
 * @experimental
 */
export interface LeakScanSecret {
  /** Its name, such as the env variable name, the only thing reported. */
  readonly name: string;
  /** Its exact value; never reported. */
  readonly value: string;
}

/**
 * A known, pre-existing hit, which does not gate.
 *
 * @experimental
 */
export interface LeakScanBaselineEntry {
  /** The source path, as in {@link LeakScanSource}, not redacted. */
  readonly path: string;
  /** The secret name. */
  readonly secret: string;
  /** The 1-based line of the hit. */
  readonly line: number;
}

/**
 * Input of {@link scanForLeaks}.
 *
 * @experimental
 */
export interface LeakScanInput {
  /**
   * The secrets: at most 256, each name unique and at most 128 characters,
   * each value at most 8 KiB of UTF-8.
   */
  readonly secrets: readonly LeakScanSecret[];
  /** The sources, scanned in order. */
  readonly sources: Iterable<LeakScanSource>;
  /** Known hits, reported as `LEAK_SECRET_KNOWN`. */
  readonly baseline?: readonly LeakScanBaselineEntry[];
  /**
   * Whether a `high` finding fails the scan (`ok: false`). With `false` the
   * findings are the same and `ok` is `true`.
   *
   * @defaultValue `true`
   */
  readonly failClosed?: boolean;
  /**
   * Values shorter than this many characters are not searched (a value like
   * `1` would match everywhere); their names are in `skippedSecrets`.
   *
   * @defaultValue `8`
   */
  readonly minSecretLength?: number;
  /**
   * Bytes read from one source; the rest of it is not read.
   *
   * @defaultValue 64 MiB
   */
  readonly maxSourceBytes?: number;
  /**
   * Bytes read over all sources; the sources after the limit are not read.
   *
   * @defaultValue 1 GiB
   */
  readonly maxTotalBytes?: number;
  /**
   * Findings returned, and hits kept per source while scanning, so memory
   * stays bounded; the counts and the gate still cover every hit.
   *
   * @defaultValue `1000`
   */
  readonly maxFindings?: number;
}

/**
 * A secret value found in a source.
 *
 * @experimental
 */
export interface LeakScanHit {
  /** `LEAK_SECRET_FOUND`, or `LEAK_SECRET_KNOWN` for a baseline hit. */
  readonly code: "LEAK_SECRET_FOUND" | "LEAK_SECRET_KNOWN";
  /** `high` gates; `low` does not. */
  readonly severity: "high" | "low";
  /** The source kind. */
  readonly kind: LeakScanSourceKind;
  /** The source path, redacted. */
  readonly path: string;
  /** The secret's name, never its value. */
  readonly secret: string;
  /** The form found. */
  readonly encoding: LeakScanEncoding;
  /** The 1-based line where the value starts. */
  readonly line: number;
  /** Occurrences on that line in that form. */
  readonly count: number;
}

/**
 * A secret value found in a source's path.
 *
 * @experimental
 */
export interface LeakScanPathHit {
  /** Always `LEAK_SECRET_IN_PATH`. */
  readonly code: "LEAK_SECRET_IN_PATH";
  /** Always `high`. */
  readonly severity: "high";
  /** The source kind. */
  readonly kind: LeakScanSourceKind;
  /** The source path, with each secret value replaced by `[NAME]`. */
  readonly path: string;
  /** The secret's name, never its value. */
  readonly secret: string;
  /** Occurrences of the value in the path, in any form. */
  readonly count: number;
}

/**
 * A source that was not scanned to its end.
 *
 * @experimental
 */
export interface LeakScanIncomplete {
  /** Always `LEAK_SCAN_INCOMPLETE`. */
  readonly code: "LEAK_SCAN_INCOMPLETE";
  /** Always `high`. */
  readonly severity: "high";
  /** The source kind. */
  readonly kind: LeakScanSourceKind;
  /** The source path, redacted. */
  readonly path: string;
  /**
   * Why: `source-limit` (over `maxSourceBytes`), `total-limit` (the scan
   * reached `maxTotalBytes`) or `unreadable` (its content threw).
   */
  readonly reason: "source-limit" | "total-limit" | "unreadable";
  /** Bytes of it that were scanned. */
  readonly scannedBytes: number;
}

/**
 * One finding of {@link scanForLeaks}.
 *
 * @experimental
 */
export type LeakScanFinding =
  | LeakScanHit
  | LeakScanPathHit
  | LeakScanIncomplete;

/**
 * Result of {@link scanForLeaks}. It holds paths, names, lines and counts,
 * never a secret value.
 *
 * @experimental
 */
export interface LeakScanResult {
  /** `false` when `failClosed` is on and a finding has severity `high`. */
  readonly ok: boolean;
  /**
   * The findings, in source order; in a source, its path hits first, then
   * in order of each line's first hit, an incomplete finding last.
   */
  readonly findings: readonly LeakScanFinding[];
  /** Whether findings were left out past `maxFindings`. */
  readonly findingsTruncated: boolean;
  /** Names of the secrets not searched, shorter than `minSecretLength`. */
  readonly skippedSecrets: readonly string[];
  /** Totals over the whole scan. */
  readonly counts: {
    /** Sources seen. */
    readonly sources: number;
    /** Bytes scanned. */
    readonly bytes: number;
    /** Occurrences not in the baseline, in contents and paths. */
    readonly found: number;
    /** Occurrences in the baseline. */
    readonly known: number;
  };
}

interface Pattern {
  readonly secret: string;
  readonly encoding: LeakScanEncoding;
  /** Newlines in all but the last byte, to find the line a match starts on. */
  readonly innerNewlines: number;
  /** Length in bytes, to find where a match starts. */
  readonly bytes: number;
}

/**
 * Aho-Corasick automaton over UTF-8 bytes: one pass over the input finds
 * every occurrence of every pattern, in time linear in the input plus the
 * matches, whatever the patterns.
 */
interface Automaton {
  readonly next: Map<number, number>;
  readonly fail: Int32Array;
  readonly outputs: (readonly number[])[];
  readonly patterns: readonly Pattern[];
}

const encoder = new TextEncoder();

/**
 * Scans the outputs, transcripts and changed files of a run for the exact
 * values of its secrets.
 *
 * @remarks
 * Each value is searched as is, escaped as inside a JSON string, and
 * percent-encoded, over the UTF-8 bytes of every source, in one pass of an
 * Aho-Corasick automaton: the time is linear in the bytes read, whatever
 * the secrets. A value split across chunks is found. Reading stops at
 * `maxSourceBytes` per source and `maxTotalBytes` overall; what was not
 * read is a `LEAK_SCAN_INCOMPLETE` finding, which fails closed like a hit.
 * Hits are grouped by source, secret, encoding and the line where they
 * start. A hit whose path, secret and line are in the baseline is known and
 * does not gate. Each source path is scanned too, since the agent names the
 * files it changes: a value in it is a `LEAK_SECRET_IN_PATH` finding, which
 * gates, and every finding of that source reports the path with the value
 * replaced by `[NAME]`. The result never holds a secret value, so it can
 * be logged and stored.
 *
 * Run it after the agent step and before the step's gate, over the
 * agent's result and artifacts, its transcripts, and the files the step
 * changed (the `actual` list of `checkStepWrites`), with the values of the
 * host env allowlist the step received.
 *
 * @param input - The secrets, the sources, the baseline and the limits.
 * @returns Whether the run passes, the findings and the counts.
 * @throws TypeError when the secrets break their limits (their searched
 * forms together are also bounded at 4 MiB, checked before any source is
 * read) or repeat a name, or a limit is not a positive integer. Those are
 * the host's errors.
 *
 * @example
 * ```ts
 * const scan = scanForLeaks({
 *   secrets: allowlist.map((name) => ({ name, value: env[name] ?? "" })),
 *   sources: [
 *     { kind: "output", path: "result.json", content: resultText },
 *     ...changed.map((path) => ({
 *       kind: "file" as const,
 *       path,
 *       content: readFileSync(join(root, path)),
 *     })),
 *   ],
 * });
 * if (!scan.ok) stopRun(scan.findings);
 * ```
 *
 * @experimental
 */
export function scanForLeaks(input: LeakScanInput): LeakScanResult {
  const failClosed = input.failClosed ?? true;
  const minSecretLength = limit(
    input.minSecretLength,
    DEFAULT_MIN_SECRET_LENGTH,
    "minSecretLength",
  );
  const maxSourceBytes = limit(
    input.maxSourceBytes,
    DEFAULT_MAX_SOURCE_BYTES,
    "maxSourceBytes",
  );
  const maxTotalBytes = limit(
    input.maxTotalBytes,
    DEFAULT_MAX_TOTAL_BYTES,
    "maxTotalBytes",
  );
  const maxFindings = limit(
    input.maxFindings,
    DEFAULT_MAX_FINDINGS,
    "maxFindings",
  );
  const { automaton, skipped } = buildAutomaton(input.secrets, minSecretLength);
  const known = new Set(
    (input.baseline ?? []).map((entry) =>
      baselineKey(entry.path, entry.secret, entry.line),
    ),
  );

  const findings: LeakScanFinding[] = [];
  let findingsTruncated = false;
  let gating = false;
  let sources = 0;
  let totalBytes = 0;
  let found = 0;
  let knownHits = 0;
  const push = (finding: LeakScanFinding): void => {
    if (finding.severity === "high") gating = true;
    if (findings.length < maxFindings) findings.push(finding);
    else findingsTruncated = true;
  };

  for (const source of input.sources) {
    sources += 1;
    // The agent names changed files, so a path can hold a secret: it is
    // a gating finding, and every finding reports the redacted path.
    const named = redactPath(automaton, source.path);
    const path = named.path;
    for (const [secret, count] of named.secrets) {
      found += count;
      push({
        code: "LEAK_SECRET_IN_PATH",
        severity: "high",
        kind: source.kind,
        path,
        secret,
        count,
      });
    }
    const hits = new LeakHitCollector<Pattern>(maxFindings);
    let state = 0;
    let line = 1;
    let sourceBytes = 0;
    let stopped: LeakScanIncomplete["reason"] | undefined;
    const scanBytes = (bytes: Uint8Array): void => {
      let end = bytes.length;
      const sourceRoom = maxSourceBytes - sourceBytes;
      const totalRoom = maxTotalBytes - totalBytes;
      if (end > sourceRoom || end > totalRoom) {
        end = Math.min(sourceRoom, totalRoom);
        stopped = sourceRoom <= totalRoom ? "source-limit" : "total-limit";
      }
      for (let index = 0; index < end; index++) {
        const byte = bytes[index] as number;
        state = step(automaton, state, byte);
        for (const id of automaton.outputs[state] as readonly number[]) {
          const pattern = automaton.patterns[id] as Pattern;
          const start = line - pattern.innerNewlines;
          // The baseline lists the original path, not the redacted one.
          const isKnown = hits.add(id, pattern, start, () =>
            known.has(baselineKey(source.path, pattern.secret, start)),
          );
          if (isKnown) knownHits += 1;
          else {
            found += 1;
            gating = true;
          }
        }
        if (byte === NEWLINE) line += 1;
      }
      sourceBytes += end;
      totalBytes += end;
    };
    if (totalBytes >= maxTotalBytes) {
      stopped = "total-limit";
    } else {
      try {
        // A high surrogate ending a text chunk waits for its low half in
        // the next one, so a character split across chunks is one value.
        let held = "";
        for (const chunk of chunksOf(source.content)) {
          if (typeof chunk === "string") {
            const text = held + chunk;
            const last = text.charCodeAt(text.length - 1);
            const split = last >= 0xd800 && last <= 0xdbff;
            held = split ? text.slice(-1) : "";
            scanBytes(encoder.encode(split ? text.slice(0, -1) : text));
          } else {
            if (held !== "") scanBytes(encoder.encode(held));
            held = "";
            if (stopped === undefined) scanBytes(chunk);
          }
          if (stopped !== undefined) break;
        }
        if (held !== "" && stopped === undefined) {
          scanBytes(encoder.encode(held));
        }
      } catch {
        stopped = "unreadable";
      }
    }
    if (hits.truncated) findingsTruncated = true;
    for (const hit of hits.values()) {
      const isKnown = hit.known;
      push({
        code: isKnown ? "LEAK_SECRET_KNOWN" : "LEAK_SECRET_FOUND",
        severity: isKnown ? "low" : "high",
        kind: source.kind,
        path,
        secret: hit.pattern.secret,
        encoding: hit.pattern.encoding,
        line: hit.line,
        count: hit.count,
      });
    }
    if (stopped !== undefined) {
      push({
        code: "LEAK_SCAN_INCOMPLETE",
        severity: "high",
        kind: source.kind,
        path,
        reason: stopped,
        scannedBytes: sourceBytes,
      });
    }
  }

  return {
    ok: !(failClosed && gating),
    findings,
    findingsTruncated,
    skippedSecrets: skipped,
    counts: { sources, bytes: totalBytes, found, known: knownHits },
  };
}

/**
 * The path with each secret value in it, in any form, replaced by
 * `[NAME]` (overlapping values share one `[NAME,OTHER]`), and the
 * occurrences per secret name. A path with no value is returned as is.
 */
function redactPath(
  automaton: Automaton,
  path: string,
): { path: string; secrets: Map<string, number> } {
  const secrets = new Map<string, number>();
  const bytes = encoder.encode(path);
  const matches: { start: number; end: number; secret: string }[] = [];
  let state = 0;
  for (let index = 0; index < bytes.length; index++) {
    state = step(automaton, state, bytes[index] as number);
    for (const id of automaton.outputs[state] as readonly number[]) {
      const pattern = automaton.patterns[id] as Pattern;
      matches.push({
        start: index + 1 - pattern.bytes,
        end: index + 1,
        secret: pattern.secret,
      });
      secrets.set(pattern.secret, (secrets.get(pattern.secret) ?? 0) + 1);
    }
  }
  if (matches.length === 0) return { path, secrets };
  matches.sort((a, b) => a.start - b.start || b.end - a.end);
  const decoder = new TextDecoder();
  let redacted = "";
  let cursor = 0;
  let index = 0;
  while (index < matches.length) {
    const first = matches[index] as (typeof matches)[number];
    let end = first.end;
    const names = new Set<string>();
    while (index < matches.length) {
      const match = matches[index] as (typeof matches)[number];
      if (match.start >= end && names.size > 0) break;
      names.add(match.secret);
      end = Math.max(end, match.end);
      index += 1;
    }
    redacted += decoder.decode(bytes.subarray(cursor, first.start));
    redacted += `[${[...names].sort().join(",")}]`;
    cursor = end;
  }
  redacted += decoder.decode(bytes.subarray(cursor));
  return { path: redacted, secrets };
}

function limit(
  value: number | undefined,
  fallback: number,
  name: string,
): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new TypeError(`scanForLeaks: ${name} must be a positive integer`);
  }
  return value;
}

function baselineKey(path: string, secret: string, line: number): string {
  return `${path}\u0000${secret}\u0000${line}`;
}

function* chunksOf(
  content: LeakScanSource["content"],
): Generator<string | Uint8Array> {
  if (typeof content === "string" || content instanceof Uint8Array) {
    yield content;
    return;
  }
  for (const chunk of content) {
    if (typeof chunk !== "string" && !(chunk instanceof Uint8Array)) {
      throw new TypeError("a chunk is neither text nor bytes");
    }
    yield chunk;
  }
}

function buildAutomaton(
  secrets: readonly LeakScanSecret[],
  minSecretLength: number,
): { automaton: Automaton; skipped: string[] } {
  if (secrets.length > MAX_SECRETS) {
    throw new TypeError(
      `scanForLeaks: at most ${MAX_SECRETS} secrets, got ${secrets.length}`,
    );
  }
  const names = new Set<string>();
  const skipped: string[] = [];
  const patterns: Pattern[] = [];
  const encoded: Uint8Array[] = [];
  let patternBytes = 0;
  for (const secret of secrets) {
    const { name, value } = secret;
    if (
      typeof name !== "string" ||
      name.length === 0 ||
      name.length > MAX_SECRET_NAME_LENGTH
    ) {
      throw new TypeError(
        `scanForLeaks: a secret name must be 1 to ${MAX_SECRET_NAME_LENGTH} characters`,
      );
    }
    if (names.has(name)) {
      throw new TypeError(
        `scanForLeaks: secret name ${JSON.stringify(name)} repeats`,
      );
    }
    names.add(name);
    if (typeof value !== "string") {
      throw new TypeError(
        `scanForLeaks: the value of ${JSON.stringify(name)} is not a string`,
      );
    }
    const raw = encoder.encode(value);
    if (raw.length > MAX_SECRET_BYTES) {
      throw new TypeError(
        `scanForLeaks: the value of ${JSON.stringify(name)} is over ${MAX_SECRET_BYTES} bytes`,
      );
    }
    if (value.length < minSecretLength) {
      skipped.push(name);
      continue;
    }
    for (const [text, encoding] of formsOf(value)) {
      const bytes = text === value ? raw : encoder.encode(text);
      patternBytes += bytes.length;
      if (patternBytes > MAX_PATTERN_BYTES) {
        throw new TypeError(
          `scanForLeaks: the secrets' search forms are over ${MAX_PATTERN_BYTES} bytes in total`,
        );
      }
      let innerNewlines = 0;
      for (let index = 0; index < bytes.length - 1; index++) {
        if (bytes[index] === NEWLINE) innerNewlines += 1;
      }
      patterns.push({
        secret: name,
        encoding,
        innerNewlines,
        bytes: bytes.length,
      });
      encoded.push(bytes);
    }
  }
  return { automaton: compile(patterns, encoded), skipped };
}

/**
 * The distinct forms a value is searched in, each with its encoding: as
 * is; escaped in a JSON string as `JSON.stringify` writes it, with non-ASCII
 * as `\uXXXX` in either hex case (as Python and PHP write it), each with or
 * without `/` escaped as `\/`; percent-encoded as `encodeURIComponent` and
 * as a form body (`+` for a space) write it, each in either hex case. Hex
 * mixed in case within one value is not searched.
 */
function formsOf(value: string): Map<string, LeakScanEncoding> {
  const forms = new Map<string, LeakScanEncoding>([[value, "raw"]]);
  const add = (text: string | undefined, encoding: LeakScanEncoding): void => {
    if (text !== undefined && !forms.has(text)) forms.set(text, encoding);
  };
  const json = JSON.stringify(value).slice(1, -1);
  // A character past U+FFFF is two `\u` escapes, one per surrogate.
  const ascii = json.replace(/[^\p{ASCII}]/gu, (char) =>
    Array.from(
      { length: char.length },
      (_, index) =>
        `\\u${char.charCodeAt(index).toString(16).padStart(4, "0")}`,
    ).join(""),
  );
  const asciiUpper = ascii.replace(
    /\\u[0-9a-f]{4}/gu,
    (sequence) => `\\u${sequence.slice(2).toUpperCase()}`,
  );
  for (const text of [json, ascii, asciiUpper]) {
    add(text, "json");
    add(text.replaceAll("/", "\\/"), "json");
  }
  for (const text of [percentEncode(value), formEncode(value)]) {
    add(text, "url");
    add(
      text?.replace(/%[0-9A-F]{2}/gu, (hex) => hex.toLowerCase()),
      "url",
    );
  }
  return forms;
}

function percentEncode(value: string): string | undefined {
  try {
    return encodeURIComponent(value);
  } catch {
    // A lone surrogate has no UTF-8 form to percent-encode.
    return undefined;
  }
}

function formEncode(value: string): string | undefined {
  if (percentEncode(value) === undefined) return undefined;
  return new URLSearchParams([["", value]]).toString().slice(1);
}

function compile(
  patterns: readonly Pattern[],
  encoded: readonly Uint8Array[],
): Automaton {
  const next = new Map<number, number>();
  const ends: number[][] = [[]];
  for (const [id, bytes] of encoded.entries()) {
    let state = 0;
    for (const byte of bytes) {
      const key = state * 256 + byte;
      let child = next.get(key);
      if (child === undefined) {
        child = ends.length;
        ends.push([]);
        next.set(key, child);
      }
      state = child;
    }
    (ends[state] as number[]).push(id);
  }
  const fail = new Int32Array(ends.length);
  const outputs: (readonly number[])[] = new Array(ends.length);
  outputs[0] = [];
  const children = childrenOf(next, ends.length);
  // Breadth first, so a state's failure state is final before its children.
  const queue: number[] = [];
  for (const [, child] of children[0] as [number, number][]) {
    fail[child] = 0;
    queue.push(child);
  }
  for (let head = 0; head < queue.length; head++) {
    const state = queue[head] as number;
    const failState = fail[state] as number;
    outputs[state] =
      (ends[state] as number[]).length === 0
        ? (outputs[failState] as readonly number[])
        : [
            ...(ends[state] as number[]),
            ...(outputs[failState] as readonly number[]),
          ];
    for (const [byte, child] of children[state] as [number, number][]) {
      let candidate = failState;
      let target = next.get(candidate * 256 + byte);
      while (target === undefined && candidate !== 0) {
        candidate = fail[candidate] as number;
        target = next.get(candidate * 256 + byte);
      }
      fail[child] = target ?? 0;
      queue.push(child);
    }
  }
  return { next, fail, outputs, patterns };
}

function childrenOf(
  next: Map<number, number>,
  states: number,
): [number, number][][] {
  const children: [number, number][][] = Array.from(
    { length: states },
    () => [],
  );
  for (const [key, child] of next) {
    (children[Math.floor(key / 256)] as [number, number][]).push([
      key % 256,
      child,
    ]);
  }
  return children;
}

function step(automaton: Automaton, from: number, byte: number): number {
  let state = from;
  for (;;) {
    const target = automaton.next.get(state * 256 + byte);
    if (target !== undefined) return target;
    if (state === 0) return 0;
    state = automaton.fail[state] as number;
  }
}
