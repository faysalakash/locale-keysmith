export type LocaleValue = string | number | boolean | null | LocaleObject | LocaleValue[];

export interface LocaleObject {
  [key: string]: LocaleValue;
}

export interface LocaleFile {
  path: string;
  locale: string;
  format: "json" | "yaml";
  data: LocaleObject;
  /** File contents as last read or written; used to keep indentation and YAML comments on write. */
  original?: string;
  /** Keys repeated within one JSON object when read; the parser keeps only the last of them. */
  duplicateMembers?: string[];
}

export interface LocaleLintConfig {
  sourceLocale: string;
  roots: string[];
  translationFiles: string[];
  src: string[];
  ignoreKeys: string[];
  /** Locales every set of translations must have a file for; empty means no requirement. */
  locales: string[];
  /** Report translations that are identical to the source text. */
  checkUntranslated: boolean;
  /** Keys whose translation may be identical to the source text, such as "OK". */
  allowUntranslated: string[];
}
