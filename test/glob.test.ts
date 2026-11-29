import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { IGNORED_DIRECTORIES, globFiles } from "@/glob";

async function write(root: string, relativePath: string): Promise<void> {
  const absolute = join(root, relativePath);
  await mkdir(dirname(absolute), { recursive: true });
  await writeFile(absolute, "{}");
}

describe("globFiles", () => {
  it("resolves matches to absolute paths and skips build/dependency dirs", async () => {
    const root = await mkdtemp(join(tmpdir(), "lk-glob-"));
    await write(root, "keep/a.json");
    await write(root, "node_modules/pkg/b.json");
    await write(root, "dist/c.json");
    await write(root, ".next/d.json");

    const matches = await globFiles(["**/*.json"], root);

    expect(matches).toHaveLength(1);
    expect(matches[0]).toBe(join(root, "keep", "a.json"));
  });

  it("keeps only linked files inside the confining directory and never enters linked folders", async () => {
    const root = await mkdtemp(join(tmpdir(), "lk-glob-"));
    const outside = await mkdtemp(join(tmpdir(), "lk-glob-outside-"));
    await write(root, "keep/a.json");
    await write(outside, "b.json");
    await symlink(join(root, "keep", "a.json"), join(root, "keep", "alias.json"));
    await symlink(join(outside, "b.json"), join(root, "keep", "external.json"));
    await symlink(join(root, "missing.json"), join(root, "keep", "dangling.json"));
    await symlink(outside, join(root, "linked"));

    expect(await globFiles(["**/*.json"], root)).toHaveLength(4);
    expect((await globFiles(["**/*.json"], root, { confineTo: root })).sort()).toEqual([
      join(root, "keep", "a.json"),
      join(root, "keep", "alias.json")
    ]);
  });

  it("exposes the ignored directory list", () => {
    expect(IGNORED_DIRECTORIES).toContain("**/node_modules/**");
    expect(IGNORED_DIRECTORIES).toContain("**/dist/**");
  });
});
