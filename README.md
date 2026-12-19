# locale-keysmith

[![npm](https://img.shields.io/npm/v/locale-keysmith)](https://www.npmjs.com/package/locale-keysmith)
[![Test](https://github.com/faysalakash/locale-keysmith/actions/workflows/test.yml/badge.svg)](https://github.com/faysalakash/locale-keysmith/actions/workflows/test.yml)
[![License: MIT](https://img.shields.io/npm/l/locale-keysmith)](LICENSE)

Keep your i18n locale files complete and tidy, from the command line or in CI.

locale-keysmith finds your locale files (JSON or YAML), compares every translation with the
source language, and checks which keys your code still uses. It can then sort the files,
delete unused keys, and fill in missing translations with Google Translate or a copy of the
source text.

- **Audit:** one `health` command reports missing, extra, unused, duplicate and empty keys,
  type mismatches, broken placeholders, missing files and unsorted files.
- **Clean up:** `sort`, `remove-unused` and `rename` rewrite files while keeping their indentation, line
  endings and YAML comments.
- **Translate:** fill missing keys via Google Translate, with `{{placeholders}}`, ICU messages
  and `<0>tags</0>` kept intact, or offline with the source text or an empty string.
- **CI-ready:** `--json` output, GitHub annotations on the lines at fault, and exit codes that tell "issues found" apart from "the check
  itself failed".
- **Zero config:** works out of the box for a `src` folder; `init` writes a config for
  anything else.

## Works with

locale-keysmith is built around **i18next** conventions, as used by react-i18next,
next-i18next and i18next-http-backend: plural suffixes (`_one`, `_other`, ...), context,
namespaces and `keyPrefix` are all understood.

**vue-i18n** works too: `$t`, `$tc`, `$te` and `$tm` calls, `<i18n-t keypath="...">`,
`v-t="'key'"` and `v-t="{ path: 'key' }"` count as usage, and linked messages
(`"@:brand app"`, `"@.lower:(menu.title)"`) keep the keys they link to. Plural messages such as
`"no apples | one apple | {count} apples"` are compared by which placeholders they use, so a
language with one form (`"{count} 個"`) is not reported.

Other libraries that keep translations in JSON/YAML key files and read them with `t("key")`
work for the key checks, but `_one`/`_other` plural keys are checked by i18next's rules.

## Install

```bash
npm install --save-dev locale-keysmith
# or: pnpm add -D locale-keysmith
# or: yarn add -D locale-keysmith
```

Or run it without installing anything: `npx locale-keysmith health`.

Requires Node.js 22.12 or newer.

## Quick start

```bash
npx locale-keysmith init     # optional: write a config based on the locale files found
npx locale-keysmith scan     # see which locale files are detected
npx locale-keysmith health   # report everything that needs attention
```

By default everything is scanned under the `src` folder. To look elsewhere, run `init` or add
a config file (see [Configuration](#configuration)).

## Commands

The examples use `npx locale-keysmith <command>`; with pnpm or yarn, `pnpm exec` or `yarn`
work the same way.

| Command         | What it does                                                                           |
| --------------- | -------------------------------------------------------------------------------------- |
| `init`          | Write a starter `locale-keysmith.config.json` for this project.                        |
| `scan`          | List the locale files that were found, with their inferred locale.                     |
| `health`        | Run every check below plus extra keys, empty values, type mismatches and placeholders. |
| `missing`       | List keys present in the source locale but missing from the others, or fill them in.   |
| `unused`        | List source-locale keys that no source file references.                                |
| `why <key>`     | Show where and how a key is used.                                                      |
| `sort`          | Sort every locale file's keys alphabetically (nested too).                             |
| `remove-unused` | Delete unused keys from every locale file.                                             |
| `rename`        | Rename a key in every locale file and in the code that uses it.                        |
| `translate`     | Fill missing keys in target locales via Google Translate.                              |

### `init`

```bash
npx locale-keysmith init           # refuses to overwrite an existing config
npx locale-keysmith init --force   # overwrite it
```

Looks for locale files in the project (skipping `node_modules`, build output, and test or
fixture folders) and writes a config with:

- `sourceLocale`: `en` (or an English variant) when present, otherwise the locale with the most
  keys.
- `roots`: the top-level folders that hold locale files, plus `src`, `app`, `pages`,
  `components`, `lib` and `packages` when they exist.

### `scan`

```bash
npx locale-keysmith scan
```

Prints one line per detected locale file. Matched JSON/YAML files that are not locale files
(see [How locale files are recognised](#how-locale-files-are-recognised)) are listed
underneath as skipped, so you can see why a file you expected is missing:

```text
en src/locales/en.json
de src/locales/de.json

Skipped 1 file whose name or folder is not a locale code:
  src/locales/english.json
```

With `--json`, the skipped files are in the `skipped` array.

### `health`

```bash
npx locale-keysmith health
```

A one-shot audit. It prints each problem it finds:

```text
unsorted src/locales/de.json
duplicate en nav.home
missing de status.offline
extra de legacy.oldButton
empty de app.tagline
type-mismatch de menu (object in the source, string here)
unused draft.placeholder

7 issues found.
```

| Issue           | Meaning                                                                                                                      |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `unsorted`      | The file's keys are not in alphabetical order (fix with `sort --write`).                                                     |
| `duplicate`     | A key is written twice: `"nav.home"` and `"nav": { "home" }`, or twice in one object.                                        |
| `missing-file`  | A locale listed in `locales` has no file for this set of translations.                                                       |
| `missing`       | A key from the source locale is absent in this locale.                                                                       |
| `extra`         | This locale has a key the source locale does not (often a leftover).                                                         |
| `empty`         | The value is an empty or whitespace-only string, or `null`.                                                                  |
| `type-mismatch` | The key holds a different kind of value than in the source (text vs. object, text vs. number), however either file nests it. |
| `placeholder`   | The translation lost, misspelled or added a placeholder such as `{{name}}`, `{count}`, `<0>` or `$t(key)`.                   |
| `untranslated`  | The translation is the source text unchanged. Only reported with `"checkUntranslated": true`.                                |
| `unused`        | No source file references the key.                                                                                           |

Placeholders are compared regardless of order and spacing. The text inside an ICU message is
not compared, since it is translated, and `{{count}}` may differ between plural forms ("One
item" / "{{count}} items").

With `"checkUntranslated": true` in the config, a translation identical to the source text is
reported, such as one copied by `missing --fill source`. Text with no words to translate
(`{{count}}`, `100%`) never is. Keys whose text is the same in every language, like `"OK"` or
a brand name, go in `allowUntranslated`, which takes the same patterns as `ignoreKeys` but
still checks those keys for everything else. A regional locale that mostly repeats its source
(`en-GB` from `en`) is better left with the check off.

It exits with a non-zero status when any issue is found, so it can gate CI. When everything
is fine it prints `All locale files are healthy.` and exits `0`. Keys matching `ignoreKeys`
are skipped by every check.

### `missing`

```bash
npx locale-keysmith missing
```

Lists, per non-source locale, the keys that exist in the source locale but are absent.

With `locales` in the config, it also lists translation files that do not exist at all, such
as a `de/checkout.json` that was never created or was deleted, including a source file such as
`en/account.json` whose translations still exist. Without it, only files that exist are
compared, and a set of translations with no source file is skipped with a warning.

Plural keys follow each language's plural rules, as i18next does: English `item_one` /
`item_other` means Polish needs `item_one`, `item_few`, `item_many` and `item_other`, while
Japanese only needs `item_other`. Neither is reported as missing or extra for doing so, and
`translate` fills plural forms the source language lacks from its `_other` text.

#### Filling missing keys

```bash
npx locale-keysmith missing --fill source           # preview
npx locale-keysmith missing --fill source --write   # copy the source text
npx locale-keysmith missing --fill empty --write    # add each key with ""
```

`--fill` adds the missing keys without a translation service, so a new source key no longer
fails `missing` before it is translated. Files the `locales` config calls for are created.
Keys go where `translate` would put them, plural forms the source lacks get its `_other`
text, `ignoreKeys` are left out, and existing values are never replaced: a key the target
cannot hold is skipped with a warning and stays missing (exit 1).

- `source` copies the source text, so the app shows it until someone translates it. A copied
  key looks finished unless `"checkUntranslated": true` is set, which makes `health` report it
  as `untranslated`.
- `empty` adds `""`. The key is no longer missing, but `health` reports it as `empty` until it
  is translated. i18next renders `""` as blank unless the app sets `returnEmptyString: false`,
  which makes it fall back to the fallback language.

`--write` only works with `--fill`, and `--fill` cannot be combined with `--json`.

### `unused`

```bash
npx locale-keysmith unused
```

Lists source-locale keys that are never referenced in your source files. See
[Key usage detection](#key-usage-detection) for exactly what counts as "referenced".

### `why`

```bash
npx locale-keysmith why cart.item_one
npx locale-keysmith why account:title   # only the account namespace
```

Shows what keeps a key alive, so you can check what `unused` and `remove-unused` will do:

```text
cart.item_one (src/locales/en.json)
  a plural or context form of "cart.item":
    src/components/Cart.tsx:12
  read as part of "cart":
    src/pages/Checkout.tsx:40
```

Each reason lists the source lines, or the translations that nest the key with `$t()`. A
key nothing uses is reported as `not used` and the command exits 1. `--json` prints the same
as data.

### `sort`

```bash
npx locale-keysmith sort           # preview (no changes written)
npx locale-keysmith sort --write   # write sorted files to disk
```

Sorts keys alphabetically at every nesting level. Without `--write` it only reports which
files would change.

### `remove-unused`

```bash
npx locale-keysmith remove-unused              # preview
npx locale-keysmith remove-unused --dry-run    # preview (explicit)
npx locale-keysmith remove-unused --write      # delete unused keys and re-sort
```

Removes unused keys from **every** locale file (not just the source), then re-sorts them.
When a whole plural family is unused, the forms only other languages have (Polish
`item_few`, `item_many`) are removed with it.
It lists every key it removes and how many keys each file loses; without `--write` it lists
exactly what `--write` would do, and nothing is written until every change is worked out.
`--dry-run` and `--write` cannot be combined.

> **Warning:** `--write` deletes translations. Commit your work first and read the list it prints: a key
> that your code builds entirely at runtime cannot be detected (see
> [Key usage detection](#key-usage-detection)). Protect such keys with `ignoreKeys`.

### `rename`

```bash
npx locale-keysmith rename cart.title checkout.heading           # preview
npx locale-keysmith rename cart.title checkout.heading --write
```

Renames a key in every locale file, together with the keys under it (`cart` moves `cart.title`
too) and its plural forms (`cart.item_one`, `cart.item_other`). A key renamed within its parent
keeps its place, a dotted `"cart.title"` stays one dotted key, and a sorted file stays sorted.
`$t(cart.title)` references inside translations are renamed as well.

In the source files, every quoted key is renamed: `t("cart.title")`, `i18nKey="cart.title"`,
`"shop:cart.title"`, and the static start of a built key, as in ``t(`cart.${id}`)``. A key
without a dot, such as `title`, is only renamed inside `t()`, `i18nKey` and `keyPrefix`, so an
unrelated `"title"` string is left alone. Like the usage check, any quoted dotted key counts,
including one in a comment, so read the preview before writing.

With namespaces (`locales/en/account.json`), a key that exists in more than one namespace must
be named with its namespace: `rename account:title heading` renames it in the `account` files
and in `account:title` references, and lists references without a namespace (`t("title")`)
to check by hand, since they may mean another namespace's `title`.

Some references cannot be renamed safely. They are listed with their line, to check by hand:
keys built at runtime under a prefix of the old key, `t()` calls in a file that sets a
`keyPrefix` (which may read a key under the prefix instead), selector calls such as
`t(($) => $.cart.title)`, and keys like `cart.item_male` that may be a context form of the old
key.

Nothing is written when the new key is already taken in any locale file, when any file cannot
be written, or when a file changed after it was read.

### `translate`

```bash
export GOOGLE_TRANSLATE_API_KEY="your-api-key"
npx locale-keysmith translate --to de,fr           # preview counts
npx locale-keysmith translate --from en --to de,fr --write
```

Translates the source locale's missing keys into each target locale using the Google
Translate API. A target locale that has no file yet is created next to the source file. Keys
matching `ignoreKeys` are not translated, including plural forms such as `*_few`. Without
`--to`, it translates into every locale listed in `locales` in the config.

| Option            | Default                 | Description                                     |
| ----------------- | ----------------------- | ----------------------------------------------- |
| `--to <locales>`  | `locales` (config)      | Comma-separated target locales.                 |
| `--from <locale>` | `sourceLocale` (config) | Source locale to translate from.                |
| `--write`         | off                     | Write results to disk (otherwise preview only). |

Requires the `GOOGLE_TRANSLATE_API_KEY` environment variable; it is sent in a request header,
never in the URL.

- **Placeholders are protected.** `{{name}}`, `{count}`, ICU messages such as
  `{count, plural, ...}`, `<0>…</0>` and other tags, `$t(key)`, `@:key` and `%s` are passed through
  untranslated. If a translation comes back with a placeholder missing, that key is skipped
  with a warning rather than written broken. (The text inside an ICU message is kept as is.)
- **Progress is saved.** If a request fails midway, the keys translated so far are written
  before the error is reported, so rerunning only translates what is left.
- **Existing translations are never replaced.** A key is written with the same layout as in
  the source (a dotted `"cart.title"` key stays dotted). When the target already holds
  something else in its place, such as text where the source has nested keys, the key is
  skipped with a warning. If a target file exists but is not among the scanned locale
  files, or cannot be written, the command stops before sending anything.
- Keys are sent in batches of up to 100 strings per request.

#### Getting an API key

1. In the [Google Cloud console](https://console.cloud.google.com/), create or select a
   project. It needs a billing account.
2. Enable the **Cloud Translation API** (APIs & Services → Library).
3. Create a key under APIs & Services → Credentials → **Create credentials → API key**.
4. Restrict the key to the Cloud Translation API, then export it as `GOOGLE_TRANSLATE_API_KEY`.

Google charges per translated character, with a monthly free allowance; see
[Cloud Translation pricing](https://cloud.google.com/translate/pricing). Run without
`--write` first to see how many keys would be sent.

## Using it in CI

`health` fails the job when it finds anything, which makes it a one-line CI check:

```yaml
# .github/workflows/i18n.yml
name: i18n
on: pull_request

jobs:
  locales:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-node@v7
        with:
          node-version: 22
      - run: npx --yes locale-keysmith@0 health --github
```

`--github` (on `health`, `missing` and `unused`) also prints each problem as a GitHub Actions
annotation, so it shows on the file and line in the pull request's changed files: a missing key
on the source text that lacks a translation, other problems on the key itself. GitHub shows up
to 10 errors and 10 warnings per step inline, so the full list stays in the log.

If locale-keysmith is a dev dependency, run your install step (`npm ci`) and then
`npx locale-keysmith health`, so CI uses the version in your lockfile. To check only for
missing translations, use `missing` instead of `health`.

Exit codes:

| Code | Meaning                                                                           |
| ---- | --------------------------------------------------------------------------------- |
| `0`  | Nothing to report.                                                                |
| `1`  | `missing`, `unused` or `health` found something, or `why` found no use.           |
| `2`  | The command itself failed (invalid option or config, unreadable file, API error). |

`scan`, `missing`, `unused` and `health` accept `--json` and print a machine-readable
result on stdout (warnings go to stderr, so stdout always parses):

```bash
npx locale-keysmith health --json
```

```json
{
  "healthy": false,
  "issueCount": 1,
  "issues": [{ "type": "missing", "file": "src/locales/de.json", "locale": "de", "key": "status.offline" }]
}
```

## Configuration

Configuration is **optional**. With no config file, locale-keysmith scans **only the `src`
folder** — it looks there for locale files (`.json`, `.yml`, `.yaml`) and for source usage,
and only rewrites the locale files it finds there (a linked one may point elsewhere in the
project).

Create `locale-keysmith.config.json` in your project root to customise behaviour.

### Scanning other folders

The simplest knob is `roots` — the folders to scan for both locale files and source usage:

```json
{
  "roots": ["src", "public/locales", "packages/ui"]
}
```

`translationFiles` and `src` are derived from `roots` automatically. For full control you can
set either explicitly, which overrides the derived globs:

```json
{
  "sourceLocale": "en",
  "roots": ["src"],
  "translationFiles": ["src/locales/*.{json,yml,yaml}", "public/locales/**/*.{json,yml,yaml}"],
  "src": ["src/**/*.{ts,tsx,js,jsx,vue}"],
  "ignoreKeys": ["debug.*"],
  "locales": ["en", "de", "fr"]
}
```

### Fields and defaults

| Field               | Default                                                   | Purpose                                                  |
| ------------------- | --------------------------------------------------------- | -------------------------------------------------------- |
| `sourceLocale`      | `"en"`                                                    | Locale treated as the source of truth.                   |
| `roots`             | `["src"]`                                                 | Folders to scan for locale files and source usage.       |
| `translationFiles`  | `<root>/**/*.{json,yml,yaml}` per root                    | Globs for locale files (overrides the derived globs).    |
| `src`               | `<root>/**/*.{ts,tsx,js,jsx,mjs,cjs,vue,svelte}` per root | Globs for source files (overrides the derived globs).    |
| `ignoreKeys`        | `[]`                                                      | Key patterns excluded from audits (`*` wildcard).        |
| `locales`           | `[]`                                                      | Locales every set of translations must have a file for.  |
| `checkUntranslated` | `false`                                                   | Report translations identical to the source in `health`. |
| `allowUntranslated` | `[]`                                                      | Key patterns whose translation may equal the source.     |

The config is checked before any command runs. Wrong types (`"roots": "src"` instead of
`["src"]`), a `sourceLocale` that is not a locale code, and unknown fields (with a "did you
mean" hint for typos) are all reported together.

`node_modules`, `dist`, and `.next` are always ignored. A linked locale file is used only
when it points inside the project, linked folders are not entered, and no command writes
outside the project directory.

Writes replace a file in one step and keep its permissions. A file that changed on disk
since the command read it is left alone and the command fails, so rerun it. A file that repeats
a key in one object is never rewritten, since only the last value would survive; `health`
reports it as `duplicate` so you can merge the values by hand. `sort` and `remove-unused`
check every file before writing the first one.

### How locale files are recognised

A matched file is only treated as a locale file when its name or its directory is a locale
code, so config files such as `package.json` or `src/data/config.json` are never read or
rewritten:

| Path                            | Locale  | Notes                                   |
| ------------------------------- | ------- | --------------------------------------- |
| `src/locales/en.json`           | `en`    | from the file name                      |
| `config/locales/pt-BR.yml`      | `pt-BR` | `pt_BR`, `zh-Hant`, `es-419` work too   |
| `public/locales/de/common.json` | `de`    | from the directory (i18next namespaces) |
| `src/data/config.json`          | —       | skipped: not a locale file              |

Files are compared only with their own translations: `app/locales/de.json` with
`app/locales/en.json`, `public/locales/de/common.json` with `public/locales/en/common.json`.
That lets one config cover several independent sets of locale files (an app and a plugin, or
several namespaces). Two files for the same locale in one set (say `en.json` and `en.yaml`
side by side) are reported as an error.

### Key usage detection

`unused`, `remove-unused`, and `health` treat a key as used whether it is passed directly or
referenced indirectly. All of these are detected:

```ts
t("app.title"); // direct call (also i18n.t / $t / translate, and vue-i18n $tc / $te / $tm)
<Trans i18nKey="banner.welcome" />; // JSX i18nKey prop
t(online ? "status.online" : "status.offline"); // ternary branches
t(["error.specific", "error.generic"]); // fallback keys
t(($) => $.menu.title); // selector function

const priorityKey = { low: "priority.low", high: "priority.high" };
t(priorityKey[level]); // value from a lookup object

const tagKeys = ["tag.work", "tag.urgent"]; // keys in an array
const FOOTER = "footer.copyright"; // key in a constant
```

Any string literal shaped like a dotted key path (e.g. `"a.b.c"`) is counted as used, including
one that only appears in a comment. Keys are also matched the way i18next resolves them at
runtime:

```ts
t("cart.item", { count }); // cart.item_one, cart.item_other, cart.item_zero, ... are used
t("friend.greeting", { context }); // friend.greeting_male, friend.greeting_female, ... are used
t("common:common.title"); // namespaced: common.title in the common namespace is used
t("menu", { returnObjects: true }); // every key under menu is used
t("steps.0"); // the steps array is used

const { t } = useTranslation("translation", { keyPrefix: "settings" });
t("title"); // keyPrefix: settings.title is used (also getFixedT(lng, ns, "settings"))
```

Translations can use other keys through i18next nesting, as in `"title": "$t(brand) app"`,
or vue-i18n linked messages, as in `"title": "@:brand app"`. A key referenced that way from any
locale file is used too.

A namespaced reference only counts for its own namespace: with `public/locales/en/account.json`
and `public/locales/en/home.json`, `t("account:title")` keeps `title` in `account.json` but
not in `home.json`. A reference without a namespace counts for every namespace.

In a file that sets a `keyPrefix`, every key is counted both with and without the prefix,
since another `t` in the same file may not use it. A `keyPrefix` built at runtime cannot be
resolved, so keep its keys out of `remove-unused` with `ignoreKeys`.

A **dynamically built** key cannot be resolved statically, so every key under its static
prefix is treated as used. That is never reported or removed:

```ts
t(`theme.${mode}`); // every key under theme. (theme.dark, theme.light, ...) is used
t("errors." + code); // every key under errors. is used
```

A key computed entirely at runtime (`t(keyFromServer)`) leaves no trace in the source, so it
is reported as unused. Add such keys to `ignoreKeys`.

If the `src` globs match no file at all, every key would look unused. `unused` and
`health` then print a warning, and `remove-unused` stops without removing anything.

## Contributing

Bug reports and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) for the
development setup.

## License

[MIT](LICENSE) © Faysal Ahmed Akash
