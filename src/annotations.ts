import { realpathSync } from "node:fs";
import { relative } from "node:path";
import { isMap, isScalar, parseDocument } from "yaml";
import type { Document } from "yaml";
import { keyChainOf } from "@/keys";
import type { LocaleFile } from "@/types";

export interface Annotation {
  level: "error" | "warning";
  title: string;
  message: string;
  file?: string;
  line?: number;
}

// Each file is parsed once, however many of its keys are looked up.
const documents = new WeakMap<LocaleFile, { original: string; document: Document }>();

/**
 * The line `key` is written on in the file as it was read; undefined for a key the file does
 * not have. JSON is read as YAML, which keeps the position of every key.
 */
export function keyLine(file: LocaleFile, key: string): number | undefined {
  const chain = keyChainOf(file.data, key);

  if (!chain || file.original === undefined) {
    return undefined;
  }

  let cached = documents.get(file);

  if (cached?.original !== file.original) {
    cached = { original: file.original, document: parseDocument(file.original, { uniqueKeys: false }) };
    documents.set(file, cached);
  }

  let node: unknown = cached.document.contents;
  let offset: number | undefined;

  for (const segment of chain) {
    // The parser keeps the last of a repeated key, so that is the one to point at.
    const pair = isMap(node)
      ? [...node.items].reverse().find((item) => isScalar(item.key) && String(item.key.value) === segment)
      : undefined;

    if (!pair || !isScalar(pair.key)) {
      return undefined;
    }

    offset = pair.key.range?.[0];
    node = pair.value;
  }

  return offset === undefined ? undefined : file.original.slice(0, offset).split("\n").length;
}

/**
 * A GitHub Actions workflow command, which the runner shows as an annotation on the file and
 * line. Paths are relative to the checked-out repository, where GitHub looks for them.
 */
export function formatAnnotation({ level, title, message, file, line }: Annotation): string {
  const properties = [
    file === undefined ? "" : `file=${escapeProperty(workspacePath(file))}`,
    line === undefined ? "" : `line=${line}`,
    `title=${escapeProperty(title)}`
  ];

  return `::${level} ${properties.filter(Boolean).join(",")}::${escapeData(message)}`;
}

// Both sides are resolved, so a workspace reached through a link (macOS /var) still matches.
function workspacePath(file: string): string {
  return relative(realPath(process.env.GITHUB_WORKSPACE ?? process.cwd()), realPath(file));
}

function realPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

function escapeData(value: string): string {
  return value.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
}

function escapeProperty(value: string): string {
  return escapeData(value).replaceAll(":", "%3A").replaceAll(",", "%2C");
}
