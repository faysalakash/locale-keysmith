import { filterIgnoredKeys, flattenKeys, getValueByPath, isSorted, leafEntries } from "@/keys";
import { localeFilePath, parseLocalePath } from "@/locale-path";
import { findPlaceholders, normalizePlaceholder, translatableText } from "@/placeholders";
import type { LocaleFile, LocaleLintConfig, LocaleObject, LocaleValue } from "@/types";
import { isKeyUsed, usageInNamespace } from "@/usage";
import type { KeyUsage } from "@/usage";

// i18next plural keys: `item_one`, `item_other`, and ordinals like `place_ordinal_two`.
const pluralKey = /^(.+?)_(ordinal_)?(zero|one|two|few|many|other)$/;
const pluralCategories = ["zero", "one", "two", "few", "many", "other"];

type Leaves = Array<[string, LocaleValue]>;

// Plural categories per locale and cardinal/ordinal type; Intl.PluralRules is slow to build.
const categoryCache = new Map<string, Set<string>>();

export interface TypeMismatch {
  key: string;
  /** Value kind in the source file: string, number, boolean, null, array or object. */
  source: string;
  target: string;
}

export type HealthIssueType =
  | "unsorted"
  | "duplicate"
  | "missing-file"
  | "missing"
  | "extra"
  | "empty"
  | "type-mismatch"
  | "placeholder"
  | "untranslated"
  | "unused";

export interface HealthIssue {
  type: HealthIssueType;
  file: LocaleFile;
  key?: string;
  /** For type mismatches: what the key holds in the source and in this file. */
  kinds?: { source: string; target: string };
  /** For placeholder issues: placeholders of the source text this file lacks, and extra ones. */
  placeholders?: { missing: string[]; unexpected: string[] };
}

export interface PlaceholderMismatch {
  key: string;
  missing: string[];
  unexpected: string[];
}

/** Every issue `health` reports for groups of a source file and its translations. */
export function healthIssues(
  groups: Array<{ source: LocaleFile; targets: LocaleFile[] }>,
  config: Pick<LocaleLintConfig, "sourceLocale" | "ignoreKeys" | "locales"> &
    Partial<Pick<LocaleLintConfig, "checkUntranslated" | "allowUntranslated">>,
  usage: KeyUsage,
  orphans: Array<{ targets: LocaleFile[] }> = []
): HealthIssue[] {
  const { ignoreKeys } = config;
  const issues: HealthIssue[] = [];
  const keep = (keys: string[]): string[] => filterIgnoredKeys(keys, ignoreKeys);
  // Every check reads the same leaves, so each file is walked once.
  const walked = new Map<LocaleObject, Leaves>();
  const leavesOf = (data: LocaleObject): Leaves => {
    const leaves = walked.get(data) ?? leafEntries(data);
    walked.set(data, leaves);

    return leaves;
  };
  const keysOf = (data: LocaleObject): string[] => [...new Set(leavesOf(data).map(([key]) => key))];

  for (const file of missingLocaleFiles(groups, orphans, config)) {
    issues.push({ type: "missing-file", file });
  }

  for (const file of groups.flatMap((group) => [group.source, ...group.targets])) {
    if (!isSorted(file.data)) {
      issues.push({ type: "unsorted", file });
    }

    for (const key of keep(duplicateKeys(file, leavesOf(file.data)))) {
      issues.push({ type: "duplicate", file, key });
    }
  }

  for (const { source, targets } of groups) {
    const sourceKeys = keep(keysOf(source.data));

    for (const key of keep(emptyValueKeys(source, leavesOf(source.data)))) {
      issues.push({ type: "empty", file: source, key });
    }

    for (const file of targets) {
      const mismatches = typeMismatches(source.data, file.data, leavesOf(source.data)).filter(
        (mismatch) => keep([mismatch.key]).length > 0
      );
      // A key with the wrong shape would also show up as missing/extra keys below it; report it once.
      const underMismatch = (key: string): boolean =>
        mismatches.some((mismatch) => key === mismatch.key || key.startsWith(`${mismatch.key}.`));
      const expected = expectedKeys(sourceKeys, file.locale);
      const present = keysOf(file.data);

      for (const mismatch of mismatches) {
        issues.push({ type: "type-mismatch", file, key: mismatch.key, kinds: mismatch });
      }

      for (const key of missingFrom(expected, present, ignoreKeys).filter((key) => !underMismatch(key))) {
        issues.push({ type: "missing", file, key });
      }

      for (const key of keep(extraIn(present, expected, sourceKeys)).filter((key) => !underMismatch(key))) {
        issues.push({ type: "extra", file, key });
      }

      for (const key of keep(emptyValueKeys(file, leavesOf(file.data)))) {
        issues.push({ type: "empty", file, key });
      }

      for (const { key, ...placeholders } of placeholderMismatches(
        source.data,
        file.data,
        leavesOf(file.data)
      )) {
        if (keep([key]).length > 0) {
          issues.push({ type: "placeholder", file, key, placeholders });
        }
      }

      if (config.checkUntranslated) {
        const untranslated = keep(untranslatedKeys(source.data, file.data, leavesOf(file.data)));

        for (const key of filterIgnoredKeys(untranslated, config.allowUntranslated ?? [])) {
          issues.push({ type: "untranslated", file, key });
        }
      }
    }

    for (const key of unusedKeys(source, ignoreKeys, usage)) {
      issues.push({ type: "unused", file: source, key });
    }
  }

  return issues;
}

/**
 * The files a group lacks for the required `locales`, as empty locale files at the path each
 * would have (`locales/de/checkout.json` next to `locales/en/checkout.json`).
 */
export function absentLocaleFiles(
  { source, targets }: { source?: LocaleFile; targets: LocaleFile[] },
  locales: string[]
): LocaleFile[] {
  const files = source ? [source, ...targets] : targets;
  const present = new Set(files.map((file) => file.locale));

  return [...new Set(locales)]
    .filter((locale) => !present.has(locale))
    .map((locale) => ({
      path: localeFilePath(files[0].path, locale),
      locale,
      format: files[0].format,
      data: {}
    }));
}

/**
 * Every file the required `locales` call for that does not exist. A set of translations
 * without its source file (`orphans`) is missing that file too; without `locales` nothing is
 * required.
 */
export function missingLocaleFiles(
  groups: Array<{ source: LocaleFile; targets: LocaleFile[] }>,
  orphans: Array<{ targets: LocaleFile[] }>,
  { sourceLocale, locales }: Pick<LocaleLintConfig, "sourceLocale" | "locales">
): LocaleFile[] {
  if (locales.length === 0) {
    return [];
  }

  return [
    ...groups.flatMap((group) => absentLocaleFiles(group, locales)),
    ...orphans.flatMap((group) => absentLocaleFiles(group, [sourceLocale, ...locales]))
  ];
}

/** Source keys no code or translation reads, judged within the file's own namespace. */
export function unusedKeys(source: LocaleFile, ignoreKeys: string[], usage: KeyUsage): string[] {
  const scoped = usageInNamespace(usage, parseLocalePath(source.path)?.namespace);

  return filterIgnoredKeys(flattenKeys(source.data), ignoreKeys).filter((key) => !isKeyUsed(key, scoped));
}

/**
 * The keys a target locale should contain: the source keys, with plural forms adjusted to
 * the target language. English `item_one`/`item_other` becomes `item_one`/`item_few`/
 * `item_many`/`item_other` for Polish and just `item_other` for Japanese.
 */
export function expectedKeys(sourceKeys: string[], targetLocale: string): string[] {
  const available = new Set(sourceKeys);
  const expanded = new Set<string>();
  const expected: string[] = [];

  for (const key of sourceKeys) {
    const plural = parsePluralKey(key, available);

    if (!plural) {
      expected.push(key);
      continue;
    }

    if (expanded.has(plural.stem)) {
      continue;
    }

    expanded.add(plural.stem);

    // `_zero` is optional in i18next, so it is only expected when the source has one.
    const categories = categoriesFor(targetLocale, plural.ordinal);
    const wanted = pluralCategories.filter(
      (category) => categories.has(category) || (category === "zero" && available.has(`${plural.stem}zero`))
    );
    expected.push(...wanted.map((category) => `${plural.stem}${category}`));
  }

  return expected;
}

/**
 * `keys` plus every plural form of the plural families among them that are complete: every
 * form of the family in `allKeys` is in `keys`. Removing English `item_one`/`item_other`
 * also removes Polish `item_few` and `item_many`, but not while `item_one` is still kept.
 */
export function withPluralForms(keys: string[], allKeys: string[] = keys): string[] {
  const available = new Set(keys);
  const result = new Set(keys);

  for (const key of keys) {
    const plural = parsePluralKey(key, available);
    const forms = plural ? pluralCategories.map((category) => `${plural.stem}${category}`) : [];

    if (allKeys.every((other) => !forms.includes(other) || available.has(other))) {
      forms.forEach((form) => result.add(form));
    }
  }

  return [...result];
}

/**
 * What `remove-unused` deletes for one source file and its translations: the unused keys, plus
 * the other plural forms of families unused as a whole. A form that is still read is kept.
 */
export function removableKeys(source: LocaleFile, ignoreKeys: string[], usage: KeyUsage): string[] {
  const scoped = usageInNamespace(usage, parseLocalePath(source.path)?.namespace);
  const unused = unusedKeys(source, ignoreKeys, usage);
  const expanded = withPluralForms(unused, flattenKeys(source.data)).filter(
    (key) => unused.includes(key) || !isKeyUsed(key, scoped)
  );

  return filterIgnoredKeys(expanded, ignoreKeys);
}

/** Expected keys the target lacks. Ignore patterns apply to the target's own plural forms too. */
export function missingKeys(sourceKeys: string[], target: LocaleFile, ignoreKeys: string[] = []): string[] {
  return missingFrom(expectedKeys(sourceKeys, target.locale), flattenKeys(target.data), ignoreKeys);
}

/** Keys in the target that the source does not have (allowing for the target's plural forms). */
export function extraKeys(sourceKeys: string[], target: LocaleFile): string[] {
  return extraIn(flattenKeys(target.data), expectedKeys(sourceKeys, target.locale), sourceKeys);
}

function missingFrom(expected: string[], present: string[], ignoreKeys: string[]): string[] {
  const has = new Set(present);

  return filterIgnoredKeys(expected, ignoreKeys).filter((key) => !has.has(key));
}

function extraIn(present: string[], expectedKeys: string[], sourceKeys: string[]): string[] {
  const expected = new Set(expectedKeys);
  const available = new Set(sourceKeys);

  return present.filter((key) => {
    if (expected.has(key)) {
      return false;
    }

    // An optional `_zero` form is fine wherever the base key is a plural.
    const plural = pluralKey.exec(key);

    return !(plural?.[3] === "zero" && available.has(`${plural[1]}_${plural[2] ?? ""}other`));
  });
}

/**
 * Keys written more than once in a file. `{ "a.b": "x", "a": { "b": "y" } }` defines `a.b`
 * twice, and i18next only ever reads one of the two values. A key repeated in one JSON object
 * never reaches `data` (the parser keeps the last), so it comes from `duplicateMembers`.
 */
export function duplicateKeys(file: LocaleFile, leaves: Leaves = leafEntries(file.data)): string[] {
  const seen = new Set<string>();
  const duplicates = new Set<string>(file.duplicateMembers);

  for (const [key] of leaves) {
    (seen.has(key) ? duplicates : seen).add(key);
  }

  return [...duplicates];
}

/**
 * Keys whose translation is the source text unchanged, such as a key filled with
 * `missing --fill source`. Text without words to translate, like `{{count}}`, is left out.
 */
export function untranslatedKeys(
  source: LocaleObject,
  target: LocaleObject,
  targetLeaves: Leaves = leafEntries(target)
): string[] {
  return targetLeaves
    .filter(([key, text]) => {
      const fallback = pluralFallbackKey(key);
      const sourceText = getValueByPath(source, key) ?? (fallback && getValueByPath(source, fallback));

      return typeof text === "string" && text === sourceText && /\p{L}/u.test(translatableText(text));
    })
    .map(([key]) => key);
}

/** Keys whose value is an empty or whitespace-only string, or null. */
export function emptyValueKeys(file: LocaleFile, leaves: Leaves = leafEntries(file.data)): string[] {
  return leaves
    .filter(([, value]) => value === null || (typeof value === "string" && value.trim() === ""))
    .map(([key]) => key);
}

/**
 * Keys that hold a different kind of value in the target than in the source. Keys are compared
 * as i18next reads them, so `{ "a.b": "x" }` and `{ "a": { "b": 1 } }` are the same key.
 */
export function typeMismatches(
  source: LocaleObject,
  target: LocaleObject,
  sourceLeaves: Leaves = leafEntries(source)
): TypeMismatch[] {
  const found = new Map<string, TypeMismatch>();

  for (const [key, sourceValue] of sourceLeaves) {
    const targetValue = getValueByPath(target, key);

    if (targetValue !== undefined) {
      if (kindOf(sourceValue) !== kindOf(targetValue)) {
        found.set(key, { key, source: kindOf(sourceValue), target: kindOf(targetValue) });
      }

      continue;
    }

    // Nested keys in the source where the target holds a single value.
    const segments = key.split(".");

    for (let size = 1; size < segments.length; size += 1) {
      const path = segments.slice(0, size).join(".");
      const above = getValueByPath(target, path);

      if (
        above !== undefined &&
        kindOf(above) !== "object" &&
        kindOf(getValueByPath(source, path)) === "object"
      ) {
        found.set(path, { key: path, source: "object", target: kindOf(above) });
        break;
      }
    }
  }

  return [...found.values()];
}

/**
 * Translations whose placeholders differ from the source text's: `{{name}}` dropped or
 * misspelled, a `<0>` tag lost, a `$t()` added. A plural form is compared with the same form
 * in the source, or with `_other` when the source language lacks it; `{{count}}` may come and
 * go between plural forms ("One item" / "{{count}} items").
 */
export function placeholderMismatches(
  source: LocaleObject,
  target: LocaleObject,
  targetLeaves: Leaves = leafEntries(target)
): PlaceholderMismatch[] {
  const mismatches: PlaceholderMismatch[] = [];

  for (const [key, text] of targetLeaves) {
    const fallback = pluralFallbackKey(key);
    const sourceText = getValueByPath(source, key) ?? (fallback && getValueByPath(source, fallback));

    if (typeof text !== "string" || text.trim() === "" || typeof sourceText !== "string") {
      continue;
    }

    const plural = fallback !== undefined || pluralKey.test(key);
    // A vue-i18n plural ("no apples | one apple | {count} apples") has as many forms as its
    // language needs, each repeating or dropping placeholders; with a different number of forms
    // only which placeholders appear can be compared.
    const forms = (value: string): number => translatableText(value).split("|").length;
    const choices = forms(sourceText) !== forms(text);
    const unique = (values: string[]): string[] => (choices ? [...new Set(values)] : values);
    const expected = unique(comparablePlaceholders(sourceText, plural));
    const actual = unique(comparablePlaceholders(text, plural));
    const missing = multisetDifference(expected, actual);
    const unexpected = multisetDifference(actual, expected);

    if (missing.length > 0 || unexpected.length > 0) {
      mismatches.push({ key, missing, unexpected });
    }
  }

  return mismatches;
}

function comparablePlaceholders(text: string, plural: boolean): string[] {
  return findPlaceholders(text)
    .map(normalizePlaceholder)
    .filter((placeholder) => !(plural && placeholder === "{{count}}"));
}

function multisetDifference(from: string[], remove: string[]): string[] {
  const left = [...remove];

  return from.filter((item) => {
    const index = left.indexOf(item);

    if (index === -1) {
      return true;
    }

    left.splice(index, 1);

    return false;
  });
}

/**
 * For a plural form the source language does not have (Polish `_few` from English), the
 * source text to translate from: the `_other` form, which i18next treats as the general one.
 */
export function pluralFallbackKey(key: string): string | undefined {
  const plural = pluralKey.exec(key);

  return plural && plural[3] !== "other" ? `${plural[1]}_${plural[2] ?? ""}other` : undefined;
}

function parsePluralKey(key: string, available: Set<string>): { stem: string; ordinal: boolean } | undefined {
  const match = pluralKey.exec(key);

  if (!match) {
    return undefined;
  }

  const stem = `${match[1]}_${match[2] ?? ""}`;

  // Only treat it as a plural when the group has the mandatory `_other` form; a key like
  // `step_one` on its own is just a name.
  return available.has(`${stem}other`) ? { stem, ordinal: Boolean(match[2]) } : undefined;
}

function categoriesFor(locale: string, ordinal: boolean): Set<string> {
  const tag = locale.replaceAll("_", "-");
  const type = ordinal ? "ordinal" : "cardinal";
  const cacheKey = `${tag} ${type}`;
  let categories = categoryCache.get(cacheKey);

  if (!categories) {
    categories = new Set(pluralCategories);

    try {
      if (Intl.PluralRules.supportedLocalesOf(tag).length > 0) {
        categories = new Set(new Intl.PluralRules(tag, { type }).resolvedOptions().pluralCategories);
      }
    } catch {
      // Not a valid tag: keep every form.
    }

    categoryCache.set(cacheKey, categories);
  }

  return categories;
}

function kindOf(value: LocaleValue | undefined): string {
  if (value === null) {
    return "null";
  }

  if (Array.isArray(value)) {
    return "array";
  }

  return typeof value;
}
