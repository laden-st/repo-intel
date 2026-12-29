import { splitPath } from "./graph.ts";
import { isSideFile } from "./start-screen.ts";

/** Requests to find out which examples have a result. */
export const MAX_EXAMPLES = 3;
const MIN_LENGTH = 4;
/** Names that say nothing about what is in the file. */
const COMMON_NAMES = new Set([
  "app",
  "config",
  "index",
  "main",
  "mod",
  "spec",
  "test",
  "tests",
  "types",
  "utils",
]);
/** Something that a user would type: no brackets of a route, no control characters. */
const PLAIN_NAME = /^[\p{L}_$][\p{L}\p{M}\p{N}_$ -]*$/u;

/**
 * What to try as an example of a search: names of files, up to the first dot, from all over the repository.
 * `toQuery` makes a query of a name.
 */
export function pickExamples(
  paths: readonly string[],
  toQuery: (name: string) => string = (name) => name,
): string[] {
  const queries = new Map<string, string>();
  for (const path of paths) {
    if (isSideFile(path)) continue;
    const [name = ""] = splitPath(path).name.split(".");
    if (!PLAIN_NAME.test(name) || COMMON_NAMES.has(name.toLowerCase())) continue;
    const query = toQuery(name);
    const key = query.toLowerCase();
    if (query.length >= MIN_LENGTH && !queries.has(key)) queries.set(key, query);
  }
  const all = [...queries.values()];
  if (all.length <= MAX_EXAMPLES) return all;
  // The first ones would all be of the same directory.
  const step = all.length / MAX_EXAMPLES;
  const wanted = new Set(
    Array.from({ length: MAX_EXAMPLES }, (_, index) => Math.floor((index + 0.5) * step)),
  );
  return all.filter((_, index) => wanted.has(index));
}

/** `user-service` as a symbol would be called: `userService`. */
export function toSymbolName(name: string): string {
  return name.replaceAll(/[ -]+(.?)/gu, (_, next: string) => next.toUpperCase());
}

/** The queries that have a result, in the same order. */
export async function keepFound(
  queries: readonly string[],
  hasResult: (query: string) => Promise<boolean>,
): Promise<string[]> {
  const found = await Promise.all(queries.map(hasResult));
  return queries.filter((_, index) => found[index]);
}
