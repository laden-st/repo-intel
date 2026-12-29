import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { keepFound, pickExamples, toSymbolName } from "../src/lib/examples.ts";

test("names that say nothing, tests and short names are no examples", () => {
  const paths = [
    "src/index.ts",
    "src/Types.ts",
    "src/utils.ts",
    "src/main.ts",
    "src/app.tsx",
    "src/mod.ts",
    "src/test.ts",
    "src/spec.ts",
    "src/config.ts",
    "vite.config.ts",
    "src/parser.test.ts",
    "scripts/release.ts",
    "src/abc.ts",
    "src/[userId].ts",
    "src/\u202Egnp.ts",
    "src/.hidden.ts",
    "src/math.ts",
  ];
  assert.deepEqual(pickExamples(paths), ["math"]);
  assert.deepEqual(pickExamples([]), []);
});

test("there are at most three, each once, from all over the repository", () => {
  assert.deepEqual(pickExamples(["a/Button.tsx", "b/button.ts", "c/user.service.ts"]), [
    "Button",
    "user",
  ]);
  const paths = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot"].map((n) => `${n}.ts`);
  assert.deepEqual(pickExamples(paths), ["bravo", "delta", "foxtrot"]);
  assert.deepEqual(pickExamples(paths.slice(0, 3)), ["alpha", "bravo", "charlie"]);
  assert.deepEqual(pickExamples(paths.slice(0, 4)), ["alpha", "charlie", "delta"]);
});

test("a symbol has no dashes in its name", () => {
  assert.equal(toSymbolName("user-service"), "userService");
  assert.equal(toSymbolName("Path Utils"), "PathUtils");
  assert.equal(toSymbolName("snake_case"), "snake_case");
  assert.deepEqual(pickExamples(["user-service.ts", "userService.ts"], toSymbolName), [
    "userService",
  ]);
  assert.deepEqual(pickExamples(["a-bc.ts"], toSymbolName), [], "too short without the dash");
});

test("only what has a result is kept, in order", async () => {
  const asked: string[] = [];
  const found = await keepFound(["slow", "none", "fast"], async (query) => {
    asked.push(query);
    if (query === "slow") await sleep(5);
    return query !== "none";
  });
  assert.deepEqual(asked, ["slow", "none", "fast"]);
  assert.deepEqual(found, ["slow", "fast"]);
  await assert.rejects(
    keepFound(["x"], () => Promise.reject(new Error("offline"))),
    /offline/,
  );
});
