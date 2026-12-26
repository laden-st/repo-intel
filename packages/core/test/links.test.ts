// What `resolve.test.ts` checks on Windows with a pipe, for Linux: there the system itself tells who has
// looked at what.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { lstatSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { createLinks, createTempDirectory, writeRepoFile } from "./helpers.ts";
import { createJsonRepo, listLinkCases } from "./link-cases.ts";
import type { VisitorJob, VisitorReport } from "./link-visitor.ts";

const VISITOR = join(import.meta.dirname, "link-visitor.ts");
const NAME = "secret.ts";

interface Visit {
  /** The path as it was given to the system. */
  path: string;
  /** Whether a link at the end of the path is followed. */
  isFollowed: boolean;
}

/** Reads what `strace -f -y -e trace=%file` has written. */
function parseVisits(log: string): Visit[] {
  const visits: Visit[] = [];
  const unfinished = new Map<string, string>();
  for (const line of log.split("\n")) {
    const [, thread = "", text = ""] = /^(\d+) +(.*)$/.exec(line) ?? [];
    const [, rest] = /^<\.\.\. \w+ resumed>(.*)$/.exec(text) ?? [];
    const call = rest === undefined ? text : (unfinished.get(thread) ?? "") + rest;
    if (call.endsWith(" <unfinished ...>")) {
      unfinished.set(thread, call.slice(0, -" <unfinished ...>".length));
      continue;
    }
    const parts = /^(\w+)\((?:(?:AT_FDCWD|\d+)<([^>]*)>, )?"((?:[^"\\]|\\.)*)"(.*)$/.exec(call);
    // Without a path, it is about a file that is open already.
    if (!parts?.[3]) continue;
    const [, name = "", directory = "", quoted, others = ""] = parts;
    const path = quoted.replaceAll(/\\(.)/g, "$1");
    visits.push({
      // The links have targets with two slashes, which are the same place.
      path: (path.startsWith("/") ? path : `${directory}/${path}`).replaceAll(/\/{2,}/g, "/"),
      isFollowed: !/^(?:readlink|lstat)/.test(name) && !/_NOFOLLOW/.test(others),
    });
  }
  return visits;
}

/** Whether the system leaves the repository on the way along a path that starts there. */
function isLeaving(root: string, { path, isFollowed }: Visit): boolean {
  const segments = path.slice(root.length).split("/");
  let current = root;
  while (segments.length > 0) {
    const segment = segments.shift() ?? "";
    if (segment === "" || segment === ".") continue;
    current = segment === ".." ? join(current, "..") : `${current}/${segment}`;
    if (current !== root && !current.startsWith(`${root}/`)) return true;
    const stats = lstatSync(current, { throwIfNoEntry: false });
    if (!stats) return false;
    if (!stats.isSymbolicLink() || (segments.length === 0 && !isFollowed)) continue;
    const target = readlinkSync(current);
    if (!target.startsWith("/")) current = join(current, "..");
    else if (target === root || target.startsWith(`${root}/`)) current = root;
    else return true;
    segments.unshift(...(target.startsWith("/") ? target.slice(root.length) : target).split("/"));
  }
  return false;
}

test(
  "no link is followed out of the repository, by the account of Linux",
  { skip: process.platform !== "linux" && "Linux only" },
  (t) => {
    if (spawnSync("strace", ["-V"]).error) {
      assert.ok(!process.env["CI"], "CI has to install strace");
      return t.skip("Needs strace");
    }
    // Everything that could be looked for is there.
    const outside = realpathSync(createTempDirectory(t));
    for (const name of [NAME, "index.ts", "x.ts"]) writeRepoFile(outside, name, "export {};\n");
    for (const name of ["package.json", "tsconfig.json"]) writeRepoFile(outside, name, "{}");
    const path = `/${outside}/${NAME}`;

    const cases = listLinkCases(path);
    const repos = cases.map(([, links, specifier, files = {}]) => {
      const name = JSON.stringify(specifier);
      const source = `import ${name};\nrequire(${name});\nimport "./b";\n`;
      const repo = realpathSync(createJsonRepo(t, { "src/a.ts": source, ...files }));
      assert.ok(createLinks(repo, links));
      return { repo, specifier, links: Object.keys(links) };
    });
    const createCareless = (): string => {
      const repo = realpathSync(createJsonRepo(t, {}));
      createLinks(repo, { "src/y.ts": path, "src/x.ts": "src/y.ts" });
      return repo;
    };
    const careless = { node: createCareless(), resolver: createCareless() };

    const log = join(createTempDirectory(t), "strace.log");
    const options = ["-f", "-qq", "-y", "-s", "4096", "-e", "trace=%file", "-o", log];
    const { status, stdout, stderr } = spawnSync(
      "strace",
      [...options, process.execPath, VISITOR],
      { input: JSON.stringify({ repos, careless } satisfies VisitorJob), encoding: "utf8" },
    );
    assert.equal(status, 0, stderr);
    const report = JSON.parse(stdout) as VisitorReport;
    const visits = parseVisits(readFileSync(log, "utf8"));
    // The careless ones come last.
    const end = visits.findIndex((visit) => visit.path.startsWith(`${careless.node}/`));
    const visitsIn = (root: string, from = 0, to = end) =>
      visits
        .slice(from, to)
        .filter(({ path: visited }) => visited === root || visited.startsWith(`${root}/`));

    for (const [index, { repo, links }] of repos.entries()) {
      const what = cases[index]?.[0] ?? "";
      const own = visitsIn(repo);
      assert.ok(own.length > 10, what);
      assert.deepEqual(
        own.filter((visit) => isLeaving(repo, visit)),
        [],
        what,
      );
      // Whoever follows a link step by step comes to its target by another path. What the resolver looks for
      // above the root does not depend on links, see ADR 11.
      const next = visitsIn(join(repo, "..")).filter((visit) => !own.includes(visit));
      const known = /^(?:|\/package\.json|\/node_modules(?:\/.*)?|\/repo\.\w+)$/;
      assert.deepEqual(
        next.filter(({ path: visited }) => !known.test(visited.slice(join(repo, "..").length))),
        [],
        what,
      );
      assert.deepEqual(report[index]?.targets, [null, null], what);
      const { inputs = [] } = report[index] ?? {};
      assert.equal(inputs.length, links.length, what);
      assert.ok(
        inputs.some((input) => input === "OUTSIDE_ROOT" || input === "DENIED"),
        what,
      );
    }
    assert.deepEqual(visitsIn(outside), []);
    t.diagnostic(`${end} looks at ${repos.length} repositories`);

    // It does notice whoever follows a link: the system for JavaScript, and the resolver on its own.
    assert.ok(visitsIn(careless.node, end, visits.length).some((v) => isLeaving(careless.node, v)));
    assert.ok(visitsIn(careless.resolver, end, visits.length).length > 0);
    assert.ok(visitsIn(outside, end, visits.length).length > 0);
  },
);
