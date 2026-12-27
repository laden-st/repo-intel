// Links that lead out of a repository, in every place where the resolver may come across one.
import type { TestContext } from "node:test";

import { createRepo } from "./helpers.ts";

export type Json = Record<string, unknown>;

/** With `src/a.ts` and `src/b.ts`, which are empty unless they are given. */
export function createJsonRepo(t: TestContext, files: Record<string, Json | string>): string {
  const toText = (content: Json | string) =>
    typeof content === "string" ? content : JSON.stringify(content);
  const entries = Object.entries(files).map(([path, content]) => [path, toText(content)]);
  return createRepo(t, { "src/a.ts": "", "src/b.ts": "", ...Object.fromEntries(entries) });
}

export const withPaths = (paths: Record<string, string[]>): Json => ({
  compilerOptions: { paths },
});

/** The resolver is told which one to use, so both have to pass the same checks. */
export const CONFIG_NAMES = ["tsconfig.json", "jsconfig.json"];

/** The same files, but the `tsconfig.json` at the root has another name. */
export function renameConfig<T>(files: Record<string, T>, name: string): Record<string, T> {
  const entries = Object.entries(files);
  return Object.fromEntries(
    entries.map(([path, content]) => [path === "tsconfig.json" ? name : path, content]),
  );
}

export type LinkCase = [
  name: string,
  /** For `createLinks()`. */
  links: Record<string, string>,
  /** An import in `src/a.ts` that leads to the link. */
  specifier: string,
  files?: Record<string, Json | string>,
];

/** `path` is a place outside of every repository, and starts with two slashes. */
export function listLinkCases(path: string): LinkCase[] {
  const at = path.lastIndexOf("/") + 1;
  const [outside, name] = [path.slice(0, at), path.slice(at)];
  const behindJunction: LinkCase = [
    "a relative link behind a junction",
    { "../x.ts": path, "lib/deep/l.ts": "../../x.ts", j: "lib/deep" },
    "../j/l",
    { "x.ts": "", "lib/deep/y.ts": "" },
  ];
  const lib = { "lib/x.ts": "" };
  const linked = { "node_modules/pkg": "lib" };
  const cases: LinkCase[] = [
    ["a file", { "src/x.ts": path }, "./x"],
    ["a file without extension", { "src/x": path }, "./x"],
    ["a file by the name of the compiled one", { "src/x.tsx": path }, "./x.js"],
    ["a file in other case", { "src/X.TS": path }, "./x"],
    ["a file with a suffix", { "src/x.svg": path }, "./x.svg?url"],
    ["a file with # in its name", { "src/x#y.ts": path }, "./x#y"],
    ["a stream", { "src/x.ts": path }, "./x.ts::$DATA"],
    ["a directory", { "src/x": outside }, `./x/${name}`],
    ["a chain", { "src/z.ts": path, "src/y.ts": "src/z.ts", "src/x.ts": "src/y.ts" }, "./x"],
    ["a chain of directories", { "lib/y": outside, "src/x": "lib" }, `./x/y/${name}`, lib],
    ["a file behind a link", { "lib/y.ts": path, "src/x": "lib" }, "./x/y", lib],
    ["a relative link", { "../x.ts": path, "src/x.ts": "../../x.ts" }, "./x"],
    // It leads to `x.ts` at the root, but from the junction Windows goes one step further up.
    ...(process.platform === "win32" ? [behindJunction] : []),
    ["index", { "src/x/index.ts": path }, "./x"],
    ...[".", ".?x", ".#x"].map((specifier): LinkCase => [
      `index of the directory of the file, ${specifier}`,
      { "src/index.ts": path },
      specifier,
    ]),
    [
      "package.json of a directory",
      { "src/x/package.json": path },
      "./x",
      { "src/x/index.ts": "" },
    ],
    [
      "package.json next to the file",
      { "src/x/package.json": path },
      "./x/y",
      { "src/x/y.ts": "" },
    ],
    ["package.json above", { "lib/package.json": path }, "../lib/x/y", { "lib/x/y.ts": "" }],
    ["package.json of the importer", { "src/package.json": path }, "pkg"],
    ["package.json, for a #name", { "package.json": path }, "#x"],
    ["main", { "src/x/m.ts": path }, "./x", { "src/x/package.json": { main: "./m" } }],
    [
      "main, in another of rootDirs",
      { "gen/x/m.ts": path },
      "./x",
      {
        "tsconfig.json": { compilerOptions: { rootDirs: ["./src", "./gen"] } },
        "src/x/package.json": { main: "./m" },
      },
    ],
    ["paths", { "lib/x.ts": path }, "@x", { "tsconfig.json": withPaths({ "@x": ["./lib/x"] }) }],
    [
      "paths, *",
      { "lib/x.ts": path },
      "@/x",
      { "tsconfig.json": withPaths({ "@/*": ["./lib/*"] }) },
    ],
    [
      "baseUrl",
      { "lib/x.ts": path },
      "x",
      { "tsconfig.json": { compilerOptions: { baseUrl: "./lib" } } },
    ],
    [
      "rootDirs",
      { "gen/x.ts": path },
      "./x",
      { "tsconfig.json": { compilerOptions: { rootDirs: ["./src", "./gen"] } } },
    ],
    [
      "moduleSuffixes",
      { "src/x.ios.ts": path },
      "./x",
      { "tsconfig.json": { compilerOptions: { moduleSuffixes: [".ios", ""] } } },
    ],
    [
      "imports",
      { "lib/x.ts": path },
      "#x",
      { "package.json": { imports: { "#x": "./lib/x.ts" } } },
    ],
    [
      "imports, a key for many",
      { "lib/x.ts": path },
      "#x/y",
      { "package.json": { imports: { "#x/*": "./lib/x.ts" } } },
    ],
    [
      "imports of a package that paths lead elsewhere",
      { "lib/x.ts": path, ...linked },
      "#x",
      {
        "package.json": { imports: { "#x": "pkg" } },
        "tsconfig.json": withPaths({ pkg: ["./lib/x.ts"] }),
      },
    ],
    [
      "exports of the own package",
      { "lib/x.ts": path },
      "me",
      { "package.json": { name: "me", exports: "./lib/x.ts" } },
    ],
    // The resolver cuts names in its own way.
    ...[
      ["a/b", "a/b", "./lib/x.ts"],
      ["@/x", "@/x", "./lib/x.ts"],
      ["@s", "@s/x", { "./x": "./lib/x.ts" }],
      ["me", "me/x", { "./x": "./lib/x.ts?y" }],
      ["me", "me/x", { "./*": "./lib/*.ts#y" }],
    ].map(([own, specifier, exports]): LinkCase => [
      `exports of the own package ${String(own)}, ${JSON.stringify(exports)}`,
      { "lib/x.ts": path },
      String(specifier),
      { "package.json": { name: own, exports } },
    ]),
    ...["./lib/x?y", "./lib/x#y", "./lib/x.ts#y?z"].map((target): LinkCase => [
      `imports, ${target}`,
      { "lib/x.ts": path },
      "#x",
      { "package.json": { imports: { "#x": target } } },
    ]),
    [
      "imports, a file of a linked package with a suffix",
      { "lib/y.ts": path, ...linked },
      "#x",
      { ...lib, "package.json": { imports: { "#x": "pkg/y?z" } } },
    ],
    [
      "a linked scope and two slashes",
      { "lib/y.ts": path, "node_modules/@s": "lib" },
      "@s//x",
      { "lib/package.json": { exports: { "./x": "./y.ts" } } },
    ],
    [
      "a package in a scope without a name",
      { "lib/x/y.ts": path, "node_modules/@": "lib" },
      "@/x",
      { "lib/x/package.json": { exports: "./y.ts" } },
    ],
    ["node_modules", { node_modules: outside }, name],
    ["node_modules of the importer", { "src/node_modules": outside }, name],
    ["a scope", { "node_modules/@s": outside }, `@s/${name}`],
    ["a package", { "node_modules/pkg": path }, "pkg"],
    ["package.json of an installed package", { "node_modules/pkg/package.json": path }, "pkg"],
    ["deep in an installed package", { "node_modules/pkg/lib/x.js": path }, "pkg/lib/x"],
    [
      "deep behind links",
      { "node_modules/.pnpm/pkg/x.js": path, "node_modules/pkg": "node_modules/.pnpm/pkg" },
      "pkg/x",
      { "node_modules/.pnpm/pkg/index.js": "" },
    ],
    ["package.json of a linked package", { "lib/package.json": path, ...linked }, "pkg", lib],
    [
      "exports of a linked package",
      { "lib/y.ts": path, ...linked },
      "pkg",
      { ...lib, "lib/package.json": { exports: "./y.ts" } },
    ],
    [
      "main of a linked package",
      { "lib/y.ts": path, ...linked },
      "pkg",
      { ...lib, "lib/package.json": { main: "./y.ts" } },
    ],
    ["a file of a linked package", { "lib/y.ts": path, ...linked }, "pkg/y", lib],
    [
      "the source of a package of the workspace",
      { "lib/src/index.ts": path },
      "lib",
      {
        "package.json": { workspaces: ["lib"] },
        "lib/package.json": { name: "lib", exports: "./dist/index.js" },
      },
    ],
    ["tsconfig.json", { "tsconfig.json": path }, "@x"],
    ["extends", { "base.json": path }, "@x", { "tsconfig.json": { extends: "./base" } }],
    [
      "extends, a directory",
      { "base/tsconfig.json": path },
      "@x",
      { "tsconfig.json": { extends: "./base" } },
    ],
    [
      "references",
      { "app.json": path },
      "@x",
      { "tsconfig.json": { references: [{ path: "./app.json" }] } },
    ],
    [
      "extends a package",
      { "node_modules/cfg": path },
      "@x",
      { "tsconfig.json": { extends: "cfg" } },
    ],
    [
      "extends a package, node_modules",
      { "sub/node_modules": outside },
      "@x",
      { "tsconfig.json": { extends: "./sub/b.json" }, "sub/b.json": { extends: name } },
    ],
    [
      "extends a package, a file",
      { "node_modules/cfg/x.json": path },
      "@x",
      { "tsconfig.json": { extends: "cfg/x" } },
    ],
    [
      "extends a package, package.json",
      { "node_modules/cfg/package.json": path },
      "@x",
      { "tsconfig.json": { extends: "cfg" } },
    ],
    ...["tsconfig", "main", "exports"].map((field): LinkCase => [
      `extends a package, ${field}`,
      { "node_modules/cfg/x.json": path },
      "@x",
      {
        "tsconfig.json": { extends: "cfg" },
        "node_modules/cfg/package.json": { [field]: "./x.json" },
      },
    ]),
    ...["cfg/x?y", "cfg/x#y"].map((base): LinkCase => [
      `extends ${base}`,
      { "node_modules/cfg/x.json": path },
      "@x",
      { "tsconfig.json": { extends: base } },
    ]),
    ...["tsconfig", "main"].map((field): LinkCase => [
      `extends a directory of a package, ${field}`,
      { "node_modules/cfg/sub/x.json": path },
      "@x",
      {
        "tsconfig.json": { extends: "cfg/sub" },
        "node_modules/cfg/sub/package.json": { [field]: "./x.json" },
      },
    ]),
    [
      "extends a package, exports of a directory",
      { "node_modules/cfg/sub/x.json": path },
      "@x",
      {
        "tsconfig.json": { extends: "cfg" },
        "node_modules/cfg/package.json": { exports: "./sub" },
        "node_modules/cfg/sub/package.json": { main: "./x.json" },
      },
    ],
    [
      "extends the own package",
      { "x.json": path },
      "@x",
      {
        "tsconfig.json": { extends: "a/b" },
        "package.json": { name: "a/b", exports: "./x.json" },
      },
    ],
    [
      "extends a package, for package.json of the importer",
      { "package.json": path },
      "@x",
      { "tsconfig.json": { extends: "cfg" } },
    ],
    // Where a `tsconfig.json` would be looked for.
    ["jsconfig.json of the importer", { "src/jsconfig.json": path }, "@x"],
    ["jsconfig.json of a directory", { "src/x/jsconfig.json": path }, "./x"],
    ...[{ extends: "./app" }, { references: [{ path: "./app" }] }].map((config): LinkCase => [
      `jsconfig.json, ${JSON.stringify(config)}`,
      { "app/jsconfig.json": path },
      "@x",
      { "tsconfig.json": config },
    ]),
    [
      "jsconfig.json of a package in extends",
      { "node_modules/cfg/jsconfig.json": path },
      "@x",
      { "tsconfig.json": { extends: "cfg" } },
    ],
  ];
  const configs: LinkCase[] = [
    // A directory with the name of a file: the resolver goes on to the `tsconfig.json` in it.
    ...["base.json", "base"].map((base): LinkCase => [
      `extends ${base}, which is a directory`,
      { "base.json/tsconfig.json": path },
      "@x",
      { "tsconfig.json": { extends: `./${base}` } },
    ]),
    [
      "references to a directory with the name of a file",
      { "app/tsconfig.json/tsconfig.json": path },
      "@x",
      { "tsconfig.json": { references: [{ path: "./app" }] } },
    ],
  ];
  cases.push(...configs);
  for (const config of CONFIG_NAMES) {
    cases.push([`a directory ${config}`, { [`${config}/tsconfig.json`]: path }, "@x"]);
  }
  const withConfig = cases.filter(
    ([, links, , files = {}]) => "tsconfig.json" in links || "tsconfig.json" in files,
  );
  return [
    ...cases,
    ...withConfig.map(([what, links, specifier, files = {}]): LinkCase => [
      `${what}, with jsconfig.json`,
      renameConfig(links, "jsconfig.json"),
      specifier,
      renameConfig(files, "jsconfig.json"),
    ]),
  ];
}
