import { describe, expect, test } from "bun:test";
import {
  LEAK_SCAN_FINDING_CODES,
  type LeakScanSource,
  scanForLeaks,
} from "../../../src/agents/results/index.js";

const KEY = "acme-test-key-0123456789abcdef";
const TOKEN = "acme-gw-token/9876+5432=";
const SECRETS = [
  { name: "ACME_API_KEY", value: KEY },
  { name: "ACME_GATEWAY_TOKEN", value: TOKEN },
];

function source(
  kind: LeakScanSource["kind"],
  path: string,
  content: LeakScanSource["content"],
): LeakScanSource {
  return { kind, path, content };
}

describe("scanForLeaks: hits", () => {
  test("passes when no secret value appears", () => {
    const scan = scanForLeaks({
      secrets: SECRETS,
      sources: [
        source("output", "result.json", '{"summary":"done"}'),
        source("file", "src/billing/a.ts", "export const a = 1;\n"),
      ],
    });
    expect(scan.ok).toBe(true);
    expect(scan.findings).toEqual([]);
    expect(scan.counts).toEqual({
      sources: 2,
      bytes: 38,
      found: 0,
      known: 0,
    });
  });

  test("fails closed on an exact value, reporting the path, line and count only", () => {
    const scan = scanForLeaks({
      secrets: SECRETS,
      sources: [
        source(
          "transcript",
          "agent/session.jsonl",
          `{"a":1}\n{"env":"${KEY}","again":"${KEY}"}\n`,
        ),
      ],
    });
    expect(scan.ok).toBe(false);
    expect(scan.findings).toEqual([
      {
        code: "LEAK_SECRET_FOUND",
        severity: "high",
        kind: "transcript",
        path: "agent/session.jsonl",
        secret: "ACME_API_KEY",
        encoding: "raw",
        line: 2,
        count: 2,
      },
    ]);
    expect(scan.counts.found).toBe(2);
    expect(JSON.stringify(scan)).not.toContain(KEY);
  });

  test("finds the JSON-escaped and URL-encoded forms", () => {
    const quoted = 'acme"quoted\\secret-1234';
    const scan = scanForLeaks({
      secrets: [...SECRETS, { name: "ACME_QUOTED", value: quoted }],
      sources: [
        source("output", "out.json", JSON.stringify({ quoted })),
        source(
          "transcript",
          "t.log",
          `GET /x?token=${encodeURIComponent(TOKEN)}`,
        ),
      ],
    });
    expect(
      scan.findings.map((finding) =>
        "encoding" in finding
          ? `${finding.path}:${finding.secret}:${finding.encoding}`
          : finding.code,
      ),
    ).toEqual(["out.json:ACME_QUOTED:json", "t.log:ACME_GATEWAY_TOKEN:url"]);
    expect(JSON.stringify(scan)).not.toContain(quoted);
    expect(JSON.stringify(scan)).not.toContain(TOKEN);
  });

  test("finds the percent-encoded form with lowercase hex", () => {
    const lower = encodeURIComponent(TOKEN).replace(/%[0-9A-F]{2}/g, (hex) =>
      hex.toLowerCase(),
    );
    const scan = scanForLeaks({
      secrets: SECRETS,
      sources: [source("transcript", "log.txt", `GET /cb?t=${lower}`)],
    });
    expect(scan.ok).toBe(false);
    expect(scan.findings).toEqual([
      expect.objectContaining({
        secret: "ACME_GATEWAY_TOKEN",
        encoding: "url",
      }),
    ]);
  });

  test("finds a value split across chunks and in bytes, with lines counted across chunks", () => {
    const encoder = new TextEncoder();
    const scan = scanForLeaks({
      secrets: SECRETS,
      sources: [
        source("file", "dist/bundle.js", [
          "line one\nline two ",
          KEY.slice(0, 7),
          encoder.encode(KEY.slice(7)),
          "\n",
        ]),
        source("file", "b.bin", encoder.encode(`\n\n\n${KEY}`)),
      ],
    });
    expect(
      scan.findings.map((finding) =>
        "line" in finding ? `${finding.path}:${finding.line}` : finding.code,
      ),
    ).toEqual(["dist/bundle.js:2", "b.bin:4"]);
  });

  test("finds a value whose surrogate pair is split across text chunks", () => {
    const emoji = "acme-key-\u{1F511}-0123456789";
    const cut = emoji.indexOf("\u{1F511}") + 1;
    const scan = scanForLeaks({
      secrets: [{ name: "ACME_EMOJI", value: emoji }],
      sources: [
        source("file", "a.txt", ["x ", emoji.slice(0, cut), emoji.slice(cut)]),
        // A lone high surrogate at the end of the last chunk is still read.
        source("file", "b.txt", ["y ", "\uD83D"]),
      ],
    });
    expect(scan.findings).toEqual([
      expect.objectContaining({ path: "a.txt", secret: "ACME_EMOJI" }),
    ]);
    expect(scan.counts.bytes).toBe(2 + 24 + 2 + 3);
  });

  test("finds the JSON forms other serializers write: ASCII escapes and an escaped slash", () => {
    const value = "acme-pässwörd/0123456789";
    const ascii = "acme-p\\u00e4ssw\\u00f6rd/0123456789";
    const slashed = "acme-pässwörd\\/0123456789";
    const both = "acme-p\\u00e4ssw\\u00f6rd\\/0123456789";
    const upper = "acme-p\\u00E4ssw\\u00F6rd/0123456789";
    const scan = scanForLeaks({
      secrets: [{ name: "ACME_UMLAUT", value }],
      sources: [ascii, slashed, both, upper].map((text, index) =>
        source("output", `out-${index}.json`, `{"k":"${text}"}`),
      ),
    });
    expect(
      scan.findings.map((finding) =>
        "encoding" in finding ? `${finding.path}:${finding.encoding}` : "",
      ),
    ).toEqual([
      "out-0.json:json",
      "out-1.json:json",
      "out-2.json:json",
      "out-3.json:json",
    ]);
  });

  test("finds the form-encoded value, with `+` for spaces and either hex case", () => {
    const value = "acme pass (0123456789)!";
    const form = new URLSearchParams({ t: value }).toString().slice(2);
    expect(form).toContain("+");
    const lower = form.replace(/%[0-9A-F]{2}/g, (hex) => hex.toLowerCase());
    const scan = scanForLeaks({
      secrets: [{ name: "ACME_FORM", value }],
      sources: [
        source("transcript", "a.log", `POST t=${form}`),
        source("transcript", "b.log", `POST t=${lower}`),
      ],
    });
    expect(
      scan.findings.map((finding) =>
        "encoding" in finding ? `${finding.path}:${finding.encoding}` : "",
      ),
    ).toEqual(["a.log:url", "b.log:url"]);
  });

  test("reports the line where a multi-line value starts", () => {
    const pem = "-----BEGIN ACME KEY-----\nAAAA1111\n-----END ACME KEY-----";
    const scan = scanForLeaks({
      secrets: [{ name: "ACME_PEM", value: pem }],
      sources: [source("file", "k.pem", `x\ny\n${pem}\n`)],
    });
    expect(scan.findings).toEqual([
      expect.objectContaining({ secret: "ACME_PEM", line: 3, count: 1 }),
    ]);
  });

  test("findings follow source order, then the first offset in a source", () => {
    const scan = scanForLeaks({
      secrets: SECRETS,
      sources: [
        source("output", "b", `${TOKEN}\n${KEY}`),
        source("output", "a", KEY),
      ],
    });
    expect(
      scan.findings.map((finding) =>
        "secret" in finding ? `${finding.path}:${finding.secret}` : "",
      ),
    ).toEqual(["b:ACME_GATEWAY_TOKEN", "b:ACME_API_KEY", "a:ACME_API_KEY"]);
  });

  test("every finding code is a published code", () => {
    const scan = scanForLeaks({
      secrets: SECRETS,
      maxSourceBytes: 40,
      baseline: [{ path: "k", secret: "ACME_API_KEY", line: 1 }],
      sources: [
        source("output", "k", KEY),
        source("output", "new", TOKEN),
        source("output", "big", "x".repeat(41)),
        source("file", `named-${KEY}`, ""),
      ],
    });
    expect(scan.findings.map((finding) => finding.code)).toEqual([
      "LEAK_SECRET_KNOWN",
      "LEAK_SECRET_FOUND",
      "LEAK_SCAN_INCOMPLETE",
      "LEAK_SECRET_IN_PATH",
    ]);
    expect<string[]>([...LEAK_SCAN_FINDING_CODES].sort()).toEqual(
      [
        "LEAK_SCAN_INCOMPLETE",
        "LEAK_SECRET_FOUND",
        "LEAK_SECRET_IN_PATH",
        "LEAK_SECRET_KNOWN",
      ].sort(),
    );
    for (const finding of scan.findings) {
      expect(LEAK_SCAN_FINDING_CODES).toContain(finding.code);
    }
  });
});

describe("scanForLeaks: source paths", () => {
  test("a secret in a file name fails closed, though the content is harmless", () => {
    const scan = scanForLeaks({
      secrets: SECRETS,
      sources: [source("file", `notes/${KEY}.txt`, "harmless\n")],
    });
    expect(scan.ok).toBe(false);
    expect(scan.findings).toEqual([
      {
        code: "LEAK_SECRET_IN_PATH",
        severity: "high",
        kind: "file",
        path: "notes/[ACME_API_KEY].txt",
        secret: "ACME_API_KEY",
        count: 1,
      },
    ]);
    expect(scan.counts.found).toBe(1);
    expect(JSON.stringify(scan)).not.toContain(KEY);
  });

  test("redacts the path of every finding of the source, in any encoding", () => {
    const url = encodeURIComponent(TOKEN);
    function* broken(): Generator<string> {
      yield `${KEY}\n`;
      throw new Error("EACCES");
    }
    const path = `out/${url}/${KEY}-${KEY}.log`;
    const scan = scanForLeaks({
      secrets: SECRETS,
      sources: [source("file", path, broken())],
    });
    expect(scan.ok).toBe(false);
    const redacted =
      "out/[ACME_GATEWAY_TOKEN]/[ACME_API_KEY]-[ACME_API_KEY].log";
    expect(
      scan.findings.map((finding) => `${finding.code}:${finding.path}`),
    ).toEqual([
      `LEAK_SECRET_IN_PATH:${redacted}`,
      `LEAK_SECRET_IN_PATH:${redacted}`,
      `LEAK_SECRET_FOUND:${redacted}`,
      `LEAK_SCAN_INCOMPLETE:${redacted}`,
    ]);
    expect(scan.findings[0]).toEqual(
      expect.objectContaining({ secret: "ACME_GATEWAY_TOKEN", count: 1 }),
    );
    expect(scan.findings[1]).toEqual(
      expect.objectContaining({ secret: "ACME_API_KEY", count: 2 }),
    );
    const serialized = JSON.stringify(scan);
    expect(serialized).not.toContain(KEY);
    expect(serialized).not.toContain(url);
  });

  test("matches the baseline against the original path, and the path hit still gates", () => {
    const path = `keys/${KEY}`;
    const scan = scanForLeaks({
      secrets: SECRETS,
      baseline: [{ path, secret: "ACME_API_KEY", line: 1 }],
      sources: [source("file", path, KEY)],
    });
    expect(scan.ok).toBe(false);
    expect(
      scan.findings.map((finding) => `${finding.code}:${finding.path}`),
    ).toEqual([
      "LEAK_SECRET_IN_PATH:keys/[ACME_API_KEY]",
      "LEAK_SECRET_KNOWN:keys/[ACME_API_KEY]",
    ]);
    expect(scan.counts).toEqual(
      expect.objectContaining({ found: 1, known: 1 }),
    );
  });

  test("merges overlapping values into one placeholder", () => {
    const scan = scanForLeaks({
      secrets: [
        { name: "ACME_A", value: "acme-aaaa-bbbb" },
        { name: "ACME_B", value: "bbbb-cccc-acme" },
      ],
      sources: [source("file", "x/acme-aaaa-bbbb-cccc-acme/y", "")],
    });
    expect(scan.findings.map((finding) => finding.path)).toEqual([
      "x/[ACME_A,ACME_B]/y",
      "x/[ACME_A,ACME_B]/y",
    ]);
  });
});

describe("scanForLeaks: baseline and mode", () => {
  test("a hit in the baseline is known and does not gate", () => {
    const scan = scanForLeaks({
      secrets: SECRETS,
      baseline: [
        { path: "old/session.jsonl", secret: "ACME_API_KEY", line: 1 },
      ],
      sources: [source("transcript", "old/session.jsonl", KEY)],
    });
    expect(scan.ok).toBe(true);
    expect(scan.findings).toEqual([
      expect.objectContaining({
        code: "LEAK_SECRET_KNOWN",
        severity: "low",
        line: 1,
      }),
    ]);
    expect(scan.counts).toEqual(
      expect.objectContaining({ found: 0, known: 1 }),
    );
  });

  test("a hit on another line of a baselined file is new", () => {
    const scan = scanForLeaks({
      secrets: SECRETS,
      baseline: [
        { path: "old/session.jsonl", secret: "ACME_API_KEY", line: 1 },
      ],
      sources: [source("transcript", "old/session.jsonl", `${KEY}\n${KEY}`)],
    });
    expect(scan.ok).toBe(false);
    expect(scan.findings.map((finding) => finding.code)).toEqual([
      "LEAK_SECRET_KNOWN",
      "LEAK_SECRET_FOUND",
    ]);
  });

  test("failClosed false reports the same findings and passes", () => {
    const scan = scanForLeaks({
      secrets: SECRETS,
      failClosed: false,
      sources: [source("output", "out.txt", KEY)],
    });
    expect(scan.ok).toBe(true);
    expect(scan.findings).toEqual([
      expect.objectContaining({ code: "LEAK_SECRET_FOUND", severity: "high" }),
    ]);
  });

  test("skips values shorter than the minimum, by name", () => {
    const scan = scanForLeaks({
      secrets: [
        { name: "ACME_DEBUG", value: "1" },
        { name: "ACME_EMPTY", value: "" },
        ...SECRETS,
      ],
      sources: [source("output", "out.txt", "1 1 1")],
    });
    expect(scan.ok).toBe(true);
    expect(scan.skippedSecrets).toEqual(["ACME_DEBUG", "ACME_EMPTY"]);
  });
});

describe("scanForLeaks: bounds", () => {
  test("a source over the per-source limit is incomplete and fails closed", () => {
    const scan = scanForLeaks({
      secrets: SECRETS,
      maxSourceBytes: 10,
      sources: [source("file", "big.log", `0123456789${KEY}`)],
    });
    expect(scan.ok).toBe(false);
    expect(scan.findings).toEqual([
      {
        code: "LEAK_SCAN_INCOMPLETE",
        severity: "high",
        kind: "file",
        path: "big.log",
        reason: "source-limit",
        scannedBytes: 10,
      },
    ]);
  });

  test("the total limit stops the scan and marks the rest incomplete", () => {
    const scan = scanForLeaks({
      secrets: SECRETS,
      maxTotalBytes: 6,
      sources: [
        source("file", "a", "1234"),
        source("file", "b", "5678"),
        source("file", "c", "9"),
      ],
    });
    expect(scan.ok).toBe(false);
    expect(
      scan.findings.map((finding) =>
        finding.code === "LEAK_SCAN_INCOMPLETE"
          ? `${finding.path}:${finding.reason}:${finding.scannedBytes}`
          : "",
      ),
    ).toEqual(["b:total-limit:2", "c:total-limit:0"]);
    expect(scan.counts.bytes).toBe(6);
  });

  test("a source whose content throws is unreadable and fails closed", () => {
    function* broken(): Generator<string> {
      yield "partial ";
      throw new Error("EACCES");
    }
    const scan = scanForLeaks({
      secrets: SECRETS,
      sources: [source("file", "locked.txt", broken())],
    });
    expect(scan.ok).toBe(false);
    expect(scan.findings).toEqual([
      expect.objectContaining({
        code: "LEAK_SCAN_INCOMPLETE",
        reason: "unreadable",
        scannedBytes: 8,
      }),
    ]);
  });

  test("caps the findings list but still gates on every hit", () => {
    const scan = scanForLeaks({
      secrets: SECRETS,
      maxFindings: 2,
      sources: [source("output", "many", `${KEY}\n`.repeat(5))],
    });
    expect(scan.ok).toBe(false);
    expect(scan.findings).toHaveLength(2);
    expect(scan.findingsTruncated).toBe(true);
    expect(scan.counts.found).toBe(5);
  });

  test("bounds the hits kept per source while counts and gating stay exact", () => {
    const lines = 50_000;
    const scan = scanForLeaks({
      secrets: SECRETS,
      maxFindings: 3,
      baseline: [{ path: "many", secret: "ACME_API_KEY", line: 1 }],
      sources: [source("output", "many", `${KEY}\n`.repeat(lines))],
    });
    expect(scan.ok).toBe(false);
    expect(scan.findings).toHaveLength(3);
    expect(scan.findingsTruncated).toBe(true);
    expect(scan.counts).toEqual(
      expect.objectContaining({ found: lines - 1, known: 1 }),
    );
  });

  test("a dropped hit past the cap still gates when the kept ones are known", () => {
    const scan = scanForLeaks({
      secrets: SECRETS,
      maxFindings: 1,
      baseline: [{ path: "mixed", secret: "ACME_API_KEY", line: 1 }],
      sources: [source("output", "mixed", `${KEY}\n${KEY}\n`)],
    });
    expect(scan.ok).toBe(false);
    expect(scan.findingsTruncated).toBe(true);
    expect(scan.counts).toEqual(
      expect.objectContaining({ found: 1, known: 1 }),
    );
  });

  test("refuses host errors: too many secrets, a duplicate name, an oversized value", () => {
    const many = Array.from({ length: 257 }, (_, index) => ({
      name: `ACME_${index}`,
      value: `acme-value-${index}-xxxxxxxx`,
    }));
    expect(() => scanForLeaks({ secrets: many, sources: [] })).toThrow(
      TypeError,
    );
    expect(() =>
      scanForLeaks({
        secrets: [...SECRETS, ...SECRETS],
        sources: [],
      }),
    ).toThrow(TypeError);
    expect(() =>
      scanForLeaks({
        secrets: [{ name: "ACME_BIG", value: "x".repeat(8_193) }],
        sources: [],
      }),
    ).toThrow(TypeError);
  });

  test("refuses secrets whose search forms are over the total budget, before reading", () => {
    // Each value of spaces is 8 KiB raw and 24 KiB in each percent form.
    const wide = Array.from({ length: 256 }, (_, index) => ({
      name: `ACME_${index}`,
      value: `${index}`.padEnd(8_192, " "),
    }));
    let read = false;
    function* content(): Generator<string> {
      read = true;
      yield "x";
    }
    expect(() =>
      scanForLeaks({
        secrets: wide,
        sources: [source("file", "a", content())],
      }),
    ).toThrow(TypeError);
    expect(read).toBe(false);
  });

  test("the largest secrets of plain characters stay within the budget", () => {
    const secrets = Array.from({ length: 256 }, (_, index) => ({
      name: `ACME_${index}`,
      value: `${index}`.padEnd(8_192, "k"),
    }));
    const scan = scanForLeaks({
      secrets,
      sources: [source("file", "a", `x${secrets[200]?.value}x`)],
    });
    expect(scan.counts.found).toBe(1);
  });

  test("runs in linear time on input built against a naive search", () => {
    // 64 patterns of about 1,000 `a` then a `b`, over 2 MiB of `a`: a search
    // per pattern does about 1e11 comparisons, one automaton pass about 2e6.
    const secrets = Array.from({ length: 64 }, (_, index) => ({
      name: `ACME_${index}`,
      value: `${"a".repeat(1_000 + index)}b`,
    }));
    const started = performance.now();
    const scan = scanForLeaks({
      secrets,
      sources: [source("file", "a.txt", "a".repeat(2 * 1024 * 1024))],
    });
    expect(scan.ok).toBe(true);
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});
