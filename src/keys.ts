import type { LocaleObject, LocaleValue } from "@/types";

// A fixed collator keeps the sort order identical on every machine; the default
// `localeCompare()` follows the runtime locale, so CI and laptops could disagree.
const collator = new Intl.Collator("en");

/** Whether `sortObjectKeys` would leave every level's key order as it is. */
export function isSorted(value: LocaleValue): boolean {
  if (Array.isArray(value)) {
    return value.every(isSorted);
  }

  if (!isPlainObject(value)) {
    return true;
  }

  // Integer-like keys always come first in a JavaScript object, so only the others can be out of order.
  const keys = Object.keys(value);
  const ordered = keys.filter((key) => !isIndexKey(key));
  const inOrder = ordered.every(
    (key, index) => index === 0 || collator.compare(ordered[index - 1], key) <= 0
  );

  return inOrder && keys.every((key) => isSorted(value[key]));
}

function isIndexKey(key: string): boolean {
  return /^(?:0|[1-9]\d*)$/.test(key) && Number(key) < 2 ** 32 - 1;
}

export function sortObjectKeys<T extends LocaleValue>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => sortObjectKeys(item)) as T;
  }

  if (isPlainObject(value)) {
    const sorted: LocaleObject = {};

    for (const key of Object.keys(value).sort(collator.compare)) {
      setOwn(sorted, key, sortObjectKeys(value[key]));
    }

    return sorted as T;
  }

  return value;
}

/**
 * Every key path in the file, once each. `{ "a.b": "x", "a": { "b": "y" } }` writes `a.b`
 * twice but i18next sees one key, so it is listed once (`duplicateKeys` reports it).
 */
export function flattenKeys(value: LocaleObject, prefix = ""): string[] {
  return [...new Set(leafEntries(value, prefix).map(([path]) => path))];
}

/**
 * Every value that is not a nested object, with its key path, in file order. A key written
 * twice (`"a.b"` and `a` → `b`) appears twice; arrays and empty objects are not entered.
 */
export function leafEntries(value: LocaleObject, prefix = ""): Array<[string, LocaleValue]> {
  return Object.entries(value).flatMap(([key, child]): Array<[string, LocaleValue]> => {
    const path = prefix ? `${prefix}.${key}` : key;

    return isPlainObject(child) ? leafEntries(child, path) : [[path, child]];
  });
}

export function filterIgnoredKeys(keys: string[], ignorePatterns: string[]): string[] {
  if (ignorePatterns.length === 0) {
    return keys;
  }

  const matchers = ignorePatterns.map(patternToRegExp);

  return keys.filter((key) => !matchers.some((matcher) => matcher.test(key)));
}

export function getValueByPath(value: LocaleObject, path: string): LocaleValue | undefined {
  const chain = findKeyChain(value, path.split("."));

  if (!chain) {
    return undefined;
  }

  return chain.reduce<LocaleValue>((current, key) => (current as LocaleObject)[key], value);
}

export function setValueByPath(value: LocaleObject, path: string, nextValue: LocaleValue): void {
  const segments = path.split(".");
  const existing = findKeyChain(value, segments);

  if (existing) {
    const parent = existing.slice(0, -1).reduce((current, key) => current[key] as LocaleObject, value);
    setOwn(parent, existing.at(-1) as string, nextValue);

    return;
  }

  let current = value;

  for (const segment of segments.slice(0, -1)) {
    // Only own properties: an inherited `__proto__` or `constructor` must never be walked into.
    const child = Object.hasOwn(current, segment) ? current[segment] : undefined;

    if (!isPlainObject(child)) {
      setOwn(current, segment, {});
    }

    current = current[segment] as LocaleObject;
  }

  setOwn(current, segments.at(-1) as string, nextValue);
}

/**
 * The object keys `path` is stored under, e.g. `["cart.title"]` for a literal dotted key or
 * `["cart", "title"]` for a nested one; undefined when the path is not present.
 */
export function keyChainOf(value: LocaleObject, path: string): string[] | undefined {
  return findKeyChain(value, path.split("."));
}

/** Stores `nextValue` under exactly these object keys, creating the missing objects on the way. */
export function setValueByKeyChain(value: LocaleObject, chain: string[], nextValue: LocaleValue): void {
  let current = value;

  for (const key of chain.slice(0, -1)) {
    if (!Object.hasOwn(current, key)) {
      setOwn(current, key, {});
    }

    const child = current[key];

    if (!isPlainObject(child)) {
      throw new Error(`Cannot store a value below "${key}", which is not an object.`);
    }

    current = child;
  }

  setOwn(current, chain.at(-1) as string, nextValue);
}

/** Renames a key of `object` where it stands, keeping the order of the other keys. */
export function renameProperty(object: LocaleObject, from: string, to: string): void {
  const entries = Object.entries(object);

  for (const [key] of entries) {
    delete object[key];
  }

  for (const [key, value] of entries) {
    setOwn(object, key === from ? to : key, value);
  }
}

export function deleteValueByPath(value: LocaleObject, path: string): void {
  const chain = findKeyChain(value, path.split("."));

  if (!chain) {
    return;
  }

  const parents: Array<{ object: LocaleObject; key: string }> = [];
  let current = value;

  for (const key of chain.slice(0, -1)) {
    parents.push({ object: current, key });
    current = current[key] as LocaleObject;
  }

  delete current[chain.at(-1) as string];

  for (const parent of parents.reverse()) {
    const child = parent.object[parent.key];

    if (isPlainObject(child) && Object.keys(child).length === 0) {
      delete parent.object[parent.key];
    }
  }
}

/**
 * Resolves a dotted path to the actual object keys it refers to. A key may itself
 * contain dots (`{ "a.b": "x" }`), so `a.b` can mean `a` → `b` or the single key
 * `a.b`; like i18next, nesting is tried first and joined segments second.
 */
function findKeyChain(value: LocaleObject, segments: string[]): string[] | undefined {
  for (let size = 1; size <= segments.length; size += 1) {
    const key = segments.slice(0, size).join(".");

    if (!Object.hasOwn(value, key)) {
      continue;
    }

    const rest = segments.slice(size);

    if (rest.length === 0) {
      return [key];
    }

    const child = value[key];

    if (isPlainObject(child)) {
      const chain = findKeyChain(child, rest);

      if (chain) {
        return [key, ...chain];
      }
    }
  }

  return undefined;
}

/**
 * Creates or replaces an own data property. Plain assignment of `__proto__` would change the
 * object's prototype instead of storing a catalog key of that name.
 */
function setOwn(object: LocaleObject, key: string, value: LocaleValue): void {
  Object.defineProperty(object, key, { value, writable: true, enumerable: true, configurable: true });
}

function isPlainObject(value: unknown): value is LocaleObject {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function patternToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*");

  return new RegExp(`^${escaped}$`);
}
