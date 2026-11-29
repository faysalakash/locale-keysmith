import { realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";
import fg from "fast-glob";

export const IGNORED_DIRECTORIES = ["**/node_modules/**", "**/dist/**", "**/.next/**"];

export interface GlobOptions {
  ignore?: string[];
  /**
   * Do not enter linked folders, and keep a linked file only when it resolves inside this
   * directory. Used for files that may be written.
   */
  confineTo?: string;
}

export async function globFiles(
  patterns: string[],
  cwd = process.cwd(),
  { ignore = [], confineTo }: GlobOptions = {}
): Promise<string[]> {
  const options = { cwd, absolute: true, ignore: [...IGNORED_DIRECTORIES, ...ignore] };

  if (confineTo === undefined) {
    return fg(patterns, options);
  }

  const base = realpathSync(confineTo);
  // Without following links, fast-glob lists a linked file as an entry of its own.
  const entries = await fg(patterns, { ...options, followSymbolicLinks: false, onlyFiles: false });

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
