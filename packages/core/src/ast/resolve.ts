import { readFileSync, realpathSync, statSync } from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, join, posix, relative, resolve } from "node:path";

import {
  ResolverFactory,
  type NapiResolveOptions,
  type TsconfigCompilerOptions,
} from "oxc-resolver";

import type { ImportKind, ImportResolution } from "../contracts.ts";
import { PathError, relativeInside, resolveInRepo, type RepoRoot } from "../fs/paths.ts";
import { isDeniedPath, MAX_CONFIG_BYTES } from "../fs/policy.ts";
import {
  fillPattern,
  isJsonObject,
  listSources,
  type ConditionName,
  type JsonObject,
} from "./package-entry.ts";
import { openWorkspace } from "./workspace.ts";

const RESOLVE_OPTIONS: NapiResolveOptions = {
  extensions: [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".json", ".d.ts"],
  // TypeScript sources import each other by the name of the compiled file.
  extensionAlias: {
    ".js": [".ts", ".tsx", ".js", ".d.ts"],
    ".jsx": [".tsx", ".jsx"],
    ".mjs": [".mts", ".mjs", ".d.mts"],
    ".cjs": [".cts", ".cjs", ".d.cts"],
  },
  // `main` can lead anywhere, so `find()` applies it.
  mainFields: [],
  // The result must depend on the repository alone, not on the environment.
  nodePath: false,
};

/**
 * For the source of a package: `dist/x.js` can be made from any kind of file, by a bundler as well.
 * The path is chosen already, so the `main` of a directory in the package has no say.
 */
const SOURCE_OPTIONS: NapiResolveOptions = {
  ...RESOLVE_OPTIONS,
  extensionAlias: {
    ".js": [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx"],
    ".jsx": [".tsx", ".jsx"],
    ".mjs": [".mts", ".ts", ".tsx", ".mjs", ".js"],
    ".cjs": [".cts", ".ts", ".tsx", ".cjs", ".js"],
  },
};

/** What the resolver tries, one after the other, for a package in `extends` of a `tsconfig.json`. */
const BASE_CONFIG_OPTIONS = [
  ["import"],
  ["require"],
  ["import", "types"],
  ["require", "types"],
].map((conditions): NapiResolveOptions => ({
  extensions: [".json"],
  mainFields: ["tsconfig", "main"],
  mainFiles: ["tsconfig"],
  conditionNames: ["node", ...conditions],
  nodePath: false,
}));

/** `./x`, `..`, `/x`, `C:/x`, `C:x` and their backslash forms: never the name of a package. */
const PATH_SPECIFIER = /^(?:\.{0,2}(?:[\\/]|$)|[A-Za-z]:)/;
/**
 * Those that lead the resolver to the same place as `resolve()`. On Windows, `/x` and `C:x` depend on the
 * current directory of the process. On other systems, `C:/x` and `\x` are packages for the resolver.
 */
const NATIVE_PATH =
  process.platform === "win32" ? /^(?:\.{0,2}$|\.{1,2}[\\/]|[A-Za-z]:[\\/])/ : /^\.{0,2}(?:\/|$)/;
/**
 * The only requests that the resolver does not look up in `paths` and `baseUrl`. It does so for `.x`,
 * `.../x`, `/x` and `C:/x`.
 */
const RELATIVE_REQUEST = /^\.{1,2}(?:\/|$)/;
/** `https://…`, `npm:…`, `virtual:…`. A single letter would be a Windows drive. */
const URL_SPECIFIER = /^[a-z][a-z\d+.-]+:/i;
/** The name of a package, which can have a scope, and the path in it. */
const PACKAGE_SPECIFIER = /^((?:@[^/]+\/)?[^/]+)(?:\/(.*))?$/s;
/** In the middle of a path as well: for `x/C:/y`, the resolver goes to the drive. */
const DRIVE_SEGMENT = /(?:^|[\\/])[A-Za-z]:/;
/**
 * Names that the resolver opens as something else, but Node.js does not: Windows drops dots and spaces at
 * the end, and `CON.json` is the console.
 */
const WINDOWS_ALIAS =
  /[. ](?:\/|$)|(?:^|\/)(?:con|prn|aux|nul|com[\d¹²³]|lpt[\d¹²³]|conin\$|conout\$)[. ]*(?:[.:/]|$)/i;
const PARENT_SEGMENT = /(?:^|[\\/])\.\.(?:[\\/?#]|$)/;
const PACKAGE_MANIFEST = /[\\/]package\.[^\\/]+$/;

/** Strings are matched to skip them. What is not closed goes on to the end, so nothing is read twice. */
const JSON_COMMENT = /("(?:[^"\\]+|\\[^])*"?)|\/\/[^\n]*|\/\*[^]*?(?:\*\/|$)/g;
const TRAILING_COMMA = /("(?:[^"\\]+|\\[^])*"?)|,(?=\s*[\]}])/g;
const JSON_KEY = /"(?:[^"\\]+|\\[^])*"(\s*:)?/g;

export type ResolvedImport =
  | { resolution: "resolved"; path: string }
  | { resolution: Exclude<ImportResolution, "resolved">; path: null };

/** Where the resolver may look. */
interface Scope {
  config: string | undefined;
  condition: ConditionName;
  /** Only at `paths` of the `tsconfig.json`: not in `node_modules`, and in no `package.json`. */
  onlyAliases: boolean;
}

export interface ImportResolver {
  /** `importer` is the repository path of the file with the import. */
  resolve(importer: string, specifier: string, kind: ImportKind): ResolvedImport;
  /**
   * Every `tsconfig.json` met so far that could not be loaded; its aliases are not applied. Also the
   * file that declares the packages of a workspace, if it could not be understood.
   */
  brokenConfigs(): string[];
}

/**
 * Resolves imports the way TypeScript and bundlers do, but never reports a path that
 * `resolveInRepo()` rejects. The resolver opens whatever a `tsconfig.json` or a `package.json` names, on
 * a network share as well, so what could lead it out of the root is checked first. See ADR 11.
 *
 * It caches the file system: create a new one for every scan. It looks for the packages of a workspace at
 * once, and calls `heartbeat` for each directory.
 */
export function createImportResolver(root: RepoRoot, heartbeat?: () => void): ImportResolver {
  const workspace = openWorkspace(root, heartbeat);
  const sourceFactory = new ResolverFactory(SOURCE_OPTIONS);
  const factories = new Map<string, ResolverFactory>();
  /** The first of them for each `tsconfig.json`. */
  const siblings = new Map<string | undefined, ResolverFactory>();
  const configs = new Map<string, string | undefined>();
  const brokenConfigs = new Set<string>(workspace.broken === undefined ? [] : [workspace.broken]);
  const confined = new Map<string, string | undefined>();
  const baseFactories = BASE_CONFIG_OPTIONS.map((options) => new ResolverFactory(options));
  const jsonFiles = new Map<string, JsonObject | null | undefined>();
  const internalNames = new Map<string, JsonObject | null>();
  let latest: { key: string; options: TsconfigCompilerOptions | undefined } | undefined;

  /** With `findsManifest`, a directory leads to its `package.json`, if it has one. */
  function factoryFor(scope: Scope, findsManifest: boolean): ResolverFactory {
    const { config, condition, onlyAliases } = scope;
    const key = `${condition}:${onlyAliases}:${findsManifest}:${config ?? ""}`;
    let factory = factories.get(key);
    if (!factory) {
      const options: NapiResolveOptions = {
        ...RESOLVE_OPTIONS,
        conditionNames: ["node", condition],
        ...(findsManifest && { mainFiles: ["package", "index"] }),
        ...(onlyAliases && { modules: [], exportsFields: [], importsFields: [] }),
        ...(config !== undefined && {
          tsconfig: { configFile: join(root.path, config), references: "auto" },
        }),
      };
      // A clone shares what is known about the file system.
      const sibling = siblings.get(config);
      factory = sibling?.cloneWithOptions(options) ?? new ResolverFactory(options);
      if (!sibling) siblings.set(config, factory);
      factories.set(key, factory);
    }
    return factory;
  }

  /**
   * The closest `tsconfig.json` of the directory, up to the root. The resolver can discover it by
   * itself, but it would go on above the root. A broken one still ends the search: the aliases of a
   * directory above belong to another project.
   */
  function configFor(directory: string): string | undefined {
    if (configs.has(directory)) return configs.get(directory);
    const own = posix.join(directory, "tsconfig.json");
    const state = inspectConfig(own);
    let config: string | undefined;
    if (state === "usable") config = own;
    else if (state === "missing" && directory !== ".") config = configFor(posix.dirname(directory));
    else if (state === "broken") brokenConfigs.add(own);
    configs.set(directory, config);
    return config;
  }

  function inspectConfig(config: string): "usable" | "missing" | "broken" {
    const file = join(root.path, config);
    try {
      resolveInRepo(root, file);
    } catch (error) {
      if (!(error instanceof PathError)) throw error;
      // It can also be a link that leads outside.
      return error.code === "NOT_FOUND" ? "missing" : "broken";
    }
    if (!isConfined(file)) return "broken";
    const request = "./tsconfig.json";
    try {
      const options = findOptions(config, file);
      // It is not used then, for this import and maybe for others.
      if (!options || !staysInside(options, request)) return "usable";
    } catch {
      return "broken";
    }
    // With a file that cannot be parsed, the resolver fails on every import.
    const scope: Scope = { config, condition: "import", onlyAliases: false };
    const { path } = factoryFor(scope, true).resolveFileSync(file, request);
    return path === undefined ? "broken" : "usable";
  }

  /**
   * Whether all files that `extends` and `references` lead to are in the repository. The resolver opens
   * every one of them when it loads the `tsconfig.json`.
   */
  function isConfined(config: string): boolean {
    // It grows on the way.
    const files = new Set([config]);
    for (const file of files) {
      const content = readJson(file);
      if (content === undefined) continue;
      if (content === null) return false;
      // Paths may be taken from the link or from its target.
      files.add(realpathSync.native(file));
      const paths = [content["references"] ?? []]
        .flat()
        .map((reference) => (isJsonObject(reference) ? reference["path"] : null));
      for (const base of [content["extends"] ?? []].flat()) {
        // Here the resolver takes `.x/y` for a path, unlike in an import.
        const isPath =
          typeof base !== "string" || base.startsWith(".") || PATH_SPECIFIER.test(base);
        if (isPath) paths.push(base);
        // `#x` would lead through `imports` of a `package.json`, which nothing real needs here.
        else if (/^#|\0/.test(base) || PARENT_SEGMENT.test(base) || DRIVE_SEGMENT.test(base)) {
          return false;
        } else for (const path of findBaseConfigs(dirname(file), base)) files.add(path);
      }
      for (const path of paths) {
        if (typeof path !== "string") return false;
        const isForeign = PATH_SPECIFIER.test(path) && !NATIVE_PATH.test(path);
        // `.\x` is a harmless name on other systems, and in use where only Windows is.
        if (isForeign && !path.startsWith(".")) return false;
        const target = resolve(dirname(file), path);
        files.add(target).add(join(target, "tsconfig.json"));
        // For the root itself it would lie next to it. The resolver does not load it from there.
        if (relativeInside(root.path, target) !== "") files.add(`${target}.json`);
      }
    }
    return true;
  }

  /** Every file that a package in `extends` can mean. */
  function findBaseConfigs(directory: string, name: string): string[] {
    return baseFactories
      .map((factory) => factory.sync(directory, name).path)
      .filter((path) => path !== undefined);
  }

  /**
   * A JSON file that tells the resolver where to look. It may be in `node_modules`, and nothing of it is
   * reported. Undefined if there is no such file, null if it lies outside or cannot be used.
   */
  function readJson(file: string): JsonObject | null | undefined {
    if (!jsonFiles.has(file)) jsonFiles.set(file, parseJson(readInside(file)));
    return jsonFiles.get(file);
  }

  function readInside(file: string): string | null | undefined {
    if (!isInside(file)) return null;
    try {
      if (!isInside(realpathSync.native(file))) return null;
      const stats = statSync(file);
      if (stats.isDirectory()) return undefined;
      if (!stats.isFile() || stats.size > MAX_CONFIG_BYTES) return null;
      return readFileSync(file, "utf8").replace(/^\uFEFF/, "");
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      return code === "ENOENT" || code === "ENOTDIR" ? undefined : null;
    }
  }

  /** Decided without touching the disk: `//server/share/x` would open a network connection. */
  function isInside(absolutePath: string): boolean {
    const path = relativeInside(root.path, absolutePath);
    if (path === undefined) return false;
    return process.platform !== "win32" || !(hasDrive(path) || WINDOWS_ALIAS.test(path));
  }

  /** The options of the `tsconfig.json` that applies to a file, with all that it inherits. */
  function findOptions(config: string, file: string): TsconfigCompilerOptions | undefined {
    // With `references`, each file can belong to another project.
    const isShared = readJson(join(root.path, config))?.["references"] === undefined;
    const key = isShared ? config : file;
    if (latest?.key !== key) {
      const factory = factoryFor({ config, condition: "import", onlyAliases: false }, true);
      latest = { key, options: factory.findTsconfigSync(file)?.tsconfig.compilerOptions };
    }
    return latest.options;
  }

  /** Whether these options keep the resolver in the repository when it looks for this import. */
  function staysInside(options: TsconfigCompilerOptions, request: string): boolean {
    const { baseUrl, paths = {}, rootDirs = [], moduleSuffixes = [] } = options;
    // `/../../x` would be added to the name of a file.
    if (moduleSuffixes.some((suffix) => /[\\/]/.test(suffix))) return false;
    if (!rootDirs.every(isInside)) return false;
    if (RELATIVE_REQUEST.test(request)) return true;
    if (baseUrl !== undefined && !isInside(join(baseUrl, request))) return false;
    return selectAliases(paths, request).every(({ targets, star }) =>
      targets.every(
        (target) => target.split("*").length <= 2 && isInside(target.replace("*", () => star)),
      ),
    );
  }

  /**
   * Whether the resolver may look for this `#name`: the closest `package.json` is not above the root, and
   * what its `imports` have for the name leads nowhere outside.
   */
  function hasSafeTarget(directory: string, name: string): boolean {
    const imports = findImports(directory);
    if (!imports) return false;
    return Object.entries(imports).every(([key, value]) => {
      // A key with a slash at the end stands for everything below it.
      const star = matchAlias(/^[^*]*\/$/.test(key) ? `${key}*` : key, name);
      if (star === undefined) return true;
      return walk(value).strings.every((target) => {
        const path = fillPattern(target.includes("*") ? target : `${target}*`, star);
        return path !== "" && !/^[\\/]/.test(path) && !PARENT_SEGMENT.test(path) && !hasDrive(path);
      });
    });
  }

  /** `imports` of the closest `package.json`; null if that is above the root or cannot be relied on. */
  function findImports(directory: string): JsonObject | null {
    let imports = internalNames.get(directory);
    if (imports === undefined) {
      const text = readInside(join(root.path, directory, "package.json"));
      if (text === undefined) {
        imports = directory === "." ? null : findImports(posix.dirname(directory));
      } else {
        const manifest = parseJson(text);
        // The resolver takes the first of two equal keys, `JSON.parse()` the last.
        const isClear = text !== null && manifest && countKeys(text) === walk(manifest).keys;
        const own = isClear ? (manifest["imports"] ?? {}) : null;
        imports = isJsonObject(own) ? own : null;
      }
      internalNames.set(directory, imports);
    }
    return imports;
  }

  /** What the resolver finds, and for a directory what `main` names, unless that is outside. */
  function find(file: string, request: string, scope: Scope): string | undefined {
    const found = factoryFor(scope, true).resolveFileSync(file, request).path;
    if (found === undefined || !PACKAGE_MANIFEST.test(found)) return found;
    const factory = factoryFor(scope, false);
    const index = factory.resolveFileSync(file, request).path;
    // The import names this very file.
    if (index === found) return found;
    const directory = dirname(found);
    const main = readJson(join(directory, "package.json"))?.["main"];
    if (typeof main !== "string" || /[?#]/.test(main)) return index;
    // It is relative even with a slash in front.
    const target = resolve(join(directory, main));
    if (!isInside(target)) return index;
    // From the importing file: with `references`, its options are the ones that have been checked.
    return factory.resolveFileSync(file, `./${relative(dirname(file), target)}`).path ?? index;
  }

  /** The repository path of a file, or undefined if it may not be reported. */
  function confine(absolutePath: string): string | undefined {
    if (confined.has(absolutePath)) return confined.get(absolutePath);
    let path: string | undefined;
    try {
      ({ path } = resolveInRepo(root, absolutePath));
    } catch (error) {
      if (!(error instanceof PathError)) throw error;
    }
    confined.set(absolutePath, path);
    return path;
  }

  /** The source behind an import of a package of this repository, whether or not it is installed. */
  function resolveInWorkspace(
    importer: string,
    specifier: string,
    condition: ConditionName,
  ): string | undefined {
    const [, name, file] = PACKAGE_SPECIFIER.exec(specifier) ?? [];
    const found = name === undefined ? undefined : workspace.find(posix.dirname(importer), name);
    if (!found) return undefined;
    const { directory, manifest } = found;
    const subpath = file === undefined ? "." : `./${file}`;
    for (const source of listSources(manifest, subpath, condition)) {
      // Decided before touching the disk: whether `dist` has been built must not matter.
      if (isDeniedPath(posix.join(directory, source))) continue;
      const { path } = sourceFactory.sync(join(root.path, directory), `./${source}`);
      const accepted = path === undefined ? undefined : confine(path);
      if (accepted !== undefined) return accepted;
    }
    return undefined;
  }

  function resolveImport(importer: string, specifier: string, kind: ImportKind): ResolvedImport {
    if (specifier.startsWith("node:") || isBuiltin(specifier)) return unlocated("builtin");
    if (URL_SPECIFIER.test(specifier)) return unlocated("external");

    // On other systems a backslash is an ordinary character of a file name.
    const path = process.platform === "win32" ? specifier.replaceAll("\\", "/") : specifier;
    // Bundlers accept `./logo.svg?url`.
    const request = cutAt(path, "?");
    // `#` can be a part of the name, or start a suffix as well. The resolver tries both.
    const requests = [request, cutAt(request, "#")];
    const file = join(root.path, importer);
    const isPath = PATH_SPECIFIER.test(specifier);
    const isInternal = specifier.startsWith("#");
    // Decided before touching the disk: `//server/share/x` would open a network connection. As for NUL, no
    // name has it, and the resolver reads `\0#` as `#`.
    const isForeign = specifier.includes("\0") || (isPath && !NATIVE_PATH.test(specifier));
    if (isForeign || hasDrive(request.replace(/^[A-Za-z]:\//, ""))) {
      return unlocated(isPath || isInternal ? "unresolved" : "external");
    }
    if (isPath && !requests.every((name) => isInside(resolve(dirname(file), name)))) {
      return unlocated("unresolved");
    }

    const condition = kind === "require" ? "require" : "import";
    const directory = posix.dirname(importer);
    const config = configFor(directory);
    const options = config === undefined ? undefined : findOptions(config, file);
    const isSafe = options && requests.every((name) => staysInside(options, name));
    const found = find(file, request, {
      config: isSafe ? config : undefined,
      condition,
      // `package/../../x` leads out of `node_modules`, but `@/../x` can be an alias.
      onlyAliases:
        !isPath &&
        (PARENT_SEGMENT.test(request) ||
          (isInternal && !requests.every((name) => hasSafeTarget(directory, name)))),
    });
    if (found !== undefined) {
      if (relativeInside(root.path, found)?.split("/").includes("node_modules")) {
        // Installed as a copy, not as a link: this is not the package of the workspace.
        return unlocated("external");
      }
      const target = confine(found) ?? confine(withoutFragment(found, request));
      if (target !== undefined) return { resolution: "resolved", path: target };
    }
    // `#name` is defined by the package.json of the importing package itself.
    const isOwn = isPath || isInternal || isAlias(options, specifier);
    if (isOwn) return unlocated("unresolved");
    const source = resolveInWorkspace(importer, specifier, condition);
    return source === undefined ? unlocated("external") : { resolution: "resolved", path: source };
  }

  return {
    resolve: resolveImport,
    brokenConfigs: () => [...brokenConfigs].toSorted(),
  };
}

/** Whether `paths` declares this specifier. A lone `*` is a fallback for packages without types. */
function isAlias(options: TsconfigCompilerOptions | undefined, specifier: string): boolean {
  return Object.keys(options?.paths ?? {}).some(
    (pattern) => pattern !== "*" && matchAlias(pattern, specifier) !== undefined,
  );
}

/**
 * What `paths` has for a request. Like TypeScript, the resolver takes the exact name, or else the pattern
 * with the longest start, and never falls back to another one. Of equally long starts, all are returned.
 */
function selectAliases(
  paths: Record<string, string[]>,
  request: string,
): { targets: string[]; star: string }[] {
  let selected: { targets: string[]; star: string }[] = [];
  let longest = 0;
  for (const [pattern, targets] of Object.entries(paths)) {
    const star = matchAlias(pattern, request);
    if (star === undefined) continue;
    const length = pattern === request ? Number.POSITIVE_INFINITY : pattern.indexOf("*");
    if (length > longest) selected = [];
    if (length < longest) continue;
    longest = length;
    selected.push({ targets, star });
  }
  return selected;
}

/** What `*` in a key of `paths` stands for: nothing if there is none, undefined without a match. */
function matchAlias(pattern: string, specifier: string): string | undefined {
  const star = pattern.indexOf("*");
  if (star === -1) return specifier === pattern ? "" : undefined;
  const suffix = pattern.slice(star + 1);
  const isMatch =
    specifier.length >= pattern.length - 1 &&
    specifier.startsWith(pattern.slice(0, star)) &&
    specifier.endsWith(suffix);
  return isMatch ? specifier.slice(star, specifier.length - suffix.length) : undefined;
}

/** On other systems, `C:` is an ordinary name. */
function hasDrive(path: string): boolean {
  return process.platform === "win32" && DRIVE_SEGMENT.test(path);
}

/** Accepts comments and trailing commas, as `tsconfig.json` can have them, and an empty file. */
function parseJson(text: string | null | undefined): JsonObject | null | undefined {
  if (typeof text !== "string") return text;
  const json = text.replace(JSON_COMMENT, "$1").replace(TRAILING_COMMA, "$1");
  try {
    const value: unknown = JSON.parse(json.trim() || "{}");
    return isJsonObject(value) ? value : null;
  } catch {
    return null;
  }
}

function countKeys(json: string): number {
  let keys = 0;
  for (const [, colon] of json.matchAll(JSON_KEY)) if (colon !== undefined) keys++;
  return keys;
}

/** What a JSON value holds at any depth. Not recursive: a hostile file must not overflow the stack. */
function walk(value: unknown): { keys: number; strings: string[] } {
  let keys = 0;
  const strings: string[] = [];
  const pending = [value];
  for (const item of pending) {
    if (typeof item === "string") strings.push(item);
    if (typeof item !== "object" || item === null) continue;
    const nested = Object.values(item);
    if (!Array.isArray(item)) keys += nested.length;
    for (const next of nested) pending.push(next);
  }
  return { keys, strings };
}

function unlocated(resolution: Exclude<ImportResolution, "resolved">): ResolvedImport {
  return { resolution, path: null };
}

/** The resolver keeps what follows `#` in the path. */
function withoutFragment(path: string, request: string): string {
  const fragment = request.slice(cutAt(request, "#").length);
  return fragment !== "" && path.endsWith(fragment) ? path.slice(0, -fragment.length) : path;
}

/** Up to the first `mark`, unless the request starts with it. */
function cutAt(request: string, mark: string): string {
  const at = request.indexOf(mark, 1);
  return at === -1 ? request : request.slice(0, at);
}
