import assert from "node:assert/strict";
import { mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";

import {
  DiffImpactSchema,
  getDiffImpact,
  openRepoRoot,
  type DiffImpact,
  type DiffOptions,
} from "../src/index.ts";
import { createGitRepo, openGitRepo, type GitRepo } from "./git-repo.ts";
import {
  createLinks,
  createTempDirectory,
  indexRepo,
  writeRepoFile,
  type IndexedRepo,
} from "./helpers.ts";

const FILES = {
  "src/index.ts": 'import { b } from "./b.ts";\nexport const index = b;\n',
  "src/b.ts": 'import { a } from "./a.ts";\nexport const b = a;\n',
  "src/a.ts": 'import data from "./data.json";\nexport const a = data;\n',
  "src/data.json": "{}\n",
  "src/types.ts": "export type T = number;\n",
  "src/uses-types.ts": 'import type { T } from "./types.ts";\nexport const t: T = 1;\n',
  "README.md": "# Test\n",
  ".gitignore": "generated/\n",
};

const never = new AbortController().signal;

function diff(
  { db, root }: Pick<IndexedRepo, "db" | "root">,
  options: Partial<DiffOptions> = {},
): Promise<DiffImpact> {
  return getDiffImpact({ db, root, signal: never, ...options });
}

/** `M src/a.ts`, and with `?` if the index does not know the file. */
const changed = (result: DiffImpact): string[] =>
  result.changed.map(
    ({ path, change, isKnown }) =>
      `${change === "deleted" ? "D" : change === "added" ? "A" : "M"}${isKnown ? "" : "?"} ${path}`,
  );
const impacted = (result: DiffImpact): string[] =>
  result.impacted.map(({ path, depth }) => `${depth} ${path}`);

test("finds what is not committed, staged or not, and what depends on it", async (t) => {
  const repo = createGitRepo(t, FILES);
  const indexed = indexRepo(t, repo.path);
  const nothing = await diff(indexed);
  assert.deepEqual(nothing, { base: repo.git("rev-parse", "HEAD"), changed: [], impacted: [] });

  writeRepoFile(repo.path, "src/a.ts", `${FILES["src/a.ts"]}// edited\n`);
  writeRepoFile(repo.path, "README.md", "# Other\n");
  const first = DiffImpactSchema.parse(await diff(indexed));
  assert.deepEqual(
    [changed(first), impacted(first)],
    [["M src/a.ts"], ["1 src/b.ts", "2 src/index.ts"]],
  );
  repo.git("add", "--all");
  assert.deepEqual(await diff(indexed), first);
  assert.deepEqual(impacted(await diff(indexed, { maxDepth: 1 })), ["1 src/b.ts"]);

  // A file between two that have changed is one step away from the closer one, and is not listed twice.
  writeRepoFile(repo.path, "src/b.ts", `${FILES["src/b.ts"]}// edited\n`);
  assert.deepEqual(impacted(await diff(indexed)), ["1 src/index.ts"]);
  await assert.rejects(diff(indexed, { maxDepth: 0 }), RangeError);
});

test("tells new, deleted, renamed and ignored files apart", async (t) => {
  const repo = createGitRepo(t, FILES);
  const indexed = indexRepo(t, repo.path);
  writeRepoFile(repo.path, "src/new.ts", "export const fresh = 1;\n");
  writeRepoFile(repo.path, "src/uses-new.ts", 'import "./new.ts";\n');
  writeRepoFile(repo.path, "generated/client.ts", "export {};\n");
  renameSync(join(repo.path, "src/types.ts"), join(repo.path, "src/kinds.ts"));
  writeRepoFile(repo.path, "src/data.json", '{ "a": 1 }\n');

  // The index knows nothing of the new files yet, but still who imported the one that is gone.
  const before = await diff(indexed);
  assert.deepEqual(changed(before), ["M src/data.json", "D src/types.ts"]);
  const affected = ["1 src/a.ts", "1 src/uses-types.ts", "2 src/b.ts", "3 src/index.ts"];
  assert.deepEqual(impacted(before), affected);

  indexed.scan();
  const after = await diff(indexed);
  assert.deepEqual(changed(after), [
    "M src/data.json",
    "A src/kinds.ts",
    "A src/new.ts",
    "D src/types.ts",
    "A src/uses-new.ts",
  ]);
  assert.deepEqual(impacted(after), affected, "the import that is broken now still counts");
  const strict = await diff(indexed, { includeTypeOnly: false });
  assert.deepEqual(impacted(strict), ["1 src/a.ts", "2 src/b.ts", "3 src/index.ts"]);
  assert.ok(changed(strict).includes("D? src/types.ts"));
});

test("finds the imports of a deleted file in every way to write them", async (t) => {
  const FOUND = {
    "a.ts": 'import "./lib";\n',
    "b.ts": 'import "./lib/";\n',
    "c.ts": 'import "./lib/index";\n',
    "d.ts": 'import "./lib/index.js";\n',
    "lib/e.ts": 'import ".";\n',
    "lib/f.ts": 'import "./index.ts?raw";\n',
    "deep/er/g.ts": 'export * from "../../lib/index.ts";\n',
    "h.cjs": 'module.exports = require("./lib");\n',
    "i.ts": 'await import("./data.json");\n',
  };
  const OTHERS = {
    "x.ts": 'import "./library";\n',
    "y.ts": 'import "./data";\n',
    "z.ts": 'import "lib";\nimport(name("./lib"));\n',
    "deep/lib.ts": 'import "./lib/index";\n',
  };
  const files = { ...FOUND, ...OTHERS, "lib/index.ts": "export {};\n", "data.json": "{}\n" };
  const repo = createGitRepo(t, files);
  rmSync(join(repo.path, "lib/index.ts"));
  rmSync(join(repo.path, "data.json"));
  const result = await diff(indexRepo(t, repo.path));
  assert.deepEqual(changed(result), ["D data.json", "D lib/index.ts"]);
  assert.deepEqual(
    result.impacted.map(({ path }) => path),
    Object.keys(FOUND).toSorted(),
  );
});

test("compares with the last common commit, whatever names it", async (t) => {
  const repo = createGitRepo(t, FILES);
  const start = repo.git("rev-parse", "HEAD");
  repo.git("tag", "-a", "v1", "-m", "first");
  repo.git("checkout", "--quiet", "-b", "feature/it-works");
  writeRepoFile(repo.path, "src/b.ts", `${FILES["src/b.ts"]}// edited\n`);
  repo.commitAll();
  repo.git("checkout", "--quiet", "main");
  writeRepoFile(repo.path, "src/types.ts", "export type T = string;\n");
  const main = repo.commitAll();
  repo.git("update-ref", "refs/remotes/origin/main", main);
  repo.git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  repo.git("checkout", "--quiet", "feature/it-works");
  const indexed = indexRepo(t, repo.path);

  assert.deepEqual((await diff(indexed)).changed, []);
  const expected = { base: start, changed: ["M src/b.ts"], impacted: ["1 src/index.ts"] };
  const compare = async () => {
    const names = [
      "main",
      "refs/heads/main",
      "origin/main",
      "origin",
      "v1",
      "HEAD~1",
      "@^",
      "feature/it-works~",
      start,
      start.slice(0, 8),
    ];
    const results = await Promise.all(names.map((base) => diff(indexed, { base })));
    for (const [i, result] of results.entries()) {
      const found = { base: result.base, changed: changed(result), impacted: impacted(result) };
      assert.deepEqual(found, expected, names[i]);
    }
  };
  await compare();
  repo.git("gc", "--quiet");
  assert.ok(readdirSync(join(repo.path, ".git/objects/pack")).length > 0);
  await compare();

  await assert.rejects(diff(indexed, { base: "nope" }), /^Error: There is no commit "nope"$/);
  repo.git("checkout", "--quiet", "--orphan", "other");
  await assert.rejects(diff(indexed), /There is no commit yet to compare with/);
  repo.commitAll();
  await assert.rejects(diff(indexed, { base: "main" }), /main cannot be compared with HEAD/);
});

test("a name of a commit cannot be an option, a range or anything else", async (t) => {
  // Not even a repository, so git cannot have been asked.
  const root = openRepoRoot(createTempDirectory(t));
  const { db } = indexRepo(t, root.path);
  for (const base of [
    "",
    "-",
    "--output=x",
    "--ext-diff",
    "-O//server/share/x",
    "--upload-pack=x",
    "^main",
    "main..HEAD",
    "main...HEAD",
    "HEAD:src/a.ts",
    ":/fix",
    "HEAD^{/fix}",
    "@{upstream}",
    "main --output=x",
    "main\n--output=x",
    "main\0",
    "refs/*",
    "\\\\server\\share",
    "a".repeat(1001),
  ]) {
    // oxlint-disable-next-line no-await-in-loop -- Nothing is started here.
    await assert.rejects(diff({ db, root }, { base }), /^Error: Not the name of a commit/, base);
  }
  await assert.rejects(diff({ db, root }), /is not the top directory of a git working tree/);
});

test("a name that only differs in case is the same file where the system says so", async (t) => {
  const repo = createGitRepo(t, {
    "src/Components/x.ts": "export const x = 1;\n",
    "src/a.ts": 'import "./components/x.ts";\n',
  });
  // As after a checkout of a branch that has renamed only the case.
  renameSync(join(repo.path, "src/Components"), join(repo.path, "src/components"));
  const indexed = indexRepo(t, repo.path);
  const isOther = process.platform === "linux";
  const both = ["D src/Components/x.ts", "A src/components/x.ts"].map((entry) =>
    entry.replace("D ", "D? "),
  );
  assert.deepEqual(changed(await diff(indexed)), isOther ? both : []);
  writeRepoFile(repo.path, "src/components/x.ts", "export const x = 2;\n");
  const edited = await diff(indexed);
  assert.deepEqual(changed(edited), isOther ? both : ["M src/components/x.ts"]);
  assert.deepEqual(impacted(edited), ["1 src/a.ts"]);

  rmSync(join(repo.path, "src/components/x.ts"));
  const before = await diff(indexed);
  assert.deepEqual(changed(before), [isOther ? "D? src/Components/x.ts" : "D src/components/x.ts"]);
  indexed.scan();
  const after = await diff(indexed);
  assert.deepEqual(changed(after), [`D${isOther ? "?" : ""} src/Components/x.ts`]);
  for (const result of [before, after]) {
    assert.deepEqual(impacted(result), isOther ? [] : ["1 src/a.ts"]);
  }
});

test("the line ends of Windows are no change, those of Unix can be one", async (t) => {
  const repo = createGitRepo(t, { ...FILES, "src/crlf.ts": "export const x = 1;\r\n" });
  const indexed = indexRepo(t, repo.path);
  writeRepoFile(repo.path, "src/a.ts", FILES["src/a.ts"].replaceAll("\n", "\r\n"));
  assert.deepEqual((await diff(indexed)).changed, []);
  writeRepoFile(repo.path, "src/a.ts", `${FILES["src/a.ts"]}\n`.replaceAll("\n", "\r\n"));
  // The commit itself has the line ends of Windows here, so that git would not convert them.
  writeRepoFile(repo.path, "src/crlf.ts", "export const x = 1;\n");
  assert.deepEqual(changed(await diff(indexed)), ["M src/a.ts", "M src/crlf.ts"]);
});

test("reads every format that a repository can have", async (t) => {
  const read = async (...options: string[]): Promise<void> => {
    const repo = createGitRepo(t, FILES, ...options);
    repo.git("checkout", "--quiet", "-b", "work");
    writeRepoFile(repo.path, "src/b.ts", "export const b = 2;\n");
    repo.commitAll();
    const result = await diff(indexRepo(t, repo.path), { base: "main" });
    assert.deepEqual(changed(result), ["M src/b.ts"], options.join(" "));
    assert.equal(result.base, repo.git("rev-parse", "main"));

    // A linked working tree has a branch of its own.
    const linked = openGitRepo(join(createTempDirectory(t), "linked"));
    repo.git("worktree", "add", "--quiet", "-b", "linked", linked.path, "main");
    writeRepoFile(linked.path, "src/types.ts", "export type T = string;\n");
    const other = await diff(indexRepo(t, linked.path), { base: "work" });
    assert.deepEqual(changed(other), ["M src/types.ts"], `${options.join(" ")}, linked`);
  };
  await Promise.all([
    read(),
    read("--object-format=sha256"),
    read("--ref-format=reftable"),
    read("--object-format=sha256", "--ref-format=reftable"),
  ]);
});

test("a shallow clone, a sparse one and submodules", async (t) => {
  const repo = createGitRepo(t, FILES);
  writeRepoFile(repo.path, "docs/x.ts", "export {};\n");
  repo.commitAll();
  const directory = createTempDirectory(t);
  const url = pathToFileURL(repo.path).href;
  repo.git("clone", "--quiet", "--depth=1", url, join(directory, "shallow"));
  const shallow = openGitRepo(join(directory, "shallow"));
  const indexed = indexRepo(t, shallow.path);
  assert.deepEqual((await diff(indexed)).changed, []);
  await assert.rejects(diff(indexed, { base: "HEAD~1" }), /There is no commit "HEAD~1"/);

  // What a sparse checkout leaves out is not deleted.
  shallow.git("sparse-checkout", "set", "docs");
  assert.deepEqual(readdirSync(shallow.path).includes("src"), false);
  indexed.scan();
  assert.deepEqual((await diff(indexed)).changed, []);
  rmSync(join(shallow.path, "docs/x.ts"));
  assert.deepEqual(changed(await diff(indexed)), ["D docs/x.ts"]);

  repo.git("-c", "protocol.file.allow=always", "submodule", "--quiet", "add", url, "vendor/sub");
  repo.commitAll();
  const withSubmodule = indexRepo(t, repo.path);
  assert.deepEqual(
    (await diff(withSubmodule)).changed,
    [],
    "its files belong to another repository",
  );
  writeRepoFile(repo.path, "vendor/other.ts", "export {};\n");
  withSubmodule.scan();
  assert.deepEqual(changed(await diff(withSubmodule)), ["A vendor/other.ts"]);
});

test("links in the commit or in the working tree are not followed", async (t) => {
  const repo = createGitRepo(t, { ...FILES, "lib/x.ts": "export {};\n" });
  const outside = createTempDirectory(t);
  writeFileSync(join(outside, "x.ts"), "export const outside = 1;\n");
  // As a commit from Linux has them. Windows without the right for links gets a file with the target in it.
  writeRepoFile(repo.path, "link.ts", "src/a.ts");
  const hash = repo.git("hash-object", "-w", "link.ts");
  repo.git("update-index", "--add", "--cacheinfo", `120000,${hash},link.ts`);
  repo.git("commit", "--quiet", "-m", "link");
  const indexed = indexRepo(t, repo.path);
  assert.deepEqual((await diff(indexed)).changed, []);
  rmSync(join(repo.path, "link.ts"));
  assert.deepEqual((await diff(indexed)).changed, []);

  // A directory became a link to somewhere else: the file of the commit is gone.
  rmSync(join(repo.path, "lib"), { recursive: true });
  assert.ok(createLinks(repo.path, { lib: "src" }));
  const inside = await diff(indexed);
  assert.deepEqual(changed(inside), ["D lib/x.ts"]);
});

test(
  "names that the index cannot have are no change",
  { skip: process.platform !== "linux" && "Needs a file system that takes any bytes" },
  async (t) => {
    const repo = createGitRepo(t, FILES);
    const latin = Buffer.concat([
      Buffer.from(join(repo.path, "caf")),
      Buffer.from([0xe9, 0x2e, 0x74, 0x73]),
    ]);
    writeFileSync(latin, "export {};\n");
    writeRepoFile(repo.path, "back\\slash.ts", "export {};\n");
    repo.commitAll();
    assert.deepEqual((await diff(indexRepo(t, repo.path))).changed, []);
  },
);

test("an abort leaves nothing behind", async (t) => {
  const repo = createGitRepo(t, FILES);
  const indexed = indexRepo(t, repo.path);
  const temporary = createTempDirectory(t);
  for (const name of ["TEMP", "TMP", "TMPDIR"]) useEnvironment(t, name, temporary);
  await diff(indexed);
  assert.deepEqual(readdirSync(temporary), []);
  await assert.rejects(diff(indexed, { signal: AbortSignal.abort() }), { name: "AbortError" });
  assert.deepEqual(readdirSync(temporary), []);
  const controller = new AbortController();
  const running = diff(indexed, { signal: controller.signal });
  assert.equal(readdirSync(temporary).length, 1);
  controller.abort();
  await assert.rejects(running, { name: "AbortError" });
  assert.deepEqual(readdirSync(temporary), []);
  await assert.rejects(diff(indexed, { base: "nope" }));
  assert.deepEqual(readdirSync(temporary), []);
});

test("agrees with git about this repository", async (t) => {
  const path = join(import.meta.dirname, "../../..");
  const repo: GitRepo = openGitRepo(path);
  // An archive of the sources has no history.
  let base: string;
  try {
    base = repo.git("rev-parse", "HEAD~2");
  } catch {
    return t.skip("Needs the history of this repository");
  }
  const result = await diff(indexRepo(t, path), { base });
  const args = ["diff", "--name-status", "--no-renames", "-z", "HEAD~2", "--"];
  const fields = repo
    .git("-c", "core.autocrlf=input", ...args)
    .split("\0")
    .slice(0, -1);
  const expected = fields.flatMap((field, i) => (i % 2 === 1 ? [`${fields[i - 1]} ${field}`] : []));
  for (const file of repo.git("ls-files", "-z", "--others", "--exclude-standard").split("\0")) {
    if (file !== "") expected.push(`A ${file}`);
  }
  const ours = result.changed.map(
    ({ path: file, change }) => `${change[0]?.toUpperCase()} ${file}`,
  );
  assert.deepEqual(ours.filter(isSource), expected.filter(isSource).toSorted(byPath));
});

const isSource = (entry: string): boolean =>
  /\.[cm]?[jt]sx?$/.test(entry) && !entry.endsWith(".d.ts");

const byPath = (a: string, b: string): number =>
  Number(a.slice(2) > b.slice(2)) - Number(a.slice(2) < b.slice(2));

function useEnvironment(t: TestContext, name: string, value: string): void {
  const before = process.env[name];
  process.env[name] = value;
  t.after(() => {
    if (before === undefined) delete process.env[name];
    else process.env[name] = before;
  });
}

test("the directory of git can be missing or empty", async (t) => {
  const root = openRepoRoot(createTempDirectory(t));
  const { db } = indexRepo(t, root.path);
  mkdirSync(join(root.path, ".git"));
  await assert.rejects(diff({ db, root }), /objects is not a directory/);
  mkdirSync(join(root.path, ".git/objects"));
  await assert.rejects(diff({ db, root }), /git cannot read HEAD: fatal: not a git repository/);
});
