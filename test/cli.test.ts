import { execFile } from "node:child_process";
import { chmod, cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const cliPath = join(repoRoot, "src", "cli.ts");
const tsconfigPath = join(repoRoot, "tsconfig.json");
const fixturesPath = join(repoRoot, "test", "fixtures");
const tsxPath = join(repoRoot, "node_modules", ".bin", "tsx");

// Runs translate --write offline: the CLI's fetch answers with "<target>: <text>".
const fakeProvider = {
  GOOGLE_TRANSLATE_API_KEY: "test-key",
  NODE_OPTIONS: `--import=${pathToFileURL(join(repoRoot, "test", "support", "fake-translate.mjs")).href}`
};

async function createProjectCopy(fixture = "basic-project"): Promise<string> {
  const project = await mkdtemp(join(tmpdir(), "locale-keysmith-"));
  await cp(join(fixturesPath, fixture), project, { recursive: true });

  return project;
}

interface CliResult {
  stdout: string;
  stderr: string;
  code: number;
}

async function runCli(cwd: string, ...args: string[]): Promise<CliResult> {
  return runCliWithEnv(cwd, {}, ...args);
}

async function runCliWithEnv(cwd: string, env: NodeJS.ProcessEnv, ...args: string[]): Promise<CliResult> {
  try {
    // tsx resolves tsconfig `paths` relative to cwd, so point it at the repo tsconfig.
    const result = await execFileAsync(tsxPath, [cliPath, ...args], {
      cwd,
      env: { ...process.env, TSX_TSCONFIG_PATH: tsconfigPath, ...env }
    });

    return { stdout: result.stdout, stderr: result.stderr, code: 0 };
  } catch (error) {
    const failed = error as { stdout?: string; stderr?: string; code?: number };

    return { stdout: failed.stdout ?? "", stderr: failed.stderr ?? "", code: failed.code ?? -1 };
  }
}

/** Runs the CLI, checks its exit status (showing stderr when it differs) and returns stdout. */
async function cli(cwd: string, args: string[], status = 0): Promise<string> {
  const result = await runCli(cwd, ...args);

  expect(result.code, result.stderr).toBe(status);

  return result.stdout;
}

/** Every file in the project and its exact contents. */
async function readTree(root: string): Promise<Record<string, string>> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  const files = entries.filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));

  return Object.fromEntries(
    await Promise.all(files.map(async (path) => [path, await readFile(path, "utf8")]))
  );
}

async function createHealthyProject(): Promise<string> {
  const project = await mkdtemp(join(tmpdir(), "locale-keysmith-"));
  await mkdir(join(project, "locales"), { recursive: true });
  await mkdir(join(project, "src"), { recursive: true });
  await writeFile(
    join(project, "locale-keysmith.config.json"),
    JSON.stringify({ translationFiles: ["locales/*.json"], src: ["src/**/*.ts"] })
  );
  await writeFile(join(project, "locales", "en.json"), '{\n  "greeting": {\n    "hello": "Hello"\n  }\n}\n');
  await writeFile(join(project, "locales", "de.json"), '{\n  "greeting": {\n    "hello": "Hallo"\n  }\n}\n');
  await writeFile(join(project, "src", "app.ts"), 't("greeting.hello");\n');

  return project;
}

describe("cli", () => {
  it("starts with a node shebang so npm's bin link can execute it", async () => {
    const source = await readFile(cliPath, "utf8");

    expect(source.startsWith("#!/usr/bin/env node\n")).toBe(true);
  });

  it("reports the version from package.json", async () => {
    const { version } = JSON.parse(await readFile(join(repoRoot, "package.json"), "utf8")) as {
      version: string;
    };
    const output = await cli(repoRoot, ["--version"]);

    expect(output.trim()).toBe(version);
  });

  it("scans locale files", async () => {
    const project = await createProjectCopy();
    const output = await cli(project, ["scan"]);

    expect(output).toContain("en");
    expect(output).toContain("de");
    expect(output).toContain("locales/en.json");
    expect(output).toContain("locales/de.json");
  });

  it("reports missing keys against the source locale", async () => {
    const project = await createProjectCopy();
    const output = await cli(project, ["missing"], 1);

    expect(output).toContain("de");
    expect(output).toContain("status.offline");
    expect(output).toContain("legacy.oldButton");
    expect(output).toContain("legacy.deprecatedTooltip");
    expect(output).toContain("draft.placeholder");
  });

  const usedKeys = [
    "app.title", // (1) direct t() in JSX
    "app.tagline", // (2) i18n.t()
    "app.menuLabel", // (3) t() in a JSX attribute
    "banner.welcome", // (4) <Trans i18nKey="...">
    "status.online", // (5) ternary branch
    "status.offline", // (5) ternary branch
    "priority.low", // (6) lookup-object value
    "priority.medium", // (6) lookup-object value
    "priority.high", // (6) lookup-object value
    "tag.work", // (7) array of keys
    "tag.personal", // (7) array of keys
    "tag.urgent", // (7) array of keys
    "footer.copyright", // (8) standalone constant
    "action.save" // (9) template literal, no interpolation
  ];

  it("recognises keys used in every form and only reports the truly unused", async () => {
    const project = await createProjectCopy();
    const output = await cli(project, ["unused"], 1);
    const reported = output.split("\n").filter(Boolean);

    // None of the referenced keys — direct, indirect, ternary, array, etc. — are flagged.
    for (const key of usedKeys) {
      expect(reported).not.toContain(key);
    }

    // Genuinely unreferenced keys are reported...
    expect(reported).toContain("legacy.oldButton");
    expect(reported).toContain("legacy.deprecatedTooltip");
    expect(reported).toContain("draft.placeholder");

    // Keys under a dynamic `t(\`theme.${mode}\`)` prefix count as used, so they are never deleted.
    expect(reported).not.toContain("theme.dark");
    expect(reported).not.toContain("theme.light");

    // Exactly the three unreferenced keys, nothing more.
    expect(reported).toHaveLength(3);
  });

  it("sorts locale files when write is enabled", async () => {
    const project = await createProjectCopy();
    await cli(project, ["sort", "--write"]);
    const en = await readFile(join(project, "locales", "en.json"), "utf8");

    // Top-level keys sorted alphabetically: "action" before "app".
    expect(en.indexOf('"action"')).toBeLessThan(en.indexOf('"app"'));
    // Nested keys sorted too: within "priority", "high" before "low".
    expect(en.indexOf('"high"')).toBeLessThan(en.indexOf('"low"'));
  });

  it("only reports files that sorting would change", async () => {
    const project = await createProjectCopy();
    await cli(project, ["sort", "--write"]);
    const output = await cli(project, ["sort"]);

    expect(output).toContain("All locale files are already sorted.");
    expect(output).not.toContain("would sort");
  });

  it("previews unused key removal by default", async () => {
    const project = await createProjectCopy();
    const output = await cli(project, ["remove-unused", "--dry-run"]);
    const en = await readFile(join(project, "locales", "en.json"), "utf8");

    expect(output).toContain("would remove 3 unused keys");
    expect(output).toContain("  legacy.oldButton");
    expect(en).toContain('"legacy"');
  });

  it("removes unused keys when write is enabled", async () => {
    const project = await createProjectCopy();
    const output = await cli(project, ["remove-unused", "--write"]);
    const en = await readFile(join(project, "locales", "en.json"), "utf8");
    const de = await readFile(join(project, "locales", "de.json"), "utf8");

    expect(output).toContain("removed 3 unused keys");
    expect(en).not.toContain('"legacy"');
    expect(en).not.toContain('"draft"');
    expect(en).toContain('"theme"');
    expect(en).toContain('"priority"');
    expect(de).not.toContain('"legacy"');
  });

  it("keeps plural, context, namespaced, dynamic and apostrophe-adjacent keys on remove-unused", async () => {
    const project = await createProjectCopy("usage-edge-cases");
    const output = await cli(project, ["remove-unused", "--write"]);
    const en = JSON.parse(await readFile(join(project, "locales", "en.json"), "utf8")) as Record<
      string,
      unknown
    >;

    expect(output).toContain("removed 1 unused keys");
    expect(output).toContain("  unused.really");
    expect(Object.keys(en)).toEqual(["cart", "common", "friend", "nav", "theme"]);
    expect(en.cart).toEqual({
      item_one: "{{count}} item",
      item_other: "{{count}} items",
      item_zero: "No items"
    });
    expect(en.nav).toEqual({ about: "About", home: "Home" });
  });

  it("previews translations for an existing target locale without an API key", async () => {
    const project = await createProjectCopy();
    const output = await cli(project, ["translate", "--to", "de"]);

    expect(output).toContain("de: would translate 4 keys");
  });

  it("translates from the configured source locale and honours ignoreKeys", async () => {
    const project = await createProjectCopy();
    await writeFile(
      join(project, "locale-keysmith.config.json"),
      JSON.stringify({
        sourceLocale: "de",
        translationFiles: ["locales/*.json"],
        src: ["src/**/*.tsx"],
        ignoreKeys: ["app.*"]
      })
    );

    const output = await cli(project, ["translate", "--to", "fr"]);

    // de.json has 15 keys, 3 of them under app.*
    expect(output).toContain("fr: would translate 12 keys");
  });

  it("previews translations for a brand-new target locale", async () => {
    const project = await createProjectCopy();
    const output = await cli(project, ["translate", "--to", "fr"]);

    expect(output).toContain("fr: would translate 19 keys");
  });

  it("reports missing keys, unused keys, and unsorted files via health", async () => {
    const project = await createProjectCopy();
    const output = await cli(project, ["health"], 1);

    expect(output).toContain("unsorted");
    expect(output).toContain("missing de status.offline");
    expect(output).toContain("unused legacy.oldButton");
    expect(output).toContain("issues found");
  });

  it("reports a clean bill of health when nothing is wrong", async () => {
    const project = await mkdtemp(join(tmpdir(), "locale-keysmith-"));
    await mkdir(join(project, "locales"), { recursive: true });
    await mkdir(join(project, "src"), { recursive: true });
    await writeFile(
      join(project, "locale-keysmith.config.json"),
      JSON.stringify({ sourceLocale: "en", translationFiles: ["locales/*.json"], src: ["src/**/*.tsx"] })
    );
    await writeFile(
      join(project, "locales", "en.json"),
      '{\n  "greeting": {\n    "hello": "Hello"\n  }\n}\n'
    );
    await writeFile(
      join(project, "locales", "de.json"),
      '{\n  "greeting": {\n    "hello": "Hallo"\n  }\n}\n'
    );
    await writeFile(join(project, "src", "App.tsx"), 't("greeting.hello");\n');

    const output = await cli(project, ["health"]);

    expect(output).toContain("All locale files are healthy.");
  });

  it("never touches JSON files that are not locale files", async () => {
    const project = await createProjectCopy();
    const config = '{\n  "zeta": 1,\n  "apiUrl": "https://example.com"\n}\n';
    await mkdir(join(project, "src", "data"), { recursive: true });
    await writeFile(join(project, "src", "data", "config.json"), config);
    await writeFile(
      join(project, "locale-keysmith.config.json"),
      JSON.stringify({ sourceLocale: "en", roots: ["."] })
    );

    const scan = await cli(project, ["scan"]);
    await cli(project, ["sort", "--write"]);
    await cli(project, ["remove-unused", "--write"]);

    const [found, skipped] = scan.split("Skipped");
    expect(found).not.toContain("config.json");
    expect(skipped).toContain(join("src", "data", "config.json"));
    expect(await readFile(join(project, "src", "data", "config.json"), "utf8")).toBe(config);
  });

  it("follows linked locale files only when they stay inside the project", async () => {
    const project = await createHealthyProject();
    const outside = await mkdtemp(join(tmpdir(), "locale-keysmith-outside-"));
    const unsorted = '{\n  "b": "2",\n  "a": "1"\n}\n';
    await mkdir(join(outside, "fr"));
    await writeFile(join(outside, "fr.json"), unsorted);
    await writeFile(join(outside, "fr", "common.json"), unsorted);
    await symlink(join(outside, "fr.json"), join(project, "locales", "fr.json"));
    await symlink(join(outside, "fr"), join(project, "locales", "linked"));
    await mkdir(join(project, "shared"));
    await writeFile(join(project, "shared", "it.json"), unsorted);
    await symlink(join(project, "shared", "it.json"), join(project, "locales", "it.json"));
    await writeFile(
      join(project, "locale-keysmith.config.json"),
      JSON.stringify({ translationFiles: ["locales/**/*.json"], src: ["src/**/*.ts"] })
    );

    const scan = await cli(project, ["scan"]);
    await cli(project, ["sort", "--write"]);

    expect(scan).toContain(join("locales", "it.json"));
    expect(scan).not.toContain("fr.json");
    expect(scan).not.toContain("common.json");
    expect(await readFile(join(project, "shared", "it.json"), "utf8")).toBe(
      '{\n  "a": "1",\n  "b": "2"\n}\n'
    );
    expect(await readFile(join(outside, "fr.json"), "utf8")).toBe(unsorted);
    expect(await readFile(join(outside, "fr", "common.json"), "utf8")).toBe(unsorted);
  });

  it("reports keys repeated in a YAML file instead of failing", async () => {
    const project = await createHealthyProject();
    await writeFile(
      join(project, "locale-keysmith.config.json"),
      JSON.stringify({ translationFiles: ["locales/*.{json,yaml}"], src: ["src/**/*.ts"] })
    );
    await rm(join(project, "locales", "de.json"));
    await writeFile(join(project, "locales", "de.yaml"), "greeting:\n  hello: Hallo\n  hello: Servus\n");

    const { stdout } = await runCli(project, "health", "--json");

    expect((JSON.parse(stdout) as { issues: unknown[] }).issues).toEqual([
      expect.objectContaining({ type: "duplicate", locale: "de", key: "greeting.hello" })
    ]);
  });

  it("compares each set of translations with its own source file", async () => {
    const project = await mkdtemp(join(tmpdir(), "locale-keysmith-"));
    const files: Record<string, string> = {
      "locale-keysmith.config.json": JSON.stringify({ roots: ["app", "plugin"] }),
      "app/locales/en.json": '{ "app": { "title": "App" } }',
      "app/locales/de.json": '{ "app": { "title": "App" } }',
      "plugin/locales/en.json": '{ "plugin": { "name": "Plugin" } }',
      "plugin/locales/de.json": "{}",
      "app/src/main.ts": 't("app.title"); t("plugin.name");'
    };

    for (const [path, contents] of Object.entries(files)) {
      await mkdir(dirname(join(project, path)), { recursive: true });
      await writeFile(join(project, path), contents);
    }

    const output = await cli(project, ["health"], 1);

    // The app's de.json is complete; only the plugin's de.json misses its key.
    expect(output).toContain(`missing de (${join("plugin", "locales", "de.json")}) plugin.name`);
    expect(output).not.toContain("missing de (app");
    expect(output).toContain("1 issue found.");
  });

  it("translates namespaced files into the matching locale directory", async () => {
    const project = await mkdtemp(join(tmpdir(), "locale-keysmith-"));
    await mkdir(join(project, "public", "locales", "en"), { recursive: true });
    await writeFile(join(project, "locale-keysmith.config.json"), JSON.stringify({ roots: ["public"] }));
    await writeFile(join(project, "public", "locales", "en", "common.json"), '{ "a": { "b": "x" } }');
    await writeFile(join(project, "public", "locales", "en", "home.json"), '{ "c": { "d": "y" } }');

    const output = await cli(project, ["translate", "--to", "fr"]);

    expect(output).toContain(
      `fr (${join("public", "locales", "fr", "common.json")}): would translate 1 keys`
    );
    expect(output).toContain(`fr (${join("public", "locales", "fr", "home.json")}): would translate 1 keys`);
  });

  it("reports a key defined twice in one file via health", async () => {
    const project = await createHealthyProject();
    await writeFile(
      join(project, "locales", "de.json"),
      '{\n  "greeting": {\n    "hello": "Hallo"\n  },\n  "greeting.hello": "Servus"\n}\n'
    );

    const text = await cli(project, ["health"], 1);
    const { stdout, code } = await runCli(project, "health", "--json");

    expect(text).toContain("duplicate de greeting.hello");
    expect(code).toBe(1);
    expect((JSON.parse(stdout) as { issues: unknown[] }).issues).toContainEqual(
      expect.objectContaining({ type: "duplicate", locale: "de", key: "greeting.hello" })
    );
  });

  it("reports a translation that lost a placeholder via health", async () => {
    const project = await createHealthyProject();
    await writeFile(
      join(project, "locales", "en.json"),
      '{\n  "greeting": {\n    "hello": "Hello {{name}}"\n  }\n}\n'
    );
    await writeFile(
      join(project, "locales", "de.json"),
      '{\n  "greeting": {\n    "hello": "Hallo {{nmae}}"\n  }\n}\n'
    );

    const text = await cli(project, ["health"], 1);
    const { issues } = JSON.parse(await cli(project, ["health", "--json"], 1)) as { issues: unknown[] };

    expect(text).toContain("placeholder de greeting.hello (missing {{name}}; unexpected {{nmae}})");
    expect(issues).toEqual([
      {
        type: "placeholder",
        file: join("locales", "de.json"),
        locale: "de",
        key: "greeting.hello",
        missingPlaceholders: ["{{name}}"],
        unexpectedPlaceholders: ["{{nmae}}"]
      }
    ]);
  });

  it("writes nothing when one file of a plan repeats a key", async () => {
    const project = await createHealthyProject();
    await writeFile(
      join(project, "locales", "en.json"),
      '{\n  "z": "Z",\n  "greeting": { "hello": "Hello" }\n}\n'
    );
    await writeFile(join(project, "locales", "de.json"), '{\n  "z": "Z",\n  "a": "A",\n  "z": "Zett"\n}\n');
    const before = await readTree(project);

    const { stderr, code } = await runCli(project, "sort", "--write");

    expect(code).toBe(2);
    expect(stderr).toContain("repeats z in one object");
    expect(await readTree(project)).toEqual(before);
  });

  it("reports keys that only the raw JSON shows to be repeated or mismatched", async () => {
    const project = await createHealthyProject();
    await writeFile(
      join(project, "locales", "en.json"),
      '{\n  "greeting": {\n    "hello": "Hello",\n    "hello": "Hi"\n  },\n  "step.count": "Three"\n}\n'
    );
    await writeFile(
      join(project, "locales", "de.json"),
      '{\n  "greeting": {\n    "hello": "Hallo"\n  },\n  "step": {\n    "count": 3\n  }\n}\n'
    );
    await writeFile(join(project, "src", "app.ts"), 't("greeting.hello"); t("step.count");');

    const { stdout } = await runCli(project, "health", "--json");
    const report = JSON.parse(stdout) as { healthy: boolean; issues: unknown[] };

    expect(report.healthy).toBe(false);
    expect(report.issues).toEqual([
      expect.objectContaining({ type: "duplicate", locale: "en", key: "greeting.hello" }),
      expect.objectContaining({
        type: "type-mismatch",
        locale: "de",
        key: "step.count",
        sourceType: "string",
        targetType: "number"
      })
    ]);
  });

  it("keeps keys read through a useTranslation keyPrefix", async () => {
    const project = await createHealthyProject();
    await writeFile(
      join(project, "locales", "en.json"),
      '{\n  "greeting": {\n    "hello": "Hello"\n  },\n  "settings": {\n    "old": "Old",\n    "title": "Settings"\n  }\n}\n'
    );
    await writeFile(join(project, "locales", "de.json"), "{}\n");
    await writeFile(
      join(project, "src", "settings.ts"),
      'const { t } = useTranslation("translation", { keyPrefix: "settings" });\nt("title");\n'
    );

    await cli(project, ["remove-unused", "--write"]);
    const source = JSON.parse(await readFile(join(project, "locales", "en.json"), "utf8")) as unknown;

    expect(source).toEqual({ greeting: { hello: "Hello" }, settings: { title: "Settings" } });
  });

  it("counts a key defined twice in the source only once", async () => {
    const project = await createHealthyProject();
    await writeFile(
      join(project, "locales", "en.json"),
      '{\n  "greeting": {\n    "hello": "Hello"\n  },\n  "greeting.hello": "Hi",\n  "old": {\n    "x": "a"\n  },\n  "old.x": "b"\n}\n'
    );
    await writeFile(join(project, "locales", "de.json"), "{}\n");

    const missing = await cli(project, ["missing"], 1);
    await cli(project, ["remove-unused", "--write"]);
    const source = JSON.parse(await readFile(join(project, "locales", "en.json"), "utf8")) as unknown;

    expect(missing.match(/greeting\.hello/g)).toHaveLength(1);
    expect(missing.match(/old\.x/g)).toHaveLength(1);
    // Both copies of the unused key are removed.
    expect(source).toEqual({ greeting: { hello: "Hello" }, "greeting.hello": "Hi" });
  });

  it("reports extra keys, empty values and type mismatches via health", async () => {
    const project = await mkdtemp(join(tmpdir(), "locale-keysmith-"));
    await mkdir(join(project, "locales"), { recursive: true });
    await mkdir(join(project, "src"), { recursive: true });
    await writeFile(
      join(project, "locale-keysmith.config.json"),
      JSON.stringify({ translationFiles: ["locales/*.json"], src: ["src/**/*.ts"] })
    );
    await writeFile(
      join(project, "locales", "en.json"),
      JSON.stringify(
        {
          cart: { item_one: "{{count}} item", item_other: "{{count}} items" },
          menu: { open: "Open" },
          title: ""
        },
        null,
        2
      )
    );
    await writeFile(
      join(project, "locales", "pl.json"),
      JSON.stringify(
        {
          cart: { item_few: "a", item_many: "b", item_one: "c", item_other: "d" },
          legacy: "Stare",
          menu: "Menu",
          title: "Tytuł"
        },
        null,
        2
      )
    );
    await writeFile(
      join(project, "src", "app.ts"),
      't("cart.item", { count }); t("menu.open"); t("title"); t("legacy");'
    );

    const output = await cli(project, ["health"], 1);

    expect(output).toContain("empty en title");
    expect(output).toContain("extra pl legacy");
    expect(output).toContain("type-mismatch pl menu (object in the source, string here)");
    // Polish plural forms are neither missing nor extra, and menu.open is reported once (as the mismatch).
    expect(output).not.toContain("item_few");
    expect(output).not.toContain("missing pl menu.open");
    expect(output).toContain("3 issues found.");
  });
});

describe("cli output for CI", () => {
  it("prints scan results as JSON with relative paths", async () => {
    const project = await createProjectCopy();
    const { stdout, code } = await runCli(project, "scan", "--json");

    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toEqual({
      files: expect.arrayContaining([
        { path: join("locales", "en.json"), locale: "en", format: "json" },
        { path: join("locales", "de.json"), locale: "de", format: "json" }
      ]),
      skipped: []
    });
  });

  it("lists the files scan skipped, and why", async () => {
    const project = await createProjectCopy();
    await writeFile(join(project, "locales", "english.json"), '{ "a": "1" }');

    const text = await cli(project, ["scan"]);
    const { stdout } = await runCli(project, "scan", "--json");

    expect(text).toContain("Skipped 1 file whose name or folder is not a locale code:");
    expect(text).toContain(`  ${join("locales", "english.json")}`);
    expect((JSON.parse(stdout) as { skipped: string[] }).skipped).toEqual([join("locales", "english.json")]);
  });

  it("still lists skipped files when no locale file is found", async () => {
    const project = await createProjectCopy();
    await rm(join(project, "locales", "en.json"));
    await rm(join(project, "locales", "de.json"));
    await writeFile(join(project, "locales", "messages.json"), '{ "a": "1" }');

    const output = await cli(project, ["scan"]);

    expect(output).toContain("No locale files found.");
    expect(output).toContain(join("locales", "messages.json"));
  });

  it("prints missing keys as JSON and exits 1", async () => {
    const project = await createProjectCopy();
    const { stdout, code } = await runCli(project, "missing", "--json");
    const { missing } = JSON.parse(stdout) as {
      missing: Array<{ file: string; locale: string; key: string }>;
    };

    expect(code).toBe(1);
    expect(missing).toContainEqual({ file: join("locales", "de.json"), locale: "de", key: "status.offline" });
    expect(missing).toHaveLength(4);
  });

  it("prints unused keys as JSON and exits 1", async () => {
    const project = await createProjectCopy();
    const { stdout, code } = await runCli(project, "unused", "--json");
    const { unused } = JSON.parse(stdout) as { unused: Array<{ file: string; key: string }> };

    expect(code).toBe(1);
    expect(unused.map((entry) => entry.key).sort()).toEqual([
      "draft.placeholder",
      "legacy.deprecatedTooltip",
      "legacy.oldButton"
    ]);
    expect(unused[0].file).toBe(join("locales", "en.json"));
  });

  it("prints health issues as JSON and exits 1", async () => {
    const project = await createProjectCopy();
    const { stdout, code } = await runCli(project, "health", "--json");
    const report = JSON.parse(stdout) as {
      healthy: boolean;
      issueCount: number;
      issues: Array<{ type: string; file: string; locale: string; key?: string }>;
    };

    expect(code).toBe(1);
    expect(report.healthy).toBe(false);
    expect(report.issueCount).toBe(report.issues.length);
    expect(report.issues).toContainEqual({
      type: "missing",
      file: join("locales", "de.json"),
      locale: "de",
      key: "status.offline"
    });
    expect(report.issues.some((issue) => issue.type === "unsorted")).toBe(true);
  });

  it("exits 0 with empty results when there is nothing to report", async () => {
    const project = await createHealthyProject();

    for (const command of ["missing", "unused", "health"]) {
      const { code } = await runCli(project, command);
      expect(code, command).toBe(0);
    }

    const { stdout } = await runCli(project, "health", "--json");
    expect(JSON.parse(stdout)).toEqual({ healthy: true, issueCount: 0, issues: [] });
  });

  it("exits 2 when the command itself fails", async () => {
    const project = await createHealthyProject();
    await writeFile(join(project, "locale-keysmith.config.json"), JSON.stringify({ roots: "src" }));

    const { stderr, code } = await runCli(project, "health", "--json");

    expect(code).toBe(2);
    expect(stderr).toContain('"roots" must be an array of strings');
  });
});

describe("cli remove-unused --write", () => {
  async function createProject(files: Record<string, string>, config: object = {}): Promise<string> {
    const project = await mkdtemp(join(tmpdir(), "locale-keysmith-"));
    const all = {
      "locale-keysmith.config.json": JSON.stringify({ roots: ["locales", "src"], ...config }),
      ...files
    };

    for (const [path, contents] of Object.entries(all)) {
      await mkdir(dirname(join(project, path)), { recursive: true });
      await writeFile(join(project, path), contents);
    }

    return project;
  }

  async function readJson(path: string): Promise<unknown> {
    return JSON.parse(await readFile(path, "utf8"));
  }

  it("keeps keys that i18next reads without naming them directly", async () => {
    const english = {
      brand: "Acme",
      cancel: "Cancel",
      done: "Done",
      menu: { about: "About", home: "Home" },
      old: "Old",
      save: "Save",
      steps: ["One", "Two"],
      title: "$t(brand) app"
    };
    const project = await createProject({
      "locales/en.json": JSON.stringify(english),
      "src/app.ts": [
        't("title");',
        't("menu", { returnObjects: true });',
        't("steps.0");',
        "t($ => $.done);",
        't(isNew ? "save" : "cancel");'
      ].join("\n")
    });

    const output = await cli(project, ["remove-unused", "--write"]);
    const { old, ...kept } = english;

    expect(old).toBe("Old");
    expect(output).toContain("removed 1 unused keys");
    expect(await readJson(join(project, "locales", "en.json"))).toEqual(kept);
  });

  it("does not let a namespaced reference keep a key in another namespace", async () => {
    const project = await createProject({
      "locales/en/account.json": '{ "title": "Account" }',
      "locales/en/home.json": '{ "title": "Home" }',
      "src/app.ts": 't("account:title");'
    });

    await cli(project, ["remove-unused", "--write"]);

    expect(await readJson(join(project, "locales", "en", "account.json"))).toEqual({ title: "Account" });
    expect(await readJson(join(project, "locales", "en", "home.json"))).toEqual({});
  });

  it("removes the target's own plural forms, except ignored ones", async () => {
    const project = await createProject(
      {
        "locales/en.json":
          '{ "item_one": "{{count}} item", "item_other": "{{count}} items", "kept": "Kept" }',
        "locales/pl.json":
          '{ "item_few": "a", "item_many": "b", "item_one": "c", "item_other": "d", "kept": "Zostaje" }',
        "src/app.ts": 't("kept");'
      },
      { ignoreKeys: ["item_many"] }
    );

    const preview = await cli(project, ["remove-unused"]);
    const write = await cli(project, ["remove-unused", "--write"]);

    expect(preview).toContain(`would remove 2 keys from ${join("locales", "en.json")}`);
    expect(preview).toContain(`would remove 3 keys from ${join("locales", "pl.json")}`);
    expect(write.replaceAll("would remove", "removed")).toBe(preview.replaceAll("would remove", "removed"));
    expect(await readJson(join(project, "locales", "en.json"))).toEqual({ kept: "Kept" });
    expect(await readJson(join(project, "locales", "pl.json"))).toEqual({ item_many: "b", kept: "Zostaje" });
  });

  it("keeps a plural form that is read directly, and its family's forms in other languages", async () => {
    const polish = '{ "item_few": "b", "item_many": "c", "item_one": "a", "item_other": "d" }';
    const project = await createProject({
      "locales/en.json": '{ "item_one": "1 item", "item_other": "items" }',
      "locales/pl.json": polish,
      "src/app.ts": 't("item_one");'
    });

    const output = await cli(project, ["remove-unused", "--write"]);

    expect(output).toContain("removed 1 unused keys");
    expect(await readJson(join(project, "locales", "en.json"))).toEqual({ item_one: "1 item" });
    expect(await readJson(join(project, "locales", "pl.json"))).toEqual({
      item_few: "b",
      item_many: "c",
      item_one: "a"
    });
  });

  it("keeps a key that contains an apostrophe", async () => {
    const project = await createProject({
      "locales/en.json": '{ "don\'t": "Don\'t", "ok": "OK" }',
      "src/app.ts": 't("don\'t"); t("ok");'
    });

    expect(await cli(project, ["remove-unused", "--write"])).toContain("No unused keys found.");
    expect(await readJson(join(project, "locales", "en.json"))).toEqual({ "don't": "Don't", ok: "OK" });
  });

  it("refuses to remove anything when no source file matches", async () => {
    const project = await createProject(
      { "locales/en.json": '{ "a": "A", "b": "B" }', "src/app.ts": 't("a"); t("b");' },
      { src: ["scr/**/*.ts"] }
    );
    const before = await readTree(project);

    for (const args of [[], ["--write"]]) {
      const { stderr, code } = await runCli(project, "remove-unused", ...args);

      expect(code).toBe(2);
      expect(stderr).toContain("No source files match scr/**/*.ts");
    }

    const unused = await runCli(project, "unused");

    expect(unused.code).toBe(1);
    expect(unused.stderr).toContain("No source files match");
    expect(await readTree(project)).toEqual(before);
  });
});

describe("cli translate --write", () => {
  async function createProject(files: Record<string, string>, config: object = {}): Promise<string> {
    const project = await mkdtemp(join(tmpdir(), "locale-keysmith-"));
    const all = {
      "locale-keysmith.config.json": JSON.stringify({ roots: ["locales"], ...config }),
      ...files
    };

    for (const [path, contents] of Object.entries(all)) {
      await mkdir(dirname(join(project, path)), { recursive: true });
      await writeFile(join(project, path), contents);
    }

    return project;
  }

  async function readJson(path: string): Promise<unknown> {
    return JSON.parse(await readFile(path, "utf8"));
  }

  it("writes translations through the provider", async () => {
    const project = await createProject({ "locales/en.json": '{ "a": { "b": "Hello" } }' });
    const { stdout, code } = await runCliWithEnv(project, fakeProvider, "translate", "--to", "de", "--write");

    expect(code).toBe(0);
    expect(stdout).toContain("de: translated 1 keys");
    expect(await readJson(join(project, "locales", "de.json"))).toEqual({ a: { b: "de: Hello" } });
  });

  it("checks that an existing target can be written before sending anything", async () => {
    const log = join(tmpdir(), `locale-keysmith-requests-${process.pid}-readonly.log`);
    const project = await createProject({
      "locales/en.json": '{ "a": "Hello", "b": "World" }',
      "locales/de.json": '{ "a": "Hallo" }'
    });
    await chmod(join(project, "locales"), 0o555);

    try {
      const { stderr, code } = await runCliWithEnv(
        project,
        { ...fakeProvider, FAKE_TRANSLATE_LOG: log },
        "translate",
        "--to",
        "de",
        "--write"
      );

      expect(code).toBe(2);
      expect(stderr).toContain("is not writable");
      await expect(readFile(log, "utf8")).rejects.toThrow();
    } finally {
      await chmod(join(project, "locales"), 0o755);
    }
  });

  it("translates into the configured locales when --to is left out", async () => {
    const project = await createProject(
      { "locales/en/common.json": '{ "a": "Hello" }', "locales/de/common.json": '{ "a": "Hallo" }' },
      { locales: ["en", "de", "fr"] }
    );
    const { code } = await runCliWithEnv(project, fakeProvider, "translate", "--write");

    expect(code).toBe(0);
    expect(await readJson(join(project, "locales", "fr", "common.json"))).toEqual({ a: "fr: Hello" });
    expect(await readJson(join(project, "locales", "de", "common.json"))).toEqual({ a: "Hallo" });
  });

  it("refuses to replace an existing target that the globs exclude", async () => {
    const german = '{\n  "a": "Hallo von Hand",\n  "onlyGerman": "Nur hier"\n}\n';
    const log = join(tmpdir(), `locale-keysmith-requests-${process.pid}-excluded.log`);
    const project = await createProject(
      { "locales/en.json": '{ "a": "Hello", "b": "World" }', "locales/de.json": german },
      { translationFiles: ["locales/en.json"] }
    );

    for (const args of [[], ["--write"]]) {
      const { stderr, code } = await runCliWithEnv(
        project,
        { ...fakeProvider, FAKE_TRANSLATE_LOG: log },
        "translate",
        "--to",
        "de",
        ...args
      );

      expect(code).toBe(2);
      expect(stderr).toContain("already exists but is not one of the scanned locale files");
    }

    expect(await readFile(join(project, "locales", "de.json"), "utf8")).toBe(german);
    await expect(readFile(log, "utf8")).rejects.toThrow();
  });

  it("reports keys whose shape differs in the target instead of replacing them", async () => {
    const german = '{\n  "cart": "Wagen",\n  "menu": {\n    "open": "Öffnen"\n  }\n}\n';
    const project = await createProject({
      "locales/en.json": '{ "cart": { "title": "Cart" }, "menu": "Menu", "other": "Other" }',
      "locales/de.json": german
    });

    const preview = await runCli(project, "translate", "--to", "de");
    const { stdout, stderr, code } = await runCliWithEnv(
      project,
      fakeProvider,
      "translate",
      "--to",
      "de",
      "--write"
    );

    expect(preview.stdout).toContain("de: would translate 1 keys");
    expect(code).toBe(0);
    expect(stderr).toContain("skipped cart.title (the target has text at cart)");
    expect(stderr).toContain("skipped menu (the target already has nested keys at menu)");
    expect(stdout).toContain("de: translated 1 keys");
    expect(await readJson(join(project, "locales", "de.json"))).toEqual({
      cart: "Wagen",
      menu: { open: "Öffnen" },
      other: "de: Other"
    });
  });

  it("keeps literal dotted keys and counts only what was written", async () => {
    const project = await createProject({ "locales/en.json": '{ "cart": "Cart", "cart.title": "Title" }' });
    const { stdout, code } = await runCliWithEnv(project, fakeProvider, "translate", "--to", "de", "--write");

    expect(code).toBe(0);
    expect(stdout).toContain("de: translated 2 keys");
    expect(await readJson(join(project, "locales", "de.json"))).toEqual({
      cart: "de: Cart",
      "cart.title": "de: Title"
    });
  });

  it("creates the folder of a new namespaced language", async () => {
    const project = await createProject({ "locales/en/common.json": '{ "a": "Hello" }' });
    const { code } = await runCliWithEnv(project, fakeProvider, "translate", "--to", "fr", "--write");

    expect(code).toBe(0);
    expect(await readJson(join(project, "locales", "fr", "common.json"))).toEqual({ a: "fr: Hello" });
  });

  it("leaves a target alone when it is edited while the request is outstanding", async () => {
    const project = await createProject({
      "locales/en.json": '{ "a": "Hello", "b": "World" }',
      "locales/de.json": '{ "a": "Hallo" }'
    });
    const edited = '{ "a": "Hallo!", "c": "Neu" }';
    const edit = JSON.stringify({ path: join(project, "locales", "de.json"), content: edited });

    const { stderr, code } = await runCliWithEnv(
      project,
      { ...fakeProvider, FAKE_TRANSLATE_EDIT: edit },
      "translate",
      "--to",
      "de",
      "--write"
    );

    expect(code).toBe(2);
    expect(stderr).toContain("changed on disk");
    expect(await readFile(join(project, "locales", "de.json"), "utf8")).toBe(edited);
  });

  it("does not add plural forms that ignoreKeys excludes", async () => {
    const project = await createProject(
      { "locales/en.json": '{ "item_one": "{{count}} item", "item_other": "{{count}} items" }' },
      { ignoreKeys: ["*_few"] }
    );

    const translate = await runCliWithEnv(project, fakeProvider, "translate", "--to", "pl", "--write");

    expect(translate.code).toBe(0);
    expect(await cli(project, ["missing"])).toContain("no missing keys");
    expect(Object.keys((await readJson(join(project, "locales", "pl.json"))) as object)).toEqual([
      "item_many",
      "item_one",
      "item_other"
    ]);
  });
});

describe("cli missing --fill", () => {
  async function createProject(files: Record<string, string>, config: object = {}): Promise<string> {
    const project = await mkdtemp(join(tmpdir(), "locale-keysmith-"));
    const all = {
      "locale-keysmith.config.json": JSON.stringify({ roots: ["locales", "src"], ...config }),
      ...files
    };

    for (const [path, contents] of Object.entries(all)) {
      await mkdir(dirname(join(project, path)), { recursive: true });
      await writeFile(join(project, path), contents);
    }

    return project;
  }

  async function readJson(path: string): Promise<unknown> {
    return JSON.parse(await readFile(path, "utf8"));
  }

  const english =
    '{ "cart.title": "Your cart", "greeting": { "hello": "Hello {{name}}" }, "debug": "Debug" }';

  it("previews the filled and created files without writing", async () => {
    const project = await createProject(
      { "locales/en.json": english, "locales/de.json": '{ "debug": "Debug" }' },
      { locales: ["en", "de", "fr"] }
    );
    const before = await readTree(project);

    const stdout = await cli(project, ["missing", "--fill", "source"], 1);

    expect(stdout).toContain("de: would fill 2 keys");
    expect(stdout).toContain(`fr: would create ${join("locales", "fr.json")} with 3 keys`);
    expect(await readTree(project)).toEqual(before);
  });

  it("copies the source text with the source layout and plural forms of each language", async () => {
    const project = await createProject(
      {
        "locales/en.json":
          '{ "cart.title": "Your cart", "item_one": "{{count}} item", "item_other": "{{count}} items", "debug": "Debug" }',
        "locales/pl.json": '{ "item_one": "{{count}} przedmiot" }'
      },
      { locales: ["en", "pl", "ja"], ignoreKeys: ["debug"] }
    );

    const stdout = await cli(project, ["missing", "--fill", "source", "--write"]);

    expect(stdout).toContain("pl: filled 4 keys");
    expect(await readJson(join(project, "locales", "pl.json"))).toEqual({
      "cart.title": "Your cart",
      item_few: "{{count}} items",
      item_many: "{{count}} items",
      item_one: "{{count}} przedmiot",
      item_other: "{{count}} items"
    });
    expect(await readJson(join(project, "locales", "ja.json"))).toEqual({
      "cart.title": "Your cart",
      item_other: "{{count}} items"
    });
    await cli(project, ["missing"]);
  });

  it("adds empty strings that health still reports as empty", async () => {
    const project = await createProject({
      "locales/en.json": '{ "greeting": { "hello": "Hello", "bye": "Bye" } }',
      "locales/de.json": '{ "greeting": { "hello": "Hallo" } }',
      "src/app.ts": 't("greeting.hello"); t("greeting.bye");'
    });

    await cli(project, ["missing", "--fill", "empty", "--write"]);

    expect(await readJson(join(project, "locales", "de.json"))).toEqual({
      greeting: { bye: "", hello: "Hallo" }
    });
    await cli(project, ["missing"]);
    expect(await cli(project, ["health"], 1)).toContain("empty de greeting.bye");
  });

  it("leaves a key the target cannot hold missing and exits 1", async () => {
    const project = await createProject({
      "locales/en.json": english,
      "locales/de.json": '{\n  "greeting": "Hallo"\n}\n'
    });

    const { stdout, stderr, code } = await runCli(project, "missing", "--fill", "source", "--write");

    expect(code).toBe(1);
    expect(stderr).toContain("de: skipped greeting.hello (the target has text at greeting)");
    expect(stdout).toContain("de: filled 2 keys");
    expect(await readJson(join(project, "locales", "de.json"))).toEqual({
      "cart.title": "Your cart",
      debug: "Debug",
      greeting: "Hallo"
    });
  });

  it("reports copied text as untranslated in health when checkUntranslated is on", async () => {
    const project = await createProject(
      {
        "locales/en.json": '{ "cart": { "title": "Your cart" }, "count": "{{count}}", "ok": "OK" }',
        "locales/de.json": '{ "count": "{{count}}", "ok": "OK" }',
        "src/app.ts": 't("cart.title"); t("ok"); t("count");'
      },
      { checkUntranslated: true, allowUntranslated: ["ok"] }
    );

    await cli(project, ["health"], 1);
    await cli(project, ["missing", "--fill", "source", "--write"]);

    const health = await cli(project, ["health"], 1);

    expect(health).toContain("untranslated de cart.title");
    expect(health).toContain("1 issue found.");
  });

  it("says why it still exits 1 for files it cannot fill, and creates required files", async () => {
    const project = await createProject(
      {
        "locales/en/empty.json": "{}",
        "locales/en/common.json": '{ "a": "Hello" }',
        "locales/de/legacy.json": '{ "old": "Alt" }'
      },
      { locales: ["en", "de"] }
    );

    const { stdout, code } = await runCli(project, "missing", "--fill", "source", "--write");

    expect(code).toBe(1);
    expect(stdout).toContain(
      `en: no file: ${join("locales", "en", "legacy.json")} does not exist and has no source to fill it from`
    );
    expect(await readJson(join(project, "locales", "de", "empty.json"))).toEqual({});
    expect(await readJson(join(project, "locales", "de", "common.json"))).toEqual({ a: "Hello" });
  });

  it("checks every target can be written before filling any", async () => {
    const project = await createProject({
      "locales/en/common.json": '{ "a": "Hello" }',
      "locales/de/common.json": "{}",
      "locales/fr/common.json": "{}"
    });
    const before = await readTree(project);
    await chmod(join(project, "locales", "fr"), 0o555);

    try {
      const { stderr, code } = await runCli(project, "missing", "--fill", "source", "--write");

      expect(code).toBe(2);
      expect(stderr).toContain("is not writable");
      expect(await readTree(project)).toEqual(before);
    } finally {
      await chmod(join(project, "locales", "fr"), 0o755);
    }
  });
});

describe("cli --github", () => {
  it("adds an annotation for each issue, on the line of its key", async () => {
    const project = await createHealthyProject();
    await writeFile(
      join(project, "locales", "de.json"),
      '{\n  "greeting": {\n    "hello": "Hallo {{name}}"\n  }\n}\n'
    );
    await writeFile(
      join(project, "locales", "en.json"),
      '{\n  "greeting": {\n    "bye": "Bye",\n    "hello": "Hello"\n  }\n}\n'
    );
    const env = { GITHUB_WORKSPACE: project };

    const health = await runCliWithEnv(project, env, "health", "--github");
    const missing = await runCliWithEnv(project, env, "missing", "--github");
    const unused = await runCliWithEnv(project, env, "unused", "--github");
    const en = join("locales", "en.json");

    expect(health.code).toBe(1);
    expect(health.stdout).toContain(
      `::error file=${en},line=3,title=locale-keysmith missing::missing de greeting.bye`
    );
    expect(health.stdout).toContain(
      `::error file=${join("locales", "de.json")},line=3,title=locale-keysmith placeholder::placeholder de greeting.hello (unexpected {{name}})`
    );
    expect(health.stdout).toContain(
      `::error file=${en},line=3,title=locale-keysmith unused::unused greeting.bye`
    );
    expect(missing.stdout).toContain(
      `::error file=${en},line=3,title=locale-keysmith missing::missing de greeting.bye`
    );
    expect(unused.stdout).toContain(
      `::error file=${en},line=3,title=locale-keysmith unused::unused greeting.bye`
    );
  });

  it.each([["health"], ["missing"], ["unused"]])("cannot be combined with --json in %s", async (command) => {
    const { stderr, code } = await runCli(await createHealthyProject(), command, "--github", "--json");

    expect(code).toBe(2);
    expect(stderr).toContain("'--github' cannot be used with option '--json'");
  });
});

describe("cli rename", () => {
  async function createProject(): Promise<string> {
    const project = await mkdtemp(join(tmpdir(), "locale-keysmith-"));
    const files: Record<string, string> = {
      "locale-keysmith.config.json": JSON.stringify({ roots: ["locales", "src"] }),
      "locales/en.json":
        '{\n  "cart": {\n    "title": "Cart"\n  },\n  "summary": "$t(cart.title) total"\n}\n',
      "locales/de.json": '{\n  "cart.title": "Warenkorb",\n  "summary": "$t(cart.title) gesamt"\n}\n',
      "src/app.ts": 't("cart.title");\nt(`cart.${id}`);\n'
    };

    for (const [path, contents] of Object.entries(files)) {
      await mkdir(dirname(join(project, path)), { recursive: true });
      await writeFile(join(project, path), contents);
    }

    return project;
  }

  it("previews the rename without writing", async () => {
    const project = await createProject();
    const before = await readTree(project);

    const { stdout, stderr, code } = await runCli(project, "rename", "cart.title", "basket.title");

    expect(code).toBe(0);
    expect(stdout).toContain("cart.title → basket.title");
    expect(stdout).toContain('line 1: "cart.title" → "basket.title"');
    expect(stdout).toContain("would rename cart.title to basket.title in 3 files");
    expect(stderr).toContain(
      `${join("src", "app.ts")}:2 builds keys under "cart." at runtime; check it by hand`
    );
    expect(await readTree(project)).toEqual(before);
  });

  it("renames the key in locale and source files, keeping each file's layout", async () => {
    const project = await createProject();

    await cli(project, ["rename", "cart", "basket", "--write"]);

    expect(await readFile(join(project, "locales", "en.json"), "utf8")).toBe(
      '{\n  "basket": {\n    "title": "Cart"\n  },\n  "summary": "$t(basket.title) total"\n}\n'
    );
    expect(await readFile(join(project, "locales", "de.json"), "utf8")).toBe(
      '{\n  "basket.title": "Warenkorb",\n  "summary": "$t(basket.title) gesamt"\n}\n'
    );
    expect(await readFile(join(project, "src", "app.ts"), "utf8")).toBe(
      't("basket.title");\nt(`basket.${id}`);\n'
    );
    await cli(project, ["missing"]);
  });

  it("changes nothing when the new key is taken in any file", async () => {
    const project = await createProject();
    await writeFile(
      join(project, "locales", "de.json"),
      '{\n  "cart.title": "Warenkorb",\n  "summary": "Summe"\n}\n'
    );
    const before = await readTree(project);

    const { stderr, code } = await runCli(project, "rename", "cart.title", "summary", "--write");

    expect(code).toBe(2);
    expect(stderr).toContain(`${join("locales", "de.json")}: summary is already taken`);
    expect(await readTree(project)).toEqual(before);
  });

  it("checks every file can be written before renaming in any", async () => {
    const project = await createProject();
    const before = await readTree(project);
    await chmod(join(project, "src"), 0o555);

    try {
      const { stderr, code } = await runCli(project, "rename", "cart", "basket", "--write");

      expect(code).toBe(2);
      expect(stderr).toContain("is not writable");
      expect(await readTree(project)).toEqual(before);
    } finally {
      await chmod(join(project, "src"), 0o755);
    }
  });

  it("asks for a namespace when the key is in several, and renames only that one", async () => {
    const project = await mkdtemp(join(tmpdir(), "locale-keysmith-"));
    const files: Record<string, string> = {
      "locale-keysmith.config.json": JSON.stringify({ roots: ["locales", "src"] }),
      "locales/en/account.json": '{\n  "title": "Account"\n}\n',
      "locales/en/home.json": '{\n  "title": "Home"\n}\n',
      "src/app.ts": 't("account:title"); t("home:title");\n'
    };

    for (const [path, contents] of Object.entries(files)) {
      await mkdir(dirname(join(project, path)), { recursive: true });
      await writeFile(join(project, path), contents);
    }

    const ambiguous = await runCli(project, "rename", "title", "heading", "--write");

    expect(ambiguous.code).toBe(2);
    expect(ambiguous.stderr).toContain('"title" is in more than one namespace (account, home); name one');

    await cli(project, ["rename", "account:title", "heading", "--write"]);

    expect(await readFile(join(project, "locales", "en", "account.json"), "utf8")).toBe(
      '{\n  "heading": "Account"\n}\n'
    );
    expect(await readFile(join(project, "locales", "en", "home.json"), "utf8")).toBe(
      '{\n  "title": "Home"\n}\n'
    );
    expect(await readFile(join(project, "src", "app.ts"), "utf8")).toBe(
      't("account:heading"); t("home:title");\n'
    );
  });

  it.each([
    [["nope", "other"], 'No locale file has the key "nope".'],
    [["cart", "cart"], "The new key is the same as the old one."],
    [["cart title", "basket"], '"cart title" is not a key such as "cart.title".']
  ])("rejects rename %j", async (args, message) => {
    const project = await createProject();
    const before = await readTree(project);

    const { stderr, code } = await runCli(project, "rename", ...args, "--write");

    expect(code).toBe(2);
    expect(stderr).toContain(message);
    expect(await readTree(project)).toEqual(before);
  });
});

describe("cli required locales", () => {
  async function createNamespacedProject(): Promise<string> {
    const project = await mkdtemp(join(tmpdir(), "locale-keysmith-"));
    const files: Record<string, string> = {
      "locale-keysmith.config.json": JSON.stringify({ roots: ["locales", "src"], locales: ["en", "de"] }),
      "locales/en/common.json": '{\n  "a": "Hello"\n}\n',
      "locales/de/common.json": '{\n  "a": "Hallo"\n}\n',
      "locales/en/checkout.json": '{\n  "pay": "Pay"\n}\n',
      "src/app.ts": 't("a"); t("pay");'
    };

    for (const [path, contents] of Object.entries(files)) {
      await mkdir(dirname(join(project, path)), { recursive: true });
      await writeFile(join(project, path), contents);
    }

    return project;
  }

  it("reports a translation file that does not exist", async () => {
    const project = await createNamespacedProject();
    const checkout = join("locales", "de", "checkout.json");

    const text = await cli(project, ["missing"], 1);
    const json = JSON.parse(await cli(project, ["missing", "--json"], 1)) as unknown;
    const health = await cli(project, ["health"], 1);

    expect(text).toContain(`no file: ${checkout} does not exist`);
    expect(json).toEqual({ missingFiles: [{ file: checkout, locale: "de" }], missing: [] });
    expect(health).toContain(`missing-file de ${checkout}`);
    expect(health).toContain("1 issue found.");
  });

  it("reports a missing source file even though its translations exist", async () => {
    const project = await createNamespacedProject();
    await writeFile(join(project, "locales", "de", "checkout.json"), '{\n  "pay": "Bezahlen"\n}\n');
    await writeFile(join(project, "locales", "de", "account.json"), '{\n  "title": "Konto"\n}\n');
    const account = join("locales", "en", "account.json");

    const missing = await runCli(project, "missing", "--json");
    const health = JSON.parse(await cli(project, ["health", "--json"], 1)) as { issues: unknown[] };

    expect(missing.code).toBe(1);
    expect(JSON.parse(missing.stdout)).toEqual({
      missingFiles: [{ file: account, locale: "en" }],
      missing: []
    });
    expect(health.issues).toEqual([{ type: "missing-file", file: account, locale: "en" }]);
  });

  it("only warns about a set without a source file when no locales are required", async () => {
    const project = await createNamespacedProject();
    await writeFile(
      join(project, "locale-keysmith.config.json"),
      JSON.stringify({ roots: ["locales", "src"] })
    );
    await writeFile(join(project, "locales", "de", "checkout.json"), '{\n  "pay": "Bezahlen"\n}\n');
    await writeFile(join(project, "locales", "de", "account.json"), '{\n  "title": "Konto"\n}\n');

    const { stderr, code } = await runCli(project, "missing");

    expect(code).toBe(0);
    expect(stderr).toContain('no "en" file to compare against');
  });

  it("is satisfied once every locale has its file", async () => {
    const project = await createNamespacedProject();
    await writeFile(join(project, "locales", "de", "checkout.json"), '{\n  "pay": "Bezahlen"\n}\n');

    expect(await cli(project, ["health"])).toContain("All locale files are healthy.");
  });
});

describe("cli why", () => {
  it("shows where a key is used, and exits 1 for an unused one", async () => {
    const project = await createHealthyProject();
    await writeFile(
      join(project, "locales", "en.json"),
      JSON.stringify({ brand: "Acme", greeting: { hello: "Hello $t(brand)" }, old: "Old", debug: "Debug" })
    );
    await writeFile(
      join(project, "locale-keysmith.config.json"),
      JSON.stringify({ translationFiles: ["locales/*.json"], src: ["src/**/*.ts"], ignoreKeys: ["debug"] })
    );
    await writeFile(join(project, "src", "app.ts"), '// greeting\nt("greeting.hello");\n');

    const hello = await cli(project, ["why", "greeting.hello"]);
    const brand = await cli(project, ["why", "brand"]);
    const old = await cli(project, ["why", "old"], 1);
    const debug = await cli(project, ["why", "debug"]);
    const json = JSON.parse(await cli(project, ["why", "brand", "--json"])) as unknown;
    const missing = await runCli(project, "why", "nope");

    expect(hello).toContain(`referenced directly:\n    ${join("src", "app.ts")}:2`);
    expect(brand).toContain(`${join("locales", "en.json")} (in greeting.hello)`);
    expect(old).toContain("not used: nothing references it, so remove-unused would delete it");
    expect(debug).toContain("matches ignoreKeys");
    expect(json).toEqual({
      results: [
        {
          file: join("locales", "en.json"),
          key: "brand",
          used: true,
          ignored: false,
          reasons: [
            {
              kind: "direct",
              via: "brand",
              references: [{ file: join("locales", "en.json"), from: "greeting.hello" }]
            }
          ]
        }
      ]
    });
    expect(missing.code).toBe(2);
    expect(missing.stderr).toContain('"nope" is not a key in any "en" locale file.');
  });

  it("resolves a namespaced key against its own namespace", async () => {
    const project = await mkdtemp(join(tmpdir(), "locale-keysmith-"));
    const files: Record<string, string> = {
      "locale-keysmith.config.json": JSON.stringify({ roots: ["locales", "src"] }),
      "locales/en/account.json": '{ "title": "Account" }',
      "locales/en/home.json": '{ "title": "Home" }',
      "src/app.ts": 't("account:title");'
    };

    for (const [path, contents] of Object.entries(files)) {
      await mkdir(dirname(join(project, path)), { recursive: true });
      await writeFile(join(project, path), contents);
    }

    const both = await cli(project, ["why", "title"], 1);
    const account = await cli(project, ["why", "account:title"]);

    expect(both).toContain(`title (${join("locales", "en", "account.json")})\n  referenced directly`);
    expect(both).toContain(`title (${join("locales", "en", "home.json")})\n  not used`);
    expect(account).not.toContain("home.json");
  });
});

describe("cli usage errors", () => {
  it("never writes when --dry-run and --write are both given", async () => {
    const project = await createProjectCopy();
    const before = await readTree(project);

    const { stderr, code } = await runCli(project, "remove-unused", "--dry-run", "--write");

    expect(code).toBe(2);
    expect(stderr).toContain("'--write' cannot be used with option '--dry-run'");
    expect(await readTree(project)).toEqual(before);
  });

  it.each([
    [[","], "Name at least one locale"],
    [["de,xx!"], '"xx!" is not a locale code'],
    [[], 'Name the target locales with --to, or list them in "locales"']
  ])("rejects translate --to %j before doing any work", async (to, message) => {
    const project = await createProjectCopy();
    const { stdout, stderr, code } = await runCli(
      project,
      "translate",
      ...to.flatMap((value) => ["--to", value])
    );

    expect(code).toBe(2);
    expect(stderr).toContain(message);
    expect(stdout).toBe("");
  });

  it.each([
    [["--write"], "--write only works together with --fill."],
    [["--fill", "source", "--json"], "'--fill <value>' cannot be used with option '--json'"],
    [["--fill", "copy"], "Allowed choices are source, empty."]
  ])("rejects missing %j without writing", async (args, message) => {
    const project = await createProjectCopy();
    const before = await readTree(project);

    const { stderr, code } = await runCli(project, "missing", ...args);

    expect(code).toBe(2);
    expect(stderr).toContain(message);
    expect(await readTree(project)).toEqual(before);
  });

  it("exits 2 for an unknown command and 0 for --help", async () => {
    const project = await createProjectCopy();

    expect((await runCli(project, "bogus")).code).toBe(2);
    expect(await cli(project, ["--help"])).toContain("Usage: locale-keysmith");
  });
});

describe("cli init", () => {
  it("writes a config that the other commands pick up", async () => {
    const project = await createProjectCopy();
    await rm(join(project, "locale-keysmith.config.json"));

    const init = await runCli(project, "init");
    const config = JSON.parse(
      await readFile(join(project, "locale-keysmith.config.json"), "utf8")
    ) as unknown;
    const scan = await runCli(project, "scan", "--json");

    expect(init.code).toBe(0);
    expect(init.stdout).toContain("Found 2 locale files (de, en).");
    expect(config).toEqual({ sourceLocale: "en", roots: ["locales", "src"], ignoreKeys: [] });
    expect((JSON.parse(scan.stdout) as { files: unknown[] }).files).toHaveLength(2);
  });

  it("refuses to overwrite an existing config without --force", async () => {
    const project = await createProjectCopy();
    const configPath = join(project, "locale-keysmith.config.json");
    const before = await readFile(configPath, "utf8");

    const refused = await runCli(project, "init");
    expect(refused.code).toBe(2);
    expect(refused.stderr).toContain("already exists. Use --force");
    expect(await readFile(configPath, "utf8")).toBe(before);

    const forced = await runCli(project, "init", "--force");
    expect(forced.code).toBe(0);
    expect(await readFile(configPath, "utf8")).not.toBe(before);
  });
});
