import assert from "node:assert/strict";
import { test } from "node:test";

import { getExcerpts, getFileExcerpts, searchCode } from "../src/index.ts";
import { copyFixture, createRepo, indexRepo } from "./helpers.ts";

test("gives the whole code of a hit, with as many lines as it says", (t) => {
  const { db } = indexRepo(t, copyFixture(t));
  const { hits } = searchCode(db, "Report total add");
  const excerpts = getExcerpts(db, hits);
  assert.deepEqual(
    excerpts.map(({ path, startLine, endLine }) => [path, startLine, endLine]),
    hits.map(({ path, startLine, endLine }) => [path, startLine, endLine]),
  );
  for (const [index, { startLine, endLine, text }] of excerpts.entries()) {
    assert.equal(text.split("\n").length, endLine - startLine + 1);
    assert.ok(text.includes(hits[index]?.snippet ?? "?"));
  }
  assert.deepEqual(getExcerpts(db, [{ path: "src/index.ts", startLine: 5, endLine: 999 }]), []);
});

test("gives a file from its beginning, and every part of a line that was cut", (t) => {
  const long = `export const long = [${"1234567, ".repeat(250)}];`;
  const short = Array.from({ length: 20 }, (_, i) => `export const s${i} = ${i};`);
  const { db } = indexRepo(t, createRepo(t, { "a.ts": [...short, long, ""].join("\n") }));
  const all = getFileExcerpts(db, "a.ts", 100);
  assert.equal(all[0]?.startLine, 1);
  const parts = all.filter(({ startLine, endLine }) => startLine === 21 && endLine === 21);
  assert.ok(parts.length > 1);
  assert.deepEqual(getExcerpts(db, [{ path: "a.ts", startLine: 21, endLine: 21 }]), parts);
  assert.equal(getFileExcerpts(db, "a.ts", 1).length, 1);
});

test("leaves out a secret, even if the index has it", (t) => {
  const { db } = indexRepo(t, createRepo(t, { "a.ts": "export const a = 1;\n" }));
  const place = { startLine: 1, endLine: 1 };
  assert.equal(getExcerpts(db, [{ path: "a.ts", ...place }]).length, 1);
  for (const path of [".env", "../a.ts", "/etc/passwd"]) {
    // An index that comes with a repository can hold anything.
    db.prepare("UPDATE files SET path = ?").run(path);
    assert.deepEqual(getExcerpts(db, [{ path, ...place }]), []);
    assert.deepEqual(getFileExcerpts(db, path, 10), []);
  }
});
