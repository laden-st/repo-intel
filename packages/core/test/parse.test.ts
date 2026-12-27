import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { createLineIndex } from "../src/ast/lines.ts";
import { parseFile, type ParsedFile } from "../src/ast/parse.ts";
import { FIXTURE } from "./helpers.ts";

const readFixture = (path: string) => readFileSync(join(FIXTURE, path), "utf8");
const parseFixture = (path: string) => parseFile(path, readFixture(path));

/** The source text a symbol covers, cut out by its lines and columns. */
function textOf(source: string, symbol: ParsedFile["symbols"][number]): string {
  const lines = source.split("\n").slice(symbol.startLine - 1, symbol.endLine);
  lines.push((lines.pop() ?? "").slice(0, symbol.endCol - 1));
  lines.unshift((lines.shift() ?? "").slice(symbol.startCol - 1));
  return lines.join("\n");
}

function summarize({ symbols }: ParsedFile): (string | boolean | null)[][] {
  return symbols.map(({ name, kind, exported, parentName }) => [name, kind, exported, parentName]);
}

test("finds every kind of symbol", () => {
  const parsed = parseFile(
    "all.ts",
    `
    export function declared() { function inner() {} }
    export const arrow = async () => 1;
    const expression = function () {};
    export abstract class Shape {
      static #secret = 1;
      constructor() {}
      get area() { return 0; }
      handle = () => {};
      [Symbol.iterator]() {}
      "quoted name"() {}
      abstract scale(by: number): void;
    }
    const Anonymous = class { run() {} };
    interface Local {}
    type Alias = string;
    enum Color { Red }
    const limit = 1, { a, b: { c = 2 }, ...rest } = source, [d, , ...others] = list;
    let mutable;
    var old = 1;
    namespace Tools { export function use() {} }
    declare function ambient(): void;
    export { Local, limit as max };
    `,
  );
  assert.equal(parsed.parseError, undefined);
  assert.deepEqual(summarize(parsed), [
    ["declared", "function", true, null],
    ["arrow", "function", true, null],
    ["expression", "function", false, null],
    ["Shape", "class", true, null],
    ["constructor", "method", false, "Shape"],
    ["area", "method", false, "Shape"],
    ["handle", "method", false, "Shape"],
    ["[Symbol.iterator]", "method", false, "Shape"],
    ["quoted name", "method", false, "Shape"],
    ["scale", "method", false, "Shape"],
    ["Anonymous", "class", false, null],
    ["run", "method", false, "Anonymous"],
    ["Local", "interface", true, null],
    ["Alias", "type", false, null],
    ["Color", "enum", false, null],
    ["limit", "const", true, null],
    ["a", "const", false, null],
    ["c", "const", false, null],
    ["rest", "const", false, null],
    ["d", "const", false, null],
    ["others", "const", false, null],
    ["mutable", "variable", false, null],
    ["old", "variable", false, null],
    ["use", "function", false, "Tools"],
    ["ambient", "function", false, null],
  ]);
});

function parseDefault(source: string) {
  const { symbols, exports } = parseFile("default.tsx", source);
  return [symbols.map(({ name, kind, exported }) => [name, kind, exported]), exports[0]?.localName];
}

test("names default exports after the declaration, or `default`", () => {
  assert.deepEqual(parseDefault("export default function named() {}"), [
    [["named", "function", true]],
    "named",
  ]);
  assert.deepEqual(parseDefault("export default function () {}"), [
    [["default", "function", true]],
    null,
  ]);
  assert.deepEqual(parseDefault("export default () => 1"), [[["default", "function", true]], null]);
  assert.deepEqual(parseDefault("export default class {}"), [[["default", "class", true]], null]);
  assert.deepEqual(parseDefault("export default memo(Button)"), [
    [["default", "default", true]],
    null,
  ]);
  assert.deepEqual(parseDefault("const x = 1; export default x"), [[["x", "const", true]], "x"]);
  assert.deepEqual(parseDefault("export default interface Props {}"), [
    [["Props", "interface", true]],
    "Props",
  ]);
});

test("ranges, signatures and docs of the fixture class and default function", () => {
  const source = readFixture("src/features/report.ts");
  const { symbols } = parseFile("report.ts", source);
  const ranges = symbols.map(({ name, startLine, endLine }) => [name, startLine, endLine]);
  assert.deepEqual(ranges, [
    ["Report", 5, 20],
    ["add", 9, 15],
    ["render", 17, 19],
    ["createReport", 22, 26],
  ]);

  const [report, add, render, createReport] = symbols;
  assert.ok(report && add && render && createReport);
  assert.equal(report.signature, "export class Report");
  assert.equal(
    report.doc,
    "Collects lines and renders them.\nIts line range must cover the whole class.",
  );
  assert.equal(add.signature, "add( label: string, value: number, ): this");
  assert.equal(add.doc, "Adds one line.");
  assert.equal(render.doc, null);
  assert.equal(
    createReport.signature,
    "export default function createReport( title: string, ): Report",
  );
  assert.match(textOf(source, report), /^export class Report \{[^]*\n\}$/);
  assert.match(textOf(source, add), /^add\([^]*return this;\n {2}\}$/);
});

test("columns and lines are right after a BOM, emoji and Windows line ends", () => {
  const source = "\uFEFF// 😀 é\r\n/* 😀 */ export const x = '😀', y = 2;\r\nlet z;";
  const { symbols } = parseFile("unicode.ts", source);
  assert.deepEqual(
    symbols.map((symbol) => [symbol.startLine, textOf(source, symbol), symbol.signature]),
    [
      [2, "x = '😀'", "const x = '😀'"],
      [2, "y = 2", "const y = 2"],
      [3, "let z;", "let z;"],
    ],
  );
});

test("the line index agrees with counting newlines at every offset", () => {
  const source = "a\n\nbc\r\nd\n";
  const positionAt = createLineIndex(source);
  for (let offset = 0; offset <= source.length; offset++) {
    const before = source.slice(0, offset).split("\n");
    const expected = { line: before.length, col: (before.at(-1) ?? "").length + 1 };
    assert.deepEqual(positionAt(offset), expected, `offset ${offset}`);
  }
});

test("a doc comment belongs to the closest declaration", () => {
  const { symbols } = parseFile(
    "docs.ts",
    `/** License */
    /** Real doc */
    // eslint-disable-next-line
    @decorated() export class A {}
    /* not a doc */ const b = 1;
    /** Too far */
    call();
    const c = 1;`,
  );
  assert.deepEqual(
    symbols.map(({ name, doc }) => [name, doc]),
    [
      ["A", "Real doc"],
      ["b", null],
      ["c", null],
    ],
  );
  assert.equal(symbols[0]?.signature, "@decorated() export class A");
});

test("long signatures are cut", () => {
  const { symbols } = parseFile("long.ts", `const data = [${"1, ".repeat(100_000)}];`);
  assert.equal(symbols[0]?.signature.length, 301);
  assert.ok(symbols[0].signature.endsWith("…"));
});

test("finds JSX components in .tsx, .jsx and .js files", () => {
  const button = parseFixture("src/ui/Button.tsx");
  assert.deepEqual(summarize(button), [
    ["ButtonProps", "interface", true, null],
    ["Button", "function", true, null],
  ]);
  assert.equal(button.symbols[1]?.doc, "Greets the user.");
  assert.deepEqual(summarize(parseFixture("src/ui/Badge.jsx")), [
    ["Badge", "function", true, null],
  ]);

  const plain = parseFile("App.js", "export const App = () => <main />;");
  assert.deepEqual([plain.parseError, plain.symbols[0]?.name], [undefined, "App"]);
});

test("CommonJS files may return at the top level", () => {
  const { parseError, imports } = parseFile("tool.js", "if (x) return;\nconst y = require('./y');");
  assert.deepEqual([parseError, imports[0]?.specifier], [undefined, "./y"]);
});

test("a file that is nested too deeply is an error of that file, not a crash", () => {
  for (const source of [
    `export const s = ${"'a' + ".repeat(5000)}'a';`,
    `${"if (a) b(); else ".repeat(4500)}c();`,
    `p${".then(f)".repeat(5000)};`,
  ]) {
    const { parseError, symbols } = parseFile("generated.ts", source);
    assert.equal(parseError, "Nested too deeply to be parsed");
    assert.deepEqual(symbols, []);
  }
  assert.equal(parseFile("next.ts", "export const ok = 1;").symbols[0]?.name, "ok");
});

test("a class member with an empty name keeps its source text", () => {
  const { symbols } = parseFile("empty.ts", 'class A { ""() {} }');
  assert.deepEqual(
    symbols.map(({ name }) => name),
    ["A", '""'],
  );
});

test("a syntax error is reported instead of thrown", () => {
  const parsed = parseFile("broken.ts", "export const = ;");
  assert.ok(parsed.parseError);
  assert.deepEqual([parsed.symbols, parsed.imports, parsed.exports], [[], [], []]);
});

test("after an error that the parser recovers from, everything else is still found", () => {
  const source = 'import { b } from "./b";\nexport function f(a?: string, c: string) {}\n';
  const { parseError, symbols, imports, exports } = parseFile("recovered.ts", source);
  assert.match(parseError ?? "", /required parameter/);
  assert.deepEqual([symbols.length, imports[0]?.specifier, exports.length], [1, "./b", 1]);
});

test("imports: every form, with its kind, names and type-only flag", () => {
  const { imports } = parseFile(
    "imports.ts",
    `import "./side-effect";
    import def, * as ns from "./both";
    import { a as b, "string name" as c, default as d } from "./named";
    import type { T } from "./type";
    import { type U, type V } from "./inline-types";
    import { type W, w } from "./mixed";
    import fs = require("fs");
    import type E = require("./equals");
    type X = import("./type-query").Deep.Name | typeof import("./whole");
    export { e as f } from "./reexport";
    export { type G } from "./reexport-type";
    export * from "./star";
    export type * as types from "./type-star";
    const lazy = () => import("./lazy");
    import(\`./template\`);
    require("./required");`,
  );
  assert.deepEqual(
    imports.map((entry) => [entry.specifier, entry.kind, entry.isTypeOnly, entry.importedNames]),
    [
      ["./side-effect", "static", false, []],
      ["./both", "static", false, ["default", "*"]],
      ["./named", "static", false, ["a", "string name", "default"]],
      ["./type", "static", true, ["T"]],
      ["./inline-types", "static", true, ["U", "V"]],
      ["./mixed", "static", false, ["W", "w"]],
      ["fs", "require", false, ["*"]],
      ["./equals", "require", true, ["*"]],
      ["./type-query", "static", true, ["Deep"]],
      ["./whole", "static", true, ["*"]],
      ["./reexport", "reexport", false, ["e"]],
      ["./reexport-type", "reexport", true, ["G"]],
      ["./star", "reexport", false, ["*"]],
      ["./type-star", "reexport", true, ["*"]],
      ["./lazy", "dynamic", false, []],
      ["./template", "dynamic", false, []],
      ["./required", "require", false, []],
    ],
  );
  assert.ok(imports.every((entry) => !entry.isComputed));
  assert.deepEqual(imports.map(({ line }) => line).slice(0, 3), [1, 2, 3]);
});

test("a computed dynamic import keeps the source of its specifier", () => {
  const { imports } = parseFixture("src/features/lazy.ts");
  assert.deepEqual(
    imports.map(({ specifier, kind, isComputed, line }) => [specifier, kind, isComputed, line]),
    [
      ["./heavy", "dynamic", false, 3],
      ["`./locales/${lang}.ts`", "dynamic", true, 9],
    ],
  );
});

test("text that looks like an import is not one", () => {
  assert.deepEqual(parseFixture("src/windows/Path Utils.ts").imports, []);
  const { imports } = parseFile(
    "strings.ts",
    `const code = "import x from './a'"; // import y from "./b"
    const more = \`require("./c") \${"import('./d')"}\`; /* export * from "./e" */
    loader.require("./f"); require(name); require.resolve("./g");
    const re = /import "h"/;`,
  );
  assert.deepEqual(imports, []);
});

test("exports: every form, with its origin", () => {
  const { exports } = parseFile(
    "exports.ts",
    `import { imported as local } from "./origin";
    import * as space from "./space";
    import type { OnlyType } from "./types";
    interface Shape {}
    const value = 1;
    export const one = 1, { two, nested: [three] } = object;
    export function overloaded(a: string): void;
    export function overloaded(a: number): void;
    export function overloaded(a: unknown) {}
    export interface Props {}
    export const Both = 1;
    export type Both = number;
    export { value as renamed, local, space, OnlyType, Shape };
    export { x, default as y, type Z } from "./named";
    export * from "./star";
    export * as all from "./all";
    export type * from "./type-star";
    export as namespace Umd;
    export default local;`,
  );
  assert.deepEqual(
    exports.map((entry) => [
      entry.exportName,
      entry.localName,
      entry.sourceSpecifier,
      entry.isTypeOnly,
      entry.isStar,
    ]),
    [
      ["one", "one", null, false, false],
      ["two", "two", null, false, false],
      ["three", "three", null, false, false],
      ["overloaded", "overloaded", null, false, false],
      ["Props", "Props", null, true, false],
      ["Both", "Both", null, false, false],
      ["Both", "Both", null, true, false],
      ["renamed", "value", null, false, false],
      ["local", "imported", "./origin", false, false],
      ["space", "*", "./space", false, false],
      ["OnlyType", "OnlyType", "./types", true, false],
      ["Shape", "Shape", null, true, false],
      ["x", "x", "./named", false, false],
      ["y", "default", "./named", false, false],
      ["Z", "Z", "./named", true, false],
      ["*", null, "./star", false, true],
      ["all", "*", "./all", false, false],
      ["*", null, "./type-star", true, true],
      ["Umd", "*", null, false, false],
      ["default", "imported", "./origin", false, false],
    ],
  );
  assert.equal(exports.find((entry) => entry.exportName === "overloaded")?.line, 9);
});

test("`export =` is all that the file exports", () => {
  const { exports } = parseFile("legacy.cts", "class Legacy {}\nexport = Legacy;");
  assert.deepEqual([exports[0]?.exportName, exports[0]?.localName], ["module.exports", "Legacy"]);
});
