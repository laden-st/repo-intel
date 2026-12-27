import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs, {
  appendFileSync,
  chmodSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { userInfo } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { MAX_CONFIG_BYTES } from "../src/fs/policy.ts";
import {
  createCoreIndexer,
  getIndexStatus,
  openDatabase,
  openRepoRoot,
  recordUnparsable,
  RepoPathSchema,
  ScanResultSchema,
  getFileDependencies,
  scanRepo,
  searchCode,
  type ScanResult,
} from "../src/index.ts";
import {
  ageFiles,
  copyFixture,
  createRecordingIndexer,
  createRepo,
  createTempDirectory,
  indexRepo,
  letFilesSettle,
  onCleanup,
  writeRepoFile,
} from "./helpers.ts";

const FIXTURE_SOURCES = [
  "src/cycle/a.ts",
  "src/cycle/b.ts",
  "src/features/esm-style.ts",
  "src/features/heavy.ts",
  "src/features/lazy.ts",
  "src/features/locales/en.ts",
  "src/features/locales/uk.ts",
  "src/features/packages.ts",
  "src/features/report.ts",
  "src/features/user-service.ts",
  "src/index.ts",
  "src/public-types.ts",
  "src/types.ts",
  "src/ui/Badge.jsx",
  "src/ui/Button.tsx",
  "src/utils/index.ts",
  "src/utils/math.ts",
  "src/utils/strings.ts",
  "src/windows/Path Utils.ts",
  "src/windows/legacy-dep.cjs",
  "src/windows/legacy-loader.cjs",
  "src/windows/posix-loader.cjs",
  "src/windows/uses-path-utils.ts",
];

function setUp(t: TestContext, repo = copyFixture(t)) {
  const { db } = openDatabase(":memory:", { vectorExtension: false });
  onCleanup(t, () => db.close());
  const indexer = createRecordingIndexer();
  const root = openRepoRoot(repo);
  return {
    repo,
    db,
    indexer,
    scan: (): ScanResult => ScanResultSchema.parse(scanRepo({ db, root, indexer })),
    storedPaths: () =>
      db
        .prepare("SELECT path FROM files ORDER BY path")
        .all()
        .map((row) => String(row["path"])),
    fileId: (path: string) => db.prepare("SELECT id FROM files WHERE path = ?").get(path)?.["id"],
  };
}

function skippedPaths(result: ScanResult, reason: string): string[] {
  return result.skipped.filter((entry) => entry.reason === reason).map((entry) => entry.path);
}

test("indexes every source file of the fixture under a POSIX path", (t) => {
  const { scan, storedPaths, indexer } = setUp(t);
  const result = scan();

  assert.deepEqual(storedPaths(), FIXTURE_SOURCES);
  for (const path of storedPaths()) RepoPathSchema.parse(path);
  assert.equal(result.added, FIXTURE_SOURCES.length);
  assert.equal(result.parsed, FIXTURE_SOURCES.length);
  assert.equal(indexer.parsed.length, FIXTURE_SOURCES.length);
  assert.deepEqual(result.parseErrors, []);
});

test("a repeated scan parses nothing", (t) => {
  const { scan, indexer } = setUp(t);
  letFilesSettle(t);
  scan();
  indexer.parsed.length = 0;

  const second = scan();
  assert.equal(second.parsed, 0);
  assert.equal(indexer.parsed.length, 0);
  assert.equal(second.hashed, 0, "stat data alone proves the files unchanged");
  assert.equal(second.unchanged, FIXTURE_SOURCES.length);
  assert.equal(second.added + second.changed + second.removed, 0);
});

test("a repeated scan parses nothing after a checkout that only touches mtimes", (t) => {
  const { repo, scan, indexer } = setUp(t);
  letFilesSettle(t);
  scan();
  indexer.parsed.length = 0;
  ageFiles(repo, FIXTURE_SOURCES);

  const second = scan();
  assert.equal(second.hashed, FIXTURE_SOURCES.length);
  assert.equal(second.parsed, 0);
  assert.equal(indexer.parsed.length, 0);
  assert.equal(scan().hashed, 0, "the new stat data was stored");
});

test("a file as new as its last read is hashed again, not trusted, and still not parsed", (t) => {
  const { repo, scan } = setUp(t);
  letFilesSettle(t);
  const now = Date.now() / 1000;
  for (const path of FIXTURE_SOURCES) utimesSync(join(repo, path), now, now);
  scan();

  const second = scan();
  assert.equal(second.hashed, FIXTURE_SOURCES.length);
  assert.equal(second.parsed, 0);
});

test("a fresh ctime is not trusted either, even when the mtime is old", (t) => {
  const { repo, scan } = setUp(t);
  ageFiles(repo, FIXTURE_SOURCES);
  scan();

  const second = scan();
  assert.equal(second.hashed, FIXTURE_SOURCES.length);
  assert.equal(second.parsed, 0);
});

test("stat data is not trusted after the clock was set back", (t) => {
  const { scan } = setUp(t);
  letFilesSettle(t);
  scan();
  assert.equal(scan().hashed, 0);

  t.mock.timers.setTime(Date.now() - 60_000);
  const { hashed, parsed } = scan();
  assert.deepEqual({ hashed, parsed }, { hashed: FIXTURE_SOURCES.length, parsed: 0 });
});

test("the index survives reopening: a scan by another process parses nothing", (t) => {
  const repo = copyFixture(t);
  const location = join(createTempDirectory(t), "index.db");
  const root = openRepoRoot(repo);
  const scanOnce = () => {
    const { db } = openDatabase(location);
    try {
      return scanRepo({ db, root, indexer: createRecordingIndexer() });
    } finally {
      db.close();
    }
  };

  assert.equal(scanOnce().parsed, FIXTURE_SOURCES.length);
  assert.equal(scanOnce().parsed, 0);
});

test("parses only what was edited, added or renamed, and drops what was deleted", (t) => {
  const { repo, scan, indexer, storedPaths, fileId } = setUp(t);
  scan();
  indexer.parsed.length = 0;
  const editedId = fileId("src/utils/math.ts");

  writeRepoFile(repo, "src/utils/math.ts", "export const add = 1;\n");
  writeRepoFile(repo, "src/new.ts", "export {};\n");
  renameSync(join(repo, "src/cycle/a.ts"), join(repo, "src/cycle/renamed.ts"));
  rmSync(join(repo, "src/types.ts"));

  const { added, changed, removed, parsed, indexed } = scan();
  assert.deepEqual(
    { added, changed, removed, parsed, indexed },
    { added: 2, changed: 1, removed: 2, parsed: 3, indexed: FIXTURE_SOURCES.length },
  );
  assert.deepEqual(
    indexer.parsed.map((file) => file.path),
    ["src/cycle/renamed.ts", "src/new.ts", "src/utils/math.ts"],
  );
  assert.equal(fileId("src/utils/math.ts"), editedId, "an edited file keeps its id");
  assert.ok(!storedPaths().includes("src/types.ts"));
});

test("detects an edit that keeps the size and restores the mtime", (t) => {
  const { repo, scan, indexer } = setUp(t);
  ageFiles(repo, FIXTURE_SOURCES);
  letFilesSettle(t);
  scan();
  indexer.parsed.length = 0;

  const file = join(repo, "src/utils/math.ts");
  const { atime, mtime } = statSync(file);
  writeRepoFile(repo, "src/utils/math.ts", readFileSync(file, "utf8").replace("a + b", "a - b"));
  utimesSync(file, atime, mtime);

  assert.equal(scan().changed, 1);
  assert.match(indexer.parsed[0]?.source ?? "", /a - b/);
});

test("a new indexer version parses every file again", (t) => {
  const { scan, indexer } = setUp(t);
  scan();
  indexer.version = "test-2";

  const result = scan();
  assert.equal(result.parsed, FIXTURE_SOURCES.length);
  assert.equal(result.unchanged, FIXTURE_SOURCES.length);
  assert.equal(scan().parsed, 0);
});

test("records a syntax error and does not retry until the file changes", (t) => {
  const { repo, db, scan } = setUp(t);
  writeRepoFile(repo, "src/broken.ts", "export const = ;\n");
  const storedError = () =>
    db.prepare("SELECT parse_error FROM files WHERE path = 'src/broken.ts'").get()?.["parse_error"];

  const [error] = scan().parseErrors;
  assert.equal(error?.path, "src/broken.ts");
  assert.equal(storedError(), error?.message);
  assert.equal(scan().parsed, 0);

  writeRepoFile(repo, "src/broken.ts", "export const fixed = 1;\n");
  assert.deepEqual(scan().parseErrors, []);
  assert.equal(storedError(), null);
});

test("an indexer crash aborts the scan, keeps finished files and is retried", (t) => {
  const { db, repo, storedPaths } = setUp(t);
  const root = openRepoRoot(repo);
  const working = createRecordingIndexer();
  const crashing = {
    version: working.version,
    index: (file: Parameters<typeof working.index>[0]) => {
      if (file.path === "src/features/lazy.ts") throw new Error("indexer bug");
      return working.index(file);
    },
  };

  assert.throws(() => scanRepo({ db, root, indexer: crashing }), /indexer bug/);
  const finished = FIXTURE_SOURCES.indexOf("src/features/lazy.ts");
  assert.deepEqual(storedPaths(), FIXTURE_SOURCES.slice(0, finished));
  const retried = scanRepo({ db, root, indexer: working });
  assert.equal(retried.parsed, FIXTURE_SOURCES.length - finished);
});

test("never reads .env files, keys or denied directories", (t) => {
  const { repo, scan, indexer, db } = setUp(t);
  writeRepoFile(repo, "node_modules/pkg/index.js", "module.exports = 'canary-node-modules';\n");
  writeRepoFile(repo, "dist/index.js", "export const canary = 'canary-dist';\n");
  writeRepoFile(repo, ".git/hooks/hook.js", "// canary-git\n");
  writeRepoFile(repo, ".repo-intel/note.ts", "// canary-index\n");
  writeRepoFile(repo, ".env.ts", "export const canary = 'canary-env-ts';\n");
  writeRepoFile(repo, "certs/server.key", "canary-key\n");
  const header = "-----BEGIN RSA PRIVATE KEY-----";
  writeRepoFile(
    repo,
    "src/key.ts",
    `export const key = "${header}\\n${"MIIEcanary".repeat(8)}";\n`,
  );
  writeRepoFile(repo, "src/key-parser.ts", `export const HEADER = "${header}";\n`);

  const result = scan();
  assert.deepEqual(skippedPaths(result, "denied"), [
    ".env",
    ".env.ts",
    ".git",
    ".repo-intel",
    "certs/server.key",
    "dist",
    "node_modules",
    "src/config/.env.local",
  ]);
  assert.deepEqual(skippedPaths(result, "private-key"), ["src/key.ts"]);
  assert.equal(result.indexed, FIXTURE_SOURCES.length + 1, "src/key-parser.ts holds no key");
  for (const file of indexer.parsed) assert.doesNotMatch(file.source, /canary/i, file.path);
  assert.doesNotMatch(Buffer.from(db.serialize()).toString("latin1"), /canary/i);
});

test("skips binary, minified and oversized files, and drops them if they were indexed", (t) => {
  const { repo, scan, storedPaths } = setUp(t);
  writeRepoFile(repo, "src/bundle.js", "export {};\n");
  scan();
  assert.ok(storedPaths().includes("src/bundle.js"));

  writeRepoFile(repo, "src/bundle.js", `${"var a=1;".repeat(100)}\n`);
  writeRepoFile(repo, "src/video.ts", Buffer.from([0x47, 0x00, 0x11, 0x10]));
  writeRepoFile(repo, "src/huge.ts", "// filler line\n".repeat(200_000));

  const result = scan();
  assert.deepEqual(skippedPaths(result, "minified"), ["src/bundle.js"]);
  assert.deepEqual(skippedPaths(result, "binary"), ["src/video.ts"]);
  assert.deepEqual(skippedPaths(result, "too-large"), ["src/huge.ts"]);
  assert.equal(result.removed, 1);
  assert.deepEqual(storedPaths(), FIXTURE_SOURCES);
});

test("a file that grows past the limit while it is read is skipped", (t) => {
  const { repo, scan } = setUp(t);
  const target = join(openRepoRoot(repo).path, "src", "types.ts");
  const { readFileSync: original } = fs;
  t.mock.method(fs, "readFileSync", (path: string, ...rest: never[]) => {
    if (path === target) appendFileSync(target, "// filler line\n".repeat(150_000));
    return original(path, ...rest);
  });
  syncBuiltinESMExports();
  onCleanup(t, () => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });

  assert.deepEqual(skippedPaths(scan(), "too-large"), ["src/types.ts"]);
});

test("a scan gives a sign of life for every entry, deleted file and import", (t) => {
  const repo = createRepo(t, { "a.ts": 'import "./b";\n', "b.ts": "x;\n", "note.md": "x\n" });
  const { db, root, indexer } = indexRepo(t, repo);
  let signs = 0;
  const scan = () => {
    signs = 0;
    scanRepo({ db, root, indexer, heartbeat: () => void signs++ });
    return signs;
  };
  // One more before the indexer finishes.
  assert.equal(scan(), 3 + 1);
  rmSync(join(repo, "b.ts"));
  assert.equal(scan(), 2 + 1 + 1 + 1, "with the deleted file and the import");
});

test("the tree state follows the content of resolver configurations, not their timestamps", (t) => {
  const { repo, db } = setUp(t);
  const root = openRepoRoot(repo);
  const treeState = () => {
    let state = "";
    const finish = (value: string) => {
      state = value;
      return [];
    };
    scanRepo({ db, root, indexer: { ...createRecordingIndexer(), finish } });
    return state;
  };
  writeRepoFile(repo, "tsconfig.base.json", '{ "a": 1 }');
  writeRepoFile(repo, "src/jsconfig.json", '{ "a": 1 }');
  writeRepoFile(repo, "data.json", "{}");
  const before = treeState();
  assert.equal(treeState(), before);

  // Same content, new timestamps: this must not cost a new resolution of every import.
  ageFiles(repo, ["tsconfig.json", "tsconfig.base.json", "src/jsconfig.json", "package.json"]);
  assert.equal(treeState(), before);
  // Same length, other content: timestamps can be equal if both edits fall into one clock tick.
  writeRepoFile(repo, "tsconfig.base.json", '{ "a": 2 }');
  const edited = treeState();
  assert.notEqual(edited, before);
  ageFiles(repo, ["data.json"]);
  assert.notEqual(treeState(), edited, "other JSON files count with their stat data");

  // The size of what is hashed has a limit, for each name.
  for (const name of ["tsconfig.json", "jsconfig.json", "lib/JSConfig.build.json"]) {
    for (const [size, isHashed] of [
      [MAX_CONFIG_BYTES, true],
      [MAX_CONFIG_BYTES + 1, false],
    ] as const) {
      writeRepoFile(repo, name, "1".repeat(size));
      const written = treeState();
      ageFiles(repo, [name]);
      assert.equal(treeState() === written, isHashed, `${name}, ${size}`);
      const aged = treeState();
      writeRepoFile(repo, name, "2".repeat(size));
      ageFiles(repo, [name]);
      if (isHashed) assert.notEqual(treeState(), aged, name);
    }
  }
});

test("follows .gitignore files at every level", (t) => {
  const { repo, scan } = setUp(t);
  writeRepoFile(repo, ".gitignore", "generated/\n*.gen.ts\n");
  writeRepoFile(repo, "generated/client.ts", "export {};\n");
  writeRepoFile(repo, "src/api.gen.ts", "export {};\n");
  writeRepoFile(repo, "src/features/.gitignore", "/heavy.ts\n!keep.gen.ts\n");
  writeRepoFile(repo, "src/features/keep.gen.ts", "export {};\n");

  const result = scan();
  assert.deepEqual(skippedPaths(result, "ignored"), [
    "generated",
    "src/api.gen.ts",
    "src/features/heavy.ts",
  ]);
  assert.equal(result.indexed, FIXTURE_SOURCES.length, "heavy.ts is out, keep.gen.ts is in");
});

test(".gitignore ignores case where the file system does", (t) => {
  const { repo, scan } = setUp(t);
  writeRepoFile(repo, ".gitignore", "SRC/UI/\n");

  const expected = process.platform === "linux" ? [] : ["src/ui"];
  assert.deepEqual(skippedPaths(scan(), "ignored"), expected);
});

test("a directory whose .gitignore is too large to read is skipped as a whole", (t) => {
  const { repo, scan, storedPaths } = setUp(t);
  scan();
  writeRepoFile(repo, "src/ui/.gitignore", "# filler\n".repeat(150_000));
  writeRepoFile(repo, "src/ui/new.ts", "export {};\n");

  const result = scan();
  assert.deepEqual(
    result.skipped.filter((entry) => entry.reason === "unreadable"),
    [{ path: "src/ui", reason: "unreadable", detail: ".gitignore is too large: 1350000 bytes" }],
  );
  assert.deepEqual(storedPaths(), FIXTURE_SOURCES, "known files stay, new.ts is not indexed");

  writeRepoFile(repo, ".gitignore", "# filler\n".repeat(150_000));
  assert.throws(scan, /\.gitignore is too large/);
});

test("declaration files are counted as unsupported, and dropped if they were indexed", (t) => {
  const { repo, db, scan, storedPaths } = setUp(t);
  const { unsupported } = scan();
  for (const name of ["a.d.ts", "b.d.mts", "c.d.cts", "D.D.TS"]) {
    writeRepoFile(repo, `src/${name}`, "export declare const x: number;\n");
  }
  writeRepoFile(repo, "src/not-a-declaration-d.ts", "export {};\n");
  db.exec("UPDATE files SET path = 'src/a.d.ts' WHERE path = 'src/types.ts'");

  const result = scan();
  assert.equal(result.unsupported, unsupported + 4);
  assert.deepEqual(storedPaths(), [...FIXTURE_SOURCES, "src/not-a-declaration-d.ts"].toSorted());
});

test("does not follow links, inside or outside the repository", (t) => {
  const { repo, scan, storedPaths } = setUp(t);
  const outside = createTempDirectory(t);
  writeRepoFile(outside, "secret.ts", "export const secret = 1;\n");
  symlinkSync(outside, join(repo, "src/linked"), "junction");
  symlinkSync(join(repo, "src"), join(repo, "src/loop"), "junction");

  assert.deepEqual(skippedPaths(scan(), "symlink"), ["src/linked", "src/loop"]);
  assert.deepEqual(storedPaths(), FIXTURE_SOURCES);
});

test("keeps what it knew about files it is not allowed to read", (t) => {
  if (process.getuid?.() === 0) return t.skip("root can read everything");
  const { repo, scan, storedPaths } = setUp(t);
  scan();
  writeRepoFile(repo, "src/utils/math.ts", "export const add = 1;\n");
  denyReading(t, join(repo, "src/utils/math.ts"));
  denyReading(t, join(repo, "src/cycle"));

  const result = scan();
  assert.deepEqual(skippedPaths(result, "unreadable"), ["src/cycle", "src/utils/math.ts"]);
  assert.equal(result.removed, 0);
  assert.deepEqual(storedPaths(), FIXTURE_SOURCES);
});

function denyReading(t: TestContext, path: string): void {
  if (process.platform === "win32") {
    const { username } = userInfo();
    execFileSync("icacls", [path, "/deny", `${username}:(RD)`], { stdio: "ignore" });
    onCleanup(t, () => execFileSync("icacls", [path, "/remove:d", username], { stdio: "ignore" }));
  } else {
    chmodSync(path, 0o000);
    onCleanup(t, () => chmodSync(path, 0o700));
  }
}

test("a file that must not be parsed is stored with its error and left alone until it changes", (t) => {
  const repo = createRepo(t, { "a.ts": "export const a = 1;\n", "b.ts": 'import "./a";\n' });
  const { db, root, vectors, scan } = indexRepo(t, repo);
  const content = "export const poison = 1;\n";
  writeRepoFile(repo, "a.ts", content);
  const contentHash = createHash("sha256").update(content).digest("hex");
  const record = (path: string, hash = contentHash) => {
    const file = { path, contentHash: hash, parseError: "crashed" };
    return recordUnparsable({ db, root, indexer: createCoreIndexer(db, root) }, file);
  };

  assert.equal(record("a.ts", "0".repeat(64)), false, "other content than the one that crashed");
  assert.deepEqual(getIndexStatus(db, vectors).parseErrors, []);
  assert.equal(record("a.ts"), true);
  const status = getIndexStatus(db, vectors);
  assert.deepEqual(status.parseErrors, [{ path: "a.ts", message: "crashed" }]);
  assert.deepEqual([status.files, status.symbols, status.exports], [2, 0, 0]);
  assert.ok(searchCode(db, "poison").hits.length > 0, "its lines can still be searched");

  const { parsed, parseErrors } = scan();
  assert.deepEqual([parsed, parseErrors], [0, []]);
  const [dependency] = getFileDependencies(db, "b.ts");
  assert.equal(dependency?.path, "a.ts");
  writeRepoFile(repo, "a.ts", "export const fixed = 1;\n");
  assert.equal(scan().parsed, 1);
  assert.deepEqual(getIndexStatus(db, vectors).parseErrors, []);
});

test("only a file that a scan would index can be recorded", (t) => {
  const repo = createRepo(t, {
    "src/a.ts": "x\n",
    ".env": "x\n",
    "types.d.ts": "x\n",
    "note.md": "x\n",
  });
  const { db, root } = indexRepo(t, repo);
  writeRepoFile(join(repo, ".."), "outside.ts", "x\n");
  symlinkSync(join(repo, "src"), join(repo, "alias"), "junction");
  const contentHash = createHash("sha256").update("x\n").digest("hex");
  const indexer = createCoreIndexer(db, root);
  for (const path of [
    "../outside.ts",
    ".env",
    "types.d.ts",
    "note.md",
    "missing.ts",
    "src",
    "",
    // The same file under names that are not its stored path.
    "alias/a.ts",
    "src\\a.ts",
    "./src/a.ts",
  ]) {
    const file = { path, contentHash, parseError: "crashed" };
    assert.equal(recordUnparsable({ db, root, indexer }, file), false, path);
  }
  const rows = db.prepare("SELECT path, parse_error FROM files").all();
  assert.deepEqual(
    rows.map((row) => [row["path"], row["parse_error"]]),
    [["src/a.ts", null]],
  );
});
