/**
 * Changelog fragments: each pull request adds its notes as a file under
 * `changes/unreleased/` instead of editing `CHANGELOG.md`, so parallel pull
 * requests no longer conflict on the Unreleased section. A release assembles
 * the fragments into `CHANGELOG.md`.
 *
 * A fragment is `changes/unreleased/<slug>.md` with one or more Keep a
 * Changelog sections (`### Added`, `### Fixed`...), each a list of entries
 * written exactly as they would appear in `CHANGELOG.md`. Any other
 * unindented line starting with `#` is an error.
 *
 * Usage:
 * - `bun scripts/changelog.ts preview`: print the notes the next release gets
 *   (the CHANGELOG's Unreleased entries, then the fragments by file name).
 * - `bun scripts/changelog.ts release X.Y.Z [--date YYYY-MM-DD]`: move those
 *   notes under `## [X.Y.Z] - date`, add the version's link and delete the
 *   fragments. The date defaults to today. A prerelease (`X.Y.Z-rc.1`)
 *   copies the notes and keeps the fragments, for the final release.
 * - `bun scripts/changelog.ts check --base <ref> [--skip <reason>]`: exit 1
 *   when the changes since `<ref>` touch `src/` but add no fragment (editing
 *   one, or renaming it unchanged, does not count), unless an opt-out reason
 *   is given (also read from `$CHANGELOG_SKIP`). It also exits 1, opt-out or
 *   not, when they add to or rewrite `CHANGELOG.md`'s Unreleased section.
 *   Every fragment and the Unreleased section must parse.
 *
 * A fragment's relative links are written from the repository root, where
 * `CHANGELOG.md` will hold them; `scripts/check-links.ts` checks them so.
 */
import { execFileSync } from "node:child_process";
import {
  existsSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";

/** Where pull requests put their fragments, relative to the repository root. */
export const FRAGMENT_DIR = "changes/unreleased";

/** The sections a fragment may have, in the order a release lists them. */
export const SECTIONS = [
  "Breaking",
  "Added",
  "Changed",
  "Deprecated",
  "Removed",
  "Fixed",
  "Security",
  "Docs",
  "Known limitations",
] as const;

/**
 * Headings that file their entries under another section: 0.7.1 named its
 * docs section `Documentation`, so both are valid and a release merges them.
 */
const ALIASES: Record<string, (typeof SECTIONS)[number]> = {
  Documentation: "Docs",
};

/** Paths whose changes are user visible and so need a fragment. */
const USER_VISIBLE = ["src/"];

const UNRELEASED = "## [Unreleased]";
const RELEASE_URL = "https://github.com/pailat/adk-llm-bridge/releases/tag/v";

/** One fragment: its file name and each section's entries. */
export interface Fragment {
  name: string;
  /** Section name to its entries, without surrounding blank lines. */
  sections: Map<string, string>;
}

/** Parses a fragment's text; `name` labels the errors. */
export function parseFragment(name: string, text: string): Fragment {
  const sections = parseSections(name, text);
  if (sections.size === 0) throw new Error(`${name}: no section`);
  return { name, sections };
}

function parseSections(name: string, text: string): Map<string, string> {
  const sections = new Map<string, string>();
  let current: string | undefined;
  let lines: string[] = [];
  const close = () => {
    if (current === undefined) return;
    const body = lines.join("\n").replace(/^(?:[ \t]*\n)+|\s+$/g, "");
    if (body === "") throw new Error(`${name}: section "${current}" is empty`);
    sections.set(current, body);
  };
  for (const line of lf(text).split("\n")) {
    const written = /^### (.+?)\s*$/.exec(line)?.[1];
    const heading =
      written === undefined ? undefined : (ALIASES[written] ?? written);
    if (heading === undefined && line.startsWith("#")) {
      // A `##` line would close the release in CHANGELOG.md, a `####` one
      // would file its entries under the previous section: only `### ` heads.
      throw new Error(
        `${name}: malformed heading "${line.trimEnd()}" (use "### <section>")`,
      );
    }
    if (heading !== undefined) {
      close();
      if (!(SECTIONS as readonly string[]).includes(heading)) {
        throw new Error(
          `${name}: unknown section "${heading}" (use one of ${[...SECTIONS, ...Object.keys(ALIASES)].join(", ")})`,
        );
      }
      if (sections.has(heading)) {
        throw new Error(`${name}: section "${heading}" appears twice`);
      }
      current = heading;
      lines = [];
    } else if (current === undefined) {
      if (line.trim() !== "") {
        throw new Error(`${name}: text before the first section`);
      }
    } else {
      lines.push(line);
    }
  }
  close();
  return sections;
}

/** `text` with CRLF line endings (a Windows checkout's) turned into LF. */
function lf(text: string): string {
  return text.replace(/\r\n/g, "\n");
}

/** Orders by UTF-16 code unit, the same on every machine, unlike `localeCompare`. */
function byCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Whether `path` (relative to the root) names a fragment a release reads. */
function isFragmentPath(path: string): boolean {
  const prefix = `${FRAGMENT_DIR}/`;
  if (!path.startsWith(prefix) || !path.endsWith(".md")) return false;
  return !path.slice(prefix.length).includes("/");
}

/**
 * The fragments under `root`, sorted by file name. A directory there is an
 * error: a release reads only the files directly in {@link FRAGMENT_DIR}.
 */
export function readFragments(root: string): Fragment[] {
  const dir = join(root, FRAGMENT_DIR);
  if (!existsSync(dir)) return [];
  const entries = readdirSync(dir, { withFileTypes: true });
  const nested = entries.find((entry) => entry.isDirectory());
  if (nested !== undefined) {
    throw new Error(
      `${FRAGMENT_DIR}/${nested.name}: a directory; put fragments directly in ${FRAGMENT_DIR}`,
    );
  }
  return entries
    .map((entry) => entry.name)
    .filter((file) => file.endsWith(".md"))
    .sort(byCodeUnit)
    .map((file) =>
      parseFragment(
        `${FRAGMENT_DIR}/${file}`,
        readFileSync(join(dir, file), "utf8"),
      ),
    );
}

/** Where the Unreleased section's body starts and ends in `changelog`. */
function unreleasedBounds(changelog: string): { start: number; end: number } {
  const heading = changelog.indexOf(`${UNRELEASED}\n`);
  if (heading === -1) throw new Error(`CHANGELOG.md has no "${UNRELEASED}"`);
  const start = heading + UNRELEASED.length + 1;
  const next = changelog.indexOf("\n## [", start - 1);
  return { start, end: next === -1 ? changelog.length : next + 1 };
}

/**
 * The notes the next release gets: the CHANGELOG's Unreleased entries, then
 * each fragment's, merged by section in {@link SECTIONS} order. Empty when
 * nothing is unreleased.
 */
export function unreleasedNotes(
  changelog: string,
  fragments: Fragment[],
): string {
  const text = lf(changelog);
  const { start, end } = unreleasedBounds(text);
  const inline = parseSections(
    "CHANGELOG.md Unreleased",
    text.slice(start, end),
  );
  const ordered = [...fragments].sort((a, b) => byCodeUnit(a.name, b.name));
  const parts: string[] = [];
  for (const section of SECTIONS) {
    const entries = [inline, ...ordered.map((f) => f.sections)]
      .map((sections) => sections.get(section))
      .filter((body): body is string => body !== undefined);
    if (entries.length > 0) {
      parts.push(`### ${section}\n\n${entries.join("\n")}\n`);
    }
  }
  return parts.join("\n");
}

/** Whether `version` is a prerelease (`X.Y.Z-rc.1`), which npm tags `next`. */
function isPrerelease(version: string): boolean {
  return version.includes("-");
}

/**
 * `changelog` with the unreleased notes copied under `## [version] - date`
 * and the version's link added above the others. A final release moves them
 * (Unreleased left empty); a prerelease leaves them unreleased, so the final
 * version's section lists them too.
 */
export function releaseChangelog(
  changelog: string,
  fragments: Fragment[],
  version: string,
  date: string,
): string {
  const text = lf(changelog);
  if (text.includes(`\n## [${version}]`)) {
    throw new Error(`${version} is already in the CHANGELOG`);
  }
  const notes = unreleasedNotes(text, fragments);
  if (notes === "") throw new Error("nothing to release");
  const { start, end } = unreleasedBounds(text);
  const kept = isPrerelease(version) ? text.slice(start, end).trim() : "";
  const unreleased = kept === "" ? "" : `\n${kept}\n`;
  const released = `${text.slice(0, start)}${unreleased}\n## [${version}] - ${date}\n\n${notes}\n${text.slice(end)}`;
  const link = `[${version}]: ${RELEASE_URL}${version}\n`;
  const firstLink = /^\[\d+\.\d+\.\d+[^\]]*\]: /m.exec(released);
  if (firstLink === null) return `${released.replace(/\n*$/, "\n\n")}${link}`;
  return `${released.slice(0, firstLink.index)}${link}${released.slice(firstLink.index)}`;
}

/**
 * Releases `version` in the repository at `root`: writes `CHANGELOG.md` and,
 * for a final release, deletes the fragments (a prerelease keeps them).
 */
export function releaseInPlace(
  root: string,
  version: string,
  date: string,
): void {
  const path = join(root, "CHANGELOG.md");
  const fragments = readFragments(root);
  writeFileSync(
    path,
    releaseChangelog(readFileSync(path, "utf8"), fragments, version, date),
  );
  if (isPrerelease(version)) return;
  for (const fragment of fragments) rmSync(join(root, fragment.name));
}

/**
 * The release date from `args`: `--date YYYY-MM-DD`, or `now`'s local date
 * when the flag is absent. A flag without a value or in another format throws.
 */
export function releaseDate(args: string[], now = new Date()): string {
  const index = args.indexOf("--date");
  if (index === -1) {
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  }
  const value = args[index + 1];
  const parts = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value ?? "");
  if (value === undefined || parts === null) {
    throw new Error(`--date must be YYYY-MM-DD, got "${value ?? ""}"`);
  }
  const [year, month, day] = parts.slice(1).map(Number) as [
    number,
    number,
    number,
  ];
  // A day past the month's end rolls over (Feb 30 is Mar 2), so compare back.
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    throw new Error(`--date ${value} is not a calendar date`);
  }
  return value;
}

/**
 * Every note the repository at `root` holds: the notes still waiting in
 * fragments, then the whole `CHANGELOG.md`. A docs test that looks for an
 * entry reads this, so the entry is found before and after any release.
 */
export function changelogWithFragments(root: string): string {
  const changelog = readFileSync(join(root, "CHANGELOG.md"), "utf8");
  return `${unreleasedNotes(changelog, readFragments(root))}\n${changelog}`;
}

/** The outcome of {@link checkFragments}. */
export interface CheckResult {
  ok: boolean;
  reason: string;
}

/**
 * Whether a change carries a fragment when it changes user-visible source.
 * `changed` holds every path the change touches, both sides of a move
 * included; `added` the paths it creates, a rename not among them, so editing
 * or moving another pull request's fragment does not count. `skip` is an
 * explicit opt-out reason. `unreleasedEdited` says the change adds to or
 * rewrites `CHANGELOG.md`'s Unreleased section, which fails even with an
 * opt-out: that edit is what makes parallel pull requests conflict. Paths are
 * relative to the root.
 */
export function checkFragments(
  changed: string[],
  options: { added: string[]; skip?: string; unreleasedEdited?: boolean },
): CheckResult {
  if (options.unreleasedEdited) {
    return {
      ok: false,
      reason: `CHANGELOG.md: the change edits the Unreleased section; move the entries to ${FRAGMENT_DIR}/<slug>.md (see CONTRIBUTING.md)`,
    };
  }
  const source = changed.filter((path) =>
    USER_VISIBLE.some((prefix) => path.startsWith(prefix)),
  );
  if (source.length === 0) {
    return { ok: true, reason: "no user-visible source change" };
  }
  const fragments = options.added.filter(isFragmentPath);
  if (fragments.length > 0) {
    return { ok: true, reason: `fragment ${fragments.join(", ")}` };
  }
  const skip = options.skip?.trim();
  if (skip) return { ok: true, reason: `skipped: ${skip}` };
  return {
    ok: false,
    reason: `${source.length} source file(s) changed (${source[0]}...) without a fragment: add ${FRAGMENT_DIR}/<slug>.md (see CONTRIBUTING.md), or label the pull request skip-changelog when nothing user visible changed`,
  };
}

/**
 * The paths a change creates, from `git diff -z --name-status --find-renames`
 * split on NUL: a status, then one path (`A`) or the old and new paths (`R`).
 * A moved fragment is a rename, not an addition. git also pairs a deleted
 * fragment with a new, similar one, so only an unchanged move (`R100`) of a
 * fragment is a rename here: a fragment whose text changed counts as added,
 * as does a file moved in from outside {@link FRAGMENT_DIR}.
 */
export function addedPaths(fields: string[]): string[] {
  const added: string[] = [];
  for (let i = 0; i < fields.length; ) {
    const status = fields[i] ?? "";
    if (status.startsWith("R") || status.startsWith("C")) {
      const from = fields[i + 1] ?? "";
      const to = fields[i + 2] ?? "";
      if (status !== "R100" || !isFragmentPath(from)) added.push(to);
      i += 3;
    } else {
      added.push(fields[i + 1] ?? "");
      i += 2;
    }
  }
  return added;
}

/** The Unreleased section's body in `changelog`, trimmed. */
function unreleasedBody(changelog: string): string {
  const text = lf(changelog);
  const { start, end } = unreleasedBounds(text);
  return text.slice(start, end).trim();
}

function option(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
}

function main(args: string[]): number {
  const root = resolve(import.meta.dir, "..");
  const [command] = args;
  if (command === "preview") {
    const text = readFileSync(join(root, "CHANGELOG.md"), "utf8");
    process.stdout.write(unreleasedNotes(text, readFragments(root)));
    return 0;
  }
  if (command === "release") {
    const version = args[1];
    if (version === undefined || !/^\d+\.\d+\.\d+(-[\w.]+)?$/.test(version)) {
      console.error(
        "usage: bun scripts/changelog.ts release X.Y.Z [--date YYYY-MM-DD]",
      );
      return 2;
    }
    const date = releaseDate(args);
    releaseInPlace(root, version, date);
    console.log(`CHANGELOG.md: released ${version} (${date})`);
    return 0;
  }
  if (command === "check") {
    const base = option(args, "--base");
    if (base === undefined) {
      console.error(
        "usage: bun scripts/changelog.ts check --base <ref> [--skip <reason>]",
      );
      return 2;
    }
    const fragments = readFragments(root);
    const git = (...gitArgs: string[]) =>
      execFileSync("git", gitArgs, {
        cwd: root,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
    // `-z` prints every path raw and NUL-terminated: without it git quotes a
    // path holding non-ASCII bytes, a tab or a quote ("src/caf\303\251.ts").
    const diff = (...flags: string[]) =>
      git("diff", "-z", ...flags, `${base}...HEAD`)
        .split("\0")
        .slice(0, -1);
    const added = addedPaths(
      diff("--name-status", "--find-renames", "--diff-filter=AR"),
    );
    const changed = diff("--name-only", "--no-renames");
    let unreleasedEdited = false;
    if (existsSync(join(root, "CHANGELOG.md"))) {
      const changelog = readFileSync(join(root, "CHANGELOG.md"), "utf8");
      // Parses the Unreleased section too: a bad edit there fails here.
      unreleasedNotes(changelog, fragments);
      if (changed.includes("CHANGELOG.md")) {
        const mergeBase = git("merge-base", base, "HEAD").trim();
        let before = "";
        try {
          before = unreleasedBody(git("show", `${mergeBase}:CHANGELOG.md`));
        } catch {
          // No CHANGELOG.md at the merge base: nothing was unreleased.
        }
        const after = unreleasedBody(changelog);
        // A release empties the section and a prerelease keeps it as it was.
        unreleasedEdited = after !== "" && after !== before;
      }
    }
    const result = checkFragments(changed, {
      added,
      skip: option(args, "--skip") ?? process.env.CHANGELOG_SKIP,
      unreleasedEdited,
    });
    (result.ok ? console.log : console.error)(`changelog: ${result.reason}`);
    return result.ok ? 0 : 1;
  }
  console.error(
    "usage: bun scripts/changelog.ts preview | release X.Y.Z | check --base <ref>",
  );
  return 2;
}

if (import.meta.main) {
  try {
    process.exit(main(process.argv.slice(2)));
  } catch (error) {
    console.error(`changelog: ${(error as Error).message}`);
    process.exit(1);
  }
}
