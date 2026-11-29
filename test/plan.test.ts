import { describe, expect, it } from "vitest";
import { applyChanges, planRemoval, planSort } from "@/plan";
import type { LocaleFile, LocaleObject } from "@/types";

function localeFile(locale: string, data: LocaleObject): LocaleFile {
  return { path: `${locale}.json`, locale, format: "json", data };
}

describe("planSort", () => {
  it("plans a change only for files that are out of order", () => {
    const sorted = localeFile("en", { a: "1", b: "2" });
    const unsorted = localeFile("de", { b: "2", a: "1" });

    expect(planSort([sorted, unsorted])).toEqual([{ file: unsorted, data: { a: "1", b: "2" }, removed: [] }]);
  });
});

describe("planRemoval", () => {
  it("lists the keys each file loses without touching the files", () => {
    const english = localeFile("en", { old: "Old", keep: "Keep", "nav.home": "Home", nav: { home: "Home" } });
    const polish = localeFile("pl", { keep: "Zostaje", old_few: "a" });

    const changes = planRemoval([english, polish], ["old", "nav.home", "old_few", "absent"]);

    expect(changes).toEqual([
      { file: english, data: { keep: "Keep" }, removed: ["old", "nav.home"] },
      { file: polish, data: { keep: "Zostaje" }, removed: ["old_few"] }
    ]);
    expect(english.data).toHaveProperty("old", "Old");
  });

  it("leaves out files that would not change", () => {
    expect(planRemoval([localeFile("en", { a: "1" })], ["b"])).toEqual([]);
  });

  it("keeps a catalog key named __proto__", () => {
    const file = localeFile("en", JSON.parse('{ "__proto__": { "a": "1" }, "old": "x" }') as LocaleObject);
    const [change] = planRemoval([file], ["old"]);

    expect(JSON.stringify(change.data)).toBe('{"__proto__":{"a":"1"}}');
  });
});

describe("applyChanges", () => {
  it("puts the planned data into each file and saves it", () => {
    const file = localeFile("en", { b: "2", a: "1" });
    const saved: LocaleFile[] = [];

    applyChanges(planSort([file]), (changed) => saved.push(changed));

    expect(saved).toEqual([file]);
    expect(Object.keys(file.data)).toEqual(["a", "b"]);
  });
});
