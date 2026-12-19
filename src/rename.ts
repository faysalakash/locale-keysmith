import {
  getValueByPath,
  isSorted,
  keyChainOf,
  leafEntries,
  renameProperty,
  setValueByKeyChain,
  setValueByPath,
  sortObjectKeys
} from "@/keys";
import { parseLocalePath } from "@/locale-path";
import type { LocaleFile, LocaleObject } from "@/types";
import { callKeys, keyPrefixes, selectorKeys } from "@/usage";

const pluralSuffix = /^_(?:ordinal_)?(?:zero|one|two|few|many|other)$/;

// "$t(cart.title)" and "$t(common:cart.title, { ... })" inside a translation.
const nestingPattern = /\$t\(\s*(["']?)((?:[A-Za-z0-9_-]+:)?)([^"',()\s]+)\1/g;

// vue-i18n linked messages: "@:cart.title", "@.lower:(cart.title)".
const linkedPattern = /(@(?:\.\w+)*:)(?:\(([^()\s]+)\)|([\w-]+(?:\.[\w-]+)*))/g;

// A quoted key with an optional namespace, or the static start of a template literal.
const literalPattern =
  /(["'])((?:[A-Za-z0-9_-]+:)?)([A-Za-z0-9_$.-]+)\1|`((?:[A-Za-z0-9_-]+:)?)([A-Za-z0-9_$.-]+?)(`|\$\{)/g;

// The keyPrefix value itself: keyPrefix: "settings" or getFixedT(lng, ns, "settings").
const prefixPosition = /(?:\bkeyPrefix\s*:|\bgetFixedT\([^(),]*,[^(),]*,)\s*$/;

// A key without a dot is only renamed where it is clearly a key: t("title"), i18nKey="title",
// a keyPrefix, and vue-i18n's keypath="title", v-t="'title'" and v-t="{ path: 'title' }".
const keyPosition =
  /(?:\bi18nKey\s*=\s*\{?|\bkeyPrefix\s*:|\bgetFixedT\([^(),]*,[^(),]*,|<i18n(?:-t)?\b[^>]*\s(?:keypath|path)\s*=|\bv-t(?:\.\w+)*\s*=\s*"(?:\{[^"]*\bpath\s*:)?)\s*$/;

export interface LocaleRename {
  file: LocaleFile;
  /** The file's data after the rename. */
  data: LocaleObject;
  /** Each key moved, as [old, new]. */
  keys: Array<[string, string]>;
  /** Keys whose text had a `$t()` reference renamed. */
  nested: string[];
  /** New keys that would replace a value or sit below one. */
  collisions: string[];
  /** Keys that look like a context form of the old key (`friend_male`) and were left alone. */
  leftAlone: string[];
}

/** Which references a rename may change when the same key exists in several namespaces. */
export interface RenameScope {
  /** The namespace renamed in; undefined when the locale files have no namespaces. */
  namespace?: string;
  /** Whether a reference without a namespace (`t("title")`) can only mean the renamed key. */
  bareKeys: boolean;
}

const everywhere: RenameScope = { bareKeys: true };

export interface SourceRename {
  content: string;
  edits: Array<{ line: number; before: string; after: string }>;
  /** References that may use the key but cannot be renamed safely. */
  warnings: Array<{ line: number; message: string }>;
}

/** The name `key` gets when `from` becomes `to`: `from` itself, keys under it and its plural forms. */
export function renamedKey(key: string, from: string, to: string): string | undefined {
  if (key === from || key.startsWith(`${from}.`)) {
    return `${to}${key.slice(from.length)}`;
  }

  const rest = key.slice(from.length);

  return key.startsWith(from) && pluralSuffix.test(rest) ? `${to}${rest}` : undefined;
}

/**
 * Moves `from` to `to` in a copy of the file's data. A key renamed within its parent keeps its
 * place and layout (a dotted `"cart.title"` stays one key); one moved elsewhere goes at the end
 * of its new parent, and a sorted file stays sorted.
 */
export function planLocaleRename(
  file: LocaleFile,
  from: string,
  to: string,
  scope: RenameScope = everywhere
): LocaleRename {
  let data = structuredClone(file.data);
  const plan: LocaleRename = { file, data, keys: [], nested: [], collisions: [], leftAlone: [] };
  // The highest renamed part of each key's chain moves as one piece: `cart` for `cart.title`.
  const nodes = new Map<string, string[]>();
  const leaves: Array<[string, string]> = [];
  const inScope = scope.namespace === undefined || parseLocalePath(file.path)?.namespace === scope.namespace;

  for (const [key] of inScope ? leafEntries(file.data) : []) {
    if (renamedKey(key, from, to) === undefined) {
      if (key.startsWith(`${from}_`)) {
        plan.leftAlone.push(key);
      }

      continue;
    }

    const chain = keyChainOf(file.data, key) as string[];
    const size = chain.findIndex((_, index) => renamedKey(chain.slice(0, index + 1).join("."), from, to)) + 1;
    const node = chain.slice(0, size).join(".");
    nodes.set(node, chain.slice(0, size));
    leaves.push([key, node]);
  }

  const without = structuredClone(file.data);

  for (const chain of nodes.values()) {
    deleteChain(without, chain);
  }

  const taken = new Set(
    [...nodes.keys()].filter((node) => isTaken(without, renamedKey(node, from, to) as string))
  );

  for (const [node, chain] of nodes) {
    const next = renamedKey(node, from, to) as string;

    if (taken.has(node)) {
      plan.collisions.push(next);
      continue;
    }

    const parentPath = chain.slice(0, -1).join(".");
    const parent = chain.slice(0, -1).reduce((object, key) => object[key] as LocaleObject, data);
    const name = parentPath === "" ? next : next.slice(parentPath.length + 1);
    const inPlace =
      (parentPath === "" || next.startsWith(`${parentPath}.`)) &&
      (!name.includes(".") || (chain.at(-1) as string).includes("."));

    if (inPlace) {
      renameProperty(parent, chain.at(-1) as string, name);
    } else {
      const value = parent[chain.at(-1) as string];
      deleteChain(data, chain);
      setValueByPath(data, next, value);
    }
  }

  plan.keys = leaves
    .filter(([, node]) => !taken.has(node))
    .map(([key]): [string, string] => [key, renamedKey(key, from, to) as string]);

  for (const [key, text] of leafEntries(data)) {
    const renamed =
      typeof text === "string" ? renameNesting(text, from, to, scope, scope.bareKeys || inScope) : text;

    if (renamed !== text) {
      setValueByKeyChain(data, keyChainOf(data, key) as string[], renamed);
      plan.nested.push(key);
    }
  }

  if (plan.keys.length > 0 && isSorted(file.data)) {
    data = sortObjectKeys(data);
  }

  plan.data = data;

  return plan;
}

/**
 * Renames the key in the string literals of a source file. In a file that sets a keyPrefix,
 * t() calls are left alone, since they may read the key under the prefix instead.
 */
export function renameInSource(
  content: string,
  from: string,
  to: string,
  scope: RenameScope = everywhere
): SourceRename {
  const result: SourceRename = { content, edits: [], warnings: [] };
  const callLiterals = new Set(callKeys(content).map(({ index }) => index));
  const prefixes = keyPrefixes(content).map(({ value }) => `"${value}"`);
  const replacements: Array<{ index: number; length: number; text: string }> = [];
  const lineAt = (index: number): number => content.slice(0, index).split("\n").length;

  for (const match of content.matchAll(literalPattern)) {
    const template = match[1] === undefined;
    const namespace = template ? match[4] : match[2];
    const key = template ? match[5] : match[3];
    const next = renamedKey(key, from, to);

    if (next === undefined) {
      // `cart.${id}` or "cart." + id may build the key at runtime.
      if (key.endsWith(".") && from.startsWith(key) && (template ? match[6] === "${" : true)) {
        result.warnings.push({ line: lineAt(match.index), message: `builds keys under "${key}" at runtime` });
      }

      continue;
    }

    if (
      !key.includes(".") &&
      !callLiterals.has(match.index) &&
      !keyPosition.test(content.slice(0, match.index))
    ) {
      continue;
    }

    const line = lineAt(match.index);

    if (namespace !== "" && scope.namespace !== undefined && namespace !== `${scope.namespace}:`) {
      continue;
    }

    if (namespace === "" && !scope.bareKeys) {
      result.warnings.push({
        line,
        message: `"${key}" has no namespace and may mean ${scope.namespace}:${key}`
      });
      continue;
    }

    if (
      prefixes.length > 0 &&
      callLiterals.has(match.index) &&
      !prefixPosition.test(content.slice(0, match.index))
    ) {
      result.warnings.push({
        line,
        message: `t("${key}") may read a key under keyPrefix ${prefixes.join(", ")}`
      });
      continue;
    }

    const quote = template ? "`" : match[1];
    const before = match[0];
    const after = `${quote}${namespace}${next}${template ? match[6] : quote}`;
    replacements.push({ index: match.index, length: before.length, text: after });
    result.edits.push({ line, before, after });
  }

  for (const { value, index } of keyPrefixes(content)) {
    if (from.startsWith(`${value}.`)) {
      result.warnings.push({
        line: lineAt(index),
        message: `sets keyPrefix "${value}"; its t() calls are not renamed`
      });
    }
  }

  for (const { value, index } of selectorKeys(content)) {
    if (renamedKey(value, from, to) !== undefined) {
      result.warnings.push({ line: lineAt(index), message: `reads "${value}" through a selector` });
    }
  }

  for (const { index, length, text } of replacements.reverse()) {
    result.content = `${result.content.slice(0, index)}${text}${result.content.slice(index + length)}`;
  }

  return result;
}

/** Renames `$t()` and linked-message references; `bare` says whether ones without a namespace count. */
function renameNesting(text: string, from: string, to: string, scope: RenameScope, bare: boolean): string {
  return text
    .replace(nestingPattern, (match, quote: string, namespace: string, key: string) => {
      const next = renamedKey(key, from, to);
      const applies =
        namespace === "" ? bare : scope.namespace === undefined || namespace === `${scope.namespace}:`;

      return next === undefined || !applies
        ? match
        : `${match.slice(0, match.length - key.length - quote.length)}${next}${quote}`;
    })
    .replace(linkedPattern, (match, link: string, wrapped?: string, key?: string) => {
      const next = renamedKey(wrapped ?? (key as string), from, to);

      if (next === undefined || !bare) {
        return match;
      }

      return wrapped === undefined ? `${link}${next}` : `${link}(${next})`;
    });
}

/** Removes the value under exactly these object keys, and any object left empty above it. */
function deleteChain(data: LocaleObject, chain: string[]): void {
  const objects = [data];

  for (const key of chain.slice(0, -1)) {
    objects.push((objects.at(-1) as LocaleObject)[key] as LocaleObject);
  }

  delete (objects.at(-1) as LocaleObject)[chain.at(-1) as string];

  for (let index = chain.length - 2; index >= 0 && Object.keys(objects[index + 1]).length === 0; index -= 1) {
    delete objects[index][chain[index]];
  }
}

// The new key already holds a value, or a key above it holds text rather than nested keys.
function isTaken(data: LocaleObject, key: string): boolean {
  if (getValueByPath(data, key) !== undefined) {
    return true;
  }

  for (let index = key.indexOf("."); index !== -1; index = key.indexOf(".", index + 1)) {
    const above = getValueByPath(data, key.slice(0, index));

    if (above !== undefined && (typeof above !== "object" || above === null || Array.isArray(above))) {
      return true;
    }
  }

  return false;
}
