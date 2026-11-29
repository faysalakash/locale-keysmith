import fg from "fast-glob";

export const IGNORED_DIRECTORIES = ["**/node_modules/**", "**/dist/**", "**/.next/**"];

export interface GlobOptions {
  ignore?: string[];
  /** Descend into linked directories (fast-glob's default). Off for files that may be written. */
  followSymbolicLinks?: boolean;
}

export function globFiles(
  patterns: string[],
  cwd = process.cwd(),
  { ignore = [], followSymbolicLinks = true }: GlobOptions = {}
): Promise<string[]> {
  return fg(patterns, {
    cwd,
    absolute: true,
    followSymbolicLinks,
    ignore: [...IGNORED_DIRECTORIES, ...ignore]
  });
}
