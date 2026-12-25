import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { parseFile } from "../src/ast/parse.ts";
import { chunkFile, type Chunk } from "../src/search/chunk.ts";
import { FIXTURE } from "./helpers.ts";

const CORE = join(import.meta.dirname, "..");

const chunk = (path: string, source: string): Chunk[] =>
  chunkFile(path, source, parseFile(path, source).symbols);
const chunkFixture = (path: string) => chunk(path, readFileSync(join(FIXTURE, path), "utf8"));
const summarize = (chunks: Chunk[]) =>
  chunks.map(({ kind, name, startLine, endLine }) => [kind, name, startLine, endLine]);

/** The lines of a file as chunks see them. */
function linesOf(source: string): string[] {
  const lines = source.replace(/^\uFEFF/, "").split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

test("chunks follow the symbols of a file and include their JSDoc", () => {
  const [report, createReport, ...others] = chunkFixture("src/features/report.ts");
  assert.ok(report && createReport);
  assert.deepEqual(others, []);
  assert.deepEqual(summarize([report, createReport]), [
    ["symbol", "Report", 1, 20],
    ["symbol", "createReport", 22, 26],
  ]);
  assert.match(report.text, /^\/\*\*\n \* Collects lines and renders them\./);
  assert.equal(report.context, "src/features/report.ts › Report");
  assert.deepEqual(summarize(chunkFixture("src/index.ts")), [["file", null, 1, 6]]);
});

test("every line with a word is covered, by valid ranges of the real source", () => {
  const files = ["src", "test"].flatMap((directory) =>
    readdirSync(join(CORE, directory), { recursive: true, encoding: "utf8" })
      .filter((file) => file.endsWith(".ts"))
      .map((file) => join(CORE, directory, file)),
  );
  assert.ok(files.length > 20);
  for (const file of files) {
    const source = readFileSync(file, "utf8");
    const lines = linesOf(source);
    const covered = new Set<number>();
    for (const { startLine, endLine, text } of chunk("x.ts", source)) {
      assert.ok(1 <= startLine && startLine <= endLine && endLine <= lines.length, file);
      assert.equal(text, lines.slice(startLine - 1, endLine).join("\n"), file);
      assert.ok(text.length <= 1000, `${file}: ${text.length} characters`);
      for (let line = startLine; line <= endLine; line++) covered.add(line);
    }
    for (const [index, line] of lines.entries()) {
      assert.ok(covered.has(index + 1) || !/[\p{L}\p{N}]/u.test(line), `${file}:${index + 1}`);
    }
  }
});

test("a large function is cut into overlapping windows that name it", () => {
  const body = Array.from({ length: 80 }, (_, i) => `  const value${i} = compute(${i});`);
  const chunks = chunk("big.ts", ["function big(input: string) {", ...body, "}"].join("\n"));

  assert.ok(chunks.length > 2);
  assert.equal(chunks[0]?.startLine, 1);
  assert.equal(chunks.at(-1)?.endLine, 82);
  for (const [index, { name, startLine, endLine, context, declares }] of chunks.entries()) {
    assert.equal(name, "big");
    const previous = chunks[index - 1];
    if (!previous) {
      assert.deepEqual([context, declares], ["big.ts › big", ["big"]]);
      continue;
    }
    assert.ok(startLine <= previous.endLine, "windows overlap");
    assert.ok(startLine > previous.startLine && endLine > previous.endLine, "windows advance");
    assert.equal(context, "big.ts › big\nfunction big(input: string)");
    assert.deepEqual(declares, [], "only the first window declares the symbol");
  }
});

const method = (name: string) =>
  `  /** Does ${name}. */\n  ${name}() {\n${`    work("${name}");\n`.repeat(20)}  }`;

test("a large class is cut by member, a small one is not", () => {
  const source = `class Service {\n  private state = 1;\n\n${["load", "save", "drop"].map(method).join("\n\n")}\n}\n`;
  const chunks = chunk("service.ts", source);
  assert.deepEqual(
    chunks.map(({ name }) => name),
    ["Service", "Service.load", "Service.save", "Service.drop"],
  );
  assert.match(chunks[1]?.text ?? "", /^ {2}\/\*\* Does load\. \*\/\n {2}load\(\) \{/);
  assert.equal(parseFile("service.ts", source).symbols[chunks[2]?.symbolIndex ?? -1]?.name, "save");
});

test("small neighbors share a chunk that lists all of them", () => {
  const source = 'import a from "a";\n\nconst x = 1;\nconst y = 2;\ntype Z = string;\n';
  const [only, ...others] = chunk("small.ts", source);
  assert.deepEqual(others, []);
  assert.deepEqual([only?.kind, only?.name, only?.startLine, only?.endLine], ["block", null, 1, 5]);
  assert.deepEqual(only?.declares, ["x", "y", "Z"]);
  assert.equal(only.context, "small.ts › x, y, Z");
});

test("a very long line is cut without losing text or splitting characters", () => {
  const long = "ж😀".repeat(1000);
  const chunks = chunk("long.ts", `const before = 1;\n// ${long}\nconst after = 2;\n`);
  const parts = chunks.filter(({ text }) => text.includes("😀"));
  assert.ok(parts.length > 3);
  for (const { startLine, endLine, text } of parts) {
    assert.deepEqual([startLine, endLine], [2, 2]);
    assert.ok(text.length <= 1000 && text.isWellFormed());
  }
  assert.ok(chunks.some(({ text }) => text.includes("before")));
  assert.ok(chunks.some(({ text }) => text.includes("after")));
});

test("line ends and a BOM do not change the chunks", () => {
  const source = "/** Doc */\nexport function f() {\n  return 1;\n}\n";
  const plain = chunk("f.ts", source);
  assert.deepEqual(chunk("f.ts", `\uFEFF${source.replaceAll("\n", "\r\n")}`), plain);
  assert.deepEqual(chunk("f.ts", source.trimEnd()), plain);
});

test("files without a word have no chunks", () => {
  for (const source of ["", "\n\n", "\uFEFF", ";;\n{}\n"])
    assert.deepEqual(chunk("e.ts", source), []);
});

test("a file that cannot be parsed is cut by lines", () => {
  const source = "export function broken( {\n  return 1;\n";
  assert.deepEqual(summarize(chunk("broken.ts", source)), [["file", null, 1, 2]]);
});

test("the hash depends on text and context, not on the position", () => {
  const source = "export function f() {\n  return 1;\n}\n";
  const [original] = chunk("f.ts", source);
  const [moved] = chunk("f.ts", `\n\n${source}`);
  const [renamed] = chunk("g.ts", source);
  assert.equal(moved?.contentHash, original?.contentHash);
  assert.notEqual(moved?.startLine, original?.startLine);
  assert.notEqual(renamed?.contentHash, original?.contentHash);
});

test("declarations that share a line are covered once", () => {
  const source = "function a() {} function b() {}\nconst { c, d } = a(), e = 1;\n";
  const chunks = chunk("line.ts", source);
  const lines = chunks.flatMap(({ startLine, endLine }) => [startLine, endLine]);
  assert.deepEqual(lines, [1, 1, 2, 2]);
});
