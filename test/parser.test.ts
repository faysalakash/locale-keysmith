import { chmod, mkdir, mkdtemp, readFile, readdir, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { duplicateJsonMembers, inferLocale, readLocaleFile, writeLocaleFile } from "@/parser";

async function writeTemp(name: string, content: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "lk-parser-"));
  const path = join(dir, name);
  await writeFile(path, content);

  return path;
}

describe("inferLocale", () => {
  it("derives the locale from the file name, ignoring the extension", () => {
    expect(inferLocale("/a/b/en.json")).toBe("en");
    expect(inferLocale("/a/b/pt-BR.yaml")).toBe("pt-BR");
    expect(inferLocale("de.yml")).toBe("de");
  });

  it("derives the locale from the directory for namespaced files", () => {
    expect(inferLocale("/app/public/locales/pt-BR/common.json")).toBe("pt-BR");
  });
});

describe("readLocaleFile", () => {
  it("parses JSON locale files", async () => {
    const path = await writeTemp("en.json", '{ "auth": { "login": "Login" } }');
    const file = readLocaleFile(path);

    expect(file.format).toBe("json");
    expect(file.locale).toBe("en");
    expect(file.data).toEqual({ auth: { login: "Login" } });
  });

  it("parses YAML locale files (.yml and .yaml)", async () => {
    const yml = readLocaleFile(await writeTemp("de.yml", "auth:\n  login: Anmelden\n"));
    const yaml = readLocaleFile(await writeTemp("fr.yaml", "auth:\n  login: Connexion\n"));

    expect(yml.format).toBe("yaml");
    expect(yml.data).toEqual({ auth: { login: "Anmelden" } });
    expect(yaml.data).toEqual({ auth: { login: "Connexion" } });
  });

  it("treats an empty file as an empty object", async () => {
    const file = readLocaleFile(await writeTemp("en.json", ""));
    expect(file.data).toEqual({});
  });

  it.each([
    ["an array", "en.json", '["a", "b"]'],
    ["a string", "en.json", '"just a string"'],
    ["a number", "en.yaml", "42\n"]
  ])("rejects a file whose root is %s", async (found, name, content) => {
    const path = await writeTemp(name, content);
    expect(() => readLocaleFile(path)).toThrow(`but found ${found}`);
  });

  it("throws with the file path when parsing fails", async () => {
    const path = await writeTemp("broken.json", "{ definitely not json ");
    expect(() => readLocaleFile(path)).toThrow(/Failed to parse .*broken\.json/);
  });
});

describe("duplicateJsonMembers", () => {
  it("finds keys repeated within the same object, at any depth", () => {
    const json = '{ "a": 1, "b": { "c": "x", "c": "y", "d": [{ "e": 1, "e": 2 }] }, "a": "\\"a\\": 3" }';

    expect(duplicateJsonMembers(json)).toEqual(["b.c", "b.d.0.e", "a"]);
  });

  it("does not confuse values or keys in different objects with repeats", () => {
    expect(duplicateJsonMembers('{ "a": "a", "b": { "a": 1 }, "c": ["a", "a"] }')).toEqual([]);
  });

  it("is recorded for YAML too, keeping the last value like JSON", async () => {
    const path = await writeTemp("en.yaml", "title: One\nnav:\n  home: Home\n  home: Start\ntitle: Two\n");

    expect(readLocaleFile(path)).toMatchObject({
      data: { title: "Two", nav: { home: "Start" } },
      duplicateMembers: ["nav.home", "title"]
    });
  });

  it("is recorded when a JSON locale file is read", async () => {
    const path = await writeTemp("en.json", '{ "title": "One", "title": "Two" }');

    expect(readLocaleFile(path)).toMatchObject({ data: { title: "Two" }, duplicateMembers: ["title"] });
  });
});

describe("writeLocaleFile", () => {
  it("round-trips JSON through read and write", async () => {
    const path = join(await mkdtemp(join(tmpdir(), "lk-parser-")), "en.json");
    writeLocaleFile({ path, locale: "en", format: "json", data: { b: "2", a: "1" } });

    const reread = readLocaleFile(path);
    expect(reread.data).toEqual({ b: "2", a: "1" });
  });

  it("round-trips YAML through read and write", async () => {
    const path = join(await mkdtemp(join(tmpdir(), "lk-parser-")), "de.yaml");
    writeLocaleFile({ path, locale: "de", format: "yaml", data: { auth: { login: "Anmelden" } } });

    const reread = readLocaleFile(path);
    expect(reread.data).toEqual({ auth: { login: "Anmelden" } });
  });

  it("keeps the original JSON indentation and trailing newline", async () => {
    const path = await writeTemp("en.json", '{\n    "b": "2",\n    "a": "1"\n}');
    const file = readLocaleFile(path);
    file.data = { a: "1", b: "2" };
    writeLocaleFile(file);

    expect(await readFile(path, "utf8")).toBe('{\n    "a": "1",\n    "b": "2"\n}');
  });

  it("keeps tab indentation", async () => {
    const path = await writeTemp("en.json", '{\n\t"a": "1"\n}\n');
    const file = readLocaleFile(path);
    writeLocaleFile(file);

    expect(await readFile(path, "utf8")).toBe('{\n\t"a": "1"\n}\n');
  });

  it("keeps YAML comments attached to their keys when keys are reordered", async () => {
    const path = await writeTemp(
      "en.yaml",
      [
        "# Translations for the app",
        "",
        "zeta: Z # last letter",
        "auth:",
        "  # shown in the header",
        "  logout: Logout",
        "  # shown on the login page",
        "  login: Login",
        ""
      ].join("\n")
    );
    const file = readLocaleFile(path);
    file.data = { auth: { login: "Login", logout: "Logout" }, zeta: "Z" };
    writeLocaleFile(file);

    expect(await readFile(path, "utf8")).toBe(
      [
        "# Translations for the app",
        "",
        "auth:",
        "  # shown on the login page",
        "  login: Login",
        "  # shown in the header",
        "  logout: Logout",
        "zeta: Z # last letter",
        ""
      ].join("\n")
    );
  });

  it("keeps comments on list items", async () => {
    const yaml = [
      "steps:",
      "  # before the list",
      "  - One # first",
      "  # before two",
      "  - Two",
      "  - name: Three # named",
      "a: A",
      ""
    ].join("\n");
    const path = await writeTemp("en.yaml", yaml);
    const file = readLocaleFile(path);
    file.data = { a: "A", steps: file.data.steps };
    writeLocaleFile(file);

    expect(await readFile(path, "utf8")).toBe(
      [
        "a: A",
        "steps:",
        "  # before the list",
        "  - One # first",
        "  # before two",
        "  - Two",
        "  - name: Three # named",
        ""
      ].join("\n")
    );
  });

  it("keeps the indentation and line endings of a YAML file and never folds lines", async () => {
    const long = "word ".repeat(30).trim();
    const path = await writeTemp(
      "en.yaml",
      ["z: Z", "nested:", "    long: " + long, "    list:", "        - a", ""].join("\r\n")
    );
    const file = readLocaleFile(path);
    file.data = { nested: { list: ["a"], long }, z: "Z" };
    writeLocaleFile(file);

    expect(await readFile(path, "utf8")).toBe(
      ["nested:", "    list:", "        - a", "    long: " + long, "z: Z", ""].join("\r\n")
    );
  });

  it("keeps lists level with their key", async () => {
    const path = await writeTemp("en.yaml", "z: Z\nlist:\n- a\n- b\n");
    const file = readLocaleFile(path);
    file.data = { list: ["a", "b"], z: "Z" };
    writeLocaleFile(file);

    expect(await readFile(path, "utf8")).toBe("list:\n- a\n- b\nz: Z\n");
  });

  it("creates the directories of a new file", async () => {
    const root = await mkdtemp(join(tmpdir(), "lk-parser-"));
    const path = join(root, "locales", "fr", "common.json");
    writeLocaleFile({ path, locale: "fr", format: "json", data: { a: "1" } });

    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ a: "1" });
  });

  it("does not overwrite an existing file it did not read", async () => {
    const path = await writeTemp("de.json", '{ "human": "Mensch" }');

    expect(() => writeLocaleFile({ path, locale: "de", format: "json", data: {} })).toThrow(
      "appeared while the command was running"
    );
    expect(await readFile(path, "utf8")).toBe('{ "human": "Mensch" }');
  });

  it("leaves a file alone when it changed after it was read", async () => {
    const path = await writeTemp("de.json", '{ "a": "1" }\n');
    const file = readLocaleFile(path);
    await writeFile(path, '{ "a": "edited", "b": "new" }\n');
    file.data = { a: "1", c: "3" };

    expect(() => writeLocaleFile(file)).toThrow("changed on disk");
    expect(await readFile(path, "utf8")).toBe('{ "a": "edited", "b": "new" }\n');
    expect(await readdir(join(path, ".."))).toEqual(["de.json"]);
  });

  it("refuses to rewrite a file with a key repeated in one object", async () => {
    const original = '{ "a": "first", "a": "second" }\n';
    const path = await writeTemp("de.json", original);
    const file = readLocaleFile(path);

    expect(() => writeLocaleFile(file)).toThrow("repeats a in one object");
    expect(await readFile(path, "utf8")).toBe(original);
  });

  it("leaves a file alone while another process holds its lock", async () => {
    const path = await writeTemp("de.json", '{ "a": "1" }\n');
    const file = readLocaleFile(path);
    await writeFile(join(path, "..", ".de.json.lock"), "");
    file.data = { a: "2" };

    expect(() => writeLocaleFile(file)).toThrow("is being written by another process");
    expect(await readFile(path, "utf8")).toBe('{ "a": "1" }\n');
    expect((await readdir(join(path, ".."))).sort()).toEqual([".de.json.lock", "de.json"]);
  });

  it("keeps the file's permissions and leaves no temporary file behind", async () => {
    const path = await writeTemp("de.json", '{ "a": "1" }\n');
    await chmod(path, 0o640);
    const file = readLocaleFile(path);
    file.data = { a: "2" };
    writeLocaleFile(file);

    expect((await stat(path)).mode & 0o777).toBe(0o640);
    expect(await readdir(join(path, ".."))).toEqual(["de.json"]);
    expect(file.original).toBe(await readFile(path, "utf8"));
  });

  it("writes through a link inside the root and keeps the link", async () => {
    const root = await mkdtemp(join(tmpdir(), "lk-parser-"));
    await mkdir(join(root, "shared"));
    await writeFile(join(root, "shared", "de.json"), '{ "a": "1" }\n');
    await symlink(join(root, "shared", "de.json"), join(root, "de.json"));
    const file = readLocaleFile(join(root, "de.json"));
    file.data = { a: "2" };
    writeLocaleFile(file, { root });

    expect((await stat(join(root, "de.json"))).isFile()).toBe(true);
    expect(await readFile(join(root, "shared", "de.json"), "utf8")).toBe('{\n  "a": "2"\n}\n');
  });

  it("refuses to write outside the root through a link", async () => {
    const outside = await mkdtemp(join(tmpdir(), "lk-outside-"));
    const root = await mkdtemp(join(tmpdir(), "lk-parser-"));
    await writeFile(join(outside, "de.json"), '{ "a": "1" }\n');
    await symlink(join(outside, "de.json"), join(root, "de.json"));
    await symlink(outside, join(root, "linked"));
    const file = readLocaleFile(join(root, "de.json"));
    file.data = {};

    expect(() => writeLocaleFile(file, { root })).toThrow("outside");
    expect(() =>
      writeLocaleFile(
        { path: join(root, "linked", "fr", "x.json"), locale: "fr", format: "json", data: {} },
        { root }
      )
    ).toThrow("outside");
    expect(await readFile(join(outside, "de.json"), "utf8")).toBe('{ "a": "1" }\n');
    expect(await readdir(outside)).toEqual(["de.json"]);
  });
});
