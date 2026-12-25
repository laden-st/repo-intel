import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const WEB = join(import.meta.dirname, "../src");
const CORE = join(import.meta.dirname, "../../core/src");

const read = (directory: string, path: string) => readFileSync(join(directory, path), "utf8");
const importsOf = (source: string) =>
  [...source.matchAll(/(?:from|import)\s*\(?\s*"([^"]+)"/g)].map(([, specifier = ""]) => specifier);

test("only the parts of core without Node.js get into the page", () => {
  const files = globSync("**/*.{ts,tsx}", { cwd: WEB });
  assert.ok(files.length > 10);
  const used = new Set(
    files
      .flatMap((path) => importsOf(read(WEB, path)))
      .filter((specifier) => specifier.startsWith("@repo-intel/") || specifier.startsWith("node:")),
  );
  assert.deepEqual([...used].toSorted(), [
    "@repo-intel/core/contracts",
    "@repo-intel/core/terminal",
  ]);
  assert.deepEqual(importsOf(read(CORE, "contracts.ts")), ["zod"]);
  assert.deepEqual(importsOf(read(CORE, "terminal.ts")), []);
});

test("nothing from the repository can become HTML, a link or code", () => {
  const forbidden =
    /innerHTML|outerHTML|insertAdjacentHTML|document\.write|createContextualFragment|srcdoc|\beval\(|new Function|\b(?:href|src|action)=/;
  for (const path of globSync("**/*.{ts,tsx}", { cwd: WEB })) {
    assert.doesNotMatch(read(WEB, path), forbidden, path);
  }
});
