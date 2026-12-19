import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  absentLocaleFiles,
  duplicateKeys,
  emptyValueKeys,
  expectedKeys,
  extraKeys,
  missingKeys,
  missingLocaleFiles,
  placeholderMismatches,
  withPluralForms,
  pluralFallbackKey,
  typeMismatches,
  untranslatedKeys
} from "@/checks";
import type { LocaleFile, LocaleObject } from "@/types";

function localeFile(locale: string, data: LocaleObject): LocaleFile {
  return { path: `${locale}.json`, locale, format: "json", data };
}

const englishKeys = ["cart.item_one", "cart.item_other", "title"];

describe("expectedKeys", () => {
  it("adapts plural forms to the target language", () => {
    expect(expectedKeys(englishKeys, "pl")).toEqual([
      "cart.item_one",
      "cart.item_few",
      "cart.item_many",
      "cart.item_other",
      "title"
    ]);
    expect(expectedKeys(englishKeys, "ja")).toEqual(["cart.item_other", "title"]);
    expect(expectedKeys(englishKeys, "de")).toEqual(englishKeys);
  });

  it("uses ordinal rules for _ordinal_ keys", () => {
    expect(
      expectedKeys(
        ["place_ordinal_one", "place_ordinal_two", "place_ordinal_few", "place_ordinal_other"],
        "de"
      )
    ).toEqual(["place_ordinal_other"]);
  });

  it("keeps an explicit _zero form from the source", () => {
    expect(expectedKeys(["n_zero", "n_one", "n_other"], "ja")).toEqual(["n_zero", "n_other"]);
  });

  it("does not treat a lone _one key as a plural", () => {
    expect(expectedKeys(["step_one", "step_two"], "ja")).toEqual(["step_one", "step_two"]);
  });

  it("keeps the source forms for locales Intl does not know", () => {
    expect(expectedKeys(englishKeys, "xx")).toEqual(expect.arrayContaining(englishKeys));
  });
});

describe("missingKeys / extraKeys", () => {
  it("does not report a language's own plural forms as missing or extra", () => {
    const polish = localeFile("pl", {
      cart: { item_one: "1", item_few: "2", item_many: "5", item_other: "1.5" },
      title: "Tytuł"
    });
    const japanese = localeFile("ja", { cart: { item_other: "x" }, title: "y" });

    expect(missingKeys(englishKeys, polish)).toEqual([]);
    expect(extraKeys(englishKeys, polish)).toEqual([]);
    expect(missingKeys(englishKeys, japanese)).toEqual([]);
    expect(extraKeys(englishKeys, japanese)).toEqual([]);
  });

  it("reports the plural forms a language needs but lacks", () => {
    const polish = localeFile("pl", { cart: { item_one: "1", item_other: "x" }, title: "t" });

    expect(missingKeys(englishKeys, polish)).toEqual(["cart.item_few", "cart.item_many"]);
  });

  it("reports keys the source does not have", () => {
    const german = localeFile("de", {
      cart: { item_one: "1", item_other: "x", item_few: "nope" },
      title: "t",
      old: { label: "Alt" }
    });

    expect(extraKeys(englishKeys, german)).toEqual(["cart.item_few", "old.label"]);
  });

  it("allows an optional _zero form on a plural", () => {
    const german = localeFile("de", { cart: { item_zero: "0", item_one: "1", item_other: "x" }, title: "t" });

    expect(extraKeys(englishKeys, german)).toEqual([]);
  });
});

describe("duplicateKeys", () => {
  it("finds a key written both as a dotted key and nested", () => {
    const file = localeFile("en", {
      "a.b": "x",
      a: { b: "y", c: "z" },
      "d.e": { f: "1" },
      d: { "e.f": "2" }
    });

    expect(duplicateKeys(file)).toEqual(["a.b", "d.e.f"]);
  });

  it("includes keys repeated in one JSON object, which never reach data", () => {
    const file = { ...localeFile("en", { a: "second" }), duplicateMembers: ["a"] };

    expect(duplicateKeys(file)).toEqual(["a"]);
  });

  it("reports nothing when every key is written once", () => {
    expect(duplicateKeys(localeFile("en", { "a.b": "x", a: { c: "y" } }))).toEqual([]);
  });
});

describe("emptyValueKeys", () => {
  it("finds empty, whitespace-only and null values at any depth", () => {
    const file = localeFile("de", { a: "", b: "  ", c: null, d: { e: "", f: "ok" }, g: 0, h: [] });

    expect(emptyValueKeys(file)).toEqual(["a", "b", "c", "d.e"]);
  });
});

describe("typeMismatches", () => {
  it("reports keys whose value kind differs, without descending into them", () => {
    expect(
      typeMismatches(
        { title: "x", menu: { open: "Open" }, count: 1, list: ["a"], same: { deep: "ok" } },
        { title: { short: "x" }, menu: "Menu", count: "1", list: ["b"], same: { deep: "ok" }, extra: "e" }
      )
    ).toEqual([
      { key: "title", source: "string", target: "object" },
      { key: "menu", source: "object", target: "string" },
      { key: "count", source: "number", target: "string" }
    ]);
  });
});

describe("typeMismatches across key layouts", () => {
  it("compares a dotted key with the same key nested", () => {
    expect(typeMismatches({ "a.b": "x" }, { a: { b: 1 } })).toEqual([
      { key: "a.b", source: "string", target: "number" }
    ]);
    expect(typeMismatches({ a: { b: "x" } }, { "a.b": "y" })).toEqual([]);
  });

  it("reports nested source keys once where the target holds a single value", () => {
    expect(typeMismatches({ menu: { open: "Open", close: "Close" } }, { menu: "Menu" })).toEqual([
      { key: "menu", source: "object", target: "string" }
    ]);
  });
});

describe("placeholderMismatches", () => {
  const source = {
    greeting: "Hello {{name}}, you have <0>{{count}}</0> messages",
    icu: "{count, plural, one {# item} other {# items}}",
    link: "Read <1>the guide</1> and $t(brand)",
    cart: { item_one: "One item", item_other: "{{count}} items" },
    twice: "{{a}} and {{a}}"
  };

  it("accepts translations that keep every placeholder, in any order or spacing", () => {
    const target = {
      greeting: "Du hast <0>{{ count }}</0> Nachrichten, {{name}}",
      icu: "{count, plural, one {# Artikel} other {# Artikel}}",
      link: "$t(brand): lies <1>die Anleitung</1>",
      cart: {
        item_one: "{{count}} przedmiot",
        item_few: "{{count}} przedmioty",
        item_other: "{{count}} przedmiotów"
      },
      twice: "{{a}} und {{a}}"
    };

    expect(placeholderMismatches(source, target)).toEqual([]);
  });

  it("reports placeholders that were dropped, misspelled or repeated", () => {
    const target = {
      greeting: "Hallo {{nmae}}, du hast {{count}} Nachrichten",
      icu: "{cuont, plural, one {# Artikel} other {# Artikel}}",
      link: "Lies <1>die Anleitung</1> und $t(brand) $t(brand)",
      twice: "{{a}}"
    };

    expect(placeholderMismatches(source, target)).toEqual([
      { key: "greeting", missing: ["{{name}}", "<0>", "</0>"], unexpected: ["{{nmae}}"] },
      { key: "icu", missing: ["{count,plural}"], unexpected: ["{cuont,plural}"] },
      { key: "link", missing: [], unexpected: ["$t(brand)"] },
      { key: "twice", missing: ["{{a}}"], unexpected: [] }
    ]);
  });

  it("compares a plural form the source lacks with its _other form", () => {
    expect(placeholderMismatches(source, { cart: { item_few: "{{cnt}} przedmioty" } })).toEqual([
      { key: "cart.item_few", missing: [], unexpected: ["{{cnt}}"] }
    ]);
  });

  it("compares vue-i18n plural messages by which placeholders they use", () => {
    const vue = { apples: "no apples | one apple | {count} apples", brand: "@:company app" };

    expect(placeholderMismatches(vue, { apples: "{count} 個", brand: "@:company アプリ" })).toEqual([]);
    expect(
      placeholderMismatches(vue, { apples: "keine Äpfel | ein Apfel | {n} Äpfel", brand: "App" })
    ).toEqual([
      { key: "apples", missing: ["{count}"], unexpected: ["{n}"] },
      { key: "brand", missing: ["@:company"], unexpected: [] }
    ]);
  });

  it("still counts repeated placeholders when both texts have the same forms", () => {
    const source = { profile: "{{user}} | {{user}}'s profile" };

    expect(placeholderMismatches(source, { profile: "{{user}} | Profil" })).toEqual([
      { key: "profile", missing: ["{{user}}"], unexpected: [] }
    ]);
  });
});

describe("untranslatedKeys", () => {
  const source = {
    title: "Your cart",
    ok: "OK",
    count: "{{count}}",
    percent: "100%",
    icu: "{count, plural, one {# item} other {# items}}",
    greeting: "Hello {{name}}",
    item_other: "{{count}} items"
  };

  it("finds text copied from the source, including plural forms filled from _other", () => {
    const target = {
      ...source,
      greeting: "Hallo {{name}}",
      item_one: "{{count}} Artikel",
      item_few: "{{count}} items"
    };

    expect(untranslatedKeys(source, target).sort()).toEqual(["icu", "item_few", "item_other", "ok", "title"]);
  });

  it("ignores text with no words to translate and keys the source lacks", () => {
    expect(untranslatedKeys(source, { count: "{{count}}", percent: "100%", extra: "Your cart" })).toEqual([]);
  });

  it("compares keys as i18next reads them", () => {
    expect(untranslatedKeys({ cart: { title: "Cart" } }, { "cart.title": "Cart" })).toEqual(["cart.title"]);
  });
});

describe("withPluralForms", () => {
  it("adds every form of a plural family that is unused as a whole", () => {
    expect(withPluralForms(["item_one", "item_other"]).sort()).toEqual([
      "item_few",
      "item_many",
      "item_one",
      "item_other",
      "item_two",
      "item_zero"
    ]);
  });

  it("adds nothing while another form of the family is kept", () => {
    expect(withPluralForms(["item_other"], ["item_one", "item_other"])).toEqual(["item_other"]);
  });
});

describe("absentLocaleFiles", () => {
  it("lists the files a group lacks, at the path each would have", () => {
    const source = { ...localeFile("en", {}), path: join("locales", "en", "checkout.json") };
    const german = { ...localeFile("de", {}), path: join("locales", "de", "checkout.json") };

    expect(absentLocaleFiles({ source, targets: [german] }, ["en", "de", "fr"])).toEqual([
      { path: join("locales", "fr", "checkout.json"), locale: "fr", format: "json", data: {} }
    ]);
    expect(absentLocaleFiles({ source, targets: [] }, [])).toEqual([]);
  });
});

describe("missingLocaleFiles", () => {
  const german = { ...localeFile("de", {}), path: join("locales", "de", "account.json") };
  const config = { sourceLocale: "en", locales: ["de", "fr"] };

  it("requires the source file of a set that only has translations", () => {
    expect(missingLocaleFiles([], [{ targets: [german] }], config).map((file) => file.path)).toEqual([
      join("locales", "en", "account.json"),
      join("locales", "fr", "account.json")
    ]);
  });

  it("requires nothing without locales", () => {
    expect(missingLocaleFiles([], [{ targets: [german] }], { sourceLocale: "en", locales: [] })).toEqual([]);
  });
});

describe("pluralFallbackKey", () => {
  it("points plural forms at their _other form", () => {
    expect(pluralFallbackKey("cart.item_few")).toBe("cart.item_other");
    expect(pluralFallbackKey("place_ordinal_two")).toBe("place_ordinal_other");
    expect(pluralFallbackKey("cart.item_other")).toBeUndefined();
    expect(pluralFallbackKey("title")).toBeUndefined();
  });
});
