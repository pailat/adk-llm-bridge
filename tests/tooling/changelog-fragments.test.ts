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
import { join, resolve } from "node:path";
import {
  changelogWithFragments,
  checkFragments,
  FRAGMENT_DIR,
  parseFragment,
  readFragments,
  releaseChangelog,
  releaseDate,
  releaseInPlace,
  unreleasedNotes,
} from "../../scripts/changelog.js";

const ROOT = resolve(import.meta.dir, "../..");
const scratch = mkdtempSync(join(tmpdir(), "changelog-fragments-test-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const HEADER = `# Changelog

Intro line.

`;

const TAIL = `## [0.1.0] - 2026-01-01

### Added

- The first Acme widget.

[0.1.0]: https://github.com/pailat/adk-llm-bridge/releases/tag/v0.1.0
`;

const changelog = (unreleasedBody: string) =>
  `${HEADER}## [Unreleased]\n\n${unreleasedBody}${TAIL}`;

describe("parseFragment", () => {
  test("reads each section's entries", () => {
    const fragment = parseFragment(
      "acme-widget.md",
      "### Added\n\n- An Acme widget.\n  It spins.\n\n### Fixed\n\n- A crash.\n",
    );
    expect(fragment.sections).toEqual(
      new Map([
        ["Added", "- An Acme widget.\n  It spins."],
        ["Fixed", "- A crash."],
      ]),
    );
  });

  test("refuses an unknown section, text outside a section and an empty one", () => {
    expect(() => parseFragment("a.md", "### Improved\n\n- x\n")).toThrow(
      /a\.md: unknown section "Improved"/,
    );
    expect(() => parseFragment("b.md", "- x\n\n### Added\n\n- y\n")).toThrow(
      /b\.md: text before the first section/,
    );
    expect(() =>
      parseFragment("c.md", "### Added\n\n### Fixed\n\n- y\n"),
    ).toThrow(/c\.md: section "Added" is empty/);
    expect(() => parseFragment("d.md", "\n")).toThrow(/d\.md: no section/);
    expect(() =>
      parseFragment("e.md", "### Added\n\n- x\n\n### Added\n\n- y\n"),
    ).toThrow(/e\.md: section "Added" appears twice/);
  });

  test("refuses a malformed heading after a valid section", () => {
    for (const heading of [
      "## Fixed",
      "###Fixed",
      "#### Fixed",
      "## [9.9.9]",
      "# Acme",
      "###",
    ]) {
      expect(() =>
        parseFragment("f.md", `### Added\n\n- x\n\n${heading}\n\n- y\n`),
      ).toThrow(/f\.md: malformed heading/);
    }
  });

  test("refuses a malformed heading before any section", () => {
    expect(() => parseFragment("g.md", "## Added\n\n- x\n")).toThrow(
      /g\.md: malformed heading "## Added"/,
    );
  });

  test("keeps indented lines starting with # as entry text", () => {
    const fragment = parseFragment(
      "h.md",
      "### Added\n\n- An Acme example:\n\n  ```sh\n  # comment\n  ```\n",
    );
    expect(fragment.sections.get("Added")).toContain("  # comment");
  });

  test("files both docs headings past releases used under Docs", () => {
    expect([
      ...parseFragment("docs.md", "### Docs\n\n- x\n").sections.keys(),
    ]).toEqual(["Docs"]);
    expect([
      ...parseFragment(
        "documentation.md",
        "### Documentation\n\n- y\n",
      ).sections.keys(),
    ]).toEqual(["Docs"]);
    expect(() =>
      parseFragment("both.md", "### Docs\n\n- x\n\n### Documentation\n\n- y\n"),
    ).toThrow(/both\.md: section "Docs" appears twice/);
  });

  test("drops leading blank lines made of spaces", () => {
    expect(
      parseFragment("blank.md", "### Added\n  \n\t\n- x\n").sections.get(
        "Added",
      ),
    ).toBe("- x");
  });

  test("reads a fragment with CRLF line endings", () => {
    expect(
      parseFragment("crlf.md", "### Added\r\n\r\n- x\r\n  y\r\n").sections,
    ).toEqual(new Map([["Added", "- x\n  y"]]));
  });
});

describe("unreleasedNotes", () => {
  test("merges the CHANGELOG's Unreleased entries and the fragments by section", () => {
    const notes = unreleasedNotes(changelog("### Fixed\n\n- Inline fix.\n\n"), [
      parseFragment("b.md", "### Fixed\n\n- Fix from b.\n"),
      parseFragment("a.md", "### Added\n\n- Feature from a.\n"),
    ]);
    expect(notes).toBe(
      "### Added\n\n- Feature from a.\n\n### Fixed\n\n- Inline fix.\n- Fix from b.\n",
    );
  });

  test("merges Documentation and Docs entries under one Docs heading", () => {
    expect(
      unreleasedNotes(changelog("### Documentation\n\n- The Acme page.\n\n"), [
        parseFragment("a.md", "### Fixed\n\n- A fix.\n"),
        parseFragment("b.md", "### Docs\n\n- The Acme guide.\n"),
      ]),
    ).toBe(
      "### Fixed\n\n- A fix.\n\n### Docs\n\n- The Acme page.\n- The Acme guide.\n",
    );
  });

  test("orders fragments by file name code unit, as readFragments does", () => {
    expect(
      unreleasedNotes(changelog(""), [
        parseFragment("a-fix.md", "### Fixed\n\n- From a.\n"),
        parseFragment("B-fix.md", "### Fixed\n\n- From B.\n"),
      ]),
    ).toBe("### Fixed\n\n- From B.\n- From a.\n");
  });

  test("reads a CHANGELOG with CRLF line endings", () => {
    expect(
      unreleasedNotes(
        changelog("### Fixed\n\n- Inline fix.\n\n").replace(/\n/g, "\r\n"),
        [],
      ),
    ).toBe("### Fixed\n\n- Inline fix.\n");
  });

  test("is empty when nothing is unreleased", () => {
    expect(unreleasedNotes(changelog(""), [])).toBe("");
  });
});

describe("releaseChangelog", () => {
  test("puts the notes under a dated version heading and adds its link", () => {
    const out = releaseChangelog(
      changelog(""),
      [parseFragment("acme.md", "### Added\n\n- An Acme widget.\n")],
      "0.2.0",
      "2026-02-02",
    );
    expect(out).toBe(
      `${HEADER}## [Unreleased]\n\n## [0.2.0] - 2026-02-02\n\n### Added\n\n- An Acme widget.\n\n${TAIL.replace(
        "[0.1.0]: ",
        "[0.2.0]: https://github.com/pailat/adk-llm-bridge/releases/tag/v0.2.0\n[0.1.0]: ",
      )}`,
    );
  });

  test("a fragment releases exactly like the same entry written in the CHANGELOG", () => {
    const entry = "### Added\n\n- An Acme widget.\n  It spins.\n";
    const inline = releaseChangelog(
      changelog(`${entry}\n`),
      [],
      "0.2.0",
      "2026-02-02",
    );
    const fromFragment = releaseChangelog(
      changelog(""),
      [parseFragment("acme.md", entry)],
      "0.2.0",
      "2026-02-02",
    );
    expect(fromFragment).toBe(inline);
  });

  test("refuses an empty release and a version that is already there", () => {
    expect(() =>
      releaseChangelog(changelog(""), [], "0.2.0", "2026-02-02"),
    ).toThrow(/nothing to release/);
    expect(() =>
      releaseChangelog(
        changelog("### Added\n\n- x\n\n"),
        [],
        "0.1.0",
        "2026-02-02",
      ),
    ).toThrow(/0\.1\.0 is already in the CHANGELOG/);
  });
});

describe("a prerelease", () => {
  test("keeps the notes unreleased, so the final release gets them too", () => {
    const repo = join(scratch, "pre-repo");
    mkdirSync(join(repo, FRAGMENT_DIR), { recursive: true });
    writeFileSync(
      join(repo, "CHANGELOG.md"),
      changelog("### Added\n\n- An inline Acme entry.\n\n"),
    );
    writeFileSync(
      join(repo, FRAGMENT_DIR, "acme.md"),
      "### Fixed\n\n- An Acme fix.\n",
    );
    const notes =
      "### Added\n\n- An inline Acme entry.\n\n### Fixed\n\n- An Acme fix.\n";
    releaseInPlace(repo, "0.2.0-rc.1", "2026-02-01");
    const pre = readFileSync(join(repo, "CHANGELOG.md"), "utf8");
    expect(pre).toContain(
      `## [Unreleased]\n\n### Added\n\n- An inline Acme entry.\n\n## [0.2.0-rc.1] - 2026-02-01\n\n${notes}\n## [0.1.0]`,
    );
    expect(existsSync(join(repo, FRAGMENT_DIR, "acme.md"))).toBe(true);
    releaseInPlace(repo, "0.2.0", "2026-02-02");
    const final = readFileSync(join(repo, "CHANGELOG.md"), "utf8");
    expect(final).toContain(
      `## [Unreleased]\n\n## [0.2.0] - 2026-02-02\n\n${notes}\n## [0.2.0-rc.1]`,
    );
    expect(final).toContain(
      "[0.2.0]: https://github.com/pailat/adk-llm-bridge/releases/tag/v0.2.0\n[0.2.0-rc.1]: ",
    );
    expect(readFragments(repo)).toEqual([]);
  });
});

describe("releaseDate", () => {
  test("takes a YYYY-MM-DD --date and defaults to the local date", () => {
    expect(releaseDate(["0.2.0", "--date", "2026-02-02"])).toBe("2026-02-02");
    expect(releaseDate(["0.2.0"], new Date(2026, 0, 5, 23, 30))).toBe(
      "2026-01-05",
    );
  });

  test("refuses a --date that names no calendar day", () => {
    for (const date of [
      "2026-13-01",
      "2026-02-30",
      "2026-11-31",
      "2026-00-10",
    ]) {
      expect(() => releaseDate(["0.2.0", "--date", date])).toThrow(
        `--date ${date} is not a calendar date`,
      );
    }
    expect(releaseDate(["0.2.0", "--date", "2028-02-29"])).toBe("2028-02-29");
  });

  test("refuses a --date in another format or without a value", () => {
    expect(() => releaseDate(["0.2.0", "--date", "28/11/2026"])).toThrow(
      /--date must be YYYY-MM-DD/,
    );
    expect(() => releaseDate(["0.2.0", "--date"])).toThrow(
      /--date must be YYYY-MM-DD/,
    );
  });
});

describe("releaseInPlace", () => {
  test("writes the CHANGELOG and removes the released fragments", () => {
    const repo = join(scratch, "repo");
    mkdirSync(join(repo, FRAGMENT_DIR), { recursive: true });
    writeFileSync(join(repo, "CHANGELOG.md"), changelog(""));
    writeFileSync(
      join(repo, FRAGMENT_DIR, "acme.md"),
      "### Fixed\n\n- An Acme fix.\n",
    );
    releaseInPlace(repo, "0.2.0", "2026-02-02");
    expect(readFileSync(join(repo, "CHANGELOG.md"), "utf8")).toContain(
      "## [0.2.0] - 2026-02-02\n\n### Fixed\n\n- An Acme fix.\n",
    );
    expect(existsSync(join(repo, FRAGMENT_DIR, "acme.md"))).toBe(false);
    expect(readFragments(repo)).toEqual([]);
  });
});

describe("readFragments", () => {
  test("refuses a directory, whose notes a release would drop", () => {
    const repo = join(scratch, "nested");
    mkdirSync(join(repo, FRAGMENT_DIR, "acme"), { recursive: true });
    writeFileSync(
      join(repo, FRAGMENT_DIR, "acme", "fix.md"),
      "### Fixed\n\n- An Acme fix.\n",
    );
    expect(() => readFragments(repo)).toThrow(
      `${FRAGMENT_DIR}/acme: a directory; put fragments directly in ${FRAGMENT_DIR}`,
    );
  });
});

describe("checkFragments", () => {
  const fragment = `${FRAGMENT_DIR}/acme.md`;

  test("a source change needs an added fragment", () => {
    expect(checkFragments(["src/index.ts"], { added: [] })).toEqual({
      ok: false,
      reason: expect.stringContaining(FRAGMENT_DIR),
    });
    expect(
      checkFragments(["src/index.ts", fragment], { added: [fragment] }).ok,
    ).toBe(true);
  });

  test("a change outside src does not", () => {
    expect(
      checkFragments(["docs/a.md", "tests/a.test.ts"], { added: [] }).ok,
    ).toBe(true);
  });

  test("an explicit opt-out with a reason passes, a blank one does not", () => {
    expect(
      checkFragments(["src/index.ts"], {
        added: [],
        skip: "internal refactor",
      }).ok,
    ).toBe(true);
    expect(checkFragments(["src/index.ts"], { added: [], skip: " " }).ok).toBe(
      false,
    );
  });

  test("a fragment the change only edits, renames or deletes does not count", () => {
    expect(checkFragments(["src/index.ts", fragment], { added: [] }).ok).toBe(
      false,
    );
  });

  test("a nested or non-markdown file does not count", () => {
    const nested = `${FRAGMENT_DIR}/acme/fix.md`;
    const text = `${FRAGMENT_DIR}/acme.txt`;
    expect(
      checkFragments(["src/index.ts", nested, text], { added: [nested, text] })
        .ok,
    ).toBe(false);
  });
});

describe("changelogWithFragments", () => {
  test("holds text found only in a fragment, and still holds it releases later", () => {
    const repo = join(scratch, "docs-source");
    mkdirSync(join(repo, FRAGMENT_DIR), { recursive: true });
    writeFileSync(join(repo, "CHANGELOG.md"), changelog(""));
    writeFileSync(
      join(repo, FRAGMENT_DIR, "acme.md"),
      "### Docs\n\n- The Acme page (docs/acme.md).\n",
    );
    expect(readFileSync(join(repo, "CHANGELOG.md"), "utf8")).not.toContain(
      "docs/acme.md",
    );
    expect(changelogWithFragments(repo)).toContain("docs/acme.md");
    expect(changelogWithFragments(repo)).toContain("The first Acme widget.");

    releaseInPlace(repo, "0.2.0", "2026-02-02");
    writeFileSync(
      join(repo, FRAGMENT_DIR, "later.md"),
      "### Fixed\n\n- A later Acme fix.\n",
    );
    releaseInPlace(repo, "0.3.0", "2026-03-03");
    expect(changelogWithFragments(repo)).toContain("docs/acme.md");
  });
});

describe("the check command", () => {
  // A throwaway repository with a copy of the script, so the command runs its
  // own git diff, environment lookup and exit code as CI does.
  const repo = join(scratch, "check-repo");
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    HOME: scratch,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "Acme Dev",
    GIT_AUTHOR_EMAIL: "dev@acme.example",
    GIT_COMMITTER_NAME: "Acme Dev",
    GIT_COMMITTER_EMAIL: "dev@acme.example",
  };
  const git = (...args: string[]) => {
    const run = Bun.spawnSync(["git", ...args], { cwd: repo, env });
    if (run.exitCode !== 0) throw new Error(run.stderr.toString());
  };
  const write = (path: string, text: string) => {
    mkdirSync(join(repo, path, ".."), { recursive: true });
    writeFileSync(join(repo, path), text);
  };
  const check = (extraEnv: Record<string, string> = {}) =>
    Bun.spawnSync(
      [process.execPath, "scripts/changelog.ts", "check", "--base", "main"],
      { cwd: repo, env: { ...env, ...extraEnv } },
    );
  /** A fresh branch off main holding `edit`'s changes in one commit. */
  const branch = (name: string, edit: () => void) => {
    git("checkout", "--quiet", "main");
    git("checkout", "--quiet", "-b", name);
    edit();
    git("add", "--all");
    git("commit", "--quiet", "-m", name);
  };

  mkdirSync(join(repo, "scripts"), { recursive: true });
  writeFileSync(
    join(repo, "scripts/changelog.ts"),
    readFileSync(join(ROOT, "scripts/changelog.ts")),
  );
  write("src/acme.ts", "export const acme = 1;\n");
  write(`${FRAGMENT_DIR}/old.md`, "### Added\n\n- An old Acme entry.\n");
  write("CHANGELOG.md", changelog(""));
  write("docs/notes/retries.md", "### Fixed\n\n- Acme retries a 429.\n");
  git("init", "--quiet", "--initial-branch=main");
  git("add", "--all");
  git("commit", "--quiet", "-m", "initial");

  test("exits 1 for a source change without a fragment", () => {
    branch("no-fragment", () =>
      write("src/acme.ts", "export const acme = 2;\n"),
    );
    const run = check();
    expect(run.exitCode).toBe(1);
    expect(run.stderr.toString()).toContain("without a fragment");
  });

  test("exits 0 when the branch adds a fragment", () => {
    branch("with-fragment", () => {
      write("src/acme.ts", "export const acme = 3;\n");
      write(`${FRAGMENT_DIR}/acme.md`, "### Fixed\n\n- An Acme fix.\n");
    });
    expect(check().exitCode).toBe(0);
  });

  test("exits 0 with CHANGELOG_SKIP set, 1 with it blank", () => {
    branch("skipped", () => write("src/acme.ts", "export const acme = 4;\n"));
    expect(check({ CHANGELOG_SKIP: "internal refactor" }).exitCode).toBe(0);
    expect(check({ CHANGELOG_SKIP: "" }).exitCode).toBe(1);
  });

  test("exits 1 when the only fragment change deletes one", () => {
    branch("deleted-fragment", () => {
      write("src/acme.ts", "export const acme = 5;\n");
      rmSync(join(repo, FRAGMENT_DIR, "old.md"));
    });
    expect(check().exitCode).toBe(1);
  });

  test("exits 1 when the branch only edits another pending fragment", () => {
    branch("edited-fragment", () => {
      write("src/acme.ts", "export const acme = 7;\n");
      write(
        `${FRAGMENT_DIR}/old.md`,
        "### Added\n\n- An old Acme entry, reworded.\n",
      );
    });
    expect(check().exitCode).toBe(1);
  });

  test("exits 0 when the branch swaps a pending fragment for a similar one", () => {
    branch("swapped-fragment", () => {
      write("src/acme.ts", "export const acme = 10;\n");
      rmSync(join(repo, FRAGMENT_DIR, "old.md"));
      write(`${FRAGMENT_DIR}/new.md`, "### Added\n\n- A new Acme entry.\n");
    });
    const run = check();
    expect(run.stderr.toString()).toBe("");
    expect(run.exitCode).toBe(0);
  });

  test("exits 1 when the branch only renames another pending fragment", () => {
    branch("renamed-fragment", () => {
      write("src/acme.ts", "export const acme = 8;\n");
      git("mv", `${FRAGMENT_DIR}/old.md`, `${FRAGMENT_DIR}/renamed.md`);
    });
    expect(check().exitCode).toBe(1);
  });

  test("exits 1 when the fragment is nested in a directory", () => {
    branch("nested-fragment", () => {
      write("src/acme.ts", "export const acme = 9;\n");
      write(`${FRAGMENT_DIR}/acme/fix.md`, "### Fixed\n\n- An Acme fix.\n");
    });
    const run = check();
    expect(run.exitCode).toBe(1);
    expect(run.stderr.toString()).toContain("a directory");
  });

  test("exits 1 when a file moves out of src without a fragment", () => {
    branch("moved-out", () => {
      write("lib/acme.ts", "export const acme = 1;\n");
      rmSync(join(repo, "src/acme.ts"));
    });
    const run = check();
    expect(run.exitCode).toBe(1);
    expect(run.stderr.toString()).toContain("src/acme.ts");
  });

  test("reads paths git would quote, such as non-ASCII ones", () => {
    branch("non-ascii-fragment", () => {
      write("src/acme.ts", "export const acme = 11;\n");
      write(`${FRAGMENT_DIR}/añadir-retries.md`, "### Added\n\n- Retries.\n");
    });
    expect(check().exitCode).toBe(0);
    branch("non-ascii-source", () => write("src/café.ts", "export {};\n"));
    const run = check();
    expect(run.exitCode).toBe(1);
    expect(run.stderr.toString()).toContain("src/café.ts");
  });

  test("exits 0 when an unchanged file moves into the fragments as one", () => {
    branch("moved-in-fragment", () => {
      write("src/acme.ts", "export const acme = 12;\n");
      git("mv", "docs/notes/retries.md", `${FRAGMENT_DIR}/retries.md`);
    });
    const run = check();
    expect(run.stderr.toString()).toBe("");
    expect(run.exitCode).toBe(0);
  });

  test("exits 1 when the branch adds to the CHANGELOG's Unreleased section", () => {
    branch("unreleased-edit", () => {
      write("src/acme.ts", "export const acme = 13;\n");
      write(`${FRAGMENT_DIR}/acme.md`, "### Fixed\n\n- An Acme fix.\n");
      write("CHANGELOG.md", changelog("### Fixed\n\n- Inline Acme fix.\n\n"));
    });
    const run = check({ CHANGELOG_SKIP: "internal refactor" });
    expect(run.exitCode).toBe(1);
    expect(run.stderr.toString()).toContain("Unreleased");
  });

  test("exits 0 when the branch releases, emptying Unreleased", () => {
    branch("release", () => {
      write(`${FRAGMENT_DIR}/acme.md`, "### Fixed\n\n- An Acme fix.\n");
      const run = Bun.spawnSync(
        [
          process.execPath,
          "scripts/changelog.ts",
          "release",
          "0.2.0",
          "--date",
          "2026-02-02",
        ],
        { cwd: repo, env },
      );
      if (run.exitCode !== 0) throw new Error(run.stderr.toString());
    });
    const run = check();
    expect(run.stderr.toString()).toBe("");
    expect(run.exitCode).toBe(0);
  });

  test("exits 1 when the CHANGELOG's Unreleased section does not parse", () => {
    branch("bad-unreleased", () =>
      write("CHANGELOG.md", changelog("Loose text.\n\n")),
    );
    const run = check({ CHANGELOG_SKIP: "internal refactor" });
    expect(run.exitCode).toBe(1);
    expect(run.stderr.toString()).toContain("text before the first section");
  });

  test("exits 1 when a fragment does not parse", () => {
    branch("bad-fragment", () => {
      write("src/acme.ts", "export const acme = 6;\n");
      write(`${FRAGMENT_DIR}/bad.md`, "### Improved\n\n- x\n");
    });
    const run = check();
    expect(run.exitCode).toBe(1);
    expect(run.stderr.toString()).toContain('unknown section "Improved"');
  });
});

describe("check-links on a fragment", () => {
  // A fragment's links land in CHANGELOG.md at the root, so they are written,
  // and checked, relative to the root.
  const repo = join(scratch, "links-repo");
  mkdirSync(join(repo, "scripts"), { recursive: true });
  mkdirSync(join(repo, FRAGMENT_DIR), { recursive: true });
  mkdirSync(join(repo, "docs"), { recursive: true });
  writeFileSync(
    join(repo, "scripts/check-links.ts"),
    readFileSync(join(ROOT, "scripts/check-links.ts")),
  );
  writeFileSync(join(repo, "docs/acme.md"), "# Acme\n\n## Retries\n");
  writeFileSync(join(repo, "CHANGELOG.md"), changelog(""));
  const run = (link: string) => {
    writeFileSync(
      join(repo, FRAGMENT_DIR, "acme.md"),
      `### Docs\n\n- See the [guide](${link}).\n`,
    );
    return Bun.spawnSync([process.execPath, "scripts/check-links.ts"], {
      cwd: repo,
    });
  };

  test("resolves a link from the root, as CHANGELOG.md will", () => {
    expect(run("docs/acme.md#retries").exitCode).toBe(0);
    expect(run("./docs/acme.md").exitCode).toBe(0);
    expect(run("#010---2026-01-01").exitCode).toBe(0);
  });

  test("refuses a link written relative to the fragment's folder", () => {
    const result = run("../../docs/acme.md");
    expect(result.exitCode).toBe(1);
    expect(result.stdout.toString()).toContain("file not found");
  });
});

describe("this repository", () => {
  test("every fragment parses and the notes can be released", () => {
    const fragments = readFragments(ROOT);
    const text = readFileSync(join(ROOT, "CHANGELOG.md"), "utf8");
    if (fragments.length === 0 && unreleasedNotes(text, []) === "") return;
    expect(() =>
      releaseChangelog(text, fragments, "99.0.0", "2026-01-01"),
    ).not.toThrow();
  });

  test("the release checklist, CONTRIBUTING and CI name the fragment step", () => {
    const development = readFileSync(join(ROOT, "DEVELOPMENT.md"), "utf8");
    expect(development).toContain("bun scripts/changelog.ts release X.Y.Z");
    const contributing = readFileSync(join(ROOT, "CONTRIBUTING.md"), "utf8");
    expect(contributing).toContain(FRAGMENT_DIR);
    expect(contributing).toContain("skip-changelog");
    const ci = readFileSync(
      join(ROOT, ".github/workflows/changelog.yml"),
      "utf8",
    );
    expect(ci).toContain("bun scripts/changelog.ts check");
    expect(ci).toContain("skip-changelog");
  });
});
