// Runs under `strace` in `links.test.ts`: does everything with a repository that could follow its links.
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { ResolverFactory } from "oxc-resolver";

import { createImportResolver } from "../src/ast/resolve.ts";
import {
  createCoreIndexer,
  openDatabase,
  openRepoRoot,
  PathError,
  resolveInRepo,
  scanRepo,
} from "../src/index.ts";

export interface VisitorJob {
  repos: { repo: string; specifier: string; links: string[] }[];
  /** Repositories where `src/x.ts` leads outside. They are visited without any check. */
  careless: { node: string; resolver: string };
}

/** For each repository, where the import leads, and what became of each link as a path input. */
export type VisitorReport = { targets: (string | null)[]; inputs: string[] }[];

const { repos, careless } = JSON.parse(readFileSync(0, "utf8")) as VisitorJob;
const report: VisitorReport = repos.map(({ repo, specifier, links }) => {
  const root = openRepoRoot(repo);
  const resolver = createImportResolver(root);
  const targets = (["static", "require"] as const).map((kind) => {
    resolver.resolve("src/a.ts", "./b", kind);
    return resolver.resolve("src/a.ts", specifier, kind).path;
  });
  const inputs = links.map((link) => {
    try {
      return resolveInRepo(root, link).path;
    } catch (error) {
      if (error instanceof PathError) return error.code;
      throw error;
    }
  });
  const { db } = openDatabase(":memory:", { vectorExtension: false });
  scanRepo({ db, root, indexer: createCoreIndexer(db, root) });
  db.close();
  return { targets, inputs };
});

statSync(join(careless.node, "src/x.ts"));
new ResolverFactory({ extensions: [".ts"] }).sync(join(careless.resolver, "src"), "./x");
process.stdout.write(JSON.stringify(report));
