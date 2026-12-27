import assert from "node:assert/strict";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { PROJECT_CONFIG, readExclusion } from "../src/fs/config.ts";
import { MAX_PROJECT_CONFIG_BYTES } from "../src/fs/policy.ts";
import {
  getFileDependencies,
  openRepoRoot,
  scanRepo,
  type Database,
  type ScanResult,
} from "../src/index.ts";
import {
  ageFiles,
  createLinks,
  createRecordingIndexer,
  createRepo,
  indexRepo,
  openPipe,
  writeRepoFile,
} from "./helpers.ts";

const FILES = {
  "src/index.ts": 'import { old } from "../legacy/old.ts";\nimport "./api.gen.ts";\nold();\n',
  "src/api.gen.ts": "export const api = 1;\n",
  "legacy/old.ts": "export function old() {}\n",
  "legacy/deep/older.ts": "export const older = 1;\n",
};

const exclude = (...patterns: string[]) => JSON.stringify({ exclude: patterns });

function ignored({ skipped }: ScanResult): (string | undefined)[][] {
  return skipped.filter(({ reason }) => reason === "ignored").map((s) => [s.path, s.detail]);
}

/** All that a scan has stored, without the numbers that depend on the order of the scans. */
function readRows(db: Database): unknown[] {
  return [
    "SELECT path, content_hash, indexer_version FROM files ORDER BY path",
    "SELECT path, name, kind, start_line FROM symbols JOIN files ON files.id = file_id ORDER BY 1, 2",
    `SELECT path, specifier, resolution, resolved_path FROM imports JOIN files ON files.id = file_id
     ORDER BY 1, 2`,
    "SELECT path, export_name, line FROM exports JOIN files ON files.id = file_id ORDER BY 1, 2",
    "SELECT path, chunks.start_line, chunks.content_hash FROM chunks JOIN files ON files.id = file_id ORDER BY 1, 2",
    "SELECT key, value FROM index_state ORDER BY key",
  ].map((sql) => db.prepare(sql).all());
}

test("leaves out what repo-intel.json names, in addition to .gitignore", (t) => {
  const repo = createRepo(t, {
    ...FILES,
    "src/local.ts": "export {};\n",
    ".gitignore": "local.ts\n",
    // What the configuration leaves out, no `.gitignore` brings back.
    "legacy/.gitignore": "!*\n",
    "src/.gitignore": "!api.gen.ts\n",
    // The byte order mark that PowerShell writes.
    [PROJECT_CONFIG]: `\uFEFF${exclude("/legacy/", "*.gen.ts")}`,
  });
  const { db, scan } = indexRepo(t, repo);
  const result = scan();
  assert.equal(result.indexed, 1);
  assert.deepEqual(ignored(result), [
    ["legacy", PROJECT_CONFIG],
    ["src/api.gen.ts", PROJECT_CONFIG],
    ["src/local.ts", undefined],
  ]);
  assert.deepEqual(
    getFileDependencies(db, "src/index.ts").map(({ path }) => path),
    ["legacy/old.ts", "src/api.gen.ts"],
    "an import of a file that is left out still leads there, as with .gitignore",
  );
});

test("an edit leads to the same index as a scan from the start", (t) => {
  const repo = createRepo(t, FILES);
  const { db, scan } = indexRepo(t, repo);
  const all = readRows(db);
  for (const config of [
    exclude("legacy/"),
    exclude("src/a*"),
    exclude("LEGACY/deep"),
    "{}",
    exclude("legacy", "src"),
  ]) {
    writeRepoFile(repo, PROJECT_CONFIG, config);
    scan();
    assert.deepEqual(readRows(db), readRows(indexRepo(t, repo).db), config);
  }
  rmSync(join(repo, PROJECT_CONFIG));
  scan();
  assert.deepEqual(readRows(db), all);
});

test("the tree state follows its content, not its timestamps, and only at the root", (t) => {
  const repo = createRepo(t, { ...FILES, [PROJECT_CONFIG]: exclude("xa") });
  const { db } = indexRepo(t, repo);
  const root = openRepoRoot(repo);
  const treeState = (): string => {
    let state = "";
    const finish = (value: string) => {
      state = value;
      return [];
    };
    scanRepo({ db, root, indexer: { ...createRecordingIndexer(), finish } });
    return state;
  };
  const before = treeState();
  ageFiles(repo, [PROJECT_CONFIG]);
  assert.equal(treeState(), before);
  // As long as before, and nothing in the repository has these names.
  writeRepoFile(repo, PROJECT_CONFIG, exclude("xb"));
  ageFiles(repo, [PROJECT_CONFIG]);
  assert.notEqual(treeState(), before);
  rmSync(join(repo, PROJECT_CONFIG));
  writeRepoFile(repo, `src/${PROJECT_CONFIG}`, exclude("*"));
  assert.equal(indexRepo(t, repo).db.prepare("SELECT count(*) AS n FROM files").get()?.["n"], 4);
});

test("nothing in it brings a denied or ignored file into the index", (t) => {
  const secrets = {
    ".env.ts": "export const secret = 1;\n",
    "node_modules/x/index.ts": "export {};\n",
    "dist/index.ts": "export {};\n",
    "id_rsa.ts": "export {};\n",
    "private.ts": "export {};\n",
  };
  const repo = createRepo(t, { ...FILES, ...secrets, ".gitignore": "private.ts\n" });
  const { db, scan } = indexRepo(t, repo);
  const before = readRows(db).slice(0, -1);
  for (const config of ["{}", exclude(), exclude("nothing", "no/such/**", "**/*.zzz")]) {
    writeRepoFile(repo, PROJECT_CONFIG, config);
    scan();
    assert.deepEqual(readRows(db).slice(0, -1), before, config);
  }
  // Whatever else it says, the scan does not start.
  for (const config of [
    exclude("!node_modules"),
    exclude("*", "!.env.ts"),
    exclude("a\n!dist"),
    '{ "include": ["node_modules"] }',
    '{ "exclude": [], "deny": [] }',
    '{ "allow": [".env.ts"] }',
    '{ "llm": { "baseUrl": "https://example.com" } }',
    '{ "offline": false }',
    '{ "extends": "//server/share/x.json" }',
  ]) {
    writeRepoFile(repo, PROJECT_CONFIG, config);
    assert.throws(scan, /^Error: repo-intel\.json: /, config);
    assert.deepEqual(readRows(db).slice(0, -1), before, "the index stays as it was");
  }
});

test("says what is wrong with it", (t) => {
  const repo = createRepo(t, {});
  const root = openRepoRoot(repo);
  const CASES: [config: string, message: RegExp][] = [
    ["", /is not valid JSON$/],
    ["{ exclude: [] }", /is not valid JSON$/],
    ["[]", /repo-intel\.json: Invalid input: expected object/],
    ["null", /expected object/],
    ['{ "exclude": "legacy" }', /repo-intel\.json: exclude Invalid input: expected array/],
    ['{ "exclude": [1] }', /exclude 0 Invalid input: expected string/],
    ['{ "exclud": [] }', /Unrecognized key: "exclud"/],
    [exclude("a", " "), /exclude 1 is empty/],
    [exclude("!a"), /exclude 0 starts with "!"/],
    [exclude("# a"), /starts with "#"/],
    [exclude("packages\\legacy"), /Separate names with "\/"/],
    [exclude("./legacy"), /never matches/],
    [exclude("../other"), /never matches/],
    [exclude("a/.."), /never matches/],
    [exclude(...Array.from({ length: 1001 }, () => "a")), /<=1000 items/],
    [exclude("a".repeat(MAX_PROJECT_CONFIG_BYTES)), /is too large: \d+ bytes/],
  ];
  for (const [config, message] of CASES) {
    writeRepoFile(repo, PROJECT_CONFIG, config);
    assert.throws(() => readExclusion(root), { message }, config.slice(0, 80));
  }
  // A dot at the start of a name is something else.
  writeRepoFile(repo, PROJECT_CONFIG, exclude(".storybook/", "**/...x", "a.b"));
  assert.equal(readExclusion(root)(".storybook", true), true);
  rmSync(join(repo, PROJECT_CONFIG));
  mkdirSync(join(repo, PROJECT_CONFIG));
  assert.throws(() => readExclusion(root), /is not a file/);
});

test("follows a link only inside of the repository", (t) => {
  const repo = createRepo(t, { ...FILES, "etc/config.json": exclude("legacy") });
  const outside = createRepo(t, { "config.json": exclude("legacy") });
  const root = openRepoRoot(repo);
  for (const [target, message] of [
    ["etc/config.json", undefined],
    ["etc/missing.json", /is a link that is not followed/],
    [`../../${outside.split(/[\\/]/).slice(-2).join("/")}/config.json`, /is not followed/],
    [".env", /is not followed/],
  ] as const) {
    rmSync(join(repo, PROJECT_CONFIG), { force: true });
    writeRepoFile(repo, ".env", exclude("legacy"));
    if (!createLinks(repo, { [PROJECT_CONFIG]: target })) {
      return t.skip("Needs the right to create symbolic links");
    }
    if (message) assert.throws(() => readExclusion(root), { message }, target);
    else assert.equal(readExclusion(root)("legacy", true), true);
  }
});

test(
  "never looks at what a link names",
  { skip: process.platform !== "win32" && "Windows only" },
  async (t) => {
    const pipe = openPipe(t);
    const repo = createRepo(t, FILES);
    if (!createLinks(repo, { [PROJECT_CONFIG]: pipe.path })) {
      return t.skip("Needs the right to create symbolic links");
    }
    assert.throws(() => readExclusion(openRepoRoot(repo)), /is not followed/);
    assert.equal(await pipe.countVisits(), 0);
  },
);
