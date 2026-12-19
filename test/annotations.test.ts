import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { formatAnnotation, keyLine } from "@/annotations";
import { readLocaleFile } from "@/parser";
import type { LocaleFile } from "@/types";

function file(format: LocaleFile["format"], original: string, data: LocaleFile["data"]): LocaleFile {
  return { path: `en.${format}`, locale: "en", format, data, original };
}

describe("keyLine", () => {
  it("finds nested and dotted keys in JSON, including tab-indented files", () => {
    const json = file("json", '{\n\t"cart": {\n\t\t"title": "Cart"\n\t},\n\t"menu.home": "Home"\n}\n', {
      cart: { title: "Cart" },
      "menu.home": "Home"
    });

    expect(keyLine(json, "cart.title")).toBe(3);
    expect(keyLine(json, "menu.home")).toBe(5);
    expect(keyLine(json, "missing")).toBeUndefined();
  });

  it("finds keys in YAML and points at the last of a repeated key", () => {
    const yaml = file("yaml", "# Shop\ncart:\n    title: Cart # heading\n", { cart: { title: "Cart" } });
    const repeated = file("json", '{\n  "a": "1",\n  "a": "2"\n}\n', { a: "2" });

    expect(keyLine(yaml, "cart.title")).toBe(3);
    expect(keyLine(repeated, "a")).toBe(3);
  });

  it("reads the file as it was last read", () => {
    const fixture = join(__dirname, "fixtures", "basic-project", "locales", "en.json");
    const locale = readLocaleFile(fixture);
    const [first] = Object.keys(locale.data);

    expect(keyLine(locale, first)).toBe(2);
  });
});

describe("formatAnnotation", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("writes a workflow command with the path relative to the workspace, escaped", () => {
    vi.stubEnv("GITHUB_WORKSPACE", "/repo");

    expect(
      formatAnnotation({
        level: "error",
        title: "locale-keysmith placeholder",
        message: "100% broken\nsecond line",
        file: "/repo/app/locales/a,b:c.json",
        line: 4
      })
    ).toBe(
      "::error file=app/locales/a%2Cb%3Ac.json,line=4,title=locale-keysmith placeholder::100%25 broken%0Asecond line"
    );
  });

  it("leaves out the file and line when there is none", () => {
    expect(formatAnnotation({ level: "warning", title: "t", message: "m" })).toBe("::warning title=t::m");
  });
});
