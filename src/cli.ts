#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, relative } from "node:path";
import { stripVTControlCharacters } from "node:util";
import chalk from "chalk";
import { Command, CommanderError, InvalidArgumentError, Option } from "commander";
import {
  absentLocaleFiles,
  healthIssues,
  pluralFallbackKey,
  missingKeys,
  missingLocaleFiles,
  removableKeys,
  unusedKeys
} from "@/checks";
import type { HealthIssue } from "@/checks";
import { formatAnnotation, keyLine } from "@/annotations";
import type { Annotation } from "@/annotations";
import { CONFIG_FILENAME, loadConfig } from "@/config";
import { globFiles } from "@/glob";
import { detectConfig } from "@/init";
import { filterIgnoredKeys, flattenKeys, getValueByPath, setValueByKeyChain, sortObjectKeys } from "@/keys";
import {
  assertReplaceable,
  assertWritable,
  readLocaleFile,
  replaceTextFile,
  writeLocaleFile
} from "@/parser";
import { applyChanges, planRemoval, planSort } from "@/plan";
import type { FileChange } from "@/plan";
import { isLocaleCode, localeFilePath, parseLocalePath } from "@/locale-path";
import { planLocaleRename, renameInSource, renamedKey } from "@/rename";
import { groupLocaleFiles, loadLocaleFiles, scanTranslationFiles } from "@/scanner";
import type { LocaleGroup } from "@/scanner";
import { planTranslation, translateMissingKeys } from "@/translate";
import type { TranslationResult } from "@/translate";
import type { LocaleFile, LocaleLintConfig } from "@/types";
import { collectCatalogUsage, explainKeyUsage, findKeyUsage, usageInNamespace } from "@/usage";
import type { KeyUsage, UsageReason } from "@/usage";

// 1 = the check found issues (missing/unused keys, unhealthy files); 2 = the command itself
// failed (bad options or config, unreadable file, API error), so CI can tell the two apart.
const EXIT_ISSUES = 1;
const EXIT_ERROR = 2;

// Resolves to the package root from both src/cli.ts (tsx) and dist/cli.js (published).
const { version } = createRequire(import.meta.url)("../package.json") as { version: string };

const program = new Command();

program
  .name("locale-keysmith")
  .description("Sort, audit, clean, and translate locale files")
  .version(version)
  // Throw instead of exiting, so usage errors get EXIT_ERROR rather than Commander's 1.
  .exitOverride();

program
  .command("init")
  .description(`Create a starter ${CONFIG_FILENAME} from the locale files in this project`)
  .option("--force", "Overwrite an existing config file")
  .action(async (options: { force?: boolean }) => {
    const path = join(process.cwd(), CONFIG_FILENAME);

    if (existsSync(path) && !options.force) {
      throw new Error(`${CONFIG_FILENAME} already exists. Use --force to overwrite it.`);
    }

    const { config, localeFiles, locales } = await detectConfig();
    const content = `${JSON.stringify(config, null, 2)}\n`;
    writeFileSync(path, content);

    if (localeFiles.length === 0) {
      console.warn(
        chalk.yellow("No locale files found; wrote the defaults. Edit roots to point at your locale files.")
      );
    } else {
      const count = `${localeFiles.length} locale file${localeFiles.length === 1 ? "" : "s"}`;
      console.log(`Found ${count} (${locales.join(", ")}).`);
    }

    console.log(`Wrote ${CONFIG_FILENAME}:\n${content}`);
    console.log(`Next: run ${chalk.bold("locale-keysmith health")} to check your locale files.`);
  });

program
  .command("scan")
  .description("Find translation files")
  .option("--json", "Print the result as JSON")
  .action(async (options: { json?: boolean }) => {
    const { localeFiles, skipped } = await scanTranslationFiles();
    const files = localeFiles.map(readLocaleFile);

    if (options.json) {
      printJson({
        files: files.map((file) => ({
          path: relativePath(file.path),
          locale: file.locale,
          namespace: parseLocalePath(file.path)?.namespace,
          format: file.format
        })),
        skipped: skipped.map(relativePath)
      });

      return;
    }

    if (files.length === 0) {
      console.log(chalk.yellow("No locale files found."));
    }

    for (const file of files) {
      console.log(`${chalk.green(file.locale)} ${relativePath(file.path)}`);
    }

    // Explains why a file someone expected to see is missing from the list above.
    if (skipped.length > 0) {
      console.log(
        chalk.dim(
          `\nSkipped ${skipped.length} file${skipped.length === 1 ? "" : "s"} whose name or folder is not a locale code:`
        )
      );

      for (const path of skipped) {
        console.log(chalk.dim(`  ${relativePath(path)}`));
      }
    }
  });

program
  .command("sort")
  .description("Sort locale keys alphabetically")
  .option("--write", "Write changes to disk")
  .action(async (options: { write?: boolean }) => {
    const changes = planSort(await loadLocaleFiles());

    if (changes.length === 0) {
      console.log(chalk.green("All locale files are already sorted."));

      return;
    }

    if (options.write) {
      assertChangesWritable(changes);
      applyChanges(changes, saveFile);
    }

    for (const { file } of changes) {
      console.log(`${options.write ? "sorted" : "would sort"} ${file.path}`);
    }
  });

program
  .command("missing")
  .description(
    "Find keys missing from non-source locales, and files missing for the configured locales (exits 1 when any are missing)"
  )
  .option("--json", "Print the result as JSON")
  .addOption(
    new Option("--fill <value>", "Add the missing keys with the source text or an empty string")
      .choices(["source", "empty"])
      .conflicts("json")
  )
  .option("--write", "Write the filled keys to disk (with --fill)")
  .addOption(githubOption().conflicts(["json", "fill"]))
  .action(async (options: { json?: boolean; fill?: FillValue; write?: boolean; github?: boolean }) => {
    if (options.write && !options.fill) {
      throw new Error("--write only works together with --fill.");
    }

    const config = loadConfig();
    const { groups, orphans } = await loadAllGroups(config.sourceLocale);

    if (options.fill) {
      fillMissingKeys(groups, orphans, config, options.fill, Boolean(options.write));

      return;
    }

    const absent = missingLocaleFiles(groups, orphans, config);
    const results = groups.flatMap(({ source, targets }) => {
      const sourceKeys = filterIgnoredKeys(flattenKeys(source.data), config.ignoreKeys);

      return targets.map((file) => ({
        source,
        file,
        missing: missingKeys(sourceKeys, file, config.ignoreKeys)
      }));
    });

    if (absent.length > 0 || results.some((result) => result.missing.length > 0)) {
      process.exitCode = EXIT_ISSUES;
    }

    if (options.json) {
      printJson({
        missingFiles: absent.map((file) => ({ file: relativePath(file.path), locale: file.locale })),
        missing: results.flatMap(({ file, missing }) =>
          missing.map((key) => ({ file: relativePath(file.path), locale: file.locale, key }))
        )
      });

      return;
    }

    for (const file of absent) {
      console.log(chalk.bold(label(file, groups)));
      console.log(chalk.red(`  no file: ${relativePath(file.path)} does not exist`));
    }

    for (const { file, missing } of results) {
      console.log(chalk.bold(label(file, groups)));

      if (missing.length === 0) {
        console.log(chalk.green("  no missing keys"));
        continue;
      }

      for (const key of missing) {
        console.log(`  ${key}`);
      }
    }

    if (options.github) {
      printAnnotations([
        ...absent.map((file) => ({
          level: "error" as const,
          title: "locale-keysmith missing-file",
          message: `${relativePath(file.path)} does not exist`
        })),
        ...results.flatMap(({ source, file, missing }) =>
          missing.map((key) => ({
            level: "error" as const,
            title: "locale-keysmith missing",
            message: `missing ${label(file, groups)} ${key}`,
            file: source.path,
            line: sourceLine(source, key)
          }))
        )
      ]);
    }
  });

program
  .command("unused")
  .description("Find translation keys not used in source files (exits 1 when any are unused)")
  .option("--json", "Print the result as JSON")
  .addOption(githubOption().conflicts("json"))
  .action(async (options: { json?: boolean; github?: boolean }) => {
    const config = loadConfig();
    const groups = await loadGroups(config.sourceLocale);
    const usage = await loadUsage(groups, config);
    const results = groups.map(({ source }) => ({
      source,
      unused: unusedKeys(source, config.ignoreKeys, usage)
    }));
    const total = results.reduce((sum, result) => sum + result.unused.length, 0);

    if (total > 0) {
      process.exitCode = EXIT_ISSUES;
    }

    if (options.json) {
      printJson({
        unused: results.flatMap(({ source, unused }) =>
          unused.map((key) => ({ file: relativePath(source.path), key }))
        )
      });

      return;
    }

    for (const { source, unused } of results) {
      if (groups.length > 1 && unused.length > 0) {
        console.log(chalk.bold(relativePath(source.path)));
      }

      for (const key of unused) {
        console.log(groups.length > 1 ? `  ${key}` : key);
      }
    }

    if (total === 0) {
      console.log(chalk.green("No unused keys found."));
    }

    if (options.github) {
      printAnnotations(
        results.flatMap(({ source, unused }) =>
          unused.map((key) => ({
            level: "error" as const,
            title: "locale-keysmith unused",
            message: `unused ${key}`,
            file: source.path,
            line: keyLine(source, key)
          }))
        )
      );
    }
  });

program
  .command("health")
  .description(
    "Report unsorted files, duplicate/missing/extra/unused keys, empty values and type mismatches (exits non-zero on any issue)"
  )
  .option("--json", "Print the result as JSON")
  .addOption(githubOption().conflicts("json"))
  .action(async (options: { json?: boolean; github?: boolean }) => {
    const config = loadConfig();
    const { groups, orphans } = await loadAllGroups(config.sourceLocale);
    const issues = healthIssues(groups, config, await loadUsage(groups, config), orphans);

    if (issues.length > 0) {
      process.exitCode = EXIT_ISSUES;
    }

    if (options.json) {
      printJson({
        healthy: issues.length === 0,
        issueCount: issues.length,
        issues: issues.map((issue) => ({
          type: issue.type,
          file: relativePath(issue.file.path),
          locale: issue.file.locale,
          key: issue.key,
          sourceType: issue.kinds?.source,
          targetType: issue.kinds?.target,
          missingPlaceholders: issue.placeholders?.missing,
          unexpectedPlaceholders: issue.placeholders?.unexpected
        }))
      });

      return;
    }

    for (const issue of issues) {
      console.log(formatIssue(issue, groups));
    }

    if (options.github) {
      printAnnotations(issues.map((issue) => issueAnnotation(issue, groups)));
    }

    if (issues.length === 0) {
      console.log(chalk.green("All locale files are healthy."));

      return;
    }

    console.log(chalk.bold(`\n${issues.length} issue${issues.length === 1 ? "" : "s"} found.`));
  });

program
  .command("remove-unused")
  .description("Remove unused translation keys from all locale files")
  .option("--dry-run", "Preview changes without writing to disk")
  .addOption(new Option("--write", "Write changes to disk").conflicts("dryRun"))
  .action(async (options: { dryRun?: boolean; write?: boolean }) => {
    const config = loadConfig();
    const groups = await loadGroups(config.sourceLocale);
    const usage = await loadUsage(groups, config, { required: true });
    const changes: FileChange[] = [];
    let total = 0;

    for (const group of groups) {
      const unused = unusedKeys(group.source, config.ignoreKeys, usage);

      if (unused.length === 0) {
        continue;
      }

      total += unused.length;

      if (groups.length > 1) {
        console.log(chalk.bold(relativePath(group.source.path)));
      }

      // List every key so a deletion can be reviewed (and diffed against `unused`).
      for (const key of unused) {
        console.log(`  ${key}`);
      }

      // Only files that translate this source, never unrelated locale files.
      const keys = removableKeys(group.source, config.ignoreKeys, usage);
      changes.push(...planRemoval([group.source, ...group.targets], keys));
    }

    if (total === 0) {
      console.log(chalk.green("No unused keys found."));

      return;
    }

    if (options.write) {
      assertChangesWritable(changes);
      applyChanges(changes, saveFile);
    }

    const verb = options.write ? "removed" : "would remove";

    for (const { file, removed } of changes.filter((change) => change.removed.length > 0)) {
      const count = `${removed.length} key${removed.length === 1 ? "" : "s"}`;
      console.log(chalk.dim(`${verb} ${count} from ${relativePath(file.path)}`));
    }

    console.log(`${verb} ${total} unused keys`);
  });

program
  .command("translate")
  .description("Translate missing keys from the source locale")
  .option(
    "--to <locales>",
    "Comma-separated target locales (default: locales from the config)",
    parseLocaleList
  )
  .option("--from <locale>", "Source locale (default: sourceLocale from the config)", parseLocale)
  .option("--write", "Write changes to disk")
  .action(async (options: { to?: string[]; from?: string; write?: boolean }) => {
    const config = loadConfig();
    const to = options.to ?? config.locales;

    if (to.length === 0) {
      throw new Error('Name the target locales with --to, or list them in "locales" in the config.');
    }

    const groups = await loadGroups(options.from ?? config.sourceLocale);
    const jobs = groups.flatMap(({ source, targets }) =>
      to
        .filter((locale) => locale !== source.locale)
        .map((locale) => ({
          source,
          locale,
          target: targets.find((file) => file.locale === locale) ?? createEmptyLocaleFile(source, locale)
        }))
    );

    // Every destination is checked before the first request, so a bad one costs nothing.
    for (const { target } of jobs) {
      assertWritable(target, { root: process.cwd() });
    }

    for (const { source, locale, target } of jobs) {
      const name = label(target, groups);
      const sourceKeys = filterIgnoredKeys(flattenKeys(source.data), config.ignoreKeys);
      const missing = missingKeys(sourceKeys, target, config.ignoreKeys);
      const plan = planTranslation(source.data, target.data, missing);

      for (const { key, reason } of plan.conflicts) {
        console.warn(chalk.yellow(`${name}: skipped ${key} (${reason})`));
      }

      if (missing.length === 0) {
        console.log(chalk.green(`${name}: no missing keys`));
        continue;
      }

      if (!options.write) {
        console.log(`${name}: would translate ${plan.entries.length} keys`);
        continue;
      }

      const keys = plan.entries.map((entry) => entry.key);

      // Saves whatever has been translated so far; also runs when a request fails midway,
      // so a rerun only has to translate the remaining keys.
      const save = (): number => {
        const translated = keys.filter((key) => getValueByPath(target.data, key) !== undefined).length;

        if (translated > 0) {
          target.data = sortObjectKeys(target.data);
          saveFile(target);
        }

        return translated;
      };

      let result: TranslationResult;

      try {
        result = await translateMissingKeys({ source, target, targetLanguage: locale, keys });
      } catch (error) {
        console.log(`${name}: saved ${save()} translated keys before the error`);
        throw error;
      }

      console.log(`${name}: translated ${save()} keys`);

      for (const key of result.skipped) {
        console.warn(chalk.yellow(`${name}: skipped ${key} (the translation did not keep its placeholders)`));
      }
    }
  });

program
  .command("rename")
  .description("Rename a key, with the keys under it and its plural forms, in locale and source files")
  .argument(
    "<from>",
    "The key to rename, e.g. cart.title, or shop:cart.title for one namespace",
    parseNamespacedKey
  )
  .argument("<to>", "Its new name, e.g. basket.title", parseKey)
  .option("--write", "Write changes to disk")
  .action(async (from: string, to: string, options: { write?: boolean }) => {
    if (from.slice(from.indexOf(":") + 1) === to) {
      throw new Error("The new key is the same as the old one.");
    }

    const config = loadConfig();
    const root = process.cwd();
    const files = await loadLocaleFiles();
    const [namespace, key] = from.includes(":") ? from.split(":") : [undefined, from];
    const namespaces = [
      ...new Set(
        files
          .filter((file) => flattenKeys(file.data).some((name) => renamedKey(name, key, to) !== undefined))
          .map((file) => parseLocalePath(file.path)?.namespace)
      )
    ];

    if (namespaces.length === 0 || (namespace !== undefined && !namespaces.includes(namespace))) {
      throw new Error(`No locale file has the key "${from}".`);
    }

    if (namespace === undefined && namespaces.length > 1) {
      throw new Error(
        `"${key}" is in more than one namespace (${namespaces.join(", ")}); name one, as in ${namespaces[0]}:${key}.`
      );
    }

    const scope = { namespace: namespace ?? namespaces[0], bareKeys: namespaces.length === 1 };
    const plans = files.map((file) => planLocaleRename(file, key, to, scope));

    const collisions = plans.flatMap(({ file, collisions }) =>
      collisions.map((key) => `  - ${relativePath(file.path)}: ${key} is already taken`)
    );

    if (collisions.length > 0) {
      throw new Error(`Cannot rename ${from} to ${to}; nothing was changed:\n${collisions.join("\n")}`);
    }

    const locales = plans.filter((plan) => plan.keys.length > 0 || plan.nested.length > 0);
    const sources = (await globFiles(config.src, root, { confineTo: root })).map((path) => {
      const original = readFileSync(path, "utf8");

      return { path, original, ...renameInSource(original, key, to, scope) };
    });
    const edited = sources.filter((source) => source.edits.length > 0);

    if (options.write) {
      for (const { file } of locales) {
        assertWritable(file, { root });
      }

      for (const { path } of edited) {
        assertReplaceable(path, { root });
      }

      // A file changed since it was read would stop the rename halfway, so all are checked first.
      for (const { path, original } of [...locales.map(({ file }) => file), ...edited]) {
        if (original !== undefined && readFileSync(path, "utf8") !== original) {
          throw new Error(
            `${relativePath(path)} changed on disk while the command was running; nothing was renamed.`
          );
        }
      }
    }

    for (const plan of locales) {
      console.log(chalk.bold(relativePath(plan.file.path)));

      for (const [key, next] of plan.keys) {
        console.log(`  ${key} → ${next}`);
      }

      for (const key of plan.nested) {
        console.log(`  $t() reference in ${key}`);
      }

      if (options.write) {
        plan.file.data = plan.data;
        saveFile(plan.file);
      }
    }

    for (const source of edited) {
      console.log(chalk.bold(relativePath(source.path)));

      for (const { line, before, after } of source.edits) {
        console.log(`  line ${line}: ${before} → ${after}`);
      }

      if (options.write) {
        replaceTextFile(source.path, source.content, source.original, { root });
      }
    }

    for (const { file, leftAlone } of plans) {
      for (const key of leftAlone) {
        console.warn(
          chalk.yellow(`${relativePath(file.path)}: left ${key}; rename it too if it is a context form`)
        );
      }
    }

    for (const { path, warnings } of sources) {
      for (const { line, message } of warnings) {
        console.warn(chalk.yellow(`${relativePath(path)}:${line} ${message}; check it by hand`));
      }
    }

    const count = `${locales.length + edited.length} file${locales.length + edited.length === 1 ? "" : "s"}`;
    console.log(
      options.write ? `renamed ${from} to ${to} in ${count}` : `would rename ${from} to ${to} in ${count}`
    );
  });

program
  .command("why")
  .description("Show where and how a key is used (exits 1 when nothing uses it)")
  .argument("<key>", "A key of the source locale, e.g. cart.title (or common:cart.title)")
  .option("--json", "Print the result as JSON")
  .action(async (input: string, options: { json?: boolean }) => {
    const config = loadConfig();
    const groups = await loadGroups(config.sourceLocale);
    const qualified = /^([A-Za-z0-9_-]+):(.+)$/.exec(input);
    const found = groups.flatMap(({ source }) => {
      const namespace = parseLocalePath(source.path)?.namespace;
      const keys = new Set(flattenKeys(source.data));

      if (keys.has(input)) {
        return [{ source, key: input, namespace }];
      }

      return qualified && qualified[1] === namespace && keys.has(qualified[2])
        ? [{ source, key: qualified[2], namespace }]
        : [];
    });

    if (found.length === 0) {
      throw new Error(`"${input}" is not a key in any "${config.sourceLocale}" locale file.`);
    }

    const usage = await loadUsage(groups, config, { references: true });
    const results = found.map(({ source, key, namespace }) => {
      const scoped = usageInNamespace(usage, namespace);

      return {
        source,
        key,
        ignored: filterIgnoredKeys([key], config.ignoreKeys).length === 0,
        reasons: explainKeyUsage(key, scoped).map((reason) => ({
          ...reason,
          references: scoped.references?.get(reason.via) ?? []
        }))
      };
    });

    if (results.some((result) => result.reasons.length === 0 && !result.ignored)) {
      process.exitCode = EXIT_ISSUES;
    }

    if (options.json) {
      printJson({
        results: results.map(({ source, key, ignored, reasons }) => ({
          file: relativePath(source.path),
          key,
          used: reasons.length > 0,
          ignored,
          reasons: reasons.map((reason) => ({
            ...reason,
            references: reason.references.map((reference) => ({
              ...reference,
              file: relativePath(reference.file)
            }))
          }))
        }))
      });

      return;
    }

    for (const { source, key, ignored, reasons } of results) {
      console.log(chalk.bold(`${key} (${relativePath(source.path)})`));

      for (const reason of reasons) {
        console.log(`  ${describeReason(reason)}:`);

        for (const reference of reason.references) {
          const where = reference.from === undefined ? `:${reference.line}` : ` (in ${reference.from})`;
          console.log(`    ${relativePath(reference.file)}${where}`);
        }
      }

      if (ignored) {
        console.log(chalk.dim("  matches ignoreKeys, so it is never reported or removed"));
      } else if (reasons.length === 0) {
        console.log(chalk.red("  not used: nothing references it, so remove-unused would delete it"));
      }
    }
  });

program.parseAsync().catch((error: unknown) => {
  if (error instanceof CommanderError) {
    // Commander has already printed the problem (or the help or version it was asked for).
    process.exitCode = error.exitCode === 0 ? 0 : EXIT_ERROR;

    return;
  }

  console.error(chalk.red(error instanceof Error ? error.message : String(error)));
  process.exitCode = EXIT_ERROR;
});

type SourcedGroup = LocaleGroup & { source: LocaleFile };

type FillValue = "source" | "empty";

/**
 * Adds each target's missing keys, with the source text or an empty string, creating the files
 * the configured `locales` call for. Keys are placed as `translate` places them; a key the
 * target cannot hold, or one with no source text, is skipped and left missing.
 */
function fillMissingKeys(
  groups: SourcedGroup[],
  orphans: LocaleGroup[],
  config: LocaleLintConfig,
  fill: FillValue,
  write: boolean
): void {
  const jobs = groups.flatMap(({ source, targets }) => {
    const sourceKeys = filterIgnoredKeys(flattenKeys(source.data), config.ignoreKeys);

    return [...targets, ...absentLocaleFiles({ source, targets }, config.locales)].map((target) => {
      const missing = missingKeys(sourceKeys, target, config.ignoreKeys);

      return { target, missing, plan: planTranslation(source.data, target.data, missing) };
    });
  });
  // A set of translations without its source file has nothing to copy from.
  const unfillable = missingLocaleFiles([], orphans, config);
  let left = unfillable.length;

  for (const file of unfillable) {
    console.log(
      chalk.red(
        `${file.locale}: no file: ${relativePath(file.path)} does not exist and has no source to fill it from`
      )
    );
  }

  if (write) {
    for (const { target } of jobs.filter(
      (job) => job.plan.entries.length > 0 || job.target.original === undefined
    )) {
      assertWritable(target, { root: process.cwd() });
    }
  }

  for (const { target, missing, plan } of jobs) {
    const name = label(target, groups);
    // A file the locales config calls for is created even when the source has nothing to copy.
    const created = target.original === undefined;
    const planned = new Set([...plan.entries, ...plan.conflicts].map(({ key }) => key));

    for (const { key, reason } of plan.conflicts) {
      console.warn(chalk.yellow(`${name}: skipped ${key} (${reason})`));
    }

    for (const key of missing.filter((key) => !planned.has(key))) {
      console.warn(chalk.yellow(`${name}: skipped ${key} (the source has no text to copy)`));
    }

    if (missing.length === 0 && !created) {
      console.log(chalk.green(`${name}: no missing keys`));
      continue;
    }

    left += write ? missing.length - plan.entries.length : missing.length + (created ? 1 : 0);

    if (plan.entries.length === 0 && !created) {
      continue;
    }

    const count = `${plan.entries.length} key${plan.entries.length === 1 ? "" : "s"}`;
    const where = relativePath(target.path);

    if (!write) {
      console.log(`${name}: would ${created ? `create ${where} with` : "fill"} ${count}`);
      continue;
    }

    for (const { chain, text } of plan.entries) {
      setValueByKeyChain(target.data, chain, fill === "source" ? text : "");
    }

    target.data = sortObjectKeys(target.data);
    saveFile(target);
    console.log(`${name}: ${created ? `created ${where} with` : "filled"} ${count}`);
  }

  if (left > 0) {
    process.exitCode = EXIT_ISSUES;
  }
}

/** Locale files grouped by what they translate; groups without a source file are skipped. */
async function loadGroups(sourceLocale: string): Promise<SourcedGroup[]> {
  return (await loadAllGroups(sourceLocale)).groups;
}

/** The groups with a source file, and the `orphans` without one (whose keys are not compared). */
async function loadAllGroups(
  sourceLocale: string
): Promise<{ groups: SourcedGroup[]; orphans: LocaleGroup[] }> {
  const all = groupLocaleFiles(await loadLocaleFiles(), sourceLocale);
  const groups = all.filter((group): group is SourcedGroup => group.source !== undefined);
  const orphans = all.filter((group) => group.source === undefined);

  if (groups.length === 0) {
    throw new Error(`Source locale "${sourceLocale}" was not found.`);
  }

  for (const group of orphans) {
    const where = relativePath(group.id);
    console.warn(chalk.yellow(`skipped ${where}: no "${sourceLocale}" file to compare against`));
  }

  return { groups, orphans };
}

function parseLocale(value: string): string {
  const locale = value.trim();

  if (!isLocaleCode(locale)) {
    throw new InvalidArgumentError(`"${locale}" is not a locale code such as "de" or "pt-BR".`);
  }

  return locale;
}

function parseKey(value: string): string {
  const key = value.trim();

  if (!/^[A-Za-z0-9_$-]+(?:\.[A-Za-z0-9_$-]+)*$/.test(key)) {
    throw new InvalidArgumentError(`"${key}" is not a key such as "cart.title".`);
  }

  return key;
}

function parseNamespacedKey(value: string): string {
  const [namespace, key] = value.trim().split(/:(.*)/s);

  if (key === undefined) {
    return parseKey(namespace);
  }

  if (!/^[A-Za-z0-9_-]+$/.test(namespace)) {
    throw new InvalidArgumentError(
      `"${value.trim()}" is not a key such as "cart.title" or "shop:cart.title".`
    );
  }

  return `${namespace}:${parseKey(key)}`;
}

function parseLocaleList(value: string): string[] {
  const locales = value
    .split(",")
    .map((locale) => locale.trim())
    .filter(Boolean);

  if (locales.length === 0) {
    throw new InvalidArgumentError('Name at least one locale, e.g. "de" or "de,fr".');
  }

  return [...new Set(locales.map(parseLocale))];
}

/** Checks every file of a plan before the first write, so a plan is applied whole or not at all. */
function assertChangesWritable(changes: FileChange[]): void {
  for (const { file } of changes) {
    assertWritable(file, { root: process.cwd() });
  }
}

/** Writes a locale file; writes never leave the project directory. */
function saveFile(file: LocaleFile): void {
  writeLocaleFile(file, { root: process.cwd() });
}

function printJson(value: unknown): void {
  console.log(JSON.stringify(value, null, 2));
}

function relativePath(path: string): string {
  return relative(process.cwd(), path);
}

/** The locale, plus the file path when there is more than one group to tell apart. */
function label(file: LocaleFile, groups: LocaleGroup[]): string {
  return groups.length > 1 ? `${file.locale} (${relativePath(file.path)})` : file.locale;
}

function githubOption(): Option {
  return new Option("--github", "Also report each problem as a GitHub Actions annotation");
}

function printAnnotations(annotations: Annotation[]): void {
  for (const annotation of annotations) {
    console.log(formatAnnotation(annotation));
  }
}

/** Where a source key is written; a plural form the source lacks points at its `_other` form. */
function sourceLine(source: LocaleFile, key: string): number | undefined {
  const fallback = pluralFallbackKey(key);

  return keyLine(source, key) ?? (fallback === undefined ? undefined : keyLine(source, fallback));
}

/** A missing key is shown on the source file, where its text is; other issues on their own file. */
function issueAnnotation(issue: HealthIssue, groups: SourcedGroup[]): Annotation {
  const annotation: Annotation = {
    level: ["unsorted", "empty", "untranslated"].includes(issue.type) ? "warning" : "error",
    title: `locale-keysmith ${issue.type}`,
    message: stripVTControlCharacters(formatIssue(issue, groups))
  };
  const source = groups.find((group) => group.targets.includes(issue.file))?.source;

  if (issue.type === "missing-file") {
    return annotation;
  }

  if (issue.type === "missing" && source && issue.key) {
    return { ...annotation, file: source.path, line: sourceLine(source, issue.key) };
  }

  return {
    ...annotation,
    file: issue.file.path,
    line: issue.key ? keyLine(issue.file, issue.key) : undefined
  };
}

function describePlaceholders({ placeholders }: HealthIssue): string {
  const parts = [
    placeholders?.missing.length ? `missing ${placeholders.missing.join(" ")}` : "",
    placeholders?.unexpected.length ? `unexpected ${placeholders.unexpected.join(" ")}` : ""
  ];

  return parts.filter(Boolean).join("; ");
}

function describeReason({ kind, via }: UsageReason): string {
  switch (kind) {
    case "direct":
      return "referenced directly";
    case "object":
      return `read as part of "${via}"`;
    case "dynamic":
      return `under "${via}", where keys are built at runtime`;
    case "plural-or-context":
      return `a plural or context form of "${via}"`;
  }
}

function formatIssue(issue: HealthIssue, groups: LocaleGroup[]): string {
  const name = label(issue.file, groups);

  switch (issue.type) {
    case "unsorted":
      return `${chalk.yellow("unsorted")} ${issue.file.path}`;
    case "unused":
      return `${chalk.red("unused")} ${issue.key}${groups.length > 1 ? ` (${relativePath(issue.file.path)})` : ""}`;
    case "type-mismatch":
      return `${chalk.red("type-mismatch")} ${name} ${issue.key} (${issue.kinds?.source} in the source, ${issue.kinds?.target} here)`;
    case "empty":
      return `${chalk.yellow("empty")} ${name} ${issue.key}`;
    case "untranslated":
      return `${chalk.yellow("untranslated")} ${name} ${issue.key}`;
    case "placeholder":
      return `${chalk.red("placeholder")} ${name} ${issue.key} (${describePlaceholders(issue)})`;
    case "missing-file":
      return `${chalk.red("missing-file")} ${issue.file.locale} ${relativePath(issue.file.path)}`;
    default:
      return `${chalk.red(issue.type)} ${name} ${issue.key}`;
  }
}

/** Key usage in the source files and, through `$t()` nesting, in the locale files themselves. */
async function loadUsage(
  groups: SourcedGroup[],
  config: LocaleLintConfig,
  { required = false, references = false } = {}
): Promise<KeyUsage> {
  const usage = await findKeyUsage(process.cwd(), { references });

  if (usage.files === 0) {
    const message = `No source files match ${config.src.join(", ")}, so every key would look unused. Check "roots" or "src" in ${CONFIG_FILENAME}.`;

    if (required) {
      throw new Error(message);
    }

    console.warn(chalk.yellow(message));
  }

  for (const file of groups.flatMap((group) => [group.source, ...group.targets])) {
    collectCatalogUsage(file.data, usage, file.path);
  }

  return usage;
}

function createEmptyLocaleFile(source: LocaleFile, locale: string): LocaleFile {
  return {
    path: localeFilePath(source.path, locale),
    locale,
    format: source.format,
    data: {}
  };
}
