import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { test } from "node:test";

import { createScanDirectory } from "../src/scan/temporary.ts";
import { createTempDirectory } from "./helpers.ts";

function age(path: string, days: number): void {
  const time = new Date(Date.now() - days * 86_400_000);
  utimesSync(path, time, time);
}

test("a scan removes what killed ones have left behind, and nothing else", (t) => {
  const parent = createTempDirectory(t);
  const leave = (name: string, files: string[], days: number): string => {
    const directory = join(parent, name);
    mkdirSync(directory);
    for (const file of files) {
      writeFileSync(join(directory, file), "{}\n");
      age(join(directory, file), days);
    }
    age(directory, days);
    return name;
  };
  leave("repo-intel-scan-aaaaaa", ["0.jsonl", "1.jsonl"], 8);
  leave("repo-intel-scan-bbbbbb", [], 8);

  const running = leave("repo-intel-scan-cccccc", ["0.jsonl"], 6);
  // The directory is old, but its journal still grows.
  const growing = leave("repo-intel-scan-dddddd", ["0.jsonl"], 8);
  age(join(parent, growing, "0.jsonl"), 0);
  const unknown = leave("repo-intel-scan-eeeeee", ["0.jsonl", "notes.txt"], 8);
  // Its name is that of a journal, but it is none.
  const nested = leave("repo-intel-scan-gggggg", [], 8);
  mkdirSync(join(parent, nested, "0.jsonl"));
  age(join(parent, nested, "0.jsonl"), 8);
  age(join(parent, nested), 8);
  const others = [leave("repo-intel-scan-notes", [], 8), leave("repo-intel-test-aaaaaa", [], 8)];

  const outside = createTempDirectory(t);
  writeFileSync(join(outside, "0.jsonl"), "kept");
  age(join(outside, "0.jsonl"), 8);
  age(outside, 8);
  const link = "repo-intel-scan-ffffff";
  symlinkSync(outside, join(parent, link), "junction");

  const logged: string[] = [];
  const created = basename(createScanDirectory((message) => void logged.push(message), parent));
  assert.match(created, /^repo-intel-scan-\w{6}$/);
  const kept = [running, growing, unknown, nested, link, ...others, created];
  assert.deepEqual(readdirSync(parent).toSorted(), kept.toSorted());
  assert.ok(existsSync(join(outside, "0.jsonl")), "no link is followed");
  assert.deepEqual(logged, []);
});
