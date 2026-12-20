import { type Dirent, readdir, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { type FileSystemAdapter, glob } from "tinyglobby";

export const IGNORED_DIRECTORIES = ["**/node_modules/**", "**/dist/**", "**/.next/**"];

export interface GlobOptions {
  ignore?: string[];
  /**
   * Do not enter linked folders, and keep a linked file only when it resolves inside this
   * directory. Used for files that may be written.
   */
  confineTo?: string;
}

type ReaddirCallback = (error: NodeJS.ErrnoException | null, entries: Dirent[]) => void;

const skipLinkedFolders: FileSystemAdapter = {
  readdir: ((path: string, options: { withFileTypes: true }, callback: ReaddirCallback) => {
    readdir(path, options, (error, entries) => {
      callback(
        error,
        error
          ? entries
          : entries.filter((entry) => !entry.isSymbolicLink() || !isFolder(join(path, entry.name)))
      );
    });
  }) as FileSystemAdapter["readdir"]
};

export async function globFiles(
  patterns: string[],
  cwd = process.cwd(),
  { ignore = [], confineTo }: GlobOptions = {}
): Promise<string[]> {
  const options = {
    cwd,
    absolute: true,
    expandDirectories: false,
    ignore: [...IGNORED_DIRECTORIES, ...ignore]
  };
  const relativePatterns = patterns.map((pattern) => insideCwd(pattern, cwd));

  if (confineTo === undefined) {
    return glob(relativePatterns, options);
  }

  const base = realpathSync(confineTo);
  const entries = await glob(relativePatterns, { ...options, fs: skipLinkedFolders });

  return entries.filter((path) => {
    try {
      return statSync(path).isFile() && isInside(base, realpathSync(path));
    } catch {
      return false;
    }
  });
}

/** Whether `path` is `base` or below it; both should already be real paths. */
export function isInside(base: string, path: string): boolean {
  const fromBase = relative(base, path);

  return fromBase !== ".." && !fromBase.startsWith(`..${sep}`) && !isAbsolute(fromBase);
}

function isFolder(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** Drops the cwd from an absolute pattern, so glob characters in the cwd are read literally. */
function insideCwd(pattern: string, cwd: string): string {
  const negated = pattern.startsWith("!");
  const body = negated ? pattern.slice(1) : pattern;
  const prefix = cwd.endsWith(sep) ? cwd : cwd + sep;

  if (!isAbsolute(body) || !body.startsWith(prefix)) {
    return pattern;
  }

  return (negated ? "!" : "") + body.slice(prefix.length);
}
