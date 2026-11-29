import { describe, expect, it } from "vitest";
import { findPlaceholders, normalizePlaceholder } from "@/placeholders";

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

  it("finds nothing in plain text", () => {
    expect(findPlaceholders("Just text, 100% sure")).toEqual([]);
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
