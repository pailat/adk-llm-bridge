import { join, relative, resolve, sep } from "node:path";
import { canonicalPath, isUnder } from "../../agents/permissions/paths.js";

/**
 * Creates the `realPath` resolver of `checkStepWrites` for a project on the
 * local file system.
 *
 * @remarks
 * The root is resolved through its own symlinks once. Each path is joined to
 * it and resolved as the permission guard resolves a path: symlinks
 * followed, dangling ones too, and a file that does not exist yet (or was
 * deleted) resolved through its deepest existing ancestor. A leading `~` is
 * a name in the project, not the home directory. A path with a `..`
 * segment is refused: canonical paths have none, and a `..` after a symlink
 * reads one way to a tool that normalizes it and another to the kernel. The
 * result is the real path relative to the root, with forward slashes, or
 * `undefined` when it lands outside the root, has a `..` segment or its
 * symlinks loop. On a case-insensitive volume
 * the real path has the case on disk, so owned paths must be spelled as on
 * disk.
 *
 * @param root - The project root; a relative root is resolved against the
 * current directory.
 * @returns The resolver.
 * @throws TypeError when the root's own symlinks cannot be resolved.
 *
 * @experimental
 */
export function createStepWriteRealPath(
  root: string,
): (path: string) => string | undefined {
  const absoluteRoot = resolve(root);
  const realRoot = canonicalPath(absoluteRoot, absoluteRoot);
  if (realRoot === undefined) {
    throw new TypeError(
      `createStepWriteRealPath: the symlinks of ${JSON.stringify(root)} cannot be resolved`,
    );
  }
  return (path) => {
    if (path.split(/[\\/]/).includes("..")) return undefined;
    const real = canonicalPath(join(realRoot, path), realRoot);
    if (real === undefined || !isUnder(real, realRoot)) return undefined;
    const rel = relative(realRoot, real);
    return rel === "" ? "." : rel.split(sep).join("/");
  };
}
