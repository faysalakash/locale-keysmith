import { describe, expect, it } from "vitest";
import { findPlaceholders, normalizePlaceholder, translatableText } from "@/placeholders";

describe("findPlaceholders", () => {
  it("finds every kind of placeholder, in order", () => {
    expect(
      findPlaceholders(
        "Hi {{name}}, <0>{count, plural, one {# item} other {# items}}</0> $t(brand) %s %1$d <br/>"
      )
    ).toEqual([
      "{{name}}",
      "<0>",
      "{count, plural, one {# item} other {# items}}",
      "</0>",
      "$t(brand)",
      "%s",
      "%1$d",
      "<br/>"
    ]);
  });

  it("finds vue-i18n linked messages", () => {
    expect(findPlaceholders("@:brand and @.lower:(menu.title), mail me@example.com")).toEqual([
      "@:brand",
      "@.lower:(menu.title)"
    ]);
  });

  it("finds nothing in plain text", () => {
    expect(findPlaceholders("Just text, 100% sure")).toEqual([]);
  });
});

describe("translatableText", () => {
  it("drops placeholders but keeps the messages inside ICU plurals and selects", () => {
    expect(translatableText("{{count}} <0>%s</0> $t(brand)").trim()).toBe("");
    expect(translatableText("{count, plural, one {# item} other {{name}'s # items}}")).toContain("item");
    expect(translatableText("{gender, select, male {He} other {They}} left")).toMatch(/He.*They.*left/);
    expect(translatableText("{count, number}").trim()).toBe("");
  });
});

describe("normalizePlaceholder", () => {
  it("ignores spacing inside i18next placeholders and tags", () => {
    expect(normalizePlaceholder("{{ name }}")).toBe("{{name}}");
    expect(normalizePlaceholder("{{value, number}}")).toBe("{{value,number}}");
    expect(normalizePlaceholder("<br />")).toBe("<br/>");
  });

  it("reduces an ICU message to its argument and type", () => {
    expect(normalizePlaceholder("{count, plural, one {# Artikel} other {# Artikel}}")).toBe("{count,plural}");
    expect(normalizePlaceholder("{ name }")).toBe("{name}");
  });
});
