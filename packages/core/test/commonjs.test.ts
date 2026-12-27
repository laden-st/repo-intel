// What a CommonJS file exports, and where it leads from there.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { parseFile } from "../src/ast/parse.ts";
import {
  findSymbols,
  getIndexStatus,
  resolveExportChain,
  searchCode,
  type Database,
} from "../src/index.ts";
import { chunkFile } from "../src/search/chunk.ts";
import { createRepo, indexRepo } from "./helpers.ts";

const WHOLE = "module.exports";

/** Name, name in the file or in the other module, and the other module. */
function exportsOf(source: string, path = "a.cjs"): (string | null)[][] {
  const { exports, parseError } = parseFile(path, source);
  assert.equal(parseError, undefined);
  for (const entry of exports) assert.equal(entry.isTypeOnly, false);
  return exports.map((entry) => [
    entry.isStar ? "star" : entry.exportName,
    entry.localName,
    entry.sourceSpecifier,
  ]);
}

function symbolsOf(source: string, path = "a.cjs"): (string | boolean | null)[][] {
  return parseFile(path, source).symbols.map(({ name, kind, exported, parentName }) => [
    name,
    kind,
    exported,
    parentName,
  ]);
}

/** Where a name leads, as `path#name`, and the declaration found there. */
function follow(db: Database, path: string, name: string): string {
  const found = resolveExportChain(db, path, name);
  if (found.status === "external") return `external ${found.specifier}`;
  if (found.status !== "resolved") return found.status;
  const { target, symbol } = found;
  const declaration = symbol ? ` ${symbol.kind} ${symbol.name}` : "";
  return `${target.path}#${target.exportName}${declaration}`;
}

function indexFiles(t: TestContext, files: Record<string, string>): Database {
  return indexRepo(t, createRepo(t, files)).db;
}

test("module.exports: every form", () => {
  assert.deepEqual(exportsOf("class A {}\nmodule.exports = A;"), [[WHOLE, "A", null]]);
  assert.deepEqual(exportsOf("module.exports = function run() {};"), [[WHOLE, "run", null]]);
  assert.deepEqual(exportsOf("module.exports = () => 1;"), [[WHOLE, null, null]]);
  assert.deepEqual(exportsOf("module['exports'] = create({ a: 1 });"), [[WHOLE, null, null]]);
  assert.deepEqual(exportsOf("const app = (exports = module.exports = {});\nexports.a = b;"), [
    [WHOLE, "app", null],
    ["a", "b", null],
  ]);
  assert.deepEqual(exportsOf("module.exports = require('./b');"), [
    [WHOLE, WHOLE, "./b"],
    ["star", null, "./b"],
  ]);
  assert.deepEqual(exportsOf("module.exports = require(`./b`).c;"), [[WHOLE, "c", "./b"]]);
  assert.deepEqual(
    exportsOf(`const own = 1;
      const b = require("./b");
      const { c, d: renamed, "e-f": e, ...rest } = require("./c");
      const g = require("./g").g;
      module.exports = {
        own, b, c, renamed, e, g, rest,
        deep: b.deep, "very-deep": b["very-deep"], deeper: b.deep.er,
        direct: require("./direct"),
        run() {}, arrow: () => 1, Shape: class {},
        port: 3000,
        get lazy() { return require("./lazy"); },
        set lazier(value) {},
        [computed]: 1,
        ...require("./more"), ...b, ...own,
      };`),
    [
      [WHOLE, "*", null],
      ["own", "own", null],
      ["b", WHOLE, "./b"],
      ["c", "c", "./c"],
      ["renamed", "d", "./c"],
      ["e", "e-f", "./c"],
      ["g", "g", "./g"],
      ["rest", "rest", null],
      ["deep", "deep", "./b"],
      ["very-deep", "very-deep", "./b"],
      ["deeper", null, null],
      ["direct", WHOLE, "./direct"],
      ["run", "run", null],
      ["arrow", "arrow", null],
      ["Shape", "Shape", null],
      ["port", null, null],
      ["lazy", "lazy", null],
      ["star", null, "./more"],
      ["star", null, "./b"],
    ],
  );
});

test("exports.x: every form", () => {
  assert.deepEqual(
    exportsOf(`function a() {}
      exports.a = a;
      exports["b-c"] = 1;
      module.exports.d = () => {};
      exports.e = exports.f = function () {};
      const g = (exports.g = function () {});
      exports.h = require("./h");
      exports.i = require("./h").i;
      exports.nested.x = 1;
      exports[computed] = 1;
      exports.count += 1;
      other.exports.x = 1;
      if (a) exports.sometimes = 1;
      function later() { exports.later = 1; }`),
    [
      [WHOLE, "*", null],
      ["a", "a", null],
      ["b-c", "b-c", null],
      ["d", "d", null],
      ["e", "e", null],
      ["f", "f", null],
      ["g", "g", null],
      ["h", WHOLE, "./h"],
      ["i", "i", "./h"],
    ],
  );
});

test("what a compiler writes leads to the declarations", (t) => {
  // From `tsc` 7.1.2, with `module: commonjs`, for an enum, a variable that a function changes, a class and
  // a destructured object.
  const source = `"use strict";
var _a;
Object.defineProperty(exports, "__esModule", { value: true });
exports.Shape = exports.b = exports.a = exports.setCurrent = exports.current = exports.Color = void 0;
var Color;
(function (Color) {
    Color[Color["Red"] = 0] = "Red";
})(Color || (exports.Color = Color = {}));
const setCurrent = (value) => { exports.current = value; };
exports.setCurrent = setCurrent;
_a = { a: 1, b: 2 }, exports.a = _a.a, exports.b = _a.b;
class Shape {
}
exports.Shape = Shape;
`;
  assert.deepEqual(exportsOf(source), [
    [WHOLE, "*", null],
    ["current", null, null],
    ["Color", null, null],
    ["setCurrent", "setCurrent", null],
    ["a", "a", null],
    ["b", "b", null],
    ["Shape", "Shape", null],
  ]);
  const db = indexFiles(t, { "out.js": source });
  assert.equal(follow(db, "out.js", "Color"), "out.js#Color", "its value is out of sight");
  assert.equal(follow(db, "out.js", "current"), "out.js#current");
  assert.equal(follow(db, "out.js", "setCurrent"), "out.js#setCurrent function setCurrent");
  assert.equal(follow(db, "out.js", "a"), "out.js#a const a");
  assert.equal(follow(db, "out.js", "Shape"), "out.js#Shape class Shape");
  const { symbols } = parseFile("out.js", source);
  assert.ok(symbols.every(({ signature }) => !signature.includes("void 0")));
});

test("only what is left at the end is exported", () => {
  assert.deepEqual(
    exportsOf(
      "exports.lost = 1;\nmodule.exports = { a };\nexports.late = 1;\nmodule.exports.b = b;",
    ),
    [
      [WHOLE, "*", null],
      ["a", "a", null],
      ["b", "b", null],
    ],
    "exports is another object by then",
  );
  for (const call of ["Object.assign(module.exports, { c: 1 })", "Object.freeze(exports)"]) {
    assert.deepEqual(exportsOf(`exports.a = a;\nmodule.exports = ${call};\nexports.b = b;`), [
      [WHOLE, "*", null],
      ["a", "a", null],
      ["b", "b", null],
    ]);
  }
  assert.deepEqual(exportsOf("module.exports = wrap(exports);"), [[WHOLE, null, null]]);
  assert.deepEqual(exportsOf("exports = { a: 1 };\nexports.b = 1;"), []);
  assert.deepEqual(exportsOf("var exports = {};\nexports.b = 1;"), []);
  assert.deepEqual(exportsOf("module.exports = exports;"), [[WHOLE, "*", null]]);
  assert.deepEqual(exportsOf("module.exports = { a };\nmodule.exports = exports;"), [
    [WHOLE, "*", null],
  ]);
  for (const start of ["exports = module.exports = {};", "var exports = module.exports;"]) {
    assert.deepEqual(exportsOf(`${start}\nexports.a = a;`), [
      [WHOLE, "*", null],
      ["a", "a", null],
    ]);
  }
  assert.deepEqual(exportsOf("module.exports = f;\nmodule.exports.default = module.exports;"), [
    [WHOLE, "f", null],
    ["default", "f", null],
  ]);
});

test("an object is followed through the variables that hold it", () => {
  assert.deepEqual(
    exportsOf("var exports = {};\nexports.a = a;\nmodule.exports = exports;\nexports.b = b;"),
    [
      ["a", "a", null],
      [WHOLE, "*", null],
      ["b", "b", null],
    ],
  );
  assert.deepEqual(exportsOf("var base64 = exports;\nbase64.encode = encode;"), [
    [WHOLE, "*", null],
    ["encode", "encode", null],
  ]);
  const later = "const api = { a, b() {} };\napi.c = c;\nmodule.exports = api;\nlet other = { d };";
  assert.deepEqual(exportsOf(later), [
    ["a", "a", null],
    ["b", "b", null],
    ["c", "c", null],
    [WHOLE, "api", null],
  ]);
  assert.deepEqual(symbolsOf(later), [
    ["api", "const", true, null],
    ["b", "function", true, null],
    ["other", "variable", false, null],
  ]);
  assert.deepEqual(symbolsOf("const api = { a() {} };\nexports.b = 1;"), [
    ["api", "const", false, null],
    ["b", "const", true, null],
  ]);
  // As in Express.
  assert.deepEqual(
    exportsOf("var app = exports = module.exports = function () {};\napp.init = init;"),
    [
      [WHOLE, "app", null],
      ["init", "init", null],
    ],
  );
  // Another value ends it, for an object and for a module.
  assert.deepEqual(exportsOf("let api = { a };\napi = other();\nmodule.exports = api;"), [
    [WHOLE, "api", null],
  ]);
  assert.deepEqual(exportsOf('let b = require("./b");\nb = wrap(b);\nexports.b = b;'), [
    [WHOLE, "*", null],
    ["b", "b", null],
  ]);
  // As Babel writes it for those who do not want `default`.
  assert.deepEqual(exportsOf("exports.default = Foo;\nmodule.exports = exports.default;"), [
    [WHOLE, "Foo", null],
  ]);
});

test("an object goes through Object.freeze() and the like, and into others", () => {
  const names = (source: string) => exportsOf(source).map(([name, local]) => `${name} ${local}`);
  const both = [`${WHOLE} *`, "a a", "b x"];
  for (const source of [
    "module.exports = Object.freeze({ a, b: x });",
    "module.exports = Object.freeze(Object.seal({ a, b: x }));",
    "module.exports = Object.assign({ a, b: x }, other);",
  ]) {
    assert.deepEqual(names(source), both, source);
  }
  assert.deepEqual(names("const api = Object.freeze({ a, b: x });\nmodule.exports = api;"), [
    "a a",
    "b x",
    `${WHOLE} api`,
  ]);
  // Nothing is in it, so the value is the call.
  assert.deepEqual(names("module.exports = Object.assign({}, other);"), [`${WHOLE} null`]);

  const base = 'const base = { a, ...require("./b") };\n';
  assert.deepEqual(exportsOf(`${base}module.exports = { b, ...base, a: x };`), [
    [WHOLE, "*", null],
    ["b", "b", null],
    ["star", null, "./b"],
    ["a", "x", null],
  ]);
  assert.deepEqual(names("exports.a = a;\nmodule.exports = { ...module.exports, b: x };"), both);
  assert.deepEqual(names("exports.a = a;\nmodule.exports = { ...exports, b: x };"), both);
});

test("the prototype of an object is no export", () => {
  assert.deepEqual(exportsOf("module.exports = { __proto__: null, a };"), [
    [WHOLE, "*", null],
    ["a", "a", null],
  ]);
  assert.deepEqual(exportsOf("exports.__proto__ = base;"), []);
});

test("a value that is exported twice leads to its declaration, or to none", (t) => {
  const twice = "exports.get = () => {};\nexports.alias = exports.get;\n";
  const db = indexFiles(t, {
    "clear.cjs": twice,
    "function.cjs": `function get() {}\n${twice}`,
    "destructured.cjs": `const { x: [get] } = y;\n${twice}`,
    "object.cjs": "function f() {}\nconst o = { f: function () {} };\nexports.g = o.f;\n",
    "replaced.cjs": `${twice}exports.get = get2;\nfunction get2() {}\n`,
    "member.cjs": "module.exports = { f() {} };\nmodule.exports.g = module.exports.f;\n",
    "spread.cjs": "function f() {}\nconst o = { f() {} };\nmodule.exports = { ...o };\n",
    "declared.cjs": "function f() {}\nexports.f = f;\nexports.g = exports.f;\n",
  });
  assert.deepEqual(
    [
      ["clear.cjs", "alias"],
      ["function.cjs", "alias"],
      ["destructured.cjs", "alias"],
      ["object.cjs", "g"],
      ["replaced.cjs", "alias"],
      ["member.cjs", "g"],
      ["spread.cjs", "f"],
      ["declared.cjs", "g"],
    ].map(([path = "", name = ""]) => follow(db, path, name)),
    [
      "clear.cjs#alias function get",
      "function.cjs#alias",
      "destructured.cjs#alias",
      "object.cjs#g",
      "replaced.cjs#alias",
      "member.cjs#g function f",
      "spread.cjs#f",
      "declared.cjs#g function f",
    ],
  );
  const isExported = findSymbols(db, "get").filter(({ path }) => path === "function.cjs");
  assert.deepEqual(
    isExported.map(({ startLine, exported }) => [startLine, exported]),
    [
      [1, false],
      [2, true],
    ],
  );
});

test("a file with an export is no CommonJS file, one with an import can be", () => {
  const assignment = "module.exports = { b };\nexports.c = 1;\n";
  for (const statement of ["export {};", "export const a = 1;", "export * from './a';"]) {
    const names = new Set(exportsOf(statement + assignment, "a.ts").map(([name]) => name));
    assert.ok(!names.has(WHOLE) && !names.has("c"), statement);
  }
  assert.deepEqual(exportsOf("class A {}\nexport = A;\nmodule.exports.b = 1;", "a.cts"), [
    [WHOLE, "A", null],
  ]);
  assert.deepEqual(exportsOf("class A {}\nmodule.exports = <any>(A! as any);", "a.ts"), [
    [WHOLE, "A", null],
  ]);
  assert.deepEqual(exportsOf("class A {}\nexport = A as any;", "a.ts"), [[WHOLE, "A", null]]);
  const typed = 'const b = require("./b") as B;\nmodule.exports = { a: a as any, b: b.c! };';
  assert.deepEqual(exportsOf(typed, "a.ts"), [
    [WHOLE, "*", null],
    ["a", "a", null],
    ["b", "c", "./b"],
  ]);
  const mixed = 'import b, { c } from "./b";\nimport * as d from "./d";\n';
  assert.deepEqual(exportsOf(`${mixed}module.exports = { b, c, d, e: d.e };`, "a.js"), [
    [WHOLE, "*", null],
    ["b", "default", "./b"],
    ["c", "c", "./b"],
    ["d", "*", "./d"],
    ["e", "e", "./d"],
  ]);
});

test("a value that is exported right where it is written is a symbol", () => {
  const source = `const known = 1;
/** Adds. */
exports.add = function (a, b) {
  return a + b;
};
exports.known = known;
exports.PORT = 3000;
exports.Shape = class { area() {} };
exports.twice = exports.again = () => 2;
exports.fs = require("fs");
module.exports.last = async () => {};
`;
  assert.deepEqual(symbolsOf(source), [
    ["known", "const", true, null],
    ["add", "function", true, null],
    ["PORT", "const", true, null],
    ["Shape", "class", true, null],
    ["area", "method", false, "Shape"],
    ["twice", "function", true, null],
    ["again", "function", true, null],
    ["last", "function", true, null],
  ]);
  const add = parseFile("a.cjs", source).symbols[1];
  assert.deepEqual(
    [add?.signature, add?.doc, add?.docStartLine, add?.startLine, add?.endLine],
    ["exports.add = function (a, b)", "Adds.", 2, 3, 5],
  );

  assert.deepEqual(symbolsOf("module.exports = {\n  meta: {},\n  create(context) {},\n};"), [
    ["create", "function", true, null],
  ]);
  assert.deepEqual(symbolsOf("module.exports = class Foo { bar() {} };"), [
    ["Foo", "class", true, null],
    ["bar", "method", false, "Foo"],
  ]);
  // The variable is a symbol already.
  assert.deepEqual(symbolsOf("const a = (exports.b = () => 1);"), [["a", "const", true, null]]);
  assert.deepEqual(symbolsOf("const a = (module.exports = () => 1);"), [
    ["a", "const", true, null],
  ]);
  assert.deepEqual(symbolsOf("module.exports = () => 1;"), [["default", "function", true, null]]);
  assert.deepEqual(symbolsOf("module.exports = create({});"), [["default", "default", true, null]]);
});

test("a name of the file is not taken for an exported value of the same name", (t) => {
  const db = indexFiles(t, {
    "get.js": "function get(url) {}\nexports.get = function (id) {\n  return get(id);\n};\n",
    "run.js": "const run = 1;\nmodule.exports = {\n  run() {},\n};\n",
    "find.js": "function find() {}\nmodule.exports = class find {};\n",
    "twice.js": "module.exports = create({});\nmodule.exports.default = () => 1;\n",
    "same.js": "function same() {}\nexports.same = same;\n",
  });
  const lineOf = (path: string, name: string) => {
    const found = resolveExportChain(db, path, name);
    return found.status === "resolved" ? found.symbol?.startLine : found.status;
  };
  assert.equal(lineOf("get.js", "get"), 2);
  assert.equal(lineOf("run.js", "run"), 3);
  assert.equal(lineOf("find.js", WHOLE), 2);
  assert.equal(lineOf("find.js", "default"), 2);
  assert.equal(lineOf("twice.js", "default"), 2);
  assert.equal(lineOf("same.js", "same"), 1);
  assert.deepEqual(
    findSymbols(db, "get").map(({ startLine, exported }) => [startLine, exported]),
    [
      [1, false],
      [2, true],
    ],
  );
});

test("export chains go through CommonJS files", (t) => {
  const db = indexFiles(t, {
    "index.js": `const { add, gone } = require("./math");
      const Shape = require("./shape");
      exports.add = add;
      exports.gone = gone;
      module.exports = { add, plus: add, gone, Shape, area: Shape.area, ...require("./more"),
        z: require("zod").z, join: require("node:path").join, config: require("./config.json") };`,
    "math.js": "exports.add = function (a, b) { return a + b; };\n",
    "shape.js": "class Shape {}\nmodule.exports = Shape;\n",
    "more.js": 'module.exports = require("./most");\n',
    "most.js": "module.exports = { port: 3000, start() {} };\n",
    "config.json": "{}",
    "loop1.js": 'module.exports = require("./loop2");\n',
    "loop2.js": 'module.exports = require("./loop1");\n',
    "port.js": "module.exports.default = function () {};\nmodule.exports.port = 1;\n",
    "object.js": "module.exports = { port: 1 };\nmodule.exports.default = function () {};\n",
  });
  assert.equal(follow(db, "index.js", "add"), "math.js#add function add");
  assert.equal(follow(db, "index.js", "plus"), "math.js#add function add");
  assert.equal(follow(db, "index.js", "gone"), "not-found");
  assert.equal(follow(db, "index.js", "Shape"), `shape.js#${WHOLE} class Shape`);
  assert.equal(follow(db, "index.js", "start"), "most.js#start function start");
  assert.equal(follow(db, "index.js", "port"), "most.js#port", "it has no declaration");
  assert.equal(follow(db, "index.js", "z"), "external zod");
  assert.equal(follow(db, "index.js", "join"), "external node:path");
  assert.equal(follow(db, "index.js", "config"), `config.json#${WHOLE}`);
  assert.equal(follow(db, "index.js", "default"), "index.js#*");
  assert.equal(follow(db, "loop1.js", "default"), "not-found");
  assert.equal(follow(db, "loop1.js", "x"), "not-found");
  assert.equal(follow(db, "port.js", "default"), "port.js#default function default");
  assert.equal(follow(db, "object.js", "port"), "object.js#port", "not the default");

  const start = resolveExportChain(db, "index.js", "start");
  assert.ok(start.status === "resolved");
  assert.deepEqual(start.steps, [
    { path: "index.js", exportName: "*", line: 5, endLine: 5 },
    { path: "more.js", exportName: "*", line: 1, endLine: 1 },
    { path: "most.js", exportName: "start", line: 1, endLine: 1 },
  ]);
});

test("export chains go from ES modules to CommonJS files and back", (t) => {
  const db = indexFiles(t, {
    "index.ts": `export * from "./legacy.cjs";
      export { default as legacy, helper as renamed } from "./legacy.cjs";
      import Shape from "./shape.cjs";
      import * as all from "./legacy.cjs";
      export { Shape, all };`,
    "legacy.cjs": `const modern = require("./modern.ts");
      function helper() {}
      module.exports = { helper, modern, one: modern.one, byDefault: modern.default, ...modern };`,
    "shape.cjs": "module.exports = class Shape {};\n",
    "modern.ts": "export const one = 1;\nexport const two = 2;\nexport default class Three {}\n",
  });
  assert.equal(follow(db, "index.ts", "helper"), "legacy.cjs#helper function helper");
  assert.equal(follow(db, "index.ts", "renamed"), "legacy.cjs#helper function helper");
  assert.equal(follow(db, "index.ts", "legacy"), "legacy.cjs#*");
  assert.equal(follow(db, "index.ts", "all"), "legacy.cjs#*");
  assert.equal(follow(db, "index.ts", "Shape"), "shape.cjs#default class Shape");
  assert.equal(follow(db, "index.ts", "one"), "modern.ts#one const one");
  assert.equal(follow(db, "index.ts", "two"), "modern.ts#two const two");
  assert.equal(follow(db, "index.ts", "modern"), "modern.ts#*", "require() gives the namespace");
  assert.equal(follow(db, "index.ts", "byDefault"), "modern.ts#default class Three");
  assert.equal(follow(db, "index.ts", "default"), "not-found", "a star skips the default");
});

test("`export =` and `import x = require()` are CommonJS in TypeScript", (t) => {
  const db = indexFiles(t, {
    "legacy.cts": "class Legacy {}\nexport = Legacy;\n",
    "shape.cjs": "module.exports = class Shape {};\n",
    "modern.ts": "export const one = 1;\n",
    "use.cjs": 'module.exports = { Legacy: require("./legacy.cts") };\n',
    "use.cts": `import Legacy = require("./legacy.cts");
      import Shape = require("./shape.cjs");
      import modern = require("./modern.ts");
      export { Legacy, Shape, modern };`,
  });
  assert.equal(follow(db, "legacy.cts", "default"), "legacy.cts#default class Legacy");
  for (const path of ["use.cjs", "use.cts"]) {
    assert.equal(follow(db, path, "Legacy"), `legacy.cts#${WHOLE} class Legacy`);
  }
  assert.equal(follow(db, "use.cts", "Shape"), `shape.cjs#${WHOLE} class Shape`);
  assert.equal(follow(db, "use.cts", "modern"), "modern.ts#*");
});

test("thousands of stars in one file do not hold up the answer", (t) => {
  const names = Array.from({ length: 5000 }, (_, index) => `./missing${index}`);
  const db = indexFiles(t, {
    "a.ts": names.map((name) => `export * from "${name}";\n`).join(""),
    "b.cjs": `module.exports = {\n${names.map((name) => `  ...require("${name}"),\n`).join("")}};\n`,
  });
  const startedAt = performance.now();
  assert.equal(follow(db, "a.ts", "x"), "not-found");
  assert.equal(follow(db, "b.cjs", "x"), "not-found");
  assert.ok(performance.now() - startedAt < 1500);
});

test("what a CommonJS file exports is found by name and by words", (t) => {
  const db = indexFiles(t, {
    "users.js": "/** Reads one. */\nexports.findUser = async function (id) {\n  return id;\n};\n",
    ".eslintrc.cjs": "module.exports = { root: true, rules: { 'no-var': 'error' } };\n",
  });
  assert.deepEqual(
    findSymbols(db, "findUser").map(({ path, startLine, doc }) => [path, startLine, doc]),
    [["users.js", 2, "Reads one."]],
  );
  assert.equal(searchCode(db, "find user").hits[0]?.symbolName, "findUser");
  const { exports, symbols } = getIndexStatus(db, { vectorMode: "unavailable", reason: "test" });
  assert.deepEqual([exports, symbols], [5, 1]);
});

test("a hostile CommonJS file neither ends the scan nor holds it up", () => {
  const startedAt = performance.now();
  const many = Array.from({ length: 50_000 }, (_, index) => `exports.a${index} = () => ${index};`);
  assert.equal(parseFile("a.cjs", many.join("\n")).symbols.length, 50_000);
  const again = "module.exports = { a, b };\n".repeat(20_000);
  assert.equal(parseFile("b.cjs", again).exports.length, 3);
  const chain = `exports.x = ${"exports.y = ".repeat(2000)}1;\nexports.z = ${"a.".repeat(3000)}b;`;
  assert.ok(parseFile("c.cjs", chain).exports.length <= 4);
  const growing = Array.from(
    { length: 20_000 },
    (_, i) => `const o${i + 1} = { ...o${i}, x${i}: 1 };`,
  );
  assert.ok(parseFile("g.cjs", `const o0 = {};\n${growing.join("\n")}\nmodule.exports = o20000;`));
  const odd = "exports[''] = 1;\nexports.__proto__ = 1;\nexports['*'] = 1;\nexports.#x = 1;\n";
  assert.ok(parseFile("d.cjs", odd));
  for (const { name } of parseFile("e.cjs", "exports[''] = 1;\nexports.__proto__ = 1;").symbols) {
    assert.notEqual(name, "");
  }
  // Thousands of declarations in the same line, next to enough others not to be minified code.
  for (const [start, item, end] of [
    ["", "exports.a#=()=>1;", ""],
    ["", "function a#(){}", ""],
    ["module.exports={", "a#(){},", "};"],
    ["", "exports.a#=()=>1,", "0;"],
  ] as const) {
    const items = Array.from({ length: 20_000 }, (_, index) => item.replace("#", String(index)));
    const source = `${start}${items.join("")}${end}\n`;
    const { symbols } = parseFile("f.cjs", source);
    assert.equal(symbols.length, 20_000, item);
    assert.ok(chunkFile("f.cjs", source, symbols).length > 0, item);
  }
  assert.ok(performance.now() - startedAt < 10_000);
});
