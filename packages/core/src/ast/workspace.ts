import { readdirSync, readFileSync, statSync, type Dirent } from "node:fs";
import { join, posix } from "node:path";

import { PathError, resolveInRepo, type RepoRoot } from "../fs/paths.ts";
import { isDeniedName, MAX_CONFIG_BYTES } from "../fs/policy.ts";
import { WORKSPACE_MANIFEST } from "../fs/scan.ts";
import { isJsonObject, type JsonObject } from "./package-entry.ts";

export interface WorkspacePackage {
  /** Repository path; `.` for the root. */
  directory: string;
  /** Its `package.json`. */
  manifest: JsonObject;
}

export interface Workspace {
  /** The package of this repository that an import of `name` from a file in this directory means. */
  find(importerDirectory: string, name: string): WorkspacePackage | undefined;
  /**
   * The same if a link is installed under this name. `target` is where it leads: to a package, whatever its
   * name is, or to a directory of the package with this name, such as its build.
   */
  findLinked(importerDirectory: string, name: string, target: string): WorkspacePackage | undefined;
  /** The file that declares the packages, if it could not be understood. There are none then. */
  broken?: string;
}

const DEPENDENCY_FIELDS = [
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
];
/** Versions that stand for a directory, not for a package from the registry. */
const LOCAL_VERSION = /^(?:workspace|link|file):/;

/**
 * Finds the packages that the repository declares as its own: in `pnpm-workspace.yaml`, or in
 * `workspaces` of the `package.json` at the root. The root itself is one of them. Packages that share a
 * name are all left out, since nothing says which one is meant.
 */
export function openWorkspace(root: RepoRoot, heartbeat?: () => void): Workspace {
  const declaration = readDeclaration(root);
  const nothing: Workspace = { find: () => undefined, findLinked: () => undefined };
  if (!declaration) return nothing;
  const globs = parseGlobs(declaration.patterns);
  if (!globs) return { ...nothing, broken: declaration.path };

  const members = new Set<string>();
  const packages = new Map<string, WorkspacePackage | undefined>();
  for (const directory of findPackages(root, globs, heartbeat)) {
    const manifest = readJson(root, posix.join(directory, "package.json"));
    if (!manifest) continue;
    members.add(directory);
    const { name } = manifest;
    if (typeof name !== "string") continue;
    packages.set(name, packages.has(name) ? undefined : { directory, manifest });
  }
  const byDirectory = new Map([...packages.values()].map((found) => [found?.directory, found]));

  const outsiders = new Map<string, JsonObject | null | undefined>();
  /** The closest `package.json` of a directory, or undefined if that is one of the packages. */
  function outsiderFor(directory: string): JsonObject | null | undefined {
    if (members.has(directory)) return undefined;
    if (outsiders.has(directory)) return outsiders.get(directory);
    let manifest = readJson(root, posix.join(directory, "package.json"));
    if (manifest === undefined && directory !== ".") {
      manifest = outsiderFor(posix.dirname(directory));
    }
    outsiders.set(directory, manifest);
    return manifest;
  }

  function isMeantBy(importerDirectory: string, name: string): boolean {
    const outsider = outsiderFor(importerDirectory);
    return outsider === undefined || leavesToWorkspace(outsider, name);
  }

  return {
    find(importerDirectory, name) {
      const found = packages.get(name);
      return found && isMeantBy(importerDirectory, name) ? found : undefined;
    },
    findLinked(importerDirectory, name, target) {
      const own = packages.get(name);
      const isInOwn = own && (own.directory === "." || target.startsWith(`${own.directory}/`));
      const found = byDirectory.get(target) ?? (isInOwn ? own : undefined);
      return found && isMeantBy(importerDirectory, name) ? found : undefined;
    },
  };
}

/**
 * A template or a fixture inside of a package is no part of the workspace: it is installed on its own,
 * and a version in its `package.json` means the package from the registry.
 */
function leavesToWorkspace(outsider: JsonObject | null, name: string): boolean {
  if (outsider === null || outsider["name"] === name) return false;
  const versions = DEPENDENCY_FIELDS.map((field) => outsider[field])
    .filter((dependencies) => isJsonObject(dependencies))
    .filter((dependencies) => Object.hasOwn(dependencies, name))
    .map((dependencies) => String(dependencies[name]));
  return versions.length === 0 || versions.some((version) => LOCAL_VERSION.test(version));
}

/** Undefined if there is no such file, null if it is refused, too large or unreadable. */
function readConfig(root: RepoRoot, path: string): string | null | undefined {
  try {
    const { absolutePath } = resolveInRepo(root, path);
    const stats = statSync(absolutePath);
    if (!stats.isFile() || stats.size > MAX_CONFIG_BYTES) return null;
    return readFileSync(absolutePath, "utf8").replace(/^\uFEFF/, "");
  } catch (error) {
    return error instanceof PathError && error.code === "NOT_FOUND" ? undefined : null;
  }
}

/** Undefined if there is no such file, null if it cannot be used. */
function readJson(root: RepoRoot, path: string): JsonObject | null | undefined {
  const text = readConfig(root, path);
  if (typeof text !== "string") return text;
  try {
    const value: unknown = JSON.parse(text);
    return isJsonObject(value) ? value : null;
  } catch {
    return null;
  }
}

interface Declaration {
  path: string;
  /** Null if they could not be read. */
  patterns: string[] | null;
}

function readDeclaration(root: RepoRoot): Declaration | undefined {
  const yaml = readConfig(root, WORKSPACE_MANIFEST);
  const patterns = typeof yaml === "string" ? parsePackageList(yaml) : yaml;
  if (patterns !== undefined) return { path: WORKSPACE_MANIFEST, patterns };

  // There is no such file, or it only holds settings.
  const workspaces = readJson(root, "package.json")?.["workspaces"];
  const list = isJsonObject(workspaces) ? workspaces["packages"] : workspaces;
  if (list === undefined) return undefined;
  const isValid = Array.isArray(list) && list.every((entry) => typeof entry === "string");
  return { path: "package.json", patterns: isValid ? list : null };
}

const PACKAGES_KEY = /^(?:packages|"packages"|'packages')[ \t]*:(?=[ \t\r\n]|$)/gm;
/** With quotes or without; then it must not start with a character that has a meaning in YAML. */
const SCALAR = /'([^'\r\n]*)'|"([^"\\\r\n]*)"|([^\s!&*|>%@`"'#{}[\],?:-][^\s"'#{}[\],:]*)/y;
const BLOCK_ITEM = /( *)-[ \t]+/y;
const BLOCK_END = /(?=[^\s#-]|---|$)/y;
const LINE_END = /(?:[ \t]+#.*|[ \t]*)(?:\r?\n|$)/y;
const BLANK_LINE = /[ \t]*(?:#.*)?(?:\r?\n|$)/y;
const FLOW_SPACE = /(?:\s|#.*)*/y;

/**
 * The list `packages` of a `pnpm-workspace.yaml`. It reads what these files hold, one string per item,
 * and nothing else of YAML. Undefined if there is no such list, null if it is written in another way.
 */
export function parsePackageList(yaml: string): string[] | null | undefined {
  const [key, ...others] = yaml.matchAll(PACKAGES_KEY);
  if (!key) return undefined;
  if (others.length > 0) return null;
  const start = key.index + key[0].length;
  const readFlow = createReader(yaml, start);
  readFlow(FLOW_SPACE);
  return readFlow(/\[/y) ? parseFlowList(readFlow) : parseBlockList(createReader(yaml, start));
}

/** `[a, "b"]`, from after the bracket. */
function parseFlowList(read: Reader): string[] | null {
  const items: string[] = [];
  read(FLOW_SPACE);
  while (!read(/\]/y)) {
    const item = read(SCALAR);
    if (!item) return null;
    items.push(toText(item));
    read(FLOW_SPACE);
    if (!read(/,|(?=\])/y)) return null;
    read(FLOW_SPACE);
  }
  return read(LINE_END) ? items : null;
}

/** One line for each item, all with the same indentation, up to the next key. */
function parseBlockList(read: Reader): string[] | null {
  const items: string[] = [];
  if (!read(LINE_END)) return null;
  let indent: string | undefined;
  while (!read(BLOCK_END)) {
    if (read(BLANK_LINE)) continue;
    const dash = read(BLOCK_ITEM);
    const item = dash && read(SCALAR);
    indent ??= dash?.[1];
    if (!item || dash[1] !== indent || !read(LINE_END)) return null;
    items.push(toText(item));
  }
  return items;
}

function toText([, single, double, plain]: RegExpExecArray): string {
  return single ?? double ?? plain ?? "";
}

type Reader = (sticky: RegExp) => RegExpExecArray | null;

/** Matches sticky expressions one after the other. */
function createReader(text: string, start: number): Reader {
  let at = start;
  return (sticky) => {
    sticky.lastIndex = at;
    const match = sticky.exec(text);
    if (match) at = sticky.lastIndex;
    return match;
  };
}

/** What is left of a pattern: a segment and what follows it. The end has neither. */
interface Glob {
  segment?: string;
  rest?: Glob;
}

interface Globs {
  included: Glob[];
  excluded: Glob[];
}

/**
 * Knows `*` in a name, `**` for any number of directories, and `!` in front. Null if there is anything
 * else, since a wrong guess would make packages of directories that are none.
 *
 * `path.matchesGlob()` is no help: a pattern of 29 characters can keep it busy for longer than a scan
 * may take.
 */
function parseGlobs(patterns: readonly string[] | null): Globs | null {
  if (!patterns) return null;
  const globs: Globs = { included: [], excluded: [] };
  for (const pattern of patterns) {
    const isExcluded = pattern.startsWith("!");
    const path = isExcluded ? pattern.slice(1) : pattern;
    if (path === "" || /^\/|[\\!?[\]{}()]/.test(path)) return null;
    const segments = path.split("/").filter((segment) => segment !== "" && segment !== ".");
    if (segments.includes("..")) return null;
    let glob: Glob = {};
    for (const segment of segments.toReversed()) glob = { segment, rest: glob };
    globs[isExcluded ? "excluded" : "included"].push(glob);
  }
  return globs;
}

/**
 * The root and every directory that the patterns name, if it has a `package.json`. It enters only
 * directories below which a pattern can still match, but no links and nothing on the deny list.
 */
function* findPackages(
  root: RepoRoot,
  { included, excluded }: Globs,
  heartbeat?: () => void,
): Generator<string> {
  const pending = [{ directory: ".", included: begin(included), excluded: begin(excluded) }];
  for (let next = pending.pop(); next; next = pending.pop()) {
    heartbeat?.();
    const { directory } = next;
    const entries = listEntries(join(root.path, directory));
    const isNamed = hasEnded(next.included) && !hasEnded(next.excluded);
    if ((isNamed || directory === ".") && entries.some(isManifest)) yield directory;
    if ([...next.included].every(isEnd)) continue;
    for (const entry of entries) {
      const { name } = entry;
      if (!entry.isDirectory() || isDeniedName(name) || name.includes("\\")) continue;
      const deeper = advance(next.included, name);
      if (deeper.size === 0) continue;
      pending.push({
        directory: posix.join(directory, name),
        included: deeper,
        excluded: advance(next.excluded, name),
      });
    }
  }
}

function isManifest({ name }: Dirent): boolean {
  return name === "package.json";
}

function listEntries(absolutePath: string): Dirent[] {
  try {
    return readdirSync(absolutePath, { withFileTypes: true });
  } catch {
    // The scan comes here too, and reports what it cannot read.
    return [];
  }
}

function begin(globs: readonly Glob[]): Set<Glob> {
  const states = new Set<Glob>();
  for (const glob of globs) addState(states, glob);
  return states;
}

/** What is left of the patterns below a directory with this name. */
function advance(states: ReadonlySet<Glob>, name: string): Set<Glob> {
  const next = new Set<Glob>();
  for (const glob of states) {
    const { segment, rest } = glob;
    if (segment === undefined || !rest || !matchesName(segment, name)) continue;
    addState(next, segment === "**" ? glob : rest);
  }
  return next;
}

/** `**` can also stand for no directory at all. */
function addState(states: Set<Glob>, glob: Glob): void {
  let state: Glob | undefined = glob;
  while (state && !states.has(state)) {
    states.add(state);
    state = state.segment === "**" ? state.rest : undefined;
  }
}

function isEnd({ segment }: Glob): boolean {
  return segment === undefined;
}

function hasEnded(states: ReadonlySet<Glob>): boolean {
  return [...states].some(isEnd);
}

/** As in a shell, `*` does not match a name that starts with a dot. */
function matchesName(segment: string, name: string): boolean {
  if (name.startsWith(".") && !segment.startsWith(".")) return false;
  const [first = "", ...others] = segment.split("*");
  const last = others.pop();
  if (last === undefined) return segment === name;
  if (name.length < first.length + last.length) return false;
  if (!name.startsWith(first) || !name.endsWith(last)) return false;
  let at = first.length;
  for (const part of others) {
    const found = name.indexOf(part, at);
    if (found === -1) return false;
    at = found + part.length;
  }
  return at <= name.length - last.length;
}
