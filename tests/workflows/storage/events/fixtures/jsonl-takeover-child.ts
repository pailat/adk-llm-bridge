/**
 * Child process of jsonl-event-exporter-processes.test.ts that stops inside a
 * takeover of the directory lock until the parent lets it go on, so that the
 * parent can order two takeovers exactly.
 *
 * Usage: `bun jsonl-takeover-child.ts <mode> <directory> <executionId>`.
 *
 * - `holder`: stops right after it first opens the lock file to read it.
 * - `claim`: stops right after it opens a takeover claim file to read it.
 * - `lock`: stops right after it opens the lock file to read it, once it has
 *   created a claim.
 * - `same`: two exporters in this process. The first stops like `lock` for
 *   6.5 seconds; the second starts 5.5 seconds into that stop, when the
 *   first one's claim is older than the claim freshness limit. Prints
 *   `first <result>` and `second <result>`.
 * - `gap`: two exporters in this process. The first takes over the stale
 *   lock; right after its takeover removes or replaces that lock, and before
 *   it goes on, the second tries the directory to the end. Prints
 *   `first <result>` and `second <result>`, then `lock first` when the lock
 *   on disk is the one the first exporter renamed into place, or
 *   `lock other`.
 * - `gapwait`: like `gap`, but the second attempt comes from another
 *   process: right after the takeover replaces the lock, this one prints
 *   `paused` and waits for a line on stdin. Then it prints `first <result>`
 *   and `lock first` or `lock other`.
 * - `try`: tries the directory once without stopping and prints the result.
 * - `eperm`: every rename onto the lock fails with EPERM, as for a lock file
 *   that cannot be replaced. Prints `refused <code> <elapsedMs> <message>`.
 * - `winrefused`: as on Windows, where a refused rename is tried again; every
 *   rename onto the lock fails with EPERM. Prints
 *   `refused <code> <elapsedMs> <lastRenameMs> <message>`.
 * - `winretry`: as on Windows; the first two renames onto the lock fail with
 *   EPERM, as while another process has the lock open. Prints the result and
 *   the number of renames tried onto the lock.
 *
 * At the stop it prints `paused` and waits for a line on stdin. Then it prints
 * `holding` and keeps the exporter open until stdin closes, or prints
 * `refused <code>`. The file system is replaced in this process only, so the
 * module mock cannot leak into other tests.
 */
import { mock } from "bun:test";
import { constants } from "node:fs";
import { basename, join } from "node:path";

const [stopAt, directory, executionId] = process.argv.slice(2);
if (
  ![
    "holder",
    "claim",
    "lock",
    "same",
    "gap",
    "gapwait",
    "try",
    "eperm",
    "winrefused",
    "winretry",
  ].includes(stopAt ?? "") ||
  !directory ||
  !executionId
) {
  console.error("usage: <mode> <directory> <executionId>");
  process.exit(2);
}
if (stopAt === "winrefused" || stopAt === "winretry") {
  // The exporter reads the platform when it decides how to treat a refused
  // rename, so this runs its Windows path on any system.
  Object.defineProperty(process, "platform", { value: "win32" });
}

const lines: string[] = [];
const waiters: Array<(line: string | undefined) => void> = [];
let ended = false;
let pending = "";
process.stdin.on("data", (chunk: Buffer) => {
  pending += chunk.toString("utf8");
  for (let at = pending.indexOf("\n"); at >= 0; at = pending.indexOf("\n")) {
    const line = pending.slice(0, at);
    pending = pending.slice(at + 1);
    const waiter = waiters.shift();
    if (waiter) waiter(line);
    else lines.push(line);
  }
});
process.stdin.on("end", () => {
  ended = true;
  for (const waiter of waiters.splice(0)) waiter(undefined);
});

function nextLine(): Promise<string | undefined> {
  const line = lines.shift();
  if (line !== undefined || ended) return Promise.resolve(line);
  return new Promise((resolve) => waiters.push(resolve));
}

let pause: () => Promise<unknown> = async () => {
  console.log("paused");
  await nextLine();
};

const real = { ...(await import("node:fs/promises")) };
const WRITES = constants.O_WRONLY | constants.O_RDWR | constants.O_CREAT;
let armed = true;
let claimed = false;
// Set in `gap` mode: runs once, when a takeover removed or replaced the lock.
let afterLockChange: (() => Promise<unknown>) | undefined;
// The body of the last file renamed onto the lock.
let renamedLock: string | undefined;
// Renames tried onto the lock, and when the last one was tried.
let lockRenames = 0;
let lastLockRename = 0;

async function lockChanged(path: string): Promise<void> {
  if (!claimed || basename(path) !== ".writer.lock") return;
  const run = afterLockChange;
  afterLockChange = undefined;
  await run?.();
}

mock.module("node:fs/promises", () => ({
  ...real,
  link: async (from: string, to: string) => {
    await real.link(from, to);
    claimed = true;
  },
  unlink: async (path: string) => {
    await real.unlink(path);
    await lockChanged(String(path));
  },
  rename: async (from: string, to: string) => {
    if (basename(String(to)) === ".writer.lock") {
      lockRenames += 1;
      lastLockRename = Date.now();
      if (
        stopAt === "eperm" ||
        stopAt === "winrefused" ||
        (stopAt === "winretry" && lockRenames <= 2)
      ) {
        throw Object.assign(new Error("operation not permitted"), {
          code: "EPERM",
        });
      }
      renamedLock = await real.readFile(from, "utf8");
    }
    await real.rename(from, to);
    await lockChanged(String(to));
  },
  open: async (...args: Parameters<typeof real.open>) => {
    const handle = await real.open(...args);
    const [path, flags] = args;
    const readOnly = typeof flags === "number" && (flags & WRITES) === 0;
    const name = basename(String(path));
    const stop =
      stopAt === "holder"
        ? name === ".writer.lock"
        : stopAt === "claim"
          ? name.startsWith(".writer.lock.takeover-") && !name.endsWith(".tmp")
          : claimed && name === ".writer.lock";
    if (
      armed &&
      readOnly &&
      stop &&
      ["holder", "claim", "lock", "same"].includes(stopAt ?? "")
    ) {
      armed = false;
      await pause();
    }
    return handle;
  },
}));

const { JsonlWorkflowEventExporter } = await import(
  "../../../../../src/workflows/storage/jsonl-event-exporter.js"
);
type Exporter = InstanceType<typeof JsonlWorkflowEventExporter>;

async function attempt(exporter: Exporter): Promise<string> {
  try {
    await append(exporter);
    return "holding";
  } catch (error) {
    return `refused ${(error as { code?: string }).code ?? "UNKNOWN"}`;
  }
}

async function append(exporter: Exporter): Promise<void> {
  await exporter.append({
    executionId,
    records: [
      {
        id: `${process.pid}-takeover`,
        executionId,
        kind: "workflow",
        type: "custom",
        timestamp: Date.now(),
        payload: {},
      },
    ],
  });
}

if (stopAt === "same") {
  let stopped: () => void = () => undefined;
  const reached = new Promise<void>((resolve) => {
    stopped = resolve;
  });
  pause = async () => {
    stopped();
    await Bun.sleep(6_500);
  };
  const first = attempt(new JsonlWorkflowEventExporter({ directory }));
  await reached;
  await Bun.sleep(5_500);
  const second = attempt(new JsonlWorkflowEventExporter({ directory }));
  console.log(`first ${await first}`);
  console.log(`second ${await second}`);
  process.exit(0);
}

if (stopAt === "gap") {
  let second: Promise<string> | undefined;
  afterLockChange = async () => {
    second = attempt(new JsonlWorkflowEventExporter({ directory }));
    await second;
  };
  const first = await attempt(new JsonlWorkflowEventExporter({ directory }));
  console.log(`first ${first}`);
  console.log(`second ${second === undefined ? "not started" : await second}`);
  const onDisk = await real.readFile(join(directory, ".writer.lock"), "utf8");
  const mine =
    renamedLock !== undefined &&
    onDisk === renamedLock &&
    (JSON.parse(onDisk) as { pid?: unknown }).pid === process.pid;
  console.log(`lock ${mine ? "first" : "other"}`);
  process.exit(0);
}

if (stopAt === "gapwait") {
  afterLockChange = pause;
  const first = await attempt(new JsonlWorkflowEventExporter({ directory }));
  console.log(`first ${first}`);
  const onDisk = await real.readFile(join(directory, ".writer.lock"), "utf8");
  const mine =
    renamedLock !== undefined &&
    onDisk === renamedLock &&
    (JSON.parse(onDisk) as { pid?: unknown }).pid === process.pid;
  console.log(`lock ${mine ? "first" : "other"}`);
  process.exit(0);
}

if (stopAt === "try") {
  console.log(await attempt(new JsonlWorkflowEventExporter({ directory })));
  process.exit(0);
}

if (stopAt === "winretry") {
  const result = await attempt(new JsonlWorkflowEventExporter({ directory }));
  console.log(`${result} ${lockRenames}`);
  process.exit(0);
}

if (stopAt === "winrefused") {
  const started = Date.now();
  try {
    await append(new JsonlWorkflowEventExporter({ directory }));
    console.log("holding");
  } catch (error) {
    const { code, message } = error as { code?: string; message?: string };
    const elapsed = Date.now() - started;
    console.log(
      `refused ${code} ${elapsed} ${lastLockRename - started} ${message}`,
    );
  }
  process.exit(0);
}

if (stopAt === "eperm") {
  const started = Date.now();
  try {
    await append(new JsonlWorkflowEventExporter({ directory }));
    console.log("holding");
  } catch (error) {
    const { code, message } = error as { code?: string; message?: string };
    console.log(`refused ${code} ${Date.now() - started} ${message}`);
  }
  process.exit(0);
}

const exporter = new JsonlWorkflowEventExporter({ directory });
const result = await attempt(exporter);
console.log(result);
if (result === "holding") {
  while ((await nextLine()) !== undefined) {
    // Holds the directory until the parent closes stdin.
  }
  await exporter.close();
}
