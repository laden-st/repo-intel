import assert from "node:assert/strict";
import { test } from "node:test";

import { CitationResultSchema, validateCitation, type CitationInput } from "../src/index.ts";
import { copyFixture, indexRepo } from "./helpers.ts";

const math = (startLine: number, endLine: number) => ({
  valid: true,
  path: "src/utils/math.ts",
  startLine,
  endLine,
});

test("accepts citations of indexed lines and normalizes them", (t) => {
  const { db } = indexRepo(t, copyFixture(t));
  const check = (input: CitationInput) => CitationResultSchema.parse(validateCitation(db, input));

  assert.deepEqual(check("src/utils/math.ts:1-3"), math(1, 3));
  assert.deepEqual(check("src/utils/math.ts:2"), math(2, 2));
  assert.deepEqual(check("src\\utils\\math.ts:1-7"), math(1, 7));
  assert.deepEqual(check({ path: "src/utils/math.ts", startLine: 5, endLine: 7 }), math(5, 7));
  assert.equal(check("src/windows/Path Utils.ts:8-10").valid, true);
});

test("refuses everything else and says why", (t) => {
  const { db } = indexRepo(t, copyFixture(t));
  const codeOf = (input: unknown) => {
    const result = CitationResultSchema.parse(validateCitation(db, input as CitationInput));
    assert.ok(!result.valid, JSON.stringify(input));
    assert.ok(result.reason);
    return result.code;
  };
  const expected: Record<string, unknown[]> = {
    INVALID_FORMAT: [
      "",
      "src/utils/math.ts",
      "src/utils/math.ts:",
      "src/utils/math.ts:x",
      "src/utils/math.ts:1-",
      "src/utils/math.ts:-1",
      "src/utils/math.ts:1.5",
      "src/utils/math.ts:1e3",
      "src/utils/math.ts:99999999999",
      ":1",
      "see this:\nsrc/utils/math.ts:1",
      "src/utils/math.ts\r\n:1",
      "src/utils/math.ts:1\n",
      null,
      42,
      {},
      { path: "src/utils/math.ts", startLine: 1.5, endLine: 2 },
      { path: "src/utils/math.ts", startLine: 1 },
    ],
    INVALID_PATH: [
      "../secret.ts:1",
      "src/../../secret.ts:1",
      "..\\secret.ts:1",
      "/etc/passwd:1",
      "C:\\Windows\\win.ini:1",
      "C:/repo/a.ts:1-2",
      "//server/share/a.ts:1",
      ".env::$DATA:1",
      "src/index.ts:stream:1",
      "src/index.ts\0.png:1",
      "./src/index.ts:1",
    ],
    DENIED: [
      ".repo-intel/index.db:1",
      ".env:1",
      "src/config/.env.local:1-2",
      "node_modules/zod/index.js:1",
      "certs/a.pem:1",
    ],
    NOT_INDEXED: ["src/missing.ts:1", "src/ambient.d.ts:1", "README.md:1", "SRC/index.ts:1"],
    INVALID_RANGE: [
      "src/utils/math.ts:0",
      "src/utils/math.ts:3-2",
      { path: "src/utils/math.ts", startLine: -1, endLine: 2 },
    ],
    OUT_OF_RANGE: ["src/utils/math.ts:8", "src/utils/math.ts:1-8", "src/utils/math.ts:100-200"],
  };
  for (const [code, inputs] of Object.entries(expected)) {
    for (const input of inputs) assert.equal(codeOf(input), code, JSON.stringify(input));
  }
});
