import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import YAML from "yaml";
import { parseLocalePath } from "@/locale-path";
import type { LocaleFile, LocaleObject } from "@/types";

export function readLocaleFile(path: string): LocaleFile {
  const format: LocaleFile["format"] = extname(path).toLowerCase() === ".json" ? "json" : "yaml";
  const raw = readFileSync(path, "utf8");

  let parsed: unknown = {};

  if (raw.trim() !== "") {
    try {
      parsed = format === "json" ? JSON.parse(raw) : YAML.parse(raw);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to parse ${path}: ${detail}`, { cause: error });
    }
  }

  parsed ??= {};

  if (typeof parsed !== "object" || Array.isArray(parsed)) {
    const found = Array.isArray(parsed) ? "an array" : `a ${typeof parsed}`;
    throw new Error(`Expected ${path} to contain an object of translation keys, but found ${found}.`);
  }

  return {
    path,
    locale: inferLocale(path),
    format,
    data: parsed as LocaleObject,
    original: raw,
    // YAML rejects repeated keys while parsing; JSON.parse silently keeps the last one.
    ...(format === "json" && { duplicateMembers: duplicateJsonMembers(raw) })
  };
}

/** Key paths repeated within the same object of a valid JSON text, e.g. `a.b` in `{"a":{"b":1,"b":2}}`. */
export function duplicateJsonMembers(json: string): string[] {
  const duplicates: string[] = [];
  const open: Array<{ path: string; keys?: Set<string>; key?: string; index: number }> = [];
  let expectKey = false;

  const childPath = (): string => {
    const parent = open.at(-1);

    if (!parent) {
      return "";
    }

    const segment = parent.keys ? (parent.key as string) : String(parent.index);

    return parent.path ? `${parent.path}.${segment}` : segment;
  };

  for (let index = 0; index < json.length; index += 1) {
    const char = json[index];
    const current = open.at(-1);

    if (char === '"') {
      let end = index + 1;

      while (json[end] !== '"') {
        end += json[end] === "\\" ? 2 : 1;
      }

      if (current?.keys && expectKey) {
        const key = JSON.parse(json.slice(index, end + 1)) as string;

        if (current.keys.has(key)) {
          duplicates.push(current.path ? `${current.path}.${key}` : key);
        }

        current.keys.add(key);
        current.key = key;
        expectKey = false;
      }

      index = end;
    } else if (char === "{" || char === "[") {
      open.push({ path: childPath(), keys: char === "{" ? new Set() : undefined, index: 0 });
      expectKey = char === "{";
    } else if (char === "}" || char === "]") {
      open.pop();
    } else if (char === "," && current) {
      if (current.keys) {
        expectKey = true;
      } else {
        current.index += 1;
      }
    }
  }

  return duplicates;
}

export interface WriteOptions {
  /** Refuse to write anywhere outside this directory, including through a symbolic link. */
  root?: string;
}

/**
 * Writes `file.data` back to `file.path`. A file that was read (`original` is set) is
 * replaced atomically, keeping its permissions, and only if it still holds `original`, so
 * an edit made in the meantime is never overwritten. A file without `original` is new and is
 * only created if nothing exists at its path yet.
 */
export function writeLocaleFile(file: LocaleFile, options: WriteOptions = {}): void {
  const content =
    file.format === "json" ? toJson(file.data, file.original) : toYaml(file.data, file.original);

  if (file.original === undefined) {
    createFile(file.path, content, options.root);
  } else {
    replaceFile(file.path, content, file.original, options.root);
  }

  file.original = content;
  file.duplicateMembers = undefined;
}

export function inferLocale(path: string): string {
  const filename = path.split(/[\\/]/).at(-1) ?? "";

  return parseLocalePath(path)?.locale ?? filename.replace(/\.(json|ya?ml)$/i, "");
}

/**
 * Throws unless `path` can be created as a new locale file: nothing may exist there yet (a
 * file that exists but was not scanned would otherwise be replaced) and it must be inside root.
 */
export function assertCreatable(path: string, options: WriteOptions = {}): void {
  if (lstatSync(path, { throwIfNoEntry: false })) {
    throw new Error(
      `${path} already exists but is not one of the scanned locale files, so it was not read. ` +
        "Add it to translationFiles (links are not followed) or move it away."
    );
  }

  if (options.root !== undefined) {
    assertInside(options.root, resolveExisting(dirname(path)), path);
  }
}

function createFile(path: string, content: string, root: string | undefined): void {
  if (root !== undefined) {
    assertInside(root, resolveExisting(dirname(path)), path);
  }

  mkdirSync(dirname(path), { recursive: true });

  try {
    writeFileSync(path, content, { flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new Error(`${path} appeared while the command was running; it was left as it is.`, {
        cause: error
      });
    }

    throw error;
  }
}

function replaceFile(path: string, content: string, original: string, root: string | undefined): void {
  // Write to the file a link points to, so the link itself stays in place.
  const target = realpathSync(path);

  if (root !== undefined) {
    assertInside(root, target, path);
  }

  const mode = statSync(target).mode & 0o7777;
  const temporary = join(dirname(target), `.${basename(target)}.${randomUUID()}.tmp`);

  writeFileSync(temporary, content, { flag: "wx", mode });

  try {
    chmodSync(temporary, mode);

    if (readFileSync(target, "utf8") !== original) {
      throw new Error(`${path} changed on disk while the command was running; it was left as it is.`);
    }

    renameSync(temporary, target);
  } finally {
    rmSync(temporary, { force: true });
  }
}

/** The real path of `path`, resolving links in the part of it that already exists. */
function resolveExisting(path: string): string {
  let existing = resolve(path);
  const missing: string[] = [];

  while (!existsSync(existing)) {
    missing.unshift(basename(existing));
    existing = dirname(existing);
  }

  return join(realpathSync(existing), ...missing);
}

function assertInside(root: string, resolved: string, path: string): void {
  const base = realpathSync(root);
  const fromBase = relative(base, resolved);

  if (fromBase === ".." || fromBase.startsWith(`..${sep}`) || isAbsolute(fromBase)) {
    throw new Error(`Refusing to write ${path}: it resolves to ${resolved}, outside ${base}.`);
  }
}

function toJson(data: LocaleObject, original: string | undefined): string {
  const indent = original?.match(/^[ \t]+(?=")/m)?.[0] ?? 2;
  const newline = original?.includes("\r\n") ? "\r\n" : "\n";
  const json = JSON.stringify(data, null, indent).replaceAll("\n", newline);

  return original === undefined || original === "" || original.endsWith("\n") ? `${json}${newline}` : json;
}

/**
 * Serializes `data` as YAML, carrying comments over from the original file by key path
 * so that sorting or removing keys does not strip them, and keeping its indentation, list
 * style and line endings. Long lines are never folded.
 */
function toYaml(data: LocaleObject, original: string | undefined): string {
  const doc = new YAML.Document(data);

  if (original) {
    // Already checked when it was read; the library's unique-key check is quadratic.
    const previous = YAML.parseDocument(original, { uniqueKeys: false });
    doc.comment = previous.comment;
    doc.commentBefore = previous.commentBefore;

    if (YAML.isMap(previous.contents) && YAML.isMap(doc.contents)) {
      doc.commentBefore ??= takeFileHeader(previous.contents);
      copyComments(previous.contents, doc.contents);
    }
  }

  const text = doc.toString({ ...yamlLayout(original ?? ""), lineWidth: 0 });

  return original?.includes("\r\n") ? text.replaceAll("\n", "\r\n") : text;
}

function yamlLayout(original: string): { indent: number; indentSeq: boolean } {
  const indent = /^( +)\S/m.exec(original)?.[1].length ?? 2;
  // `key:` followed by `- item` at the same indentation, rather than indented below it.
  const flushSequence = /^( *)[^\s#-][^\n]*:[ \t]*\r?\n(?:\1#[^\n]*\r?\n)*\1- /m.test(original);

  return { indent, indentSeq: !flushSequence };
}

// yaml attaches a file header to the first key; split it off at the last blank line so
// the header stays at the top even when that key moves.
function takeFileHeader(map: YAML.YAMLMap): string | null {
  const first = map.items[0]?.key;

  if (!YAML.isNode(first) || !first.commentBefore?.includes("\n\n")) {
    return null;
  }

  const split = first.commentBefore.lastIndexOf("\n\n");
  const header = first.commentBefore.slice(0, split);
  first.commentBefore = first.commentBefore.slice(split + 2);

  return header;
}

function copyComments(from: YAML.YAMLMap, to: YAML.YAMLMap): void {
  to.comment = from.comment;

  const originals = new Map(
    from.items.flatMap((pair) => (YAML.isScalar(pair.key) ? [[String(pair.key.value), pair] as const] : []))
  );

  for (const pair of to.items) {
    const match = YAML.isScalar(pair.key) ? originals.get(String(pair.key.value)) : undefined;

    if (!match || !YAML.isNode(match.key) || !YAML.isNode(pair.key)) {
      continue;
    }

    pair.key.commentBefore = match.key.commentBefore;
    pair.key.spaceBefore = match.key.spaceBefore;

    if (YAML.isMap(match.value) && YAML.isMap(pair.value)) {
      // A comment above a nested map's first entry is attached to the map itself; move it
      // onto that entry's key so it follows the entry when keys are reordered.
      const firstKey = match.value.items[0]?.key;

      if (match.value.commentBefore && YAML.isNode(firstKey)) {
        firstKey.commentBefore = [match.value.commentBefore, firstKey.commentBefore]
          .filter(Boolean)
          .join("\n");
        match.value.commentBefore = null;
      }

      copyComments(match.value, pair.value);
    } else if (YAML.isSeq(match.value) && YAML.isSeq(pair.value)) {
      copySequenceComments(match.value, pair.value);
    } else if (YAML.isNode(match.value) && YAML.isNode(pair.value)) {
      pair.value.commentBefore = match.value.commentBefore;
      pair.value.comment = match.value.comment;
    }
  }

  // The first entry should never start with a blank line.
  const first = to.items[0]?.key;

  if (YAML.isNode(first)) {
    first.spaceBefore = false;
  }
}

// List items are never reordered, so their comments are copied by position.
function copySequenceComments(from: YAML.YAMLSeq, to: YAML.YAMLSeq): void {
  to.commentBefore = from.commentBefore;
  to.comment = from.comment;

  to.items.forEach((item, index) => {
    const original = from.items[index];

    if (YAML.isMap(original) && YAML.isMap(item)) {
      item.commentBefore = original.commentBefore;
      copyComments(original, item);
    } else if (YAML.isSeq(original) && YAML.isSeq(item)) {
      copySequenceComments(original, item);
    } else if (YAML.isNode(original) && YAML.isNode(item)) {
      item.commentBefore = original.commentBefore;
      item.comment = original.comment;
      item.spaceBefore = original.spaceBefore;
    }
  });
}
