// Imports between the packages of a monorepo, see ADR 35. Nothing is installed or built in these
// repositories, unless a test says so.
import assert from "node:assert/strict";
import { rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { ResolverFactory } from "oxc-resolver";

import { listSources } from "../src/ast/package-entry.ts";
import { createImportResolver } from "../src/ast/resolve.ts";
import { openWorkspace, parsePackageList } from "../src/ast/workspace.ts";
import { MAX_CONFIG_BYTES } from "../src/fs/policy.ts";
import {
  embedPendingChunks,
  getFileDependencies,
  openRepoRoot,
  scanRepo,
  type Database,
  type ImportKind,
} from "../src/index.ts";
import {
  createFakeEmbedder,
  createLinks,
  createRepo,
  createTempDirectory,
  indexRepo,
  writeRepoFile,
} from "./helpers.ts";

type Json = Record<string, unknown>;
type Condition = "import" | "require";

const PNPM = "packages:\n  - packages/*\n";
const EXTERNAL = "external";

/** A monorepo with `packages/lib`, which is called `lib`, and a file `packages/app/a.ts`. */
function createMonorepo(
  t: TestContext,
  lib: Json,
  files: Record<string, string | Json> = {},
): string {
  const all = {
    "pnpm-workspace.yaml": PNPM,
    "package.json": { name: "root", private: true },
    "packages/app/package.json": { name: "app" },
    "packages/app/a.ts": "",
    "packages/lib/package.json": { name: "lib", ...lib },
    ...files,
  };
  const texts = Object.entries(all).map(([path, content]) => [
    path,
    typeof content === "string" ? content : JSON.stringify(content),
  ]);
  return createRepo(t, Object.fromEntries(texts));
}

/** Resolves imports from one file. Gives the path, or how the import was classified. */
function importsFrom(repo: string, importer = "packages/app/a.ts") {
  const resolver = createImportResolver(openRepoRoot(repo));
  return (specifier: string, kind: ImportKind = "static") => {
    const { path, resolution } = resolver.resolve(importer, specifier, kind);
    return path ?? resolution;
  };
}

/** Which of these packages are found from the root. */
function foundIn(repo: string, names: string[]): string[] {
  const { find } = openWorkspace(openRepoRoot(repo));
  return names.filter((name) => find(".", name) !== undefined);
}

function targetsOf(db: Database, path: string): string[] {
  return getFileDependencies(db, path).map((entry) => entry.path ?? entry.resolution);
}

function listSourcesOf(manifest: Json, subpath = ".", condition: Condition = "import"): string[] {
  return listSources(manifest, subpath, condition);
}

function sourcesOf(exports: unknown, subpath?: string, condition?: Condition): string[] {
  return listSourcesOf({ name: "lib", main: "./main.js", exports }, subpath, condition);
}

/** Every request that the resolver of `oxc-resolver` gets from now on. */
function recordRequests(t: TestContext): string[] {
  const requests: string[] = [];
  for (const name of ["sync", "resolveFileSync"] as const) {
    const original = ResolverFactory.prototype[name];
    t.mock.method(
      ResolverFactory.prototype,
      name,
      function record(this: ResolverFactory, from: string, request: string) {
        requests.push(request);
        return original.call(this, from, request);
      },
    );
  }
  return requests;
}

test("reads the list of packages from pnpm-workspace.yaml, however it is written", () => {
  const lists: Record<string, string[]> = {
    "packages:\n  - packages/*\n  - 'apps/*'\n  - \"docs\"\n": ["packages/*", "apps/*", "docs"],
    "packages:\r\n  - 'a'\r\n  - b\r\n": ["a", "b"],
    "# first\npackages: # which\n\n  # why\n  - a # one\n  - 'b#c' # two\n": ["a", "b#c"],
    "packages:\n- a\n- '!b/**'\ncatalog:\n  - x\n": ["a", "!b/**"],
    "allowBuilds:\n  packages: true\npackages:\n  - .\n  - a": [".", "a"],
    "packages:\n  - a\n---\nother: 1\n": ["a"],
    "packages: [\"a/*\", 'b', c]\n": ["a/*", "b", "c"],
    "packages:\n  [\n    a, # one\n    'b',\n  ]\n": ["a", "b"],
    "packages: []\n": [],
    "packages:\n": [],
    '"packages":\n  - a\n': ["a"],
  };
  for (const [yaml, expected] of Object.entries(lists)) {
    assert.deepEqual(parsePackageList(yaml), expected, yaml);
  }

  assert.equal(parsePackageList("catalog:\n  a: 1\n"), undefined, "settings only");
  assert.equal(parsePackageList(""), undefined);
  const refused = [
    "packages: &all\n  - a\n",
    "packages: *all\n",
    "packages: a\n",
    "packages: |\n  - a\n",
    "packages:\n  a: b\n",
    "packages:\n  - a: b\n",
    "packages:\n  - !b\n",
    "packages:\n  - *a\n",
    "packages:\n  - 'a\n",
    'packages:\n  - "a\\x2f"\n',
    "packages:\n  - a\n    - b\n",
    "packages:\n  - a\n   b\n",
    "packages:\n\t- a\n",
    "packages:\n  -\n",
    // A `#` without a space in front belongs to the name. Only in quotes is that clear enough.
    "packages:\n  - a#b\n",
    "packages: [a, b\n",
    "packages: [a b]\n",
    "packages: [a] b\n",
    "packages:\n  - a\npackages:\n  - b\n",
  ];
  for (const yaml of refused) assert.equal(parsePackageList(yaml), null, yaml);
});

test("finds packages by pattern: stars, exclusions, no links and no denied directories", (t) => {
  const names = [
    "one",
    "two",
    "deep",
    "deeper",
    "hidden",
    "excluded",
    "below-excluded",
    "fixture",
    "installed",
    "built",
    "linked",
    "root",
  ];
  const repo = createRepo(t, {
    "package.json": '{ "name": "root" }',
    "packages/one/package.json": '{ "name": "one" }',
    "packages/one/test/fixture/package.json": '{ "name": "fixture" }',
    "packages/two/package.json": '\uFEFF{ "name": "two" }',
    "packages/.hidden/package.json": '{ "name": "hidden" }',
    "packages/no-name/package.json": "{}",
    "packages/no-json/package.json": "{ name",
    "packages/array/package.json": "[]",
    "apps/deep/package.json": '{ "name": "deep" }',
    "apps/deep/er/package.json": '{ "name": "deeper" }',
    "apps/excluded/package.json": '{ "name": "excluded" }',
    "apps/excluded/below/package.json": '{ "name": "below-excluded" }',
    "apps/node_modules/installed/package.json": '{ "name": "installed" }',
    "apps/dist/package.json": '{ "name": "built" }',
  });
  const outside = createTempDirectory(t);
  writeRepoFile(outside, "package.json", '{ "name": "linked" }');
  symlinkSync(outside, join(repo, "packages/linked"), "junction");

  const found = (...patterns: string[]) => {
    const list = patterns.map((pattern) => `  - '${pattern}'\n`).join("");
    writeRepoFile(repo, "pnpm-workspace.yaml", `packages:\n${list}`);
    return foundIn(repo, names);
  };
  assert.deepEqual(found("packages/*"), ["one", "two", "root"]);
  assert.deepEqual(found("./packages/*/", "packages/.*"), ["one", "two", "hidden", "root"]);
  assert.deepEqual(found("packages/*e", "packages/t*w*o"), ["one", "two", "root"]);
  assert.deepEqual(found("packages/on*ne", "packages/*x*"), ["root"]);
  assert.deepEqual(found("apps/**"), ["deep", "deeper", "excluded", "below-excluded", "root"]);
  assert.deepEqual(found("apps/deep/**"), ["deep", "deeper", "root"], "** can stand for nothing");
  assert.deepEqual(found("**/er"), ["deeper", "root"]);
  assert.deepEqual(found("apps/**", "!apps/excluded"), [
    "deep",
    "deeper",
    "below-excluded",
    "root",
  ]);
  assert.deepEqual(found("!apps/excluded/**", "apps/**"), ["deep", "deeper", "root"]);
  assert.deepEqual(found("**", "!**/test/**"), [
    "one",
    "two",
    "deep",
    "deeper",
    "excluded",
    "below-excluded",
    "root",
  ]);
  assert.deepEqual(found("apps/node_modules/*", "apps/dist", "packages/linked"), ["root"]);
  assert.deepEqual(found("."), ["root"]);
});

test("a pattern that is not understood leaves no packages, and the scan says so", (t) => {
  const repo = createMonorepo(
    t,
    { main: "index.ts" },
    { "packages/lib/index.ts": "", "packages/app/a.ts": 'import "lib";\n' },
  );
  const { db, scan } = indexRepo(t, repo);
  assert.deepEqual(targetsOf(db, "packages/app/a.ts"), ["packages/lib/index.ts"]);
  assert.deepEqual(scan().warnings, []);

  const message = "Could not be understood; imports between its packages are external";
  const broken = {
    "a brace": "packages:\n  - packages/{lib,app}\n",
    "a quoted brace": "packages:\n  - 'packages/{lib,app}'\n",
    "a class": "packages:\n  - 'packages/[a-z]*'\n",
    "a way out": "packages:\n  - 'packages/*'\n  - '../other/*'\n",
    "an absolute path": "packages:\n  - '/packages/*'\n",
    "a backslash": "packages:\n  - 'packages\\*'\n",
    "no YAML": "packages:\n  - 'packages/*\n",
    "too large": `${PNPM}#${"x".repeat(MAX_CONFIG_BYTES)}\n`,
  };
  for (const [label, yaml] of Object.entries(broken)) {
    writeRepoFile(repo, "pnpm-workspace.yaml", yaml);
    assert.deepEqual(scan().warnings, [{ path: "pnpm-workspace.yaml", message }], label);
    assert.deepEqual(targetsOf(db, "packages/app/a.ts"), [EXTERNAL], label);
  }

  writeRepoFile(repo, "pnpm-workspace.yaml", PNPM);
  assert.deepEqual(scan().warnings, []);
  assert.deepEqual(targetsOf(db, "packages/app/a.ts"), ["packages/lib/index.ts"]);
});

test("reads workspaces of package.json, unless pnpm-workspace.yaml has a list", (t) => {
  const repo = createRepo(t, {
    "a/package.json": '{ "name": "a" }',
    "b/package.json": '{ "name": "b" }',
  });
  const found = (workspaces: unknown, yaml = "catalog:\n  x: 1\n") => {
    writeRepoFile(repo, "package.json", JSON.stringify({ workspaces }));
    writeRepoFile(repo, "pnpm-workspace.yaml", yaml);
    return foundIn(repo, ["a", "b"]);
  };
  assert.deepEqual(found(["a"]), ["a"]);
  assert.deepEqual(found({ packages: ["b"], nohoist: ["**"] }), ["b"]);
  assert.deepEqual(found(["a"], "packages:\n  - b\n"), ["b"]);
  assert.deepEqual(
    found(["a"], "packages:\n  - 'b\n"),
    [],
    "no guess if pnpm cannot read it either",
  );
  assert.deepEqual(found(undefined), []);
  for (const wrong of ["a", [1], { packages: "a" }, null, ["a", "{b"]]) {
    assert.deepEqual(found(wrong), [], JSON.stringify(wrong));
    assert.equal(openWorkspace(openRepoRoot(repo)).broken, "package.json");
  }
});

test("chooses the entry of a package as Node.js does", () => {
  assert.deepEqual(sourcesOf("./a.js"), ["a.js"]);
  assert.deepEqual(sourcesOf("./a.js", "./a.js"), [], "exports hides everything else");
  assert.deepEqual(sourcesOf({ ".": "./a.js", "./b": "./src/b.ts" }, "./b"), ["src/b.ts"]);
  assert.deepEqual(sourcesOf({ "./b": "./b.js" }), []);
  assert.deepEqual(sourcesOf(null), ["main.js"], "null means that there is no exports");

  const conditions = {
    browser: "./browser.js",
    import: { types: "./dist/a.d.mts", default: "./dist/a.mjs" },
    require: { types: "./dist/a.d.cts", default: "./dist/b.cjs" },
  };
  assert.deepEqual(sourcesOf(conditions), ["src/a.mjs"]);
  assert.deepEqual(sourcesOf(conditions, ".", "require"), ["src/b.cjs", "src/a.cjs"]);
  assert.deepEqual(sourcesOf({ ".": conditions }), ["src/a.mjs"]);
  // The first condition that applies wins, and one without a result does not end the search.
  assert.deepEqual(sourcesOf({ default: "./a.js", import: "./b.js" }), ["a.js"]);
  assert.deepEqual(sourcesOf({ node: { require: "./a.js" }, import: "./b.js" }), ["b.js"]);
  assert.deepEqual(sourcesOf({ browser: "./a.js" }), []);
  // The code comes before the declarations, wherever `types` stands.
  assert.deepEqual(sourcesOf({ types: "./index.d.ts", default: "./dist/index.js" }), [
    "src/index.js",
    "index.d.ts",
  ]);
  assert.deepEqual(sourcesOf({ types: "./types/a.d.ts" }), ["types/a.d.ts"]);

  const patterns = {
    "./*": "./dist/*.js",
    "./features/*": { import: "./dist/features/*/index.js" },
    "./features/*.css": "./styles/*.css",
    "./features/internal/*": null,
    "./features/exact": "./dist/exact.js",
    "./two/*": "./dist/*/*.js",
    "./no-star/*": "./dist/same.js",
  };
  assert.deepEqual(sourcesOf(patterns, "./a"), ["src/a.js"]);
  assert.deepEqual(sourcesOf(patterns, "./a/b"), ["src/a/b.js"], "* matches slashes");
  assert.deepEqual(sourcesOf(patterns, "./features/x"), ["src/features/x/index.js"]);
  assert.deepEqual(sourcesOf(patterns, "./features/x.css"), ["styles/x.css"], "the longer key");
  assert.deepEqual(sourcesOf(patterns, "./features/exact"), ["src/exact.js"]);
  assert.deepEqual(sourcesOf(patterns, "./features/internal/x"), [], "null wins over ./*");
  assert.deepEqual(sourcesOf(patterns, "./features/x", "require"), [], "no way back to ./*");
  assert.deepEqual(sourcesOf(patterns, "./two/x"), ["src/x/x.js"]);
  assert.deepEqual(sourcesOf(patterns, "./no-star/x"), ["src/same.js"]);
  assert.deepEqual(sourcesOf(patterns, "./features/"), []);
  assert.deepEqual(sourcesOf(patterns, "./$&"), ["src/$&.js"], "not a replacement pattern");
  assert.deepEqual(sourcesOf({ "./a": "./a.js", "./*/*": "./b.js" }, "./x/y"), []);
  // Too long for a path. The star must not stay: except on Windows, it can be a part of a name.
  assert.deepEqual(sourcesOf(patterns, `./${"x".repeat(5000)}`), []);

  // What is not understood has no source, and nothing less specific takes its place.
  assert.deepEqual(sourcesOf(["./a.js"]), []);
  assert.deepEqual(sourcesOf({ ".": ["./a.js", "./b.js"] }), []);
  assert.deepEqual(sourcesOf({ import: [{ node: "./a.js" }], default: "./b.js" }), []);
  assert.deepEqual(sourcesOf({ import: null, default: "./b.js" }), []);
  assert.deepEqual(sourcesOf({ types: "./a.d.ts", default: null }), []);
  assert.deepEqual(sourcesOf({ "./a": ["./a.js"], "./*": "./b.js" }, "./a"), []);
  assert.deepEqual(sourcesOf({ ".": "./a.js", import: "./b.js" }), [], "keys of both kinds");
  assert.deepEqual(sourcesOf({}), []);
  for (const wrong of [false, 1, ""]) assert.deepEqual(sourcesOf(wrong), []);
});

test("without exports, main and its relatives name the entry, and every file can be imported", () => {
  const all = { main: "dist/a.cjs", module: "./dist/b.mjs", types: "dist/c.d.ts" };
  assert.deepEqual(listSourcesOf(all), ["src/b.mjs", "src/a.cjs", "src/c.js"]);
  assert.deepEqual(listSourcesOf(all, ".", "require"), ["src/a.cjs", "src/b.mjs", "src/c.js"]);
  assert.deepEqual(listSourcesOf({}), ["index.js"]);
  assert.deepEqual(listSourcesOf({ main: 1 }), ["index.js"]);
  assert.deepEqual(listSourcesOf({ typings: "./a.d.ts" }), ["index.js", "a.d.ts"]);
  assert.deepEqual(listSourcesOf({ main: "dist" }), ["src"]);
  assert.deepEqual(listSourcesOf({ main: "./dist/" }), ["src"]);
  assert.deepEqual(listSourcesOf(all, "./dist/x.js"), ["src/x.js"]);
  assert.deepEqual(listSourcesOf(all, "./dist/src/x.js"), ["src/x.js"]);
  assert.deepEqual(listSourcesOf(all, "./lib/x"), ["lib/x"]);
  assert.deepEqual(listSourcesOf(all, "./distant/x"), ["distant/x"]);
});

test("leads from dist to the source, whatever its extension", (t) => {
  const files = {
    ts: "a.ts",
    tsx: "b.tsx",
    mts: "c.mts",
    cts: "d.cts",
    js: "e.js",
    folder: "f/index.ts",
    both: "g.ts",
  };
  const exports = Object.fromEntries(
    Object.entries(files).map(([name, file]) => [
      `./${name}`,
      `./dist/${file.replace(/\.\w+$/, ".js")}`,
    ]),
  );
  const repo = createMonorepo(
    t,
    {
      exports: {
        ...exports,
        "./m": "./dist/c.mjs",
        "./m-from-ts": "./dist/a.mjs",
        "./c": "./dist/d.cjs",
        "./c-from-ts": "./dist/a.cjs",
        "./types": { types: "./dist/a.d.ts" },
        "./missing": "./dist/missing.js",
        "./package.json": "./package.json",
        "./source": "./src/a.ts",
      },
    },
    {
      ...Object.fromEntries(Object.values(files).map((file) => [`packages/lib/src/${file}`, ""])),
      "packages/lib/src/g.js": "",
    },
  );
  const from = importsFrom(repo);
  for (const [name, file] of Object.entries(files)) {
    assert.equal(from(`lib/${name}`), `packages/lib/src/${file}`);
  }
  assert.equal(from("lib/m"), "packages/lib/src/c.mts");
  assert.equal(from("lib/m-from-ts"), "packages/lib/src/a.ts");
  assert.equal(from("lib/c"), "packages/lib/src/d.cts");
  assert.equal(from("lib/c-from-ts", "require"), "packages/lib/src/a.ts");
  assert.equal(from("lib/types"), "packages/lib/src/a.ts");
  assert.equal(from("lib/source"), "packages/lib/src/a.ts");
  assert.equal(from("lib/package.json"), "packages/lib/package.json");
  assert.equal(from("lib/missing"), EXTERNAL);
  assert.equal(from("lib"), EXTERNAL);
  assert.equal(from("lib/dist/a.js"), EXTERNAL);
});

/** How a package manager declares the packages, and where it puts its links to them. */
const MANAGERS: Record<string, { declares: Record<string, string | Json>; modules?: string }> = {
  npm: {
    declares: { "package.json": { workspaces: ["packages/*"] } },
    modules: "node_modules",
  },
  yarn: {
    declares: { "package.json": { workspaces: { packages: ["packages/*"], nohoist: ["**/x"] } } },
    modules: "node_modules",
  },
  "yarn with Plug'n'Play": {
    declares: { "package.json": { workspaces: ["packages/*"] }, ".pnp.cjs": "module.exports = 1;" },
  },
  "bun with isolated installs": {
    declares: { "package.json": { workspaces: { packages: ["packages/*"], catalog: {} } } },
    modules: "packages/app/node_modules",
  },
  pnpm: {
    declares: { "package.json": {}, "pnpm-workspace.yaml": PNPM },
    modules: "packages/app/node_modules",
  },
};

for (const [manager, { declares, modules }] of Object.entries(MANAGERS)) {
  test(`installing and building a monorepo changes no import: ${manager}`, (t) => {
    const files = {
      ...declares,
      "packages/config/package.json": { name: "@acme/config" },
      "packages/config/base.json": { compilerOptions: { strict: true } },
      "packages/main/package.json": { name: "main", main: "dist/index.js", types: "index.d.ts" },
      "packages/main/src/index.ts": "",
      // Of these, the resolver would take one as long as there is no `dist`.
      "packages/main/index.d.ts": "",
      "packages/main/index.js": "",
      "packages/module/package.json": { name: "bundled", module: "./dist/index.js" },
      "packages/module/src/index.ts": "",
      "packages/module/index.js": "",
      "packages/exports/package.json": {
        name: "@acme/exports",
        exports: {
          ".": { import: "./dist/index.js", require: "./dist/index.cjs" },
          "./*": "./dist/*.js",
        },
      },
      "packages/exports/src/index.ts": "",
      "packages/exports/src/sub/x.ts": "",
      "packages/exports/index.ts": "",
      "packages/app/package.json": { name: "app" },
      "packages/app/tsconfig.json": {
        extends: "@acme/config/base.json",
        compilerOptions: { paths: { "~/*": ["./*"] } },
      },
      "packages/app/a.ts": "",
    };
    const texts = Object.entries(files).map(([path, content]) => [
      path,
      typeof content === "string" ? content : JSON.stringify(content),
    ]);
    const repo = createRepo(t, Object.fromEntries(texts));
    const names = {
      main: "packages/main/src/index.ts",
      "main/index.js": "packages/main/index.js",
      bundled: "packages/module/src/index.ts",
      "@acme/exports": "packages/exports/src/index.ts",
      "@acme/exports/sub/x": "packages/exports/src/sub/x.ts",
      "@acme/config/base.json": "packages/config/base.json",
      "~/a": "packages/app/a.ts",
      react: EXTERNAL,
    };
    const assertSame = (when: string): void => {
      const fromApp = importsFrom(repo);
      const found = Object.keys(names).map((name) => [name, fromApp(name)]);
      assert.deepEqual(Object.fromEntries(found), names, when);
      assert.equal(fromApp("@acme/exports", "require"), names["@acme/exports"], when);
    };

    assertSame("after a clone");
    if (modules) {
      const packages = { main: "main", bundled: "module", "@acme/exports": "exports" };
      const links = Object.entries({ ...packages, "@acme/config": "config" });
      createLinks(
        repo,
        Object.fromEntries(links.map(([name, to]) => [`${modules}/${name}`, `packages/${to}`])),
      );
      writeRepoFile(repo, "node_modules/react/index.js", "");
      assertSame("installed");
    }
    for (const name of ["main", "module", "exports"]) {
      for (const file of ["index.js", "index.d.ts", "index.cjs", "sub/x.js"]) {
        writeRepoFile(repo, `packages/${name}/dist/${file}`, "");
      }
    }
    assertSame("installed and built");
  });
}

test("an installed link to another package of the repository is what counts", (t) => {
  const repo = createMonorepo(
    t,
    { main: "dist/index.js" },
    {
      "packages/lib/src/index.ts": "",
      "packages/lib/src/missing.ts": "",
      "packages/fork/package.json": { name: "fork", main: "dist/index.js" },
      "packages/fork/src/index.ts": "",
      "packages/fork/src/x.ts": "",
      "unlisted/index.ts": "",
    },
  );
  assert.equal(importsFrom(repo)("lib"), "packages/lib/src/index.ts");
  // As with `"lib": "link:../fork"` and `"other": "workspace:fork@*"` in the `package.json` of the app.
  createLinks(repo, {
    "packages/app/node_modules/lib": "packages/fork",
    "packages/app/node_modules/other": "packages/fork",
  });
  for (const name of ["lib", "other"]) {
    const from = importsFrom(repo);
    assert.equal(from(name), "packages/fork/src/index.ts", name);
    assert.equal(from(`${name}/dist/x`), "packages/fork/src/x.ts", name);
    assert.equal(from(`${name}/dist/missing`), EXTERNAL, name);
  }

  // What is no package of the workspace, and what is not even in the repository.
  writeRepoFile(join(repo, ".."), "outside/index.ts", "");
  for (const [target, expected] of [
    ["unlisted", "unlisted/index.ts"],
    ["../outside", EXTERNAL],
  ] as const) {
    const link = join(repo, "packages/app/node_modules/lib");
    rmSync(link, { recursive: true });
    symlinkSync(join(repo, target), link, "junction");
    assert.equal(importsFrom(repo)("lib"), expected, target);
  }
});

test("an installed link to the root or into a build means the package all the same", (t) => {
  const repo = createMonorepo(
    t,
    { main: "index.js", publishConfig: { directory: "dist" } },
    {
      "package.json": { name: "root", main: "dist/index.js" },
      "src/index.ts": "",
      "index.js": "",
      "packages/lib/package.json": { name: "lib", main: "dist/index.js" },
      "packages/lib/src/index.ts": "",
      "packages/lib/dist/package.json": { main: "index.js" },
      "packages/lib/dist/index.js": "",
      "packages/lib/build/index.js": "",
      "example/package.json": { dependencies: { root: "link:.." } },
      "example/a.ts": "",
    },
  );
  const check = (when: string): void => {
    for (const importer of ["packages/app/a.ts", "example/a.ts"]) {
      assert.equal(importsFrom(repo, importer)("root"), "src/index.ts", `${importer} ${when}`);
    }
    assert.equal(importsFrom(repo)("lib"), "packages/lib/src/index.ts", when);
  };
  check("after a clone");
  // pnpm links a package to `publishConfig.directory`.
  createLinks(repo, {
    "packages/app/node_modules/root": "",
    "example/node_modules/root": "",
    "packages/app/node_modules/lib": "packages/lib/dist",
  });
  check("installed");
  const link = join(repo, "packages/app/node_modules/lib");
  rmSync(link, { recursive: true });
  symlinkSync(join(repo, "packages/lib/build"), link, "junction");
  check("linked to another directory of the package");

  // Like a second working tree that shares what is installed for the first one. Nobody looks into it.
  rmSync(join(repo, "packages/app/node_modules"), { recursive: true });
  writeRepoFile(join(repo, ".."), "outside/lib/index.js", "");
  symlinkSync(join(repo, "../outside"), join(repo, "packages/app/node_modules"), "junction");
  check("with node_modules elsewhere");
});

test("a file that is named as it is comes before one of another kind next to it", (t) => {
  const repo = createMonorepo(
    t,
    {
      exports: {
        "./c": "./index.cjs",
        "./m": "./index.mjs",
        "./j": "./only.js",
        "./compiled": "./index.js",
      },
    },
    {
      "packages/lib/index.ts": "",
      "packages/lib/index.js": "",
      "packages/lib/index.cjs": "",
      "packages/lib/index.mjs": "",
      "packages/lib/only.js": "",
      "packages/lib/only.mts": "",
    },
  );
  const assertNamed = (when: string): void => {
    const from = importsFrom(repo);
    assert.equal(from("lib/c", "require"), "packages/lib/index.cjs", when);
    assert.equal(from("lib/m"), "packages/lib/index.mjs", when);
    assert.equal(from("lib/j"), "packages/lib/only.js", when);
    assert.equal(from("lib/compiled"), "packages/lib/index.ts", when);
  };
  assertNamed("after a clone");
  createLinks(repo, { "node_modules/lib": "packages/lib" });
  assertNamed("installed");
});

test("a package can import itself, the root and a package with a scope", (t) => {
  const repo = createMonorepo(
    t,
    { exports: { ".": "./dist/index.js", "./sub": "./dist/sub.js" } },
    {
      "package.json": { name: "root", main: "tools.ts" },
      "tools.ts": "",
      "packages/lib/src/index.ts": "",
      "packages/lib/src/sub.ts": "",
      "packages/scoped/package.json": { name: "@scope/lib", main: "dist/index.js" },
      "packages/scoped/src/index.ts": "",
      "packages/scoped/src/deep/x.ts": "",
    },
  );
  const fromLib = importsFrom(repo, "packages/lib/src/sub.ts");
  assert.equal(fromLib("lib"), "packages/lib/src/index.ts");
  assert.equal(fromLib("lib/sub"), "packages/lib/src/sub.ts", "even the same file");
  assert.equal(fromLib("root"), "tools.ts");
  assert.equal(fromLib("@scope/lib"), "packages/scoped/src/index.ts");
  assert.equal(fromLib("@scope/lib/dist/deep/x"), "packages/scoped/src/deep/x.ts");
  assert.equal(importsFrom(repo, "tools.ts")("root"), "tools.ts");
  for (const other of ["@scope", "@scope/", "@scope/library", "library", "lib2/sub", "LIB"]) {
    assert.equal(fromLib(other), EXTERNAL, other);
  }
});

test("a name that two packages share means neither of them, not even to themselves", (t) => {
  const files = {
    "packages/lib/index.ts": "",
    "packages/lib/b.ts": "",
    "packages/other/index.ts": "",
    "index.ts": "",
  };
  const twice = createMonorepo(
    t,
    { main: "index.ts" },
    { ...files, "packages/other/package.json": { name: "lib", main: "index.ts" } },
  );
  assert.equal(importsFrom(twice)("lib"), EXTERNAL);
  assert.equal(importsFrom(twice, "packages/lib/b.ts")("lib"), EXTERNAL);

  // The root counts like any other package.
  const likeRoot = createMonorepo(
    t,
    { main: "index.ts" },
    { ...files, "package.json": { name: "lib", main: "index.ts" } },
  );
  assert.equal(importsFrom(likeRoot)("lib"), EXTERNAL);
  assert.equal(importsFrom(likeRoot, "index.ts")("lib"), EXTERNAL);
  assert.equal(importsFrom(likeRoot, "packages/lib/b.ts")("lib"), EXTERNAL);

  // One that is not declared does not count.
  const fixture = createMonorepo(
    t,
    { main: "index.ts" },
    { ...files, "packages/app/fixture/package.json": { name: "lib", main: "index.ts" } },
  );
  assert.equal(importsFrom(fixture)("lib"), "packages/lib/index.ts");
  assert.equal(importsFrom(fixture, "packages/app/fixture/b.ts")("lib"), EXTERNAL, "means itself");
});

test("a template inside of a package gets what its own package.json asks for", (t) => {
  const template = (manifest: Json | string) => {
    const repo = createMonorepo(
      t,
      { main: "index.ts" },
      {
        "packages/lib/index.ts": "",
        "packages/app/template/package.json": manifest,
        "packages/app/template/src/main.ts": "",
      },
    );
    return importsFrom(repo, "packages/app/template/src/main.ts")("lib");
  };
  const LOCAL = "packages/lib/index.ts";
  assert.equal(template({ devDependencies: { lib: "^1.0.0" } }), EXTERNAL);
  for (const field of ["dependencies", "peerDependencies", "optionalDependencies"]) {
    assert.equal(template({ [field]: { lib: "*" } }), EXTERNAL, field);
  }
  for (const version of ["npm:other@1", "catalog:", "https://x.test/lib.tgz"]) {
    assert.equal(template({ dependencies: { lib: version } }), EXTERNAL, version);
  }
  for (const version of ["workspace:*", "link:../../lib", "file:../../lib"]) {
    assert.equal(template({ dependencies: { lib: version } }), LOCAL, version);
  }
  const both = { peerDependencies: { lib: "^1" }, devDependencies: { lib: "workspace:*" } };
  assert.equal(template(both), LOCAL);
  assert.equal(template({ type: "module" }), LOCAL, "it does not mention the package");
  assert.equal(template({ dependencies: ["lib"] }), LOCAL);
  assert.equal(template("{ broken"), EXTERNAL);

  // A package of the workspace may ask for a version: pnpm links it if the version fits.
  const member = createMonorepo(
    t,
    { main: "index.ts" },
    {
      "packages/lib/index.ts": "",
      "packages/app/package.json": { name: "app", dependencies: { lib: "^1.0.0" } },
    },
  );
  assert.equal(importsFrom(member)("lib"), LOCAL);
});

test("only takes over what would be external", (t) => {
  const repo = createMonorepo(
    t,
    { exports: { ".": "./dist/index.js" } },
    {
      "packages/lib/src/index.ts": "",
      "packages/fs/package.json": { name: "fs", main: "index.ts" },
      "packages/fs/index.ts": "",
      "packages/alias/package.json": { name: "aliased", main: "index.ts" },
      "packages/alias/index.ts": "",
      "packages/copy/package.json": { name: "copy", main: "index.ts" },
      "packages/copy/index.ts": "",
      "packages/app/tsconfig.json": {
        compilerOptions: { paths: { aliased: ["./missing.ts"], lib: ["./own.ts"] } },
      },
      "packages/app/own.ts": "",
      "packages/app/node_modules/copy/package.json": { name: "copy", main: "index.js" },
      "packages/app/node_modules/copy/index.js": "",
      "packages/lib/dist/index.js": "",
      "packages/other/a.ts": "",
      "packages/other/node_modules/.keep": "",
    },
  );
  const fromApp = importsFrom(repo);
  assert.equal(fromApp("fs"), "builtin");
  assert.equal(fromApp("lib"), "packages/app/own.ts", "an alias comes first");
  assert.equal(fromApp("aliased"), "unresolved", "and so does a broken one");
  assert.equal(fromApp("copy"), EXTERNAL, "installed from the registry");
  assert.equal(fromApp("./lib"), "unresolved");

  // Installed and built, as after `pnpm install` and `pnpm build`.
  symlinkSync(
    join(repo, "packages/lib"),
    join(repo, "packages/other/node_modules/lib"),
    "junction",
  );
  assert.equal(importsFrom(repo, "packages/other/a.ts")("lib"), "packages/lib/src/index.ts");
});

test("never leaves the package or looks into dist, whatever its package.json says", (t) => {
  const targets = [
    "../../outside/secret.js",
    "./../../outside/secret.js",
    "./x/../../../outside/secret.js",
    "/abs/secret.js",
    "C:/abs/secret.js",
    "./C:/abs/secret.js",
    "//server/share/secret.js",
    "\\\\server\\share\\secret.js",
    "..\\x",
    "./src\\index.js",
    "./src/index.js?q",
    "./src/index.js#h",
    "./src/index.js\0",
    "./src/index.js\n",
    "./src/index.js::$DATA",
    "file:///abs/secret.js",
    "https://x.test/secret.js",
  ];
  const denied = [
    "./node_modules/x/index.js",
    "./.env",
    "./build/dist/index.js",
    "./dist/dist/index.js",
    "./dist/.env",
  ];
  const requests = recordRequests(t);
  const outside = "../outside/secret.js";
  for (const target of [...targets, ...denied]) {
    for (const lib of [
      { exports: target },
      { exports: { "./*": target }, main: "./src/index.js" },
      { main: target },
      { module: target, main: "./src/index.js" },
    ]) {
      const repo = createMonorepo(t, lib, {
        [outside]: "",
        "packages/lib/src/index.ts": "",
        "packages/lib/.env": "SECRET=1",
        "packages/lib/build/dist/index.js": "",
        "packages/lib/dist/dist/index.js": "",
        "packages/lib/node_modules/x/index.js": "",
      });
      const from = importsFrom(repo);
      requests.length = 0;
      const label = JSON.stringify(lib);
      const isFallback = "module" in lib && denied.includes(target);
      assert.equal(from("lib"), isFallback ? "packages/lib/src/index.ts" : EXTERNAL, label);
      if ("exports" in lib) assert.equal(from("lib/x"), EXTERNAL, label);
      const suspicious = requests.filter(
        (request) => !/^(?:lib|lib\/x|\.\/tsconfig\.json)$/.test(request),
      );
      assert.deepEqual(suspicious, isFallback ? ["./src/index.js"] : [], label);
    }
  }
});

test("a specifier cannot leave the package either", (t) => {
  const requests = recordRequests(t);
  for (const lib of [{ exports: { "./*": "./src/*" } }, { main: "./src/index.ts" }]) {
    const repo = createMonorepo(t, lib, {
      "packages/lib/src/index.ts": "",
      "packages/lib/dist/x.js": "",
      "packages/lib/.env": "",
      "packages/app/secret.ts": "",
    });
    const from = importsFrom(repo);
    for (const path of ["../app/secret", "..", "x/../../app/secret", "a:b", "x?y", "x#y", "x\0y"]) {
      requests.length = 0;
      assert.equal(from(`lib/${path}`), EXTERNAL, path);
      assert.ok(requests.length <= 1, `${path}: ${requests.join(", ")}`);
    }
    assert.equal(from("lib/.env"), EXTERNAL);
    assert.equal(from("lib/dist/x.js"), EXTERNAL);
  }
});

test("links that lead out of the repository are not followed", (t) => {
  const repo = createMonorepo(
    t,
    { exports: { "./*": "./src/*.ts", "./dir": "./src/dir" } },
    {
      "packages/lib/src/index.ts": "",
      // The `main` of a directory could name any path, so it has no say.
      "packages/lib/src/dir/package.json": { main: "../../../app/a.ts" },
    },
  );
  writeRepoFile(join(repo, ".."), "outside/secret.ts", "");
  writeRepoFile(
    join(repo, ".."),
    "outside/package.json",
    '{ "name": "evil", "main": "secret.ts" }',
  );
  symlinkSync(join(repo, "../outside"), join(repo, "packages/lib/src/linked"), "junction");
  symlinkSync(join(repo, "../outside"), join(repo, "packages/evil"), "junction");

  const from = importsFrom(repo);
  assert.equal(from("lib/index"), "packages/lib/src/index.ts");
  assert.equal(from("lib/linked/secret"), EXTERNAL);
  assert.equal(from("lib/dir"), EXTERNAL);
  assert.equal(from("evil"), EXTERNAL);

  // A link in place of the file itself. A directory link needs no privileges on Windows.
  const linked = createMonorepo(t, { main: "index.ts" }, { "packages/lib/index.ts": "" });
  const other = createRepo(t, {
    "packages/lib/package.json": '{ "name": "lib" }',
    "x/index.ts": "",
  });
  symlinkSync(join(linked, "packages/lib"), join(other, "pnpm-workspace.yaml"), "junction");
  assert.equal(openWorkspace(openRepoRoot(other)).broken, "pnpm-workspace.yaml");
});

test("a package that is unknown or not exported costs no additional lookup", (t) => {
  const repo = createMonorepo(
    t,
    { exports: { ".": "./dist/index.js", "./internal/*": null, "./list": ["./src/index.ts"] } },
    { "packages/lib/src/index.ts": "" },
  );
  const from = importsFrom(repo);
  from("warm-up");
  const requests = recordRequests(t);
  for (const specifier of ["zod", "@scope/x/y", "lib/internal/x", "lib/list", "lib/not-exported"]) {
    requests.length = 0;
    assert.equal(from(specifier), EXTERNAL, specifier);
    assert.deepEqual(requests, [specifier], "the ordinary lookup alone");
  }
  requests.length = 0;
  assert.equal(from("lib"), "packages/lib/src/index.ts");
  assert.deepEqual(requests, ["lib", "./src/index.js"]);
});

test("an edit of pnpm-workspace.yaml is noticed, also one that keeps the length", (t) => {
  const repo = createMonorepo(
    t,
    { main: "index.ts" },
    {
      "packages/lib/index.ts": "export {};\n",
      "packages/app/a.ts": 'import "lib";\n',
      "packages/app/pnpm-workspace.yaml": "packages:\n  - x\n",
    },
  );
  const { db, scan } = indexRepo(t, repo);
  const target = () => targetsOf(db, "packages/app/a.ts");
  assert.deepEqual(target(), ["packages/lib/index.ts"]);
  const state = () => db.prepare("SELECT value FROM index_state WHERE key = 'tree_state'").get();
  const before = state();

  writeRepoFile(repo, "pnpm-workspace.yaml", PNPM.replace("packages/*", "packages/a"));
  assert.equal(scan().parsed, 0);
  assert.deepEqual(target(), [EXTERNAL]);
  assert.notDeepEqual(state(), before);

  writeRepoFile(repo, "pnpm-workspace.yaml", PNPM);
  assert.equal(scan().parsed, 0);
  assert.deepEqual(target(), ["packages/lib/index.ts"]);
  assert.deepEqual(state(), before);

  writeRepoFile(repo, "packages/app/pnpm-workspace.yaml", "packages:\n  - y\n");
  scan();
  assert.deepEqual(state(), before, "only the one at the root counts");

  writeRepoFile(repo, "packages/lib/package.json", '{ "name": "bil", "main": "index.ts" }');
  assert.equal(scan().parsed, 0);
  assert.deepEqual(target(), [EXTERNAL]);
});

test("an index of the version before is brought up to date and keeps its embeddings", async (t) => {
  const repo = createMonorepo(
    t,
    { exports: "./dist/index.js" },
    {
      "packages/lib/src/index.ts": "export const lib = 1;\n",
      "packages/app/a.ts": 'import { lib } from "lib";\nexport const app = lib;\n',
    },
  );
  const { db, vectors, scan } = indexRepo(t, repo, { withVectors: true });
  const { embedded } = await embedPendingChunks({ db, vectors, embedder: createFakeEmbedder() });
  assert.ok(embedded > 0);
  db.exec("UPDATE files SET indexer_version = '2'");
  db.exec("UPDATE imports SET resolution = 'external', resolved_path = NULL");

  assert.equal(scan().parsed, 2);
  assert.deepEqual(targetsOf(db, "packages/app/a.ts"), ["packages/lib/src/index.ts"]);
  const pending = db.prepare("SELECT count(*) AS n FROM chunks WHERE embed_status <> 'done'").get();
  assert.equal(pending?.["n"], 0);
});

test("hostile manifests neither end the scan nor hold it up", (t) => {
  const startedAt = performance.now();
  const stars = "*a".repeat(200);
  const depth = 200_000;
  const repo = createMonorepo(
    t,
    {},
    {
      "pnpm-workspace.yaml": `packages:\n  - packages/*\n  - '${stars}c'\n  - '${"**/".repeat(50_000)}x'\n`,
      [`${"a".repeat(100)}/x.ts`]: "",
      "packages/deep/package.json": `{ "name": "deep", "exports": ${'{"import":'.repeat(depth / 4)}"./a.js"${"}".repeat(depth / 4)} }`,
      "packages/wide/package.json": {
        name: "wide",
        exports: { "./*": `./${"*/".repeat(100_000)}x.js`, "./long/*": "./src/*.js" },
      },
      "packages/app/a.ts": 'import "deep";\n',
    },
  );
  const { db } = indexRepo(t, repo);
  assert.deepEqual(targetsOf(db, "packages/app/a.ts"), [EXTERNAL]);
  const from = importsFrom(repo);
  assert.equal(from(`wide/${"x".repeat(100_000)}`), EXTERNAL);
  assert.equal(from(`wide/long/${"y".repeat(100_000)}`), EXTERNAL);

  const blank = " ".repeat(500_000);
  assert.equal(parsePackageList(`packages:${blank}x\n`), null);
  assert.equal(parsePackageList(`packages:\n  - a${blank}x\n`), null);
  assert.equal(parsePackageList(`packages:\n  - '${"a".repeat(500_000)}\n`), null);
  assert.deepEqual(parsePackageList(`packages: [${blank}a${blank}]${blank}`), ["a"]);
  assert.ok(performance.now() - startedAt < 10_000);
});

test("the search for packages shows that the scan goes on, and enters nothing denied", (t) => {
  const repo = createMonorepo(
    t,
    {},
    { "pnpm-workspace.yaml": "packages:\n  - '**'\n", "node_modules/x/package.json": {} },
  );
  let beats = 0;
  const heartbeat = () => beats++;
  openWorkspace(openRepoRoot(repo), heartbeat);
  assert.equal(beats, 4, "the root, packages and what is in it");

  const { db, root } = indexRepo(t, repo);
  let given: unknown;
  const begin = (passedOn: unknown) => (given = passedOn);
  scanRepo({ db, root, indexer: { version: "1", begin, index: () => ({}) }, heartbeat });
  assert.equal(given, heartbeat);
});
