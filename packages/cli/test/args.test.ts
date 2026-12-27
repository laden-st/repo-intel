import assert from "node:assert/strict";
import { test } from "node:test";

import { VERSION } from "@repo-intel/core";

import { getHelp, parseCommandLine, UsageError } from "../src/args.ts";
import { inParallel, runCli } from "./helpers.ts";

const COMMANDS = [
  "index",
  "watch",
  "status",
  "search",
  "symbol",
  "deps",
  "dependents",
  "cycles",
  "impact",
  "diff",
  "export",
  "cite",
] as const;

test("reads options into typed commands", () => {
  const common = { repo: ".", db: undefined, json: false };
  const model = { offline: false, cacheDir: undefined };
  assert.deepEqual(parseCommandLine(["index"]), {
    command: "index",
    ...common,
    ...model,
    withVectors: true,
    batchSize: undefined,
  });
  assert.deepEqual(
    parseCommandLine([
      ..."search --limit 5 --path src/ --lang tsx --offline --cache-dir c --json".split(" "),
      "two words",
    ]),
    {
      command: "search",
      ...common,
      json: true,
      offline: true,
      cacheDir: "c",
      query: "two words",
      withVectors: true,
      filter: { limit: 5, pathPrefix: "src/", language: "tsx" },
    },
  );
  assert.deepEqual(parseCommandLine(["impact", "a.ts", "--depth", "3", "--no-type-only"]), {
    command: "impact",
    ...common,
    path: "a.ts",
    depth: 3,
    includeTypeOnly: false,
  });
  assert.deepEqual(parseCommandLine(["diff", "--base", "main", "--depth", "2"]), {
    command: "diff",
    ...common,
    base: "main",
    depth: 2,
    includeTypeOnly: true,
  });
  assert.deepEqual(parseCommandLine(["watch", "--no-vectors", "--batch-size", "4"]), {
    command: "watch",
    ...common,
    ...model,
    withVectors: false,
    batchSize: 4,
  });
  assert.deepEqual(parseCommandLine(["cycles", "--include-type-only", "--repo", "r"]), {
    command: "cycles",
    ...common,
    repo: "r",
    includeTypeOnly: true,
  });
  assert.deepEqual(parseCommandLine(["symbol", "--", "--strange"]), {
    command: "symbol",
    ...common,
    query: "--strange",
    limit: undefined,
  });
  for (const flag of ["--fts-only", "--no-vectors"]) {
    const command = parseCommandLine(["search", "x", flag]);
    assert.ok(command.command === "search" && !command.withVectors);
  }
});

const WRONG = [
  [],
  ["unknown"],
  ["constructor"],
  ["--json"],
  ["status", "extra"],
  ["status", "--unknown"],
  ["status", "--json=yes"],
  ["status", "--repo"],
  ["status", "--repo", ""],
  ["search"],
  ["search", "a", "b"],
  ["search", "x", "--limit", "0"],
  ["search", "x", "--limit", "101"],
  ["search", "x", "--limit=-1"],
  ["search", "x", "--limit", "1.5"],
  ["search", "x", "--limit", "1e1"],
  ["search", "x", "--limit", "ten"],
  ["search", "x", "--lang", "cobol"],
  ["search", "x", "--path", "../"],
  ["search", "x", "--path", "/etc"],
  ["search", "x", "--path", "C:/"],
  ["symbol", "x", "--limit", "501"],
  ["impact", "a.ts", "--depth", "0"],
  ["impact", "a.ts", "--depth", "99999999999999999999"],
  ["index", "--batch-size", "257"],
  ["watch", "extra"],
  ["diff", "main"],
  ["diff", "--base", ""],
  ["diff", "--base", "--output=x"],
  ["export", "a.ts"],
  ["cite"],
  ["deps", "a.ts", "--limit", "3"],
];

test("refuses wrong command lines", () => {
  for (const args of WRONG) {
    assert.throws(() => parseCommandLine(args), UsageError, args.join(" "));
  }
});

test("wrong usage ends with 2 before anything is read, and prints nothing to stdout", async () => {
  await inParallel(
    [[], ["unknown"], ["search", "x", "--limit", "0"], ["status", "-x"]],
    async (args) => {
      const { code, stdout, stderr } = await runCli(...args);
      assert.deepEqual([code, stdout], [2, ""], args.join(" "));
      assert.match(stderr, /^error: .+\nerror: Run "repo-intel --help"/s);
    },
  );
});

test("every command has help, on stdout", async () => {
  for (const command of COMMANDS) {
    assert.deepEqual(parseCommandLine([command, "--help"]), { command: "help", topic: command });
    assert.match(getHelp(command), new RegExp(`Usage: repo-intel ${command} .*\\n\\nOptions:`));
    assert.ok(getHelp(undefined).includes(`\n  ${command} `), command);
  }
  for (const topic of ["search", undefined] as const) assert.match(getHelp(topic), /after "--"/);
  assert.doesNotMatch(getHelp("status"), /after "--"/, "it takes no arguments");
  assert.match(getHelp(undefined), /\n {2}serve .*\n {2}mcp /);
  await inParallel([["--help"], ["-h"], ["search", "-h"]], async (args) => {
    const { code, stdout, stderr } = await runCli(...args);
    assert.deepEqual([code, stderr], [0, ""]);
    assert.match(stdout, /Usage: repo-intel/);
  });
});

test("the version is one line on stdout, and no option of a command", async () => {
  assert.match(getHelp(undefined), /\n {2}-V, --version /);
  await inParallel(["--version", "-V"], async (flag) => {
    assert.deepEqual(await runCli(flag), {
      code: 0,
      stdout: `repo-intel ${VERSION}\n`,
      stderr: "",
    });
  });
  const wrong = [["-v"], ["status", "--version"], ["serve", "--version"], ["mcp", "-V"]];
  await inParallel(wrong, async (args) => {
    const { code, stdout, stderr } = await runCli(...args);
    assert.deepEqual([code, stdout], [2, ""], args.join(" "));
    assert.match(stderr, /^error: Unknown (command: -v|option '(--version|-V)')/);
  });
});
