import { pluralFallbackKey } from "@/checks";
import { getValueByPath, keyChainOf, setValueByKeyChain } from "@/keys";
import type { LocaleFile, LocaleObject, LocaleValue } from "@/types";

const ENDPOINT = "https://translation.googleapis.com/language/translate/v2";

// The v2 API accepts up to 128 strings per request; also keep each request well below its
// payload size limit.
const MAX_BATCH_SIZE = 100;
const MAX_BATCH_CHARACTERS = 20_000;

export interface TranslationResult {
  /** Number of keys written to the target. */
  translated: number;
  /** Keys left untranslated because the translation lost or mangled a placeholder. */
  skipped: string[];
  /** Keys left untranslated because the target holds something else where they belong. */
  conflicts: KeyConflict[];
}

export interface KeyConflict {
  key: string;
  reason: string;
}

export interface TranslationPlan {
  /** What will be sent: each key, the object keys it is stored under, and its source text. */
  entries: PlannedEntry[];
  conflicts: KeyConflict[];
}

interface PlannedEntry {
  key: string;
  chain: string[];
  text: string;
}

/**
 * Works out where each key goes in the target before anything is sent. A key is stored under
 * the same object keys as in the source (`"cart.title"` stays one dotted key), and a key the
 * target cannot hold without replacing something (text where the source has nested keys, or
 * the reverse) is reported as a conflict instead. Keys with no source text are left out.
 */
export function planTranslation(source: LocaleObject, target: LocaleObject, keys: string[]): TranslationPlan {
  const plan: TranslationPlan = { entries: [], conflicts: [] };

  for (const key of keys) {
    const entry = sourceEntry(source, key);

    if (!entry) {
      continue;
    }

    const reason = conflictIn(target, entry);

    if (reason) {
      plan.conflicts.push({ key, reason });
    } else {
      plan.entries.push(entry);
    }
  }

  return plan;
}

/**
 * Translates `keys` from the source file into `target.data`, batch by batch. Results are
 * applied as each batch completes, so if a later request fails, the keys translated so far
 * are already in `target.data` and can still be saved.
 */
export async function translateMissingKeys(options: {
  source: LocaleFile;
  target: LocaleFile;
  targetLanguage: string;
  keys: string[];
}): Promise<TranslationResult> {
  const apiKey = process.env.GOOGLE_TRANSLATE_API_KEY;

  if (!apiKey) {
    throw new Error("GOOGLE_TRANSLATE_API_KEY is required for the translate command.");
  }

  const { entries, conflicts } = planTranslation(options.source.data, options.target.data, options.keys);
  const result: TranslationResult = { translated: 0, skipped: [], conflicts };

  for (const batch of toBatches(entries)) {
    const masked = batch.map((entry) => maskPlaceholders(entry.text));
    const translations = await requestTranslations(
      masked.map((item) => item.html),
      toGoogleLanguage(options.source.locale).split("-")[0],
      toGoogleLanguage(options.targetLanguage),
      apiKey
    );

    batch.forEach((entry, index) => {
      const text = unmaskPlaceholders(translations[index], masked[index].placeholders);

      if (text === undefined) {
        result.skipped.push(entry.key);

        return;
      }

      setValueByKeyChain(options.target.data, entry.chain, text);
      result.translated += 1;
    });
  }

  return result;
}

function sourceEntry(source: LocaleObject, key: string): PlannedEntry | undefined {
  let chain = keyChainOf(source, key);
  let text = chain && getValueByPath(source, key);

  if (!chain) {
    // A plural form the source language lacks (Polish `item_few`) goes next to `item_other`.
    const fallback = pluralFallbackKey(key);
    const fallbackChain = fallback === undefined ? undefined : keyChainOf(source, fallback);

    if (!fallback || !fallbackChain) {
      return undefined;
    }

    const stem = fallback.length - "other".length;
    chain = [
      ...fallbackChain.slice(0, -1),
      `${(fallbackChain.at(-1) as string).slice(0, -"other".length)}${key.slice(stem)}`
    ];
    text = getValueByPath(source, fallback);
  }

  return typeof text === "string" && text.trim() !== "" ? { key, chain, text } : undefined;
}

function conflictIn(target: LocaleObject, { key, chain }: PlannedEntry): string | undefined {
  const existing = getValueByPath(target, key);

  if (existing !== undefined) {
    return `the target already has ${describe(existing)} at ${key}`;
  }

  let current = target;

  for (const [index, segment] of chain.entries()) {
    if (!Object.hasOwn(current, segment)) {
      return undefined;
    }

    const value = current[segment];
    const path = chain.slice(0, index + 1).join(".");

    if (index === chain.length - 1 || !isObject(value)) {
      return `the target has ${describe(value)} at ${path}`;
    }

    current = value;
  }

  return undefined;
}

function describe(value: LocaleValue): string {
  if (Array.isArray(value)) {
    return "a list";
  }

  if (isObject(value)) {
    return "nested keys";
  }

  return typeof value === "string" ? "text" : `a ${value === null ? "null" : typeof value} value`;
}

function isObject(value: LocaleValue): value is LocaleObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toBatches(entries: PlannedEntry[]): PlannedEntry[][] {
  const batches: PlannedEntry[][] = [];
  let current: PlannedEntry[] = [];
  let characters = 0;

  for (const entry of entries) {
    if (
      current.length === MAX_BATCH_SIZE ||
      (current.length > 0 && characters + entry.text.length > MAX_BATCH_CHARACTERS)
    ) {
      batches.push(current);
      current = [];
      characters = 0;
    }

    current.push(entry);
    characters += entry.text.length;
  }

  if (current.length > 0) {
    batches.push(current);
  }

  return batches;
}

// Google expects BCP 47 tags with hyphens (pt-BR), while locale files often use pt_BR.
function toGoogleLanguage(locale: string): string {
  return locale.replaceAll("_", "-");
}

async function requestTranslations(
  texts: string[],
  source: string,
  target: string,
  apiKey: string
): Promise<Array<string | undefined>> {
  const response = await fetch(ENDPOINT, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      // A header, not the `key` query parameter, so the key does not end up in proxy or server logs.
      "X-goog-api-key": apiKey
    },
    body: JSON.stringify({ q: texts, source, target, format: "html" })
  });

  if (!response.ok) {
    const detail = await response
      .json()
      .then((body: { error?: { message?: string } }) => body.error?.message)
      .catch(() => undefined);

    throw new Error(
      `Google Translate request failed with status ${response.status}${detail ? `: ${detail}` : "."}`
    );
  }

  const payload = (await response.json()) as {
    data?: { translations?: Array<{ translatedText?: string }> };
  };
  const translations = payload.data?.translations ?? [];

  if (translations.length !== texts.length) {
    throw new Error(
      `Google Translate returned ${translations.length} translations for ${texts.length} strings.`
    );
  }

  return translations.map((translation) => translation.translatedText);
}

// Interpolation that must reach the translation unchanged: i18next {{name}}, ICU {count} and
// {count, plural, ...} (any balanced braces), <0>/</0>/<br/>/<b> tags from <Trans>, i18next
// nesting $t(key), and printf-style %s / %1$s.
const placeholderAt = [/^<\/?[A-Za-z0-9][^<>]*>/, /^\$t\([^)]*\)/, /^%(?:\d+\$)?[sdif@]/];

/**
 * Turns `text` into HTML in which every placeholder is replaced by its index inside a
 * `translate="no"` span, which the API leaves untouched in `format: "html"` mode.
 */
export function maskPlaceholders(text: string): { html: string; placeholders: string[] } {
  const placeholders: string[] = [];
  let html = "";
  let index = 0;

  while (index < text.length) {
    const placeholder = text[index] === "{" ? balancedBraces(text, index) : matchAt(text, index);

    if (placeholder) {
      html += `<span translate="no">${placeholders.length}</span>`;
      placeholders.push(placeholder);
      index += placeholder.length;
      continue;
    }

    html += escapeHtml(text[index]);
    index += 1;
  }

  return { html, placeholders };
}

/** Restores masked placeholders; undefined when any placeholder was lost or duplicated. */
export function unmaskPlaceholders(html: string | undefined, placeholders: string[]): string | undefined {
  if (html === undefined) {
    return undefined;
  }

  // With one capture group, split() alternates text and placeholder index: [text, 0, text, 1, text].
  const parts = html.split(/<span[^>]*translate=["']?no["']?[^>]*>\s*(\d+)\s*<\/span>/);
  const restored = new Set<number>();
  let text = "";

  for (const [position, part] of parts.entries()) {
    if (position % 2 === 0) {
      // Only translated text is decoded, never the placeholders (which may contain `&` or `<b>`).
      text += decodeHtml(part);
      continue;
    }

    const index = Number(part);

    if (index >= placeholders.length || restored.has(index)) {
      return undefined;
    }

    restored.add(index);
    text += placeholders[index];
  }

  return restored.size === placeholders.length ? text : undefined;
}

function balancedBraces(text: string, start: number): string | undefined {
  let depth = 0;

  for (let index = start; index < text.length; index += 1) {
    if (text[index] === "{") {
      depth += 1;
    } else if (text[index] === "}") {
      depth -= 1;

      if (depth === 0) {
        return text.slice(start, index + 1);
      }
    }
  }

  return undefined;
}

function matchAt(text: string, index: number): string | undefined {
  const rest = text.slice(index);

  for (const pattern of placeholderAt) {
    const match = pattern.exec(rest);

    if (match) {
      return match[0];
    }
  }

  return undefined;
}

function escapeHtml(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function decodeHtml(text: string): string {
  const named: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (entity, name: string) => {
    if (name.startsWith("#x") || name.startsWith("#X")) {
      return String.fromCodePoint(Number.parseInt(name.slice(2), 16));
    }

    if (name.startsWith("#")) {
      return String.fromCodePoint(Number(name.slice(1)));
    }

    return named[name.toLowerCase()] ?? entity;
  });
}
