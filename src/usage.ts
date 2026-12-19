import { readFileSync } from "node:fs";
import { loadConfig } from "@/config";
import { globFiles } from "@/glob";
import type { LocaleValue } from "@/types";

export interface KeyUsage {
  /**
   * Keys referenced literally, e.g. `t("app.title")` or a `"app.title"` constant. A key with
   * a namespace keeps it (`common:app.title`); see `usageInNamespace`.
   */
  keys: Set<string>;
  /** Static prefixes of dynamically built keys, e.g. `theme.` from t(`theme.${mode}`). */
  prefixes: Set<string>;
  /** How many source files were scanned. None usually means the `src` globs are wrong. */
  files?: number;
  /** Where each key and prefix was found; only collected when asked for (`why`). */
  references?: Map<string, Reference[]>;
}

export interface Reference {
  /** A source file, or a locale file for a `$t()` reference inside a translation. */
  file: string;
  /** Line in a source file. */
  line?: number;
  /** For a reference inside a translation: the key whose text holds it. */
  from?: string;
}

export interface UsageReason {
  /**
   * direct: the key itself; object: a parent read whole; dynamic: a prefix of a key built at
   * runtime; plural-or-context: the base key of a plural or context form.
   */
  kind: "direct" | "object" | "dynamic" | "plural-or-context";
  /** The key or prefix that was referenced. */
  via: string;
}

// An optional i18next namespace (`common:`) followed by a dotted key path.
const namespace = "(?:[A-Za-z0-9_-]+:)?";
const segment = "[A-Za-z0-9_$-]+";

// t("key"), i18n.t('key'), $t(`key`), translate("key"), and vue-i18n's tc/te/tm: the first
// argument is read by callKeys.
const callStart = /(?<![\w$])(?:\$?(?:t|tc|te|tm)|translate)\(/g;
const MAX_ARGUMENT_LENGTH = 1000;

// Literals may not contain quotes or newlines, so a stray apostrophe (`Don't`) cannot
// open a fake string that swallows the code after it.
const i18nKeyPattern = /\bi18nKey\s*=\s*\{?\s*(["'`])((?:(?!\1)[^\n])+)\1/g; // <Trans i18nKey="key" />

// vue-i18n templates: <i18n-t keypath="key">, v-t="'key'" and v-t="{ path: 'key' }".
const vuePatterns = [
  /<i18n(?:-t)?\b[^>]*?\s(?:keypath|path)\s*=\s*(["'])([^"'\n]+)\1/g,
  /\bv-t(?:\.\w+)*\s*=\s*"\s*(['`])([^'`\n]+)\1\s*"/g,
  /\bv-t(?:\.\w+)*\s*=\s*"\{[^"]*?\bpath\s*:\s*(['`])([^'`\n]+)\1/g
];

// i18next selectors: t($ => $.menu.title), t(($) => $["menu"].title).
const selectorPattern = new RegExp(
  String.raw`(?<![\w$])(?:t|\$t|translate)\(\s*\(?\s*([A-Za-z_$][\w$]*)\s*\)?\s*=>\s*\1((?:\s*\??\.\s*[A-Za-z_$][\w$]*|\s*\[\s*(?:"[^"\n]*"|'[^'\n]*'|\d+)\s*\])+)`,
  "g"
);
const selectorSegment = /\.\s*([A-Za-z_$][\w$]*)|\[\s*(?:"([^"\n]*)"|'([^'\n]*)'|(\d+))\s*\]/g;

// i18next nesting inside a translation: "$t(brand) app", "$t(common:brand, { ... })".
const nestingPattern = /\$t\(\s*(["']?)([^"',()\s]+)\1/g;

// vue-i18n linked messages: "@:brand app", "@.lower:(menu.title)".
const linkedPattern = /@(?:\.\w+)*:(?:\(([^()\s]+)\)|([\w-]+(?:\.[\w-]+)*))/g;

const namespaced = /^([A-Za-z0-9_-]+):(.+)$/;

/** A key or prefix found in a file, with the offset where it was found. */
export interface Found {
  value: string;
  index: number;
}

// Any quoted string shaped like a dotted key path, wherever it appears.
const keyLiteralPattern = new RegExp(`(["'\`])(${namespace}${segment}(?:\\.${segment})+)\\1`, "g");

// `useTranslation("ns", { keyPrefix: "settings" })` / `withTranslation`, and
// `i18next.getFixedT(lng, ns, "settings")`: the returned t reads `title` as `settings.title`.
const keyPrefixPatterns = [
  /\bkeyPrefix\s*:\s*(["'`])([^"'`\n]+)\1/g,
  /\bgetFixedT\(\s*[^,()]*,\s*[^,()]*,\s*(["'`])([^"'`\n]+)\1/g
];

const prefixPatterns = [
  new RegExp(`\`(${namespace}(?:${segment}\\.)+)\\$\\{`, "g"), // `theme.${mode}`
  new RegExp(`(["'\`])(${namespace}(?:${segment}\\.)+)\\1\\s*\\+`, "g") // "theme." + mode
];

export async function findKeyUsage(
  cwd = process.cwd(),
  { references = false }: { references?: boolean } = {}
): Promise<KeyUsage> {
  const files = await globFiles(loadConfig(cwd).src, cwd);
  const usage: KeyUsage = {
    keys: new Set(),
    prefixes: new Set(),
    files: files.length,
    ...(references && { references: new Map() })
  };

  for (const file of files) {
    collectKeyUsage(readFileSync(file, "utf8"), usage, file);
  }

  return usage;
}

export async function findUsedKeys(cwd = process.cwd()): Promise<Set<string>> {
  return (await findKeyUsage(cwd)).keys;
}

export function collectKeyUsage(
  content: string,
  usage: KeyUsage = { keys: new Set(), prefixes: new Set() },
  file?: string
): KeyUsage {
  const prefixes = keyPrefixes(content).map((found) => found.value);
  const lineAt = lineFinder(content);
  const record = (target: Set<string>, { value, index }: Found): void => {
    const reference = file === undefined ? undefined : { file, line: lineAt(index) };

    addKey(usage, target, value, reference);

    // A keyPrefix is not tied to one particular t, so in a file that sets one, every key is
    // recorded both as written and with each prefix. Erring towards "used" keeps
    // remove-unused from deleting keys that are read through the prefixed t.
    for (const keyPrefix of prefixes) {
      addKey(usage, target, withKeyPrefix(value, keyPrefix), reference);
    }
  };

  for (const found of [
    ...callKeys(content),
    ...selectorKeys(content),
    ...literalMatches(content, [i18nKeyPattern, ...vuePatterns])
  ]) {
    record(usage.keys, found);
  }

  for (const match of content.matchAll(keyLiteralPattern)) {
    record(usage.keys, { value: match[2], index: match.index });
  }

  for (const pattern of prefixPatterns) {
    for (const match of content.matchAll(pattern)) {
      record(usage.prefixes, { value: match.at(-1) as string, index: match.index });
    }
  }

  return usage;
}

/**
 * Records the keys that translations reference through i18next nesting, e.g. `$t(brand)`.
 * `file` is the locale file `value` comes from, for `references`.
 */
export function collectCatalogUsage(
  value: LocaleValue,
  usage: KeyUsage = { keys: new Set(), prefixes: new Set() },
  file?: string,
  path = ""
): KeyUsage {
  if (typeof value === "string") {
    const reference = file === undefined ? undefined : { file, from: path };

    for (const match of value.matchAll(nestingPattern)) {
      addKey(usage, usage.keys, match[2], reference);
    }

    for (const match of value.matchAll(linkedPattern)) {
      addKey(usage, usage.keys, match[1] ?? match[2], reference);
    }
  } else if (value !== null && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      collectCatalogUsage(child, usage, file, path ? `${path}.${key}` : key);
    }
  }

  return usage;
}

/**
 * The usage that applies to the files of one namespace: keys referenced without a namespace,
 * plus those referenced as `namespace:key`. `account:title` does not keep `title` in `home`.
 * Without a namespace (`locales/en.json` layouts) every reference applies.
 */
export function usageInNamespace(usage: KeyUsage, namespace?: string): KeyUsage {
  const scoped: KeyUsage = {
    keys: new Set(),
    prefixes: new Set(),
    files: usage.files,
    ...(usage.references && { references: new Map() })
  };

  for (const [from, to] of [
    [usage.keys, scoped.keys],
    [usage.prefixes, scoped.prefixes]
  ]) {
    for (const key of from) {
      const match = namespaced.exec(key);
      const names = match && (namespace === undefined || match[1] === namespace) ? [key, match[2]] : [key];

      for (const name of names) {
        to.add(name);

        for (const reference of usage.references?.get(key) ?? []) {
          addReference(scoped, name, reference);
        }
      }
    }
  }

  return scoped;
}

export function collectUsedKeys(content: string, used = new Set<string>()): Set<string> {
  collectKeyUsage(content, { keys: used, prefixes: new Set() });

  return used;
}

/**
 * Whether a locale key is referenced, directly or the way i18next resolves it at runtime:
 * `t("cart.item", { count })` reads `cart.item_one` / `cart.item_other` (and `_zero`,
 * `_few`, ...), `{ context: "male" }` reads `cart.item_male`, t(`theme.${mode}`) may
 * read any key under `theme.`, and `t("menu", { returnObjects: true })` reads every key
 * under `menu`.
 */
export function isKeyUsed(key: string, usage: KeyUsage): boolean {
  return !usageReasons(key, usage).next().done;
}

/** Every way `key` counts as used, as `isKeyUsed` judges it. */
export function explainKeyUsage(key: string, usage: KeyUsage): UsageReason[] {
  return [...usageReasons(key, usage)];
}

function* usageReasons(key: string, usage: KeyUsage): Generator<UsageReason> {
  if (usage.keys.has(key)) {
    yield { kind: "direct", via: key };
  }

  for (const prefix of usage.prefixes) {
    if (key.startsWith(prefix)) {
      yield { kind: "dynamic", via: prefix };
    }
  }

  for (let index = key.indexOf("."); index !== -1; index = key.indexOf(".", index + 1)) {
    if (usage.keys.has(key.slice(0, index))) {
      yield { kind: "object", via: key.slice(0, index) };
    }
  }

  const lastSegment = key.lastIndexOf(".") + 1;

  for (let index = key.indexOf("_", lastSegment); index !== -1; index = key.indexOf("_", index + 1)) {
    if (usage.keys.has(key.slice(0, index))) {
      yield { kind: "plural-or-context", via: key.slice(0, index) };
    }
  }
}

/**
 * Every string literal in the first argument of each t() call, so the keys of
 * `t(done ? "save" : "cancel")` and `t(["specific", "fallback"])` are all found.
 */
export function callKeys(content: string): Found[] {
  const keys: Found[] = [];

  for (const match of content.matchAll(callStart)) {
    const start = match.index + match[0].length;
    const end = Math.min(content.length, start + MAX_ARGUMENT_LENGTH);
    let depth = 0;

    for (let index = start; index < end; index += 1) {
      const char = content[index];

      if (char === '"' || char === "'" || char === "`") {
        let end = index + 1;

        while (end < content.length && content[end] !== char && content[end] !== "\n") {
          end += content[end] === "\\" ? 2 : 1;
        }

        // An unterminated or multi-line "string" is a stray apostrophe, not a key.
        if (content[end] !== char) {
          break;
        }

        // The other quote characters may appear inside: t("don't"), t('say "hi"').
        const raw = content.slice(index + 1, end);

        if (raw !== "" && !(char === "`" && raw.includes("${"))) {
          keys.push({ value: raw.replace(/\\(.)/g, "$1"), index });
        }

        index = end;
      } else if ("([{".includes(char)) {
        depth += 1;
      } else if (")]}".includes(char)) {
        if (depth === 0) {
          break;
        }

        depth -= 1;
      } else if (char === "," && depth === 0) {
        break;
      }
    }
  }

  return keys;
}

/** The `keyPrefix` values set in a file, which apply to the keys of its t() calls. */
export function keyPrefixes(content: string): Found[] {
  return literalMatches(content, keyPrefixPatterns);
}

export function selectorKeys(content: string): Found[] {
  return [...content.matchAll(selectorPattern)].map((match) => ({
    value: [...match[2].matchAll(selectorSegment)]
      .map((segment) => segment.slice(1).find((part) => part !== undefined))
      .join("."),
    index: match.index
  }));
}

/** The string literals captured by `patterns`, skipping template literals with `${}` in them. */
function literalMatches(content: string, patterns: RegExp[]): Found[] {
  return patterns.flatMap((pattern) =>
    [...content.matchAll(pattern)]
      .map((match) => ({ value: match[2], index: match.index }))
      .filter(({ value }) => !value.includes("${"))
  );
}

/** Maps an offset in `content` to its line number; the line index is built on first use. */
function lineFinder(content: string): (index: number) => number {
  let starts: number[] | undefined;

  return (index) => {
    starts ??= [0, ...[...content.matchAll(/\n/g)].map((match) => match.index + 1)];
    let low = 0;
    let high = starts.length - 1;

    while (low < high) {
      const middle = Math.ceil((low + high) / 2);

      if (starts[middle] <= index) {
        low = middle;
      } else {
        high = middle - 1;
      }
    }

    return low + 1;
  };
}

// `common:title` with keyPrefix `settings` reads `settings.title` in the `common` namespace.
function withKeyPrefix(key: string, keyPrefix: string): string {
  const separator = key.indexOf(":");

  return `${key.slice(0, separator + 1)}${keyPrefix}.${key.slice(separator + 1)}`;
}

// `steps.0` reads an item of the `steps` array, which is a single key in the catalog.
function addKey(usage: KeyUsage, target: Set<string>, key: string, reference: Reference | undefined): void {
  const arrayRead = /^(.+?)\.\d+(?:\.|$)/.exec(key);

  for (const name of arrayRead ? [key, arrayRead[1]] : [key]) {
    target.add(name);

    if (reference) {
      addReference(usage, name, reference);
    }
  }
}

function addReference(usage: KeyUsage, key: string, reference: Reference): void {
  if (!usage.references) {
    return;
  }

  const list = usage.references.get(key) ?? [];
  const same = (other: Reference): boolean =>
    other.file === reference.file && other.line === reference.line && other.from === reference.from;

  if (!list.some(same)) {
    list.push(reference);
    usage.references.set(key, list);
  }
}
