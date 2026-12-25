// Checks that the fixture really contains the traps its README promises, with the parser and the
// resolver the next slices build on.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { test } from "node:test";

import { parseSync } from "oxc-parser";
import { ResolverFactory } from "oxc-resolver";

import { FIXTURE } from "./helpers.ts";

const resolver = new ResolverFactory({
  tsconfig: { configFile: join(FIXTURE, "tsconfig.json") },
  extensions: [".ts", ".tsx", ".js", ".cjs"],
  extensionAlias: { ".js": [".ts", ".js"] },
  conditionNames: ["node", "import"],
});

function parse(path: string) {
  const source = readFileSync(join(FIXTURE, path), "utf8");
  const { module, errors } = parseSync(path, source);
  assert.deepEqual(errors, [], path);
  return { source, module };
}

function resolveFrom(importer: string, specifier: string): string | undefined {
  const { path } = resolver.sync(dirname(join(FIXTURE, importer)), specifier);
  return path && relative(FIXTURE, path).replaceAll("\\", "/");
}

function importsOf(path: string): (string | undefined)[] {
  return parse(path).module.staticImports.map((i) => resolveFrom(path, i.moduleRequest.value));
}

test("barrels re-export through two hops in every syntactic form", () => {
  const entries = parse("src/utils/index.ts").module.staticExports.flatMap((e) => e.entries);
  assert.deepEqual(
    entries.map((entry) => [
      entry.moduleRequest?.value,
      entry.importName.kind,
      entry.exportName.name,
    ]),
    [
      ["./math", "AllButDefault", null],
      ["./strings", "All", "strings"],
      ["./math", "Name", "sum"],
      ["./strings", "Name", "capitalizeDefault"],
    ],
  );
  assert.equal(resolveFrom("src/index.ts", "./utils"), "src/utils/index.ts");
  assert.equal(resolveFrom("src/utils/index.ts", "./math"), "src/utils/math.ts");
});

test("tsconfig paths resolve to source files", () => {
  assert.equal(resolveFrom("src/features/user-service.ts", "@app/types"), "src/types.ts");
  assert.equal(resolveFrom("src/features/user-service.ts", "@utils"), "src/utils/index.ts");
});

test("a.ts and b.ts import each other", () => {
  assert.deepEqual(importsOf("src/cycle/a.ts"), ["src/cycle/b.ts"]);
  assert.deepEqual(importsOf("src/cycle/b.ts"), ["src/cycle/a.ts"]);
});

test("dynamic imports come in a resolvable and a computed form", () => {
  const { source, module } = parse("src/features/lazy.ts");
  const specifiers = module.dynamicImports.map((i) =>
    source.slice(i.moduleRequest.start, i.moduleRequest.end),
  );
  assert.deepEqual(specifiers, ['"./heavy"', "`./locales/${lang}.ts`"]);
  assert.equal(resolveFrom("src/features/lazy.ts", "./heavy"), "src/features/heavy.ts");
});

test("type-only imports appear in both forms next to value imports", () => {
  const { module } = parse("src/features/user-service.ts");
  assert.deepEqual(
    module.staticImports.flatMap((i) => i.entries.map((e) => [e.localName.value, e.isType])),
    [
      ["User", true],
      ["UserId", true],
      ["capitalizeDefault", false],
      ["sum", false],
    ],
  );
});

test("Windows paths: a file name with a space, and strings that are not imports", () => {
  assert.equal(
    resolveFrom("src/windows/uses-path-utils.ts", "./Path Utils"),
    "src/windows/Path Utils.ts",
  );
  assert.deepEqual(parse("src/windows/Path Utils.ts").module.staticImports, []);
  assert.match(parse("src/windows/legacy-loader.cjs").source, /require\("\.\\\\legacy-dep\.cjs"\)/);
  if (process.platform === "win32") {
    const resolved = resolveFrom("src/windows/legacy-loader.cjs", ".\\legacy-dep.cjs");
    assert.equal(resolved, "src/windows/legacy-dep.cjs");
  }
});

test("the .js extension and the POSIX require lead to source files", () => {
  assert.deepEqual(importsOf("src/features/esm-style.ts"), ["src/utils/math.ts"]);
  assert.equal(
    resolveFrom("src/windows/posix-loader.cjs", "./legacy-dep.cjs"),
    "src/windows/legacy-dep.cjs",
  );
});

test(".env files are present as bait", () => {
  for (const path of [".env", "src/config/.env.local"]) {
    assert.match(readFileSync(join(FIXTURE, path), "utf8"), /canary-.*-must-never-be-indexed/);
  }
});
