import assert from "node:assert/strict";
import { renameSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { createImportResolver } from "../src/ast/resolve.ts";
import {
  getFileDependencies,
  openRepoRoot,
  scanRepo,
  type Database,
  type ImportKind,
} from "../src/index.ts";
import {
  copyFixture,
  createRepo,
  createTempDirectory,
  indexRepo,
  writeRepoFile,
} from "./helpers.ts";

const onWindows = process.platform === "win32";
const UNRESOLVED = { resolution: "unresolved", path: null };
const EXTERNAL = { resolution: "external", path: null };
const BUILTIN = { resolution: "builtin", path: null };
const file = (path: string) => ({ resolution: "resolved", path });

function resolverFor(repo: string, importer: string) {
  const resolver = createImportResolver(openRepoRoot(repo));
  return (specifier: string, kind: ImportKind = "static") =>
    resolver.resolve(importer, specifier, kind);
}

/** A `tsconfig.json` with one alias, optionally limited to some files. */
function aliasConfig(target: string, include?: string[]): string {
  return JSON.stringify({ include, compilerOptions: { paths: { "@x": [target] } } });
}

/** The target of the only import of a file: its path, or how it was classified. */
function targetOf(db: Database, path: string): string | undefined {
  const [dependency] = getFileDependencies(db, path);
  return dependency?.path ?? dependency?.resolution;
}

test("resolves the fixture: aliases, .js extension, builtin, package, spaces, require", (t) => {
  const repo = copyFixture(t);
  const fromService = resolverFor(repo, "src/features/user-service.ts");
  assert.deepEqual(fromService("@app/types"), file("src/types.ts"));
  assert.deepEqual(fromService("@utils"), file("src/utils/index.ts"));
  assert.deepEqual(fromService("../utils/math.js"), file("src/utils/math.ts"));
  assert.deepEqual(fromService("../utils"), file("src/utils/index.ts"));
  assert.deepEqual(fromService("node:path"), BUILTIN);
  assert.deepEqual(fromService("fs/promises"), BUILTIN);
  assert.deepEqual(fromService("zod"), EXTERNAL);
  assert.deepEqual(fromService("./missing"), UNRESOLVED);
  assert.deepEqual(fromService("../ambient"), file("src/ambient.d.ts"));
  assert.deepEqual(fromService("../../package.json"), file("package.json"));

  const fromWindows = resolverFor(repo, "src/windows/legacy-loader.cjs");
  assert.deepEqual(fromWindows("./Path Utils"), file("src/windows/Path Utils.ts"));
  assert.deepEqual(fromWindows("./legacy-dep.cjs", "require"), file("src/windows/legacy-dep.cjs"));
  // Elsewhere the backslash is part of the name, and Node.js does not find the file either.
  assert.deepEqual(
    fromWindows(".\\legacy-dep.cjs", "require"),
    onWindows ? file("src/windows/legacy-dep.cjs") : UNRESOLVED,
  );
});

test("maps compiled extensions to sources and accepts bundler suffixes", (t) => {
  const repo = createRepo(t, {
    "a.ts": "",
    "module.mts": "",
    "common.cts": "",
    "view.tsx": "",
    "real.mjs": "",
    "both.js": "",
    "both.d.ts": "",
    "logo.svg": "",
  });
  const resolve = resolverFor(repo, "a.ts");
  assert.deepEqual(resolve("./module.mjs"), file("module.mts"));
  assert.deepEqual(resolve("./common.cjs"), file("common.cts"));
  assert.deepEqual(resolve("./view.js"), file("view.tsx"));
  assert.deepEqual(resolve("./view.jsx"), file("view.tsx"));
  assert.deepEqual(resolve("./real.mjs"), file("real.mjs"));
  assert.deepEqual(resolve("./both.js"), file("both.js"));
  assert.deepEqual(resolve("./logo.svg?url"), file("logo.svg"));
  assert.deepEqual(resolve("https://esm.sh/x"), EXTERNAL);
  assert.deepEqual(resolve("virtual:generated"), EXTERNAL);
});

test("never resolves to a path outside the repository or to a denied file", (t) => {
  const repo = createRepo(t, {
    "tsconfig.json": JSON.stringify({
      compilerOptions: {
        paths: { "@out/*": ["../outside/*"], "@env": ["./.env"], "@dist": ["./dist/index.js"] },
      },
    }),
    "src/a.ts": "",
    "src/inner/b.ts": "",
    ".env": "SECRET=1",
    "dist/index.js": "",
    "node_modules/pkg/package.json": '{ "main": "index.js" }',
    "node_modules/pkg/index.js": "",
  });
  writeRepoFile(join(repo, ".."), "outside/secret.ts", "export const secret = 1;\n");
  symlinkSync(join(repo, "../outside"), join(repo, "src/linked"), "junction");
  symlinkSync(join(repo, "src/inner"), join(repo, "src/alias"), "junction");

  const resolve = resolverFor(repo, "src/a.ts");
  assert.deepEqual(resolve("./linked/secret"), UNRESOLVED);
  assert.deepEqual(resolve("../../outside/secret"), UNRESOLVED);
  assert.deepEqual(resolve(join(repo, "../outside/secret.ts")), UNRESOLVED);
  assert.deepEqual(resolve("//server/share/secret"), UNRESOLVED);
  assert.deepEqual(resolve("\\\\server\\share\\secret"), UNRESOLVED);
  assert.deepEqual(resolve("../.env"), UNRESOLVED);
  assert.deepEqual(resolve("../dist/index.js"), UNRESOLVED);
  assert.deepEqual(resolve("@out/secret"), UNRESOLVED);
  assert.deepEqual(resolve("@env"), UNRESOLVED);
  assert.deepEqual(resolve("@dist"), UNRESOLVED);
  for (const drive of ["C:secret.ts", "D:secret.ts", "Z:x"]) {
    assert.deepEqual(resolve(drive), UNRESOLVED, drive);
  }
  assert.deepEqual(resolve("pkg"), EXTERNAL);
  assert.deepEqual(resolve("../node_modules/pkg/index.js"), EXTERNAL);
  assert.deepEqual(resolve("./alias/b"), file("src/inner/b.ts"), "stored under its real path");
});

test("uses the closest tsconfig.json, but none from above the root", (t) => {
  const repo = createRepo(t, {
    "a.ts": "",
    "x.ts": "",
    "packages/p/tsconfig.json": aliasConfig("./own.ts"),
    "packages/p/own.ts": "",
    "packages/p/src/b.ts": "",
  });
  writeRepoFile(join(repo, ".."), "tsconfig.json", aliasConfig("./repo/x.ts"));

  assert.deepEqual(resolverFor(repo, "a.ts")("@x"), EXTERNAL);
  assert.deepEqual(resolverFor(repo, "packages/p/src/b.ts")("@x"), file("packages/p/own.ts"));
});

test("tells a broken alias from a missing package", (t) => {
  const repo = createRepo(t, {
    "tsconfig.json": '{ "extends": "./base.json" }',
    "base.json": JSON.stringify({
      compilerOptions: {
        paths: { "@app/*": ["./src/*"], "~exact": ["./no.ts"], "*": ["./types/*"] },
      },
    }),
    "src/a.ts": "",
  });
  const resolve = resolverFor(repo, "src/a.ts");
  assert.deepEqual(resolve("@app/a"), file("src/a.ts"));
  assert.deepEqual(resolve("@app/missing"), UNRESOLVED);
  assert.deepEqual(resolve("~exact"), UNRESOLVED);
  assert.deepEqual(resolve("~exactly"), EXTERNAL);
  assert.deepEqual(resolve("@app"), EXTERNAL);
  assert.deepEqual(resolve("missing-package"), EXTERNAL, "the pattern * is not an alias");
});

test("a broken nested tsconfig.json does not let the aliases of the root in", (t) => {
  const repo = createRepo(t, {
    "tsconfig.json": aliasConfig("./root.ts"),
    "root.ts": "",
    "broken/tsconfig.json": "{ broken",
    "broken/deep/a.ts": "",
    "linked/a.ts": "",
    "plain/a.ts": "",
  });
  const outside = createTempDirectory(t);
  writeRepoFile(outside, "tsconfig.json", aliasConfig("./root.ts"));
  // A directory link in place of the file: it leads outside, and needs no privileges on Windows.
  symlinkSync(outside, join(repo, "linked/tsconfig.json"), "junction");

  const resolver = createImportResolver(openRepoRoot(repo));
  assert.deepEqual(resolver.resolve("plain/a.ts", "@x", "static"), file("root.ts"));
  assert.deepEqual(resolver.resolve("broken/deep/a.ts", "@x", "static"), EXTERNAL);
  assert.deepEqual(resolver.resolve("linked/a.ts", "@x", "static"), EXTERNAL);
  assert.deepEqual(resolver.brokenConfigs(), ["broken/tsconfig.json", "linked/tsconfig.json"]);
});

test("follows project references, file by file", (t) => {
  const repo = createRepo(t, {
    "tsconfig.json":
      '{ "files": [], "references": [{ "path": "./app.json" }, { "path": "./node.json" }] }',
    "app.json": aliasConfig("./for-app.ts", ["main.ts"]),
    "node.json": aliasConfig("./for-node.ts", ["vite.config.ts"]),
    "main.ts": "",
    "vite.config.ts": "",
    "for-app.ts": "",
    "for-node.ts": "",
  });
  const resolver = createImportResolver(openRepoRoot(repo));
  assert.deepEqual(resolver.resolve("main.ts", "@x", "static"), file("for-app.ts"));
  assert.deepEqual(resolver.resolve("vite.config.ts", "@x", "static"), file("for-node.ts"));
});

test("workspace packages resolve to their sources, with the right condition", (t) => {
  const repo = createRepo(t, {
    "app/a.ts": "",
    "packages/lib/package.json": JSON.stringify({
      name: "@scope/lib",
      exports: { import: "./src/esm.ts", require: "./src/cjs.cts" },
      imports: { "#internal": "./src/internal.ts" },
    }),
    "packages/lib/src/esm.ts": "",
    "packages/lib/src/cjs.cts": "",
    "packages/lib/src/internal.ts": "",
    "node_modules/@scope/.keep": "",
  });
  symlinkSync(join(repo, "packages/lib"), join(repo, "node_modules/@scope/lib"), "junction");

  const fromApp = resolverFor(repo, "app/a.ts");
  assert.deepEqual(fromApp("@scope/lib"), file("packages/lib/src/esm.ts"));
  assert.deepEqual(fromApp("@scope/lib", "require"), file("packages/lib/src/cjs.cts"));
  assert.deepEqual(fromApp("#internal"), UNRESOLVED);
  const fromLib = resolverFor(repo, "packages/lib/src/esm.ts");
  assert.deepEqual(fromLib("#internal"), file("packages/lib/src/internal.ts"));
});

test("a new, renamed or deleted file changes the imports of files that are not parsed", (t) => {
  const repo = createRepo(t, { "a.ts": 'import "./new";\n', "b.ts": "export {};\n" });
  const { db, scan } = indexRepo(t, repo);
  assert.equal(targetOf(db, "a.ts"), "unresolved");

  writeRepoFile(repo, "new.ts", "export {};\n");
  assert.equal(scan().parsed, 1, "new.ts alone");
  assert.equal(targetOf(db, "a.ts"), "new.ts");

  renameSync(join(repo, "new.ts"), join(repo, "renamed.ts"));
  assert.equal(scan().parsed, 1, "renamed.ts alone");
  assert.equal(targetOf(db, "a.ts"), "unresolved");

  renameSync(join(repo, "renamed.ts"), join(repo, "new.ts"));
  scan();
  rmSync(join(repo, "new.ts"));
  assert.equal(scan().parsed, 0);
  assert.equal(targetOf(db, "a.ts"), "unresolved");
});

test("a new file can take over an import that was resolved already", (t) => {
  const repo = createRepo(t, { "a.ts": 'import "./utils";\n', "utils/index.ts": "export {};\n" });
  const { db, scan } = indexRepo(t, repo);
  assert.equal(targetOf(db, "a.ts"), "utils/index.ts");

  writeRepoFile(repo, "utils.ts", "export {};\n");
  scan();
  assert.equal(targetOf(db, "a.ts"), "utils.ts");
});

test("a new file that is not indexed counts too", (t) => {
  const repo = createRepo(t, { "a.ts": 'import logo from "./logo.svg";\n' });
  const { db, scan } = indexRepo(t, repo);
  assert.equal(targetOf(db, "a.ts"), "unresolved");

  writeRepoFile(repo, "logo.svg", "<svg />");
  assert.equal(scan().parsed, 0);
  assert.equal(targetOf(db, "a.ts"), "logo.svg");
});

test("a change in tsconfig.json, or in a file it extends, is applied without parsing", (t) => {
  const repo = createRepo(t, {
    "a.ts": 'import "@x";\n',
    "one.ts": "export {};\n",
    "two.ts": "export {};\n",
    "tsconfig.json": aliasConfig("./one.ts"),
  });
  const { db, scan } = indexRepo(t, repo);
  assert.equal(targetOf(db, "a.ts"), "one.ts");

  writeRepoFile(repo, "tsconfig.json", aliasConfig("./two.ts"));
  assert.equal(scan().parsed, 0);
  assert.equal(targetOf(db, "a.ts"), "two.ts");

  writeRepoFile(repo, "tsconfig.json", '{ "extends": "./config/base.json" }');
  writeRepoFile(repo, "config/base.json", aliasConfig("../one.ts"));
  scan();
  assert.equal(targetOf(db, "a.ts"), "one.ts");
  writeRepoFile(repo, "config/base.json", aliasConfig("../two.ts"));
  assert.equal(scan().parsed, 0);
  assert.equal(targetOf(db, "a.ts"), "two.ts");
});

test("a broken tsconfig.json is reported on every scan and disables only its aliases", (t) => {
  const repo = createRepo(t, {
    "a.ts": 'import "./b";\n',
    "b.ts": "export {};\n",
    "tsconfig.json": '{ "compilerOptions": ',
  });
  const { db, scan } = indexRepo(t, repo);
  assert.equal(targetOf(db, "a.ts"), "b.ts");
  const warnings = [
    { path: "tsconfig.json", message: "Could not be loaded; its path aliases are not applied" },
  ];
  assert.deepEqual(scan().warnings, warnings);
  writeRepoFile(repo, "b.ts", "export const edited = 1;\n");
  assert.deepEqual(scan().warnings, warnings);

  writeRepoFile(repo, "tsconfig.json", "{}");
  assert.deepEqual(scan().warnings, []);
});

test("an aborted scan does not leave stale import targets behind", (t) => {
  const repo = createRepo(t, {
    "a.ts": "export {};\n",
    "b.ts": "export {};\n",
    "z.ts": "export {};\n",
  });
  const { db, root, indexer, scan } = indexRepo(t, repo);

  // a.ts is indexed while b.ts is missing, then the scan dies.
  rmSync(join(repo, "b.ts"));
  writeRepoFile(repo, "a.ts", 'import "./b";\n');
  writeRepoFile(repo, "z.ts", "export const edited = 1;\n");
  const crashing = {
    ...indexer,
    index(source: Parameters<typeof indexer.index>[0]) {
      if (source.path === "z.ts") throw new Error("crash");
      return indexer.index(source);
    },
  };
  assert.throws(() => scanRepo({ db, root, indexer: crashing }), /crash/);
  assert.equal(targetOf(db, "a.ts"), "unresolved");

  // The tree is what it was before the crash, yet a.ts has to be looked at again.
  writeRepoFile(repo, "b.ts", "export {};\n");
  assert.equal(scan().parsed, 1, "z.ts alone");
  assert.equal(targetOf(db, "a.ts"), "b.ts");
});

test("links added after the first scan do not leak their target", (t) => {
  const repo = createRepo(t, { "a.ts": 'import "./linked/secret";\n' });
  const { db, scan } = indexRepo(t, repo);
  const outside = createTempDirectory(t);
  writeRepoFile(outside, "secret.ts", "export {};\n");
  symlinkSync(outside, join(repo, "linked"), "junction");

  scan();
  assert.equal(targetOf(db, "a.ts"), "unresolved");
  assert.doesNotMatch(Buffer.from(db.serialize()).toString("latin1"), /secret\.ts/);
});
