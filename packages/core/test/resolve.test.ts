import assert from "node:assert/strict";
import { existsSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { ResolverFactory } from "oxc-resolver";

import { createImportResolver } from "../src/ast/resolve.ts";
import { relativeInside } from "../src/fs/paths.ts";
import { MAX_CONFIG_BYTES } from "../src/fs/policy.ts";
import {
  getFileDependencies,
  getIndexStatus,
  openRepoRoot,
  scanRepo,
  type Database,
  type ImportKind,
} from "../src/index.ts";
import {
  copyFixture,
  createLinks,
  createRepo,
  createTempDirectory,
  indexRepo,
  openPipe,
  writeRepoFile,
} from "./helpers.ts";
import {
  CONFIG_NAMES,
  createJsonRepo,
  listLinkCases,
  renameConfig,
  withPaths,
  type Json,
} from "./link-cases.ts";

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

/** Every file that the resolver finds from now on, whether or not it is reported. */
function watchResolver(t: TestContext): string[] {
  const found: string[] = [];
  const { prototype } = ResolverFactory;
  for (const method of ["sync", "resolveFileSync"] as const) {
    const original = prototype[method];
    t.mock.method(prototype, method, function (this: ResolverFactory, from: string, name: string) {
      const result = original.call(this, from, name);
      // It keeps the suffix of the specifier.
      if (result.path !== undefined) found.push(result.path.replace(/[?#].*$/, ""));
      return result;
    });
  }
  const { findTsconfigSync } = prototype;
  t.mock.method(prototype, "findTsconfigSync", function (this: ResolverFactory, path: string) {
    const result = findTsconfigSync.call(this, path);
    found.push(...(result?.tsconfigFilePaths ?? []));
    return result;
  });
  return found;
}

/** An object with two equal keys, of which `JSON.parse()` takes the last. */
const twice = (key: string, first: unknown, last: unknown): string =>
  `{"${key}":${JSON.stringify(first)},"${key}":${JSON.stringify(last)}}`;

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

test("uses the closest jsconfig.json, unless there is a tsconfig.json next to it", (t) => {
  const repo = createRepo(t, {
    "one.js": "",
    "two.js": "",
    "a.js": "",
    "tsconfig.json": aliasConfig("./one.js"),
    "jsconfig.json": aliasConfig("./two.js"),
    "js/a.js": "",
    "js/deep/a.ts": "",
    "js/jsconfig.json": `{ // As editors write it.
      "compilerOptions": { "baseUrl": "..", "paths": { "@x": ["two.js"], }, },
    }`,
    "js/ts/a.js": "",
    "js/ts/tsconfig.json": "{}",
    "broken/a.js": "",
    "broken/tsconfig.json": "{",
    "broken/jsconfig.json": aliasConfig("../two.js"),
    "projects/jsconfig.json": JSON.stringify({ files: [], references: [{ path: "./app.json" }] }),
    "projects/app.json":
      '{ "compilerOptions": { "allowJs": true, "paths": { "@x": ["../two.js"] } } }',
    "projects/a.js": "",
    // For TypeScript, a directory is no such file.
    "odd/tsconfig.json/tsconfig.json": aliasConfig("../../one.js"),
    "odd/jsconfig.json": aliasConfig("../two.js"),
    "odd/a.js": "",
  });
  const resolver = createImportResolver(openRepoRoot(repo));
  const target = (importer: string, specifier = "@x") =>
    resolver.resolve(importer, specifier, "static");
  assert.deepEqual(target("a.js"), file("one.js"));
  assert.deepEqual(target("js/a.js"), file("two.js"));
  assert.deepEqual(target("js/deep/a.ts"), file("two.js"));
  assert.deepEqual(target("js/a.js", "one"), file("one.js"), "by baseUrl");
  assert.deepEqual(target("js/ts/a.js"), EXTERNAL);
  assert.deepEqual(target("broken/a.js"), EXTERNAL, "the other one does not step in");
  assert.deepEqual(target("projects/a.js"), file("two.js"));
  assert.deepEqual(target("odd/a.js"), file("two.js"));
  assert.deepEqual(resolver.brokenConfigs(), ["broken/tsconfig.json"]);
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

test("main of a directory is applied, whichever way the import leads there", (t) => {
  const repo = createJsonRepo(t, {
    "tsconfig.json": withPaths({ "@lib": ["./src/lib"], "@manifest": ["./src/lib/package.json"] }),
    "package.json": { imports: { "#lib": "./src/lib", "#manifest": "./src/lib/package.json" } },
    "src/lib/package.json": { main: "./dir/entry.js" },
    "src/lib/dir/entry.ts": "",
    "src/lib/index.ts": "",
  });
  const resolve = resolverFor(repo, "src/a.ts");
  for (const specifier of ["./lib", "./lib/", "../src/lib", "@lib", "#lib"]) {
    assert.deepEqual(resolve(specifier), file("src/lib/dir/entry.ts"), specifier);
  }
  for (const specifier of ["./lib/package.json", "./lib/package", "@manifest", "#manifest"]) {
    assert.deepEqual(resolve(specifier), file("src/lib/package.json"), specifier);
  }

  const mains: [unknown, string][] = [
    ["dir/entry", "src/lib/dir/entry.ts"],
    ["/dir/entry.ts", "src/lib/dir/entry.ts"],
    ["dir/entry/", "src/lib/dir/entry.ts"],
    ["../b.js", "src/b.ts"],
    ["..", "src/lib/index.ts"],
    ["./", "src/lib/index.ts"],
    ["", "src/lib/index.ts"],
    ["missing", "src/lib/index.ts"],
    [["dir/entry"], "src/lib/index.ts"],
    ["../../../outside/secret.ts", "src/lib/index.ts"],
  ];
  for (const [main, expected] of mains) {
    writeRepoFile(repo, "src/lib/package.json", JSON.stringify({ main }));
    assert.deepEqual(resolverFor(repo, "src/a.ts")("./lib"), file(expected), String(main));
  }
});

test("a tsconfig.json can extend files and packages of the repository", (t) => {
  const own = withPaths({ "@own": ["./src/b.ts"] });
  const bases: Record<string, Record<string, Json | string>> = {
    "./config/base": { "config/base.json": withPaths({ "@base": ["../src/b.ts"] }) },
    "./config": { "config/tsconfig.json": withPaths({ "@base": ["../src/b.ts"] }) },
    "@cfg/ts/base.json": {
      "node_modules/@cfg/ts/base.json": { extends: "./more.json" },
      "node_modules/@cfg/ts/more.json": withPaths({ "@base": ["../../../src/b.ts"] }),
    },
    "@cfg/ts": {
      "node_modules/@cfg/ts/package.json": { exports: { require: "./base.json" } },
      "node_modules/@cfg/ts/base.json": withPaths({ "@base": ["../../../src/b.ts"] }),
    },
  };
  for (const [base, files] of Object.entries(bases)) {
    const text = `// "extends"\n{ "extends": /* , */ [ "${base}", ], }`;
    for (const name of CONFIG_NAMES) {
      const resolver = createImportResolver(
        openRepoRoot(createJsonRepo(t, { ...files, [name]: text })),
      );
      assert.deepEqual(resolver.resolve("src/a.ts", "@base", "static"), file("src/b.ts"), base);
      assert.deepEqual(resolver.brokenConfigs(), []);
    }
  }

  // After a clone, nothing is installed.
  const config = { extends: ["@cfg/ts/base.json", "@cfg/ts", "./missing"], ...own };
  const resolver = createImportResolver(
    openRepoRoot(createJsonRepo(t, { "tsconfig.json": config })),
  );
  assert.deepEqual(resolver.resolve("src/a.ts", "@own", "static"), file("src/b.ts"));
  assert.deepEqual(resolver.brokenConfigs(), []);
});

test("what leads outside does not cost an import that has nothing to do with it", (t) => {
  const repo = createJsonRepo(t, {
    "tsconfig.json": withPaths({
      "*": ["../types/*"],
      "@/*": ["./src/*"],
      "@/out/*": ["../out/*"],
      "@/out/b": ["./src/b.ts"],
    }),
    "package.json": { imports: { "#out": "pkg/../../../out", "#b": "./src/b.ts" } },
  });
  const resolve = resolverFor(repo, "src/a.ts");
  for (const specifier of ["@/b", "@/out/b", "#b"]) {
    assert.deepEqual(resolve(specifier), file("src/b.ts"), specifier);
  }
});

test("a tsconfig.json may refer to the one at the root by its directory", (t) => {
  for (const base of ["..", "../", "../tsconfig.json"]) {
    for (const field of [{ extends: base }, { files: [], references: [{ path: base }] }]) {
      const repo = createJsonRepo(t, {
        "tsconfig.json": { include: ["src"] },
        "test/tsconfig.json": { ...field, ...withPaths({ "@b": ["../src/b.ts"] }) },
        "test/a.ts": "",
      });
      const resolver = createImportResolver(openRepoRoot(repo));
      const what = JSON.stringify(field);
      assert.deepEqual(resolver.resolve("test/a.ts", "@b", "static"), file("src/b.ts"), what);
      assert.deepEqual(resolver.brokenConfigs(), [], what);
    }
  }
});

test("main of a directory is resolved with the options of the importing file", (t) => {
  const repo = createJsonRepo(t, {
    "tsconfig.json": { files: [], references: [{ path: "./app.json" }] },
    "app.json": { include: ["src/**/*"], compilerOptions: { moduleSuffixes: [".ios", ""] } },
    "src/c#/package.json": { main: "./m" },
    "src/c#/m.ts": "",
    "src/c#/m.ios.ts": "",
  });
  assert.deepEqual(resolverFor(repo, "src/a.ts")("./c#"), file("src/c#/m.ios.ts"));
});

test("an alias may climb, and have a suffix, as long as it stays in the repository", (t) => {
  const repo = createJsonRepo(t, {
    "tsconfig.json": withPaths({
      "@/*": ["./src/*"],
      "#/*": ["./src/*"],
      ".x/*": ["./src/*"],
      "@c#": ["./src/c#.ts"],
    }),
    "src/c#.ts": "",
  });
  const resolve = resolverFor(repo, "src/a.ts");
  assert.deepEqual(resolve("@/../tsconfig.json"), file("tsconfig.json"));
  assert.deepEqual(resolve("#/b"), file("src/b.ts"));
  assert.deepEqual(resolve("#/../tsconfig.json"), file("tsconfig.json"));
  assert.deepEqual(resolve(".x/b"), file("src/b.ts"));
  assert.deepEqual(resolve("@/b?raw"), file("src/b.ts"));
  assert.deepEqual(resolve("@/b#hash"), file("src/b.ts"));
  assert.deepEqual(resolve("@c#"), file("src/c#.ts"));
  assert.deepEqual(resolve("./c#"), file("src/c#.ts"));
});

test("no package.json, tsconfig.json or specifier makes the resolver look outside", (t) => {
  const found = watchResolver(t);
  const pkg = { "node_modules/pkg/index.js": "" };
  const climbing = "pkg/../../../outside/secret";
  type Escape = [
    name: string,
    files: Record<string, Json | string>,
    specifier: string,
    result: object,
  ];
  const listEscapes = (secret: string): Escape[] => [
    ["main", { "src/p/package.json": { main: "../../../outside/secret.ts" } }, "./p", UNRESOLVED],
    [
      "main behind an alias",
      {
        "tsconfig.json": withPaths({ "@p": ["./p"] }),
        "p/package.json": { main: "../../outside/secret.ts" },
      },
      "@p",
      UNRESOLVED,
    ],
    [
      "main of an installed package",
      { "node_modules/pkg/package.json": { main: "../../../outside/secret.ts" } },
      "pkg",
      EXTERNAL,
    ],
    ["imports", { ...pkg, "package.json": { imports: { "#x": climbing } } }, "#x", UNRESOLVED],
    [
      "imports, given twice",
      { ...pkg, "package.json": `{"imports":{"#x":"${climbing}"},"imports":{"#x":"./src/b.ts"}}` },
      "#x",
      UNRESOLVED,
    ],
    [
      "imports of a package.json above the root",
      { "../package.json": { imports: { "#x": "./outside/secret.ts" } } },
      "#x",
      UNRESOLVED,
    ],
    [
      "imports, .. from a star that is a slash",
      { ...pkg, "package.json": { imports: { "#x*y": "pkg/..*..*..*outside*secret.ts" } } },
      "#x/y",
      UNRESOLVED,
    ],
    [
      "imports, a star that is ..",
      { ...pkg, "package.json": { imports: { "#x*": "pkg/*/*/*/outside/secret.ts" } } },
      "#x..",
      UNRESOLVED,
    ],
    ["imports with a slash", { "package.json": { imports: { "#x": secret } } }, "#x", UNRESOLVED],
    ["a specifier with a package", pkg, climbing, EXTERNAL],
    ["a specifier with ?", {}, "./../../outside/secret?/../../repo/src/b", UNRESOLVED],
    ["a specifier with #", {}, "./../../outside/secret#/../../repo/src/b", UNRESOLVED],
    ["paths", { "tsconfig.json": withPaths({ "@x": ["../outside/secret"] }) }, "@x", UNRESOLVED],
    ["a specifier with NUL", {}, "./x\0#/../../../outside/secret#/../../repo/src/x", UNRESOLVED],
    ["paths, absolute", { "tsconfig.json": withPaths({ "@x": [secret] }) }, "@x", UNRESOLVED],
    ["paths, with ?", { "tsconfig.json": withPaths({ "@x": [secret] }) }, "@x?raw", EXTERNAL],
    ["paths, with #", { "tsconfig.json": withPaths({ "@x": [secret] }) }, "@x#y", EXTERNAL],
    // Our code sees neither the first key nor that the others are equal for the resolver.
    [
      "__proto__",
      { "tsconfig.json": withPaths({ ["__proto__"]: [secret] }) },
      "__proto__",
      EXTERNAL,
    ],
    ["half a pair", { "tsconfig.json": withPaths({ "\ufffd": [secret] }) }, "\ud800", EXTERNAL],
    // These start with a dot, but they are no paths, and the resolver looks for them in `paths`.
    ["paths, .x", { "tsconfig.json": withPaths({ ".x": [secret] }) }, ".x", UNRESOLVED],
    ["paths, .../x", { "tsconfig.json": withPaths({ ".../*": [secret] }) }, ".../x", UNRESOLVED],
    [
      "paths, inherited",
      { "tsconfig.json": { extends: "./b" }, "b.json": withPaths({ "@x": [secret] }) },
      "@x",
      UNRESOLVED,
    ],
    [
      "paths, through *",
      { "tsconfig.json": withPaths({ "@x/*": ["./src/*"] }) },
      "@x/../../outside/secret",
      UNRESOLVED,
    ],
    [
      "paths, for all",
      { "tsconfig.json": withPaths({ "*": ["../outside/*"] }) },
      "secret",
      EXTERNAL,
    ],
    [
      "baseUrl",
      { "tsconfig.json": { compilerOptions: { baseUrl: "../outside" } } },
      "secret",
      EXTERNAL,
    ],
    [
      "rootDirs",
      { "tsconfig.json": { compilerOptions: { rootDirs: ["./src", "../outside"] } } },
      "./secret",
      UNRESOLVED,
    ],
    [
      "moduleSuffixes",
      {
        "tsconfig.json": { compilerOptions: { moduleSuffixes: ["/../../../outside/secret", ""] } },
      },
      "./x",
      UNRESOLVED,
    ],
  ];
  const onDrive = (secret: string): Escape[] => [
    ["main with a drive", { "src/p/package.json": { main: secret } }, "./p", UNRESOLVED],
    [
      "imports with a drive",
      { "package.json": { imports: { "#x": `./${secret}` } } },
      "#x",
      UNRESOLVED,
    ],
    [
      "imports, * for a drive",
      { "package.json": { imports: { "#x/*": "./*" } } },
      `#x/${secret}`,
      UNRESOLVED,
    ],
    ["a path to a drive", {}, `./x/${secret}`, UNRESOLVED],
    ["a package and a drive", pkg, `pkg/${secret}`, EXTERNAL],
  ];

  const outside = createTempDirectory(t);
  writeRepoFile(outside, "secret.ts", "");
  const secret = join(outside, "secret.ts").replaceAll("\\", "/");
  for (const [name, files, specifier, expected] of [
    ...listEscapes(secret),
    ...(onWindows ? onDrive(secret) : []),
  ]) {
    const repo = createJsonRepo(t, { "../outside/secret.ts": "", ...files });
    const root = openRepoRoot(repo);
    const resolver = createImportResolver(root);
    assert.deepEqual(resolver.resolve("src/a.ts", specifier, "static"), expected, name);
    assert.deepEqual(resolver.resolve("src/a.ts", "./b", "static"), file("src/b.ts"), name);
    assert.deepEqual(resolver.brokenConfigs(), [], name);
    const left = found.splice(0).filter((path) => relativeInside(root.path, path) === undefined);
    assert.deepEqual(left, [], name);
  }
});

test("a tsconfig.json that leads outside is not loaded, and reported", (t) => {
  const found = watchResolver(t);
  const outside = "../outside/base.json";
  const cases: [string, Record<string, Json | string>][] = [
    ["extends", { "tsconfig.json": { extends: outside } }],
    ["extends without .json", { "tsconfig.json": { extends: "../outside/base" } }],
    ["one of many", { "tsconfig.json": { extends: ["./b.json", outside] }, "b.json": {} }],
    [
      "a directory with a dot",
      { "tsconfig.json": { extends: ".x/b.json" }, ".x/b.json": { extends: `../${outside}` } },
    ],
    [
      "imports of a package.json",
      {
        "tsconfig.json": { extends: "#base" },
        "package.json": { imports: { "#base": `pkg/../../${outside}` } },
        "node_modules/pkg/x.json": {},
      },
    ],
    ["a chain", { "tsconfig.json": { extends: "./b" }, "b.json": { extends: outside } }],
    ["with comments", { "tsconfig.json": `{ // "\n"extends": /* " */ "${outside}", }` }],
    [
      "a package",
      {
        "tsconfig.json": { extends: "pkg/x.json" },
        "node_modules/pkg/x.json": { extends: "../../../outside/base.json" },
      },
    ],
    [
      "a package by its exports",
      {
        "tsconfig.json": { extends: "pkg" },
        "node_modules/pkg/package.json": { exports: { types: "./x.json" } },
        "node_modules/pkg/x.json": { extends: "../../../outside/base.json" },
      },
    ],
    [
      "a package and ..",
      { "tsconfig.json": { extends: `pkg/../../${outside}` }, "node_modules/pkg/x.json": {} },
    ],
    [
      "main of a package that names the root",
      {
        "tsconfig.json": { extends: "pkg" },
        "node_modules/pkg/package.json": { main: "../.." },
        "../repo.json": {},
      },
    ],
    [
      "half of a surrogate pair, which is another name for the resolver",
      { "tsconfig.json": { extends: "./\ud800.json" }, "\ufffd.json": { extends: outside } },
    ],
    ...["main", "tsconfig"].map((field): [string, Record<string, Json | string>] => [
      `${field} of a directory in a package`,
      {
        "tsconfig.json": { extends: "pkg/sub" },
        "node_modules/pkg/sub/package.json": { [field]: `../../../${outside}` },
      },
    ]),
    ["extends, given twice", { "tsconfig.json": twice("extends", outside, "./b"), "b.json": {} }],
    ["references", { "tsconfig.json": { files: [], references: [{ path: outside }] } }],
    [
      "references of a reference",
      {
        "tsconfig.json": { files: [], references: [{ path: "./src" }] },
        "src/tsconfig.json": { extends: "../base.json" },
        "base.json": { extends: outside },
      },
    ],
  ];
  for (const config of CONFIG_NAMES) {
    for (const [what, files] of cases) {
      const name = `${config}, ${what}`;
      const repo = createJsonRepo(t, {
        "../outside/base.json": withPaths({ "@x": ["../repo/src/b.ts"] }),
        ...renameConfig(files, config),
      });
      const root = openRepoRoot(repo);
      const resolver = createImportResolver(root);
      assert.deepEqual(resolver.resolve("src/a.ts", "@x", "static"), EXTERNAL, name);
      assert.deepEqual(resolver.resolve("src/a.ts", "./b", "static"), file("src/b.ts"), name);
      assert.notDeepEqual(resolver.brokenConfigs(), [], name);
      const left = found.splice(0).filter((path) => relativeInside(root.path, path) === undefined);
      assert.deepEqual(left, [], name);
    }
  }
});

test(
  "no network path is opened, not even to look at it",
  { skip: !onWindows && "Windows only" },
  async (t) => {
    const pipe = openPipe(t);
    const { path } = pipe;
    const name = path.split("/").at(-1) ?? "";
    type Case = [name: string, files: Record<string, Json | string>, specifier: string];
    // `main`, `exports`, `imports` and equal keys in a `tsconfig.json` are refused by the resolver itself, so far.
    const cases: Case[] = [
      ["main", { "src/p/package.json": { main: path } }, "./p"],
      ["main of a package", { "node_modules/pkg/package.json": { main: path } }, "pkg"],
      ["exports", { "node_modules/pkg/package.json": { exports: path } }, "pkg"],
      ["imports", { "package.json": { imports: { "#x": path.replaceAll("/", "\\") } } }, "#x"],
      ["imports with slashes", { "package.json": { imports: { "#x": path } } }, "#x"],
      ["a specifier", {}, path],
      ["paths", { "tsconfig.json": withPaths({ "@x": [path] }) }, "@x"],
      ["paths, with ?", { "tsconfig.json": withPaths({ "@x": [path] }) }, "@x?raw"],
      ["paths, with #", { "tsconfig.json": withPaths({ "@x": [path] }) }, "@x#y"],
      ["paths, for all", { "tsconfig.json": withPaths({ "*": ["//./pipe/*"] }) }, name],
      ...[".x", "..x", "...", ".../a", ".x/a"].map((specifier): Case => [
        `paths, ${specifier}`,
        { "tsconfig.json": withPaths({ [specifier]: [path] }) },
        specifier,
      ]),
      ["paths, .x with ?", { "tsconfig.json": withPaths({ ".x": [path] }) }, ".x?raw"],
      ["paths, for all, .x", { "tsconfig.json": withPaths({ "*": [path] }) }, ".x"],
      ["baseUrl", { "tsconfig.json": { compilerOptions: { baseUrl: "//./pipe" } } }, name],
      [
        "baseUrl, .../..",
        { "tsconfig.json": { compilerOptions: { baseUrl: "//./pipe" } } },
        `.../../${name}`,
      ],
      [
        "rootDirs",
        { "tsconfig.json": { compilerOptions: { rootDirs: ["./src", "//./pipe"] } } },
        `./${name}`,
      ],
      ["extends", { "tsconfig.json": { extends: path } }, "@x"],
      [
        "extends of a package",
        { "tsconfig.json": { extends: "p/x.json" }, "node_modules/p/x.json": { extends: path } },
        "@x",
      ],
      ["references", { "tsconfig.json": { references: [{ path }] } }, "@x"],
      ...CONFIG_NAMES.flatMap((config): Case[] => [
        [`a directory ${config}`, { [`${config}/tsconfig.json`]: { extends: path } }, "@x"],
        [
          `a directory ${config}, references`,
          { [`${config}/tsconfig.json`]: { references: [{ path }] } },
          "@x",
        ],
      ]),
      ...["./base.json", "./base", "./dir"].map((base): Case => [
        `extends ${base}, a directory with the name of a file`,
        {
          "tsconfig.json": { extends: base },
          "base.json/tsconfig.json": { extends: path },
          "dir/tsconfig.json/tsconfig.json": { extends: path },
        },
        "@x",
      ]),
      [
        "references to a directory with the name of a file",
        {
          "tsconfig.json": { references: [{ path: "./app" }, { path: "./b.json" }] },
          "app/tsconfig.json/tsconfig.json": { extends: path },
          "b.json/tsconfig.json": { extends: path },
        },
        "@x",
      ],
      [
        "extends of a directory with a dot",
        { "tsconfig.json": { extends: ".x/b.json" }, ".x/b.json": { extends: path } },
        "@x",
      ],
      // The resolver opens the file without the dot or the space.
      ...["./b.json.", "./b.json ", "./d./b.json", "./d.", "pkg/b.json.", "pkg."].map(
        (base): Case => {
          const hostile = { extends: path };
          const files = {
            "tsconfig.json": { extends: base },
            "b.json": hostile,
            "d/b.json": hostile,
            "d/tsconfig.json": hostile,
            "node_modules/pkg/b.json": hostile,
            "node_modules/pkg/tsconfig.json": hostile,
          };
          return [`extends ${JSON.stringify(base)}`, files, "@x"];
        },
      ),
      [
        "references with a dot at the end",
        { "tsconfig.json": { references: [{ path: "./b.json." }] }, "b.json": { extends: path } },
        "@x",
      ],
      ["paths, with NUL", { "tsconfig.json": withPaths({ "@x#y": [path] }) }, "@x\0#y"],
      [
        "paths of a referenced project",
        {
          "tsconfig.json": { files: [], references: [{ path: "./app.json" }] },
          "app.json": { include: ["src/**/*"], ...withPaths({ "@x": [path] }) },
        },
        "@x",
      ],
      [
        "main, with rootDirs of another project",
        {
          "tsconfig.json": {
            files: [],
            references: [{ path: "./app.json" }],
            compilerOptions: { rootDirs: ["./src/lib", "//./pipe"] },
          },
          "app.json": { include: ["src/**/*"] },
          "src/lib/package.json": { main: `./${name}` },
        },
        "./lib",
      ],
      ["extends, twice", { "tsconfig.json": twice("extends", path, "./b"), "b.json": {} }, "@x"],
      [
        "extends, twice in a base",
        {
          "tsconfig.json": { extends: "./b" },
          "b.json": twice("extends", path, "./c"),
          "c.json": {},
        },
        "@x",
      ],
      ["references, twice", { "tsconfig.json": twice("references", [{ path }], []) }, "@x"],
      [
        "path, twice",
        {
          "tsconfig.json": `{"references":[${twice("path", path, "./src")}]}`,
          "src/tsconfig.json": {},
        },
        "@x",
      ],
    ];
    for (const config of CONFIG_NAMES) {
      for (const [what, files, specifier] of cases) {
        const resolve = resolverFor(createJsonRepo(t, renameConfig(files, config)), "src/a.ts");
        assert.equal(resolve(specifier).path, null, `${config}, ${what}`);
      }
    }
    // The resolver looks in `paths` for absolute paths too. These are in the repository, so they get there.
    const repo = createJsonRepo(t, {});
    const missing = join(openRepoRoot(repo).path, "src/missing").replaceAll("\\", "/");
    for (const specifier of [missing, missing.slice("C:".length)]) {
      writeRepoFile(repo, "tsconfig.json", JSON.stringify(withPaths({ [specifier]: [path] })));
      assert.equal(resolverFor(repo, "src/a.ts")(specifier).path, null, specifier);
    }
    assert.equal(await pipe.countVisits(), 0);

    // The pipe does notice the resolver.
    new ResolverFactory().sync(import.meta.dirname, path);
    assert.notEqual(await pipe.countVisits(), 0);
  },
);

test(
  "no link is followed out of the repository, not even to look at its target",
  { skip: !onWindows && "Windows only" },
  async (t) => {
    const pipe = openPipe(t);
    const { path } = pipe;
    for (const [what, links, specifier, files = {}] of listLinkCases(path)) {
      const repo = createJsonRepo(t, files);
      if (!createLinks(repo, links)) return t.skip("Needs the right to create symbolic links");
      const resolver = createImportResolver(openRepoRoot(repo));
      for (const kind of ["static", "require"] as const) {
        assert.equal(resolver.resolve("src/a.ts", specifier, kind).path, null, what);
        resolver.resolve("src/a.ts", "./b", kind);
      }
      // oxlint-disable-next-line no-await-in-loop -- All cases share the pipe.
      assert.equal(await pipe.countVisits(), 0, what);
    }

    // The pipe does notice whoever follows a link to it.
    const repo = createJsonRepo(t, {});
    createLinks(repo, { "src/y.ts": path, "src/x.ts": "src/y.ts" });
    new ResolverFactory({ extensions: [".ts"] }).sync(join(repo, "src"), "./x");
    assert.notEqual(await pipe.countVisits(), 0);
  },
);

test("links inside of the repository are followed, also between packages", (t) => {
  const repo = createJsonRepo(t, {
    "tsconfig.json": { extends: "@cfg/ts/base.json" },
    "node_modules/.pnpm/cfg/base.json": withPaths({ "@lib/*": ["../../../src/shared/*"] }),
    "node_modules/.pnpm/copy/index.js": "",
    "lib/package.json": { name: "@scope/lib", exports: { ".": "./main.ts", "./*": "./*.ts" } },
    "lib/main.ts": "",
    "lib/deep/x.ts": "",
    "lib/index.ts": "",
  });
  // Like pnpm, and with a link to a link.
  const isLinked = createLinks(repo, {
    "node_modules/@cfg/ts": "node_modules/.pnpm/cfg",
    "node_modules/copy": "node_modules/.pnpm/copy",
    "src/node_modules/@scope/lib": "lib",
    "src/shared": "src/node_modules/@scope/lib",
  });
  assert.ok(isLinked);
  const resolver = createImportResolver(openRepoRoot(repo));
  const resolve = (specifier: string) => resolver.resolve("src/a.ts", specifier, "static");
  assert.deepEqual(resolve("@scope/lib"), file("lib/main.ts"));
  assert.deepEqual(resolve("@scope/lib/deep/x"), file("lib/deep/x.ts"));
  assert.deepEqual(resolve("@scope/lib/missing"), EXTERNAL);
  assert.deepEqual(resolve("./shared/deep/x.js"), file("lib/deep/x.ts"));
  assert.deepEqual(resolve("./shared"), file("lib/index.ts"));
  assert.deepEqual(resolve("@lib/deep/x"), file("lib/deep/x.ts"));
  assert.deepEqual(resolve("copy"), EXTERNAL);
  assert.deepEqual(resolver.brokenConfigs(), []);
});

test("a link that leads outside does not cost the imports next to it", (t) => {
  const repo = createJsonRepo(t, {
    "../outside/secret.ts": "",
    "package.json": { imports: { "#pkg": "pkg", "#missing": "missing" } },
    "node_modules/pkg/index.js": "",
    "src/linked.d.ts": "",
  });
  createLinks(repo, { "src/linked": "../../outside/", "node_modules/other": "../../outside/" });
  const resolve = resolverFor(repo, "src/a.ts");
  assert.deepEqual(resolve("./linked/secret"), UNRESOLVED);
  assert.deepEqual(resolve("other/secret"), EXTERNAL);
  assert.deepEqual(resolve("./b"), file("src/b.ts"));
  assert.deepEqual(resolve("pkg"), EXTERNAL);
  assert.deepEqual(resolve("#pkg"), EXTERNAL);
  assert.deepEqual(resolve("#missing"), UNRESOLVED);
});

test("an import of the root does not look for a file next to it", (t) => {
  const found = watchResolver(t);
  const repo = createJsonRepo(t, { "../repo.ts": "" });
  const targets = ["./", "./.", "./#x", "./?x"];
  const imports = Object.fromEntries(targets.map((target, index) => [`#${index}`, target]));
  const exports = Object.fromEntries(targets.map((target, index) => [`./${index}`, target]));
  writeRepoFile(repo, "package.json", JSON.stringify({ name: "me", imports, exports }));
  for (const specifier of [
    "..",
    "../",
    "../../repo",
    "..#x",
    "../#x",
    "..?x",
    ...Object.keys(imports),
  ]) {
    assert.deepEqual(resolverFor(repo, "src/a.ts")(specifier), UNRESOLVED, specifier);
  }
  for (const [index] of targets.entries()) {
    assert.deepEqual(resolverFor(repo, "src/a.ts")(`me/${index}`), EXTERNAL);
  }
  writeRepoFile(repo, "package.json", '{ "name": "me", "workspaces": [], "main": "./." }');
  assert.deepEqual(resolverFor(repo, "src/a.ts")("me"), EXTERNAL);
  const { path: root } = openRepoRoot(repo);
  assert.deepEqual(
    found.filter((path) => relativeInside(root, path) === undefined),
    [],
  );
  writeRepoFile(repo, "index.ts", "");
  assert.deepEqual(resolverFor(repo, "src/a.ts")(".."), file("index.ts"));
});

test("what is only unusual does not cost an import", (t) => {
  const paths = { "@/*": ["./src/*"], "@issue/*": ["./src/Issue #1/*"] };
  const repo = createJsonRepo(t, {
    "tsconfig.json": {
      extends: "@cfg/ts/base.json",
      compilerOptions: { paths, rootDirs: [".", "./bazel-bin"], moduleSuffixes: [".web", ""] },
    },
    "node_modules/@cfg/ts/base.json": {},
    "package.json": `{
      "name": "me",
      "exports": { "deno": "https://a:80/x.ts", "npm": "other", "default": "./src/b.ts" },
      "dependencies": ${twice("x", "1", "2")}
    }`,
    "src/Issue #1/c.ts": "",
    "src/only.web.ts": "",
  });
  // All of them lead outside.
  const isLinked = createLinks(repo, {
    "bazel-bin": "../missing/",
    "src/b-ext": "../../missing/",
    packages: "../missing/",
    "src/index-of.ts": "../../missing.ts",
  });
  if (!isLinked) return t.skip("Needs the right to create symbolic links");
  const resolver = createImportResolver(openRepoRoot(repo));
  const resolve = (specifier: string) => resolver.resolve("src/a.ts", specifier, "static");
  for (const specifier of ["./b", "@/b", "me"]) {
    assert.deepEqual(resolve(specifier), file("src/b.ts"), specifier);
  }
  assert.deepEqual(resolve("@issue/c"), file("src/Issue #1/c.ts"));
  assert.deepEqual(resolve("@/only"), file("src/only.web.ts"));
  assert.deepEqual(resolver.brokenConfigs(), []);
});

test("a broken package.json above does not cost a project its aliases", (t) => {
  const repo = createJsonRepo(t, {
    "package.json": "{ broken",
    "p/package.json": {},
    "p/tsconfig.json": { extends: "cfg/base.json", ...withPaths({ "@b": ["./b.ts"] }) },
    "p/b.ts": "",
    "node_modules/cfg/base.json": {},
  });
  assert.deepEqual(resolverFor(repo, "p/a.ts")("@b"), file("p/b.ts"));
});

test(
  "names that Windows changes or keeps for devices",
  { skip: !onWindows && "Windows only" },
  (t) => {
    // With the file for the console, the resolver would wait for input for ever.
    for (const base of [
      "./b.json.",
      "./b.json ",
      "./CON.json",
      "./sub/nul",
      "./COM1",
      "./CONIN$",
      "pkg/CON.json",
      "pkg/nul",
      "pkg/b.json.",
    ]) {
      for (const name of CONFIG_NAMES) {
        const repo = createJsonRepo(t, {
          [name]: { extends: base },
          "b.json": {},
          "node_modules/pkg/b.json": {},
        });
        const resolver = createImportResolver(openRepoRoot(repo));
        assert.deepEqual(resolver.resolve("src/a.ts", "./b", "static"), file("src/b.ts"), base);
        assert.deepEqual(resolver.brokenConfigs(), [name], base);
      }
    }
    // These only look like it.
    for (const base of [
      "./config/base",
      "./console.json",
      "./null.json",
      "./com10",
      "./a.con.json",
      "pkg/console.json",
    ]) {
      const repo = createJsonRepo(t, {
        "tsconfig.json": { extends: base, ...withPaths({ "@b": ["./src/b.ts"] }) },
      });
      const resolver = createImportResolver(openRepoRoot(repo));
      assert.deepEqual(resolver.resolve("src/a.ts", "@b", "static"), file("src/b.ts"), base);
      assert.deepEqual(resolver.brokenConfigs(), [], base);
    }
    // Without a drive, the resolver would look on that of the current directory, and not of the repository.
    const root = openRepoRoot(createJsonRepo(t, {}));
    const absolute = join(root.path, "src/b").replaceAll("\\", "/");
    const { resolve } = createImportResolver(root);
    assert.deepEqual(resolve("src/a.ts", absolute, "static"), file("src/b.ts"));
    assert.deepEqual(resolve("src/a.ts", absolute.slice("C:".length), "static"), UNRESOLVED);
  },
);

const noDrives = onWindows && "Not on Windows, where C: is a drive";
test("elsewhere than on Windows, a drive is not taken for a path", { skip: noDrives }, (t) => {
  const found = watchResolver(t);
  // As a package, `C:` lies in `node_modules` at the root, and three steps up from there lead outside.
  const climbing = "C:/../../../outside/secret";
  const repo = createJsonRepo(t, {
    "../outside/secret.ts": "",
    "../outside/secret.json": "{}",
    "node_modules/C:/x.js": "",
    "src/deep/er/a.ts": "",
    "src/deep/er/two/a.ts": "",
    "src/deep/er/two/tsconfig.json": { extends: `${climbing}.json` },
  });
  const root = openRepoRoot(repo);
  const resolver = createImportResolver(root);
  assert.deepEqual(resolver.resolve("src/deep/er/a.ts", climbing, "static"), UNRESOLVED);
  assert.deepEqual(resolver.resolve("src/deep/er/two/a.ts", "@x", "static"), EXTERNAL);
  assert.deepEqual(resolver.brokenConfigs(), ["src/deep/er/two/tsconfig.json"]);
  assert.deepEqual(
    found.filter((path) => relativeInside(root.path, path) === undefined),
    [],
  );
});

test("a hostile tsconfig.json or package.json neither ends the scan nor holds it up", (t) => {
  const deep = `${'{"x":'.repeat(100_000)}1${"}".repeat(100_000)}`;
  const files = {
    "tsconfig.json": "/*".repeat(500_000),
    "src/deep/tsconfig.json": `{ "x": ${deep} }`,
    "src/deep/package.json": `{ "imports": ${deep} }`,
    "src/deep/a.ts": "",
    "src/loop/tsconfig.json": { extends: "./tsconfig.json", references: [{ path: "." }] },
    "src/loop/a.ts": "",
    "src/js/jsconfig.json": "/*".repeat(500_000),
    "src/js/a.ts": "",
    "src/js/deep/jsconfig.json": `{ "x": ${deep} }`,
    "src/js/deep/a.ts": "",
    "src/js/loop/jsconfig.json": { extends: "./jsconfig.json", references: [{ path: "." }] },
    "src/js/loop/a.ts": "",
    "src/js/large/jsconfig.json": `{}${" ".repeat(MAX_CONFIG_BYTES)}`,
    "src/js/large/a.ts": "",
    "src/long/package.json": { imports: { "#*": "*".repeat(1_000_000) } },
    "src/long/a.ts": "",
  };
  const resolver = createImportResolver(openRepoRoot(createJsonRepo(t, files)));
  const directories = ["", "deep/", "loop/", "js/", "js/deep/", "js/loop/", "js/large/"];
  for (const importer of directories.map((directory) => `src/${directory}a.ts`)) {
    assert.deepEqual(resolver.resolve(importer, "#x", "static"), UNRESOLVED);
    assert.deepEqual(resolver.resolve(importer, "@x", "static"), EXTERNAL);
  }
  assert.ok(resolver.brokenConfigs().includes("src/js/large/jsconfig.json"));
  const long = `#${"x".repeat(100_000)}`;
  assert.deepEqual(resolver.resolve("src/long/a.ts", long, "static"), UNRESOLVED);
});

test("a tsconfig.json that comes back to itself through a link is broken", (t) => {
  const cases: [name: string, link: string, files: Record<string, Json | string>][] = [
    ["extends", "loop", { "tsconfig.json": { extends: "./loop/tsconfig.json" } }],
    ["extends", "loop", { "jsconfig.json": { extends: "./loop/jsconfig.json" } }],
    ["references", "loop", { "jsconfig.json": { references: [{ path: "./loop/jsconfig.json" }] } }],
    ["references", "loop", { "tsconfig.json": { references: [{ path: "./loop" }] } }],
    [
      "main of a package",
      "node_modules/cfg/loop",
      {
        "tsconfig.json": { extends: "cfg" },
        "node_modules/cfg/package.json": { main: "./loop" },
      },
    ],
  ];
  for (const [name, link, files] of cases) {
    const repo = createJsonRepo(t, files);
    assert.ok(createLinks(repo, { [link]: link === "loop" ? "." : "node_modules/cfg" }));
    const resolver = createImportResolver(openRepoRoot(repo));
    assert.deepEqual(resolver.resolve("src/a.ts", "./b", "static"), file("src/b.ts"), name);
    assert.deepEqual(
      resolver.brokenConfigs(),
      CONFIG_NAMES.filter((config) => config in files),
      name,
    );
  }
});

test("a package in extends with two links to its own directory does not hold up the scan", (t) => {
  // Each step would double the names of the directory, up to 40 links on the way: 2^40 of them.
  const base = "node_modules/base";
  const repo = createRepo(t, {
    "tsconfig.json": '{"extends":"base"}',
    "a.ts": 'import "./b";\n',
    "b.ts": "",
    [`${base}/package.json`]: '{"tsconfig":"./l","main":"./m"}',
  });
  assert.ok(createLinks(repo, { [`${base}/l`]: base, [`${base}/m`]: base }));
  const startedAt = performance.now();
  const resolver = createImportResolver(openRepoRoot(repo));
  assert.deepEqual(resolver.resolve("a.ts", "./b", "static"), file("b.ts"));
  assert.deepEqual(resolver.brokenConfigs(), ["tsconfig.json"]);
  assert.equal(targetOf(indexRepo(t, repo).db, "a.ts"), "b.ts");
  const elapsed = performance.now() - startedAt;
  t.diagnostic(`${elapsed.toFixed(0)} ms`);
  assert.ok(elapsed < 20_000);
});

test("what a package in extends leads to by tsconfig and main is limited", (t) => {
  const base = "node_modules/base";
  const own = withPaths({ "@b": ["./src/b.ts"], "@deep": ["./b.ts"] });
  const configsBrokenBy = (files: Record<string, Json>, extended: string[]) => {
    const config = { extends: extended, ...own };
    const repo = createJsonRepo(t, { ...files, "tsconfig.json": config });
    const resolver = createImportResolver(openRepoRoot(repo));
    const { path } = resolver.resolve("src/a.ts", "@b", "static");
    const broken = resolver.brokenConfigs();
    assert.equal(path, broken.length === 0 ? "src/b.ts" : null);
    return broken;
  };

  // Two relative fields, and one that comes back without a link.
  const usual = {
    [`${base}/package.json`]: { tsconfig: "./lib", main: "./lib/main" },
    [`${base}/lib/package.json`]: { main: "./main/index.js" },
    [`${base}/lib/main/package.json`]: { main: ".." },
  };
  assert.deepEqual(configsBrokenBy(usual, ["base"]), []);

  // What has been accepted is not looked at again, but the rest is.
  const climbing = {
    [`${base}/fine/package.json`]: { main: "./x" },
    [`${base}/evil/package.json`]: { main: "../fine", tsconfig: "../../.." },
  };
  assert.deepEqual(configsBrokenBy(climbing, ["base/fine"]), []);
  assert.deepEqual(configsBrokenBy(climbing, ["base/fine", "base/evil"]), ["tsconfig.json"]);

  // 501 packages, each of which leads to the next one and to a file: 1003 paths. For 300 of them it is 601.
  const chain = Array.from({ length: 501 }, (_, index) => [
    `${base}/d${index}/package.json`,
    { tsconfig: `../d${index + 1}`, main: "./index.js" },
  ]);
  const last = Array.from({ length: 300 }, (_, index) => `base/d${index + 201}`);
  const repo = createJsonRepo(t, {
    ...Object.fromEntries(chain),
    "src/tsconfig.json": { extends: last, ...own },
    "src/long/tsconfig.json": { extends: "base/d0", ...own },
  });
  const resolver = createImportResolver(openRepoRoot(repo));
  assert.deepEqual(resolver.resolve("src/a.ts", "@deep", "static"), file("src/b.ts"));
  assert.deepEqual(resolver.resolve("src/long/a.ts", "@deep", "static"), EXTERNAL);
  assert.deepEqual(resolver.brokenConfigs(), ["src/long/tsconfig.json"]);
});

test("names that differ in case do not hold up the search for a package in extends", (t) => {
  // Without a link, there would be 2^20 names where case does not matter.
  const levels = Array.from({ length: 20 }, (_, index) => [
    `node_modules/base${"/x".repeat(index)}/package.json`,
    { tsconfig: "./X", main: "./x" },
  ]);
  const files = { ...Object.fromEntries(levels), "tsconfig.json": { extends: "base" } };
  const repo = createJsonRepo(t, files);
  const ignoresCase = existsSync(join(repo, "node_modules/BASE"));
  const resolver = createImportResolver(openRepoRoot(repo));
  const startedAt = performance.now();
  assert.deepEqual(resolver.resolve("src/a.ts", "./b", "static"), file("src/b.ts"));
  assert.ok(performance.now() - startedAt < 20_000);
  assert.deepEqual(resolver.brokenConfigs(), ignoresCase ? ["tsconfig.json"] : []);
});

test("a long chain of links does not hold up the scan", (t) => {
  const repo = createJsonRepo(t, {});
  const links = Array.from({ length: 1000 }, (_, index) => [`src/l${index}`, `src/l${index + 1}`]);
  if (!createLinks(repo, Object.fromEntries(links.toReversed()))) {
    return t.skip("Needs the right to create symbolic links");
  }
  const resolve = resolverFor(repo, "src/a.ts");
  const startedAt = performance.now();
  assert.deepEqual(resolve("./b"), file("src/b.ts"));
  assert.deepEqual(resolve("./l0"), UNRESOLVED);
  assert.ok(performance.now() - startedAt < 20_000);
});

test("many names for the same place do not hold up the scan", (t) => {
  const many = Array.from({ length: 50_000 }, (_, index) => `./x${index}/*`);
  const keys = Object.fromEntries(many.map((_, index) => [`./k${index}`, "./src/b.ts"]));
  const repo = createJsonRepo(t, {
    "tsconfig.json": {
      compilerOptions: { rootDirs: Array(5000).fill("."), paths: { "@many/*": many } },
    },
    "package.json": { name: "me", exports: { "./*": many }, imports: { "#*": many } },
    "src/loop/b.ts": "",
    "lib/package.json": { name: "lib", exports: keys },
    "lib/a.ts": "",
  });
  const links = Array.from({ length: 200 }, (_, index) => [`src/loop/l${index}`, "src/loop"]);
  assert.ok(createLinks(repo, Object.fromEntries(links)));
  const resolver = createImportResolver(openRepoRoot(repo));
  const startedAt = performance.now();
  for (let index = 0; index < 100; index++) {
    const specifier = `./loop/l${index}/l${index + 1}/b`;
    assert.deepEqual(resolver.resolve("src/a.ts", specifier, "static"), file("src/loop/b.ts"));
    assert.deepEqual(resolver.resolve("src/a.ts", `@many/${index}`, "static"), UNRESOLVED);
    assert.deepEqual(resolver.resolve("src/a.ts", `#${index}`, "static"), UNRESOLVED);
    assert.deepEqual(resolver.resolve("src/a.ts", `me/${index}`, "static"), EXTERNAL);
    assert.deepEqual(resolver.resolve("lib/a.ts", `lib/k${index}`, "static"), EXTERNAL);
  }
  // It takes about a second. Without limits it would be minutes.
  assert.ok(performance.now() - startedAt < 20_000);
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

test("a change in jsconfig.json is applied without parsing", (t) => {
  const files = { "a.js": 'import "@x";\n', "one.js": "", "two.js": "" };
  const repo = createRepo(t, { ...files, "jsconfig.json": aliasConfig("./one.js") });
  const { db, scan } = indexRepo(t, repo);
  assert.equal(targetOf(db, "a.js"), "one.js");
  writeRepoFile(repo, "jsconfig.json", aliasConfig("./two.js"));
  assert.equal(scan().parsed, 0);
  assert.equal(targetOf(db, "a.js"), "two.js");
  writeRepoFile(repo, "tsconfig.json", aliasConfig("./one.js"));
  assert.equal(scan().parsed, 0);
  assert.equal(targetOf(db, "a.js"), "one.js", "it takes over");
  rmSync(join(repo, "tsconfig.json"));
  writeRepoFile(repo, "jsconfig.json", "{");
  assert.deepEqual(scan().warnings, [
    { path: "jsconfig.json", message: "Could not be loaded; its path aliases are not applied" },
  ]);
  assert.equal(targetOf(db, "a.js"), "external");
});

test("a change in tsconfig.json, or in a file it extends, is applied without parsing", (t) => {
  const repo = createRepo(t, {
    "a.ts": 'import "@x";\n',
    "one.ts": "export {};\n",
    "two.ts": "export {};\n",
    "three.ts": "export {};\n",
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
  // Longer than before on purpose: of a file with this name only the stat data counts, which can be the same on NTFS
  // after two quick writes of the same length (ADR 12).
  writeRepoFile(repo, "config/base.json", aliasConfig("../three.ts"));
  assert.equal(scan().parsed, 0);
  assert.equal(targetOf(db, "a.ts"), "three.ts");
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

/** What `finish()` compares to see whether anything has changed since the scan before. */
function treeStateOf(db: Database): string {
  return String(
    db.prepare("SELECT value FROM index_state WHERE key = 'tree_state'").get()?.["value"],
  );
}

/** Makes the stored state look like that of 0.2.1, which did not put its version in front of the hash. */
function dropVersionOfTreeState(db: Database): void {
  db.exec(
    "UPDATE index_state SET value = substr(value, instr(value, ':') + 1) WHERE key = 'tree_state'",
  );
  assert.match(treeStateOf(db), /^[0-9a-f]{64}$/);
}

test("an index of an older version gets the warnings that it did not store", (t) => {
  const repo = createRepo(t, { "a.ts": 'import "./b";\n', "b.ts": "", "tsconfig.json": "{" });
  const { db, vectors, scan } = indexRepo(t, repo);
  db.exec("UPDATE index_state SET value = '[]' WHERE key = 'broken_configs'");
  db.exec("UPDATE files SET indexer_version = 'older'");
  dropVersionOfTreeState(db);
  assert.deepEqual(getIndexStatus(db, vectors).brokenConfigs, []);

  const { parsed, warnings } = scan();
  assert.equal(parsed, 2);
  assert.deepEqual(warnings, [
    { path: "tsconfig.json", message: "Could not be loaded; its path aliases are not applied" },
  ]);
  assert.deepEqual(getIndexStatus(db, vectors).brokenConfigs, ["tsconfig.json"]);
});

test("an index of an older version loses the warnings that are not true any more", (t) => {
  const repo = createRepo(t, { "a.ts": 'import "./b";\n', "b.ts": "", "tsconfig.json": "{" });
  const { db, vectors, scan } = indexRepo(t, repo);
  db.exec(`UPDATE index_state SET value = '["gone/tsconfig.json","tsconfig.json"]'
           WHERE key = 'broken_configs'`);
  dropVersionOfTreeState(db);

  const { parsed, warnings } = scan();
  assert.equal(parsed, 0);
  assert.deepEqual(
    warnings.map(({ path }) => path),
    ["tsconfig.json"],
  );
  assert.deepEqual(getIndexStatus(db, vectors).brokenConfigs, ["tsconfig.json"]);
});

test("the first import next to a broken tsconfig.json adds a warning and keeps the others", (t) => {
  const repo = createRepo(t, {
    "one/a.ts": 'import "./b";\n',
    "one/tsconfig.json": "{",
    "two/a.ts": "export {};\n",
    "two/tsconfig.json": "{",
  });
  const { db, vectors, scan } = indexRepo(t, repo);
  assert.deepEqual(getIndexStatus(db, vectors).brokenConfigs, ["one/tsconfig.json"]);
  const before = treeStateOf(db);

  writeRepoFile(repo, "two/a.ts", 'import "./b";\n');
  const { parsed, warnings } = scan();
  assert.equal(parsed, 1, "two/a.ts alone");
  assert.equal(treeStateOf(db), before, "the content of a source file does not count");
  const both = ["one/tsconfig.json", "two/tsconfig.json"];
  assert.deepEqual(
    warnings.map(({ path }) => path),
    both,
  );
  assert.deepEqual(getIndexStatus(db, vectors).brokenConfigs, both);
});

test("a scan without changes parses nothing and keeps the list of broken configurations", (t) => {
  const repo = createRepo(t, {
    "one/a.ts": 'import "./b";\n',
    "one/tsconfig.json": "{",
    "two/a.ts": 'import "./b";\n',
    "two/tsconfig.json": "{",
  });
  const { db, vectors, scan } = indexRepo(t, repo);
  const before = treeStateOf(db);
  const both = ["one/tsconfig.json", "two/tsconfig.json"];
  assert.deepEqual(getIndexStatus(db, vectors).brokenConfigs, both);

  const { parsed, warnings } = scan();
  assert.equal(parsed, 0);
  assert.deepEqual(
    warnings.map(({ path }) => path),
    both,
  );
  assert.deepEqual(getIndexStatus(db, vectors).brokenConfigs, both);
  assert.equal(treeStateOf(db), before);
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
