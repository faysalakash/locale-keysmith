import { describe, expect, it } from "vitest";
import { planLocaleRename, renameInSource, renamedKey } from "@/rename";
import type { LocaleFile, LocaleObject } from "@/types";

function localeFile(data: LocaleObject): LocaleFile {
  return { path: "en.json", locale: "en", format: "json", data };
}

describe("renamedKey", () => {
  it("renames the key, the keys under it and its plural forms only", () => {
    expect(renamedKey("cart", "cart", "bag")).toBe("bag");
    expect(renamedKey("cart.title", "cart", "bag")).toBe("bag.title");
    expect(renamedKey("cart_one", "cart", "bag")).toBe("bag_one");
    expect(renamedKey("place_ordinal_two", "place", "rank")).toBe("rank_ordinal_two");
    expect(renamedKey("cart_male", "cart", "bag")).toBeUndefined();
    expect(renamedKey("cartoon", "cart", "bag")).toBeUndefined();
  });
});

describe("planLocaleRename", () => {
  it("renames a key where it stands in an unsorted file", () => {
    const plan = planLocaleRename(localeFile({ z: "Z", cart: { title: "Cart" }, a: "A" }), "cart", "bag");

    expect(Object.keys(plan.data)).toEqual(["z", "bag", "a"]);
    expect(plan.data.bag).toEqual({ title: "Cart" });
    expect(plan.keys).toEqual([["cart.title", "bag.title"]]);
  });

  it("keeps dotted keys dotted and moves plural forms", () => {
    const plan = planLocaleRename(
      localeFile({ "cart.item_one": "One", "cart.item_other": "Many", "cart.item_male": "His" }),
      "cart.item",
      "cart.thing"
    );

    expect(plan.data).toEqual({
      "cart.thing_one": "One",
      "cart.thing_other": "Many",
      "cart.item_male": "His"
    });
    expect(plan.leftAlone).toEqual(["cart.item_male"]);
  });

  it("moves a key to another parent and keeps a sorted file sorted", () => {
    const plan = planLocaleRename(
      localeFile({ a: "A", cart: { title: "Cart", total: "Total" }, z: "Z" }),
      "cart.title",
      "checkout.heading"
    );

    expect(plan.data).toEqual({ a: "A", cart: { total: "Total" }, checkout: { heading: "Cart" }, z: "Z" });
    expect(Object.keys(plan.data)).toEqual(["a", "cart", "checkout", "z"]);
  });

  it("rewrites $t() references, keeping their namespace and options", () => {
    const plan = planLocaleRename(
      localeFile({ brand: "Acme", title: "$t(brand) app", footer: "$t(common:brand, { x: 1 }) ©" }),
      "brand",
      "company"
    );

    expect(plan.data).toEqual({
      company: "Acme",
      title: "$t(company) app",
      footer: "$t(common:company, { x: 1 }) ©"
    });
    expect(plan.nested.sort()).toEqual(["footer", "title"]);
  });

  it("rewrites vue-i18n linked messages", () => {
    const plan = planLocaleRename(
      localeFile({ brand: "Acme", title: "@:brand app", lower: "@.lower:(brand)." }),
      "brand",
      "company"
    );

    expect(plan.data).toEqual({ company: "Acme", title: "@:company app", lower: "@.lower:(company)." });
  });

  it("moves keys only in files of the scoped namespace, and its namespaced references anywhere", () => {
    const scope = { namespace: "account", bareKeys: false };
    const account = {
      ...localeFile({ title: "Account", hint: "$t(title)" }),
      path: "locales/en/account.json"
    };
    const home = {
      ...localeFile({ title: "Home", a: "$t(account:title)", b: "$t(title)" }),
      path: "locales/en/home.json"
    };

    expect(planLocaleRename(account, "title", "heading", scope).data).toEqual({
      heading: "Account",
      hint: "$t(heading)"
    });
    expect(planLocaleRename(home, "title", "heading", scope).data).toEqual({
      title: "Home",
      a: "$t(account:heading)",
      b: "$t(title)"
    });
  });

  it("reports a new key that is taken or would sit below text, and changes nothing there", () => {
    const file = localeFile({ cart: { title: "Cart" }, bag: "Bag", basket: { title: "Basket" } });

    expect(planLocaleRename(file, "cart.title", "bag.title").collisions).toEqual(["bag.title"]);
    expect(planLocaleRename(file, "cart", "basket").collisions).toEqual(["basket"]);
    expect(planLocaleRename(file, "cart", "basket").keys).toEqual([]);
  });

  it("nests a key moved below its old name in a nested file", () => {
    const plan = planLocaleRename(localeFile({ cart: { title: "Cart" } }), "cart", "cart.old");

    expect(plan.data).toEqual({ cart: { old: { title: "Cart" } } });
  });

  it("lets a key move into its own former place", () => {
    const plan = planLocaleRename(localeFile({ cart: { title: "Cart" } }), "cart.title", "cart");

    expect(plan.collisions).toEqual([]);
    expect(plan.data).toEqual({ cart: "Cart" });
  });
});

describe("renameInSource", () => {
  it("renames key literals, namespaced keys and static prefixes of built keys", () => {
    const source = [
      't("cart.title");',
      "t('shop:cart.title');",
      "t(`cart.${id}`);",
      '<Trans i18nKey="cart" />;',
      'const label = "cart";',
      't("cart", { count });'
    ].join("\n");

    const result = renameInSource(source, "cart", "bag");

    expect(result.content.split("\n")).toEqual([
      't("bag.title");',
      "t('shop:bag.title');",
      "t(`bag.${id}`);",
      '<Trans i18nKey="bag" />;',
      'const label = "cart";',
      't("bag", { count });'
    ]);
    expect(result.edits.map(({ line }) => line)).toEqual([1, 2, 3, 4, 6]);
  });

  it("renames keys in vue-i18n calls and templates", () => {
    const source = [
      '<i18n-t keypath="cart" tag="p" />',
      "<p v-t=\"'cart'\"></p>",
      "<p v-t=\"{ path: 'cart' }\"></p>",
      "$tc('cart', 2);",
      "const route = { path: 'cart' };"
    ].join("\n");

    expect(renameInSource(source, "cart", "bag").content.split("\n")).toEqual([
      '<i18n-t keypath="bag" tag="p" />',
      "<p v-t=\"'bag'\"></p>",
      "<p v-t=\"{ path: 'bag' }\"></p>",
      "$tc('bag', 2);",
      "const route = { path: 'cart' };"
    ]);
  });

  it("warns about references it cannot rename", () => {
    const source = [
      "t(`cart.${id}`);",
      '"cart." + id;',
      'useTranslation("ns", { keyPrefix: "cart" });',
      "t(($) => $.cart.title);"
    ].join("\n");

    expect(renameInSource(source, "cart.title", "bag.title")).toEqual({
      content: source,
      edits: [],
      warnings: [
        { line: 1, message: 'builds keys under "cart." at runtime' },
        { line: 2, message: 'builds keys under "cart." at runtime' },
        { line: 3, message: 'sets keyPrefix "cart"; its t() calls are not renamed' },
        { line: 4, message: 'reads "cart.title" through a selector' }
      ]
    });
  });

  it("leaves t() calls alone in a file with a keyPrefix, but renames the prefix itself", () => {
    const source = [
      'useTranslation("ns", { keyPrefix: "settings" });',
      't("title");',
      'const k = "title.sub";'
    ].join("\n");

    expect(renameInSource(source, "title", "heading")).toEqual({
      content: source.replace("title.sub", "heading.sub"),
      edits: [{ line: 3, before: '"title.sub"', after: '"heading.sub"' }],
      warnings: [{ line: 2, message: 't("title") may read a key under keyPrefix "settings"' }]
    });
    expect(renameInSource(source, "settings", "prefs").content).toContain('keyPrefix: "prefs"');
  });

  it("never treats the namespace argument of getFixedT as a key", () => {
    const source = 'i18next.getFixedT(lng, "common", "settings");';

    expect(renameInSource(source, "common", "shared").content).toBe(source);
    expect(renameInSource(source, "settings", "prefs").content).toContain('"prefs"');
  });

  it("renames only the scoped namespace and warns about keys without one", () => {
    const source = 't("account:title"); t("home:title"); t("title");';
    const result = renameInSource(source, "title", "heading", { namespace: "account", bareKeys: false });

    expect(result.content).toBe('t("account:heading"); t("home:title"); t("title");');
    expect(result.warnings).toEqual([
      { line: 1, message: '"title" has no namespace and may mean account:title' }
    ]);
  });

  it("leaves keys that only share the start of the name", () => {
    const source = 't("cartoon.title"); t("cart_male"); t("cart.titles");';

    expect(renameInSource(source, "cart.title", "bag.title").content).toBe(source);
  });
});
