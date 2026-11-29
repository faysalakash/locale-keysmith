import { describe, expect, it } from "vitest";
import {
  deleteValueByPath,
  filterIgnoredKeys,
  flattenKeys,
  getValueByPath,
  isSorted,
  setValueByPath,
  sortObjectKeys
} from "@/keys";
import type { LocaleObject } from "@/types";

describe("sortObjectKeys", () => {
  it("sorts nested keys", () => {
    expect(sortObjectKeys({ z: "last", a: { c: "third", b: "second" } })).toEqual({
      a: { b: "second", c: "third" },
      z: "last"
    });
  });

  it("recurses through arrays without reordering their items", () => {
    expect(sortObjectKeys({ list: [{ b: 1, a: 2 }, "x"] })).toEqual({
      list: [{ a: 2, b: 1 }, "x"]
    });
  });

  it("uses a fixed, case-insensitive-first collation regardless of the runtime locale", () => {
    expect(Object.keys(sortObjectKeys({ b: 1, B: 2, a: 3, A: 4, ä: 5 }))).toEqual(["a", "A", "ä", "b", "B"]);
  });

  it("keeps a catalog key named __proto__ as an ordinary key", () => {
    const sorted = sortObjectKeys(JSON.parse('{ "z": "1", "__proto__": { "a": "2" } }') as LocaleObject);

    expect(Object.keys(sorted)).toEqual(["__proto__", "z"]);
    expect(Object.getPrototypeOf(sorted)).toBe(Object.prototype);
    expect(JSON.stringify(sorted)).toBe('{"__proto__":{"a":"2"},"z":"1"}');
  });

  it("returns primitives unchanged", () => {
    expect(sortObjectKeys("hello")).toBe("hello");
    expect(sortObjectKeys(42)).toBe(42);
  });
});

describe("isSorted", () => {
  it("is true when keys are already in order at every level", () => {
    expect(isSorted({ a: { b: "1", c: "2" }, d: "3" })).toBe(true);
  });

  it("accepts integer-like keys first, since no object can order them otherwise", () => {
    expect(isSorted({ "2": "b", "10": "a", a: "x" })).toBe(true);
    expect(isSorted({ "10": "a", b: "y", a: "x" })).toBe(false);
  });

  it("is false when any level is out of order", () => {
    expect(isSorted({ b: "1", a: "2" })).toBe(false);
    expect(isSorted({ a: { c: "1", b: "2" } })).toBe(false);
  });
});

describe("flattenKeys", () => {
  it("flattens nested keys", () => {
    expect(flattenKeys({ auth: { login: "Login" }, common: { save: "Save" } })).toEqual([
      "auth.login",
      "common.save"
    ]);
  });

  it("lists a key written both as a dotted key and nested only once", () => {
    expect(flattenKeys({ "a.b": "x", a: { b: "y", c: "z" } })).toEqual(["a.b", "a.c"]);
  });
});

describe("filterIgnoredKeys", () => {
  it("filters ignored keys with wildcard patterns", () => {
    expect(filterIgnoredKeys(["auth.login", "debug.trace", "debug.extra.deep"], ["debug.*"])).toEqual([
      "auth.login"
    ]);
  });

  it("returns the input untouched when there are no patterns", () => {
    const keys = ["a.b", "c.d"];
    expect(filterIgnoredKeys(keys, [])).toEqual(keys);
  });
});

describe("getValueByPath", () => {
  it("reads nested values", () => {
    expect(getValueByPath({ a: { b: "x" } }, "a.b")).toBe("x");
  });

  it("returns undefined for missing paths", () => {
    expect(getValueByPath({ a: {} }, "a.b.c")).toBeUndefined();
  });

  it("reads keys that themselves contain dots", () => {
    expect(getValueByPath({ "a.b": "flat" }, "a.b")).toBe("flat");
    expect(getValueByPath({ a: { "b.c": "mixed" } }, "a.b.c")).toBe("mixed");
  });
});

describe("setValueByPath", () => {
  it("creates intermediate objects as needed", () => {
    const target = {};
    setValueByPath(target, "a.b.c", "x");
    expect(target).toEqual({ a: { b: { c: "x" } } });
  });

  it("overwrites a non-object segment on the way down", () => {
    const target = { a: "scalar" };
    setValueByPath(target, "a.b", "x");
    expect(target).toEqual({ a: { b: "x" } });
  });

  it.each(["__proto__.polluted", "constructor.prototype.polluted", "a.__proto__.polluted"])(
    "never writes to a shared prototype through %s",
    (path) => {
      const target: LocaleObject = {};
      setValueByPath(target, path, "yes");

      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
      expect(Object.getPrototypeOf(target)).toBe(Object.prototype);
      expect(getValueByPath(target, path)).toBe("yes");
    }
  );

  it("updates an own __proto__ key read from a catalog", () => {
    const target = JSON.parse('{ "__proto__": { "title": "old" } }') as LocaleObject;
    setValueByPath(target, "__proto__.title", "new");

    expect(JSON.stringify(target)).toBe('{"__proto__":{"title":"new"}}');
  });

  it("updates an existing key that contains dots instead of nesting a duplicate", () => {
    const target = { "a.b": "old" };
    setValueByPath(target, "a.b", "new");
    expect(target).toEqual({ "a.b": "new" });
  });
});

describe("deleteValueByPath", () => {
  it("deletes a leaf and prunes emptied parents", () => {
    const target = { a: { b: { c: "x" } }, keep: "me" };
    deleteValueByPath(target, "a.b.c");
    expect(target).toEqual({ keep: "me" });
  });

  it("leaves siblings in place", () => {
    const target = { a: { b: "x", c: "y" } };
    deleteValueByPath(target, "a.b");
    expect(target).toEqual({ a: { c: "y" } });
  });

  it("is a no-op when the path does not exist", () => {
    const target = { a: { b: "x" } };
    deleteValueByPath(target, "a.z.y");
    expect(target).toEqual({ a: { b: "x" } });
  });

  it("deletes keys that themselves contain dots", () => {
    const target = { "a.b": "x", nested: { "c.d": "y", keep: "z" } };
    deleteValueByPath(target, "a.b");
    deleteValueByPath(target, "nested.c.d");
    expect(target).toEqual({ nested: { keep: "z" } });
  });
});
