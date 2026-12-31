import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, join, posix, relative, resolve } from "node:path";

import {
  ResolverFactory,
  type NapiResolveOptions,
  type TsconfigCompilerOptions,
} from "oxc-resolver";

import type { ImportKind, ImportResolution } from "../contracts.ts";
import {
  PathError,
  relativeInside,
  resolveInRepo,
  type LinkCache,
  type RepoRoot,
} from "../fs/paths.ts";
import { isDeniedPath, MAX_CONFIG_BYTES } from "../fs/policy.ts";
import { createLookups, hasDrive } from "./lookups.ts";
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
 * TypeScript for the same kind of module comes first, then the file itself, which may be written by hand.
 * The path is chosen already, so the `main` of a directory in the package has no say.
 */
const SOURCE_OPTIONS: NapiResolveOptions = {
  ...RESOLVE_OPTIONS,
  extensionAlias: {
    ".js": [".ts", ".tsx", ".js", ".mts", ".cts", ".jsx"],
    ".jsx": [".tsx", ".jsx"],
    ".mjs": [".mts", ".mjs", ".ts", ".tsx", ".js"],
    ".cjs": [".cts", ".cjs", ".ts", ".tsx", ".js"],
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
/** The name of a package and the path in it, cut as the resolver does it: `@/x` and `@s/` are names too. */
const PACKAGE_SPECIFIER = /^(@[^/]*\/[^/]*|[^/]*)(?:\/(.*))?$/s;
const PARENT_SEGMENT = /(?:^|[\\/])\.\.(?:[\\/?#]|$)/;
const PACKAGE_MANIFEST = /[\\/]package\.[^\\/]+$/;
/** What the resolver reads in a `package.json`. */
const MANIFEST_FIELDS = new Set(["name", "exports", "imports", "main", "tsconfig"]);
/** Anything else would need another check. `~` could make the short name of another file. */
const MODULE_SUFFIX = /^(?:\.[^\\/~]*)?$/;
/** Of one import. Each is looked at on the disk. */
const MAX_TARGETS = 100;
/** In `imports` or `exports`. They are searched for every import. */
const MAX_KEYS = 10_000;
/** Paths that one `tsconfig.json` can lead to. A project in `references` stands for four. */
const MAX_CONFIG_PATHS = 10_000;
/** Paths that `tsconfig` and `main` of one package in `extends` can lead to. A real one has a few. */
const MAX_BASE_PATHS = 1000;
/** In a directory that has both, editors and TypeScript use the first one. */
const CONFIG_NAMES = ["tsconfig.json", "jsconfig.json"];

/** Strings are matched to skip them. What is not closed goes on to the end, so nothing is read twice. */
const JSON_COMMENT = /("(?:[^"\\]+|\\[^])*"?)|\/\/[^\n]*|\/\*[^]*?(?:\*\/|$)/g;
const TRAILING_COMMA = /("(?:[^"\\]+|\\[^])*"?)|,(?=\s*[\]}])/g;
const JSON_TOKEN = /("(?:[^"\\]+|\\[^])*")(\s*:)?|[{}[\]]/g;

export type ResolvedImport =
  | { resolution: "resolved"; path: string }
  | { resolution: Exclude<ImportResolution, "resolved">; path: null };

type ConfigState = "usable" | "missing" | "broken";

/** Where the resolver may look. */
interface Scope {
  config: string | undefined;
  condition: ConditionName;
  /** Whether `imports` and `exports` of the closest `package.json` count. */
  usesManifest: boolean;
  /** The only `node_modules` to look in, as an absolute path. By default there is none. */
  modules?: string;
}

/** The closest `package.json` of a file. */
interface OwnPackage {
  /** Absolute. */
  directory: string;
  manifest: JsonObject;
}

export interface ImportResolver {
  /** `importer` is the repository path of the file with the import. */
  resolve(importer: string, specifier: string, kind: ImportKind): ResolvedImport;
  /**
   * Every `tsconfig.json` or `jsconfig.json` met so far that could not be loaded; its aliases are not
   * applied. Also the file that declares the packages of a workspace, if it could not be understood.
   */
  brokenConfigs(): string[];
}

/**
 * Resolves imports the way TypeScript and bundlers do, but never reports a path that
 * `resolveInRepo()` rejects. The resolver opens whatever a `tsconfig.json` or a `package.json` names, on
 * a network share as well, and follows every link. So what could lead it out of the root is checked first,
 * and it is not left to search `node_modules` by itself. See ADR 11.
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
  const manifests = new Map<string, JsonObject | null | undefined>();
  const links: LinkCache = new Map();
  const { isSafe, follow } = createLookups(root, links);
  let latest: { key: string; options: TsconfigCompilerOptions | undefined } | undefined;

  /** With `findsManifest`, a directory leads to its `package.json`, if it has one. */
  function factoryFor(scope: Scope, findsManifest: boolean): ResolverFactory {
    const { config, condition, usesManifest, modules } = scope;
    const key = JSON.stringify([condition, usesManifest, findsManifest, modules, config]);
    let factory = factories.get(key);
    if (!factory) {
      const options: NapiResolveOptions = {
        ...RESOLVE_OPTIONS,
        conditionNames: ["node", condition],
        ...(findsManifest && { mainFiles: ["package", "index"] }),
        modules: modules === undefined ? [] : [modules],
        ...(!usesManifest && { exportsFields: [], importsFields: [] }),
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
   * The closest `tsconfig.json` or `jsconfig.json` of the directory, up to the root. The resolver can
   * discover it by itself, but it would go on above the root. A broken one still ends the search: the
   * aliases of a directory above belong to another project. Whatever is said here of a `tsconfig.json`
   * holds for both.
   */
  function configFor(directory: string): string | undefined {
    if (configs.has(directory)) return configs.get(directory);
    let config: string | undefined;
    let state: ConfigState = "missing";
    for (const name of CONFIG_NAMES) {
      const own = posix.join(directory, name);
      state = inspectConfig(own);
      if (state === "usable") config = own;
      else if (state === "broken") brokenConfigs.add(own);
      if (state !== "missing") break;
    }
    if (state === "missing" && directory !== ".") config = configFor(posix.dirname(directory));
    configs.set(directory, config);
    return config;
  }

  function inspectConfig(config: string): ConfigState {
    const file = join(root.path, config);
    try {
      resolveInRepo(root, config, links);
    } catch (error) {
      if (!(error instanceof PathError)) throw error;
      // It can also be a link that leads outside.
      return error.code === "NOT_FOUND" ? "missing" : "broken";
    }
    // The resolver would go on to the `tsconfig.json` in it. For TypeScript there is no such file.
    const found = follow(file);
    if (typeof found !== "string" && found.isDirectory) return "missing";
    if (!isConfined(file)) return "broken";
    const request = `./${posix.basename(config)}`;
    try {
      const options = findOptions(config, file);
      // It is not used then, for this import and maybe for others.
      if (!options || !isSafe(file) || !staysInside(options, file, request)) return "usable";
    } catch {
      return "broken";
    }
    // With a file that cannot be parsed, the resolver fails on every import.
    const scope: Scope = { config, condition: "import", usesManifest: true };
    return ask(factoryFor(scope, true), file, request) === undefined ? "broken" : "usable";
  }

  /**
   * Whether all files that `extends` and `references` lead to are in the repository. The resolver opens
   * every one of them when it loads the `tsconfig.json`.
   */
  function isConfined(config: string): boolean {
    // It grows on the way.
    const files = new Set([config]);
    // Only of this file: what another one leads to must not change the answer.
    const accepted = new Set<string>();
    for (const file of files) {
      if (files.size > MAX_CONFIG_PATHS) return false;
      const content = readJson(file);
      if (content === null) return false;
      const found = follow(file);
      if (content === undefined) {
        // Also for a directory with the name of a file, `base.json/tsconfig.json`.
        if (typeof found !== "string" && found.isDirectory) files.add(join(file, "tsconfig.json"));
        continue;
      }
      // Paths may be taken from the link or from its target.
      if (typeof found !== "string") files.add(found.absolutePath);
      const paths = [content["references"] ?? []]
        .flat()
        .map((reference) => (isJsonObject(reference) ? reference["path"] : null));
      for (const base of [content["extends"] ?? []].flat()) {
        // Here the resolver takes `.x/y` for a path, unlike in an import.
        const isPath =
          typeof base !== "string" || base.startsWith(".") || PATH_SPECIFIER.test(base);
        if (isPath) paths.push(base);
        else if (!isSafeBase(dirname(file), base, accepted)) return false;
        else for (const path of findBaseConfigs(dirname(file), base)) files.add(path);
      }
      for (const path of paths) {
        if (typeof path !== "string" || !path.isWellFormed()) return false;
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

  /**
   * Whether the resolver may look for a package in `extends`. When it loads a `tsconfig.json`, it cannot be
   * kept from any `node_modules` on the way up, so all of them up to the root are checked. `accepted` is for
   * `isSafeConfig()`.
   */
  function isSafeBase(directory: string, base: string, accepted: Set<string>): boolean {
    const isSafeTarget = (path: string) => isSafeConfig(path, accepted);
    // `#x` would lead through `imports` of a `package.json`, which nothing real needs here.
    // Of `x?y` and `x#y` it would open `x`.
    if (/[?#\0]/.test(base) || !base.isWellFormed()) return false;
    if (PARENT_SEGMENT.test(base) || hasDrive(base)) return false;
    if (!isSafe(join(directory, "package.json"))) return false;
    // The package can be the one that the file is in.
    const own = findOwnPackage(directory);
    if (own === null || (own && !isSafeSelf(own, base, isSafeTarget))) return false;
    for (let parent = directory; ; parent = dirname(parent)) {
      const modules = join(parent, "node_modules");
      if (!isSafeTarget(join(modules, base)) || !isSafePackage(modules, base, isSafeTarget)) {
        return false;
      }
      if (relativeInside(root.path, parent) === "") return true;
    }
  }

  /**
   * Like `isSafe()`, also for a directory whose `package.json` names the file, as it can in `extends`.
   *
   * With links, a directory has any number of names, and two links to it in its own `package.json` double
   * them at every step. So none may lead on under a second name. To skip it instead would not be safe: where
   * `..` or a link behind a junction leads depends on the name.
   *
   * `accepted` has the paths that were found to be safe with all that they lead to, and gets those of this call.
   */
  function isSafeConfig(path: string, accepted: Set<string>): boolean {
    // It grows on the way.
    const paths = new Set([path]);
    const directories = new Set<string>();
    for (const each of paths) {
      if (paths.size > MAX_BASE_PATHS || accepted.size > MAX_CONFIG_PATHS) return false;
      if (accepted.has(each)) continue;
      // For the root itself, the resolver also looks for `<root>.json` next to it.
      if (relativeInside(root.path, each) === "" || !isSafe(each)) return false;
      const manifest = readManifest(each);
      if (manifest === null) return false;
      const fields = [manifest?.["tsconfig"], manifest?.["main"]].filter(
        (field) => typeof field === "string",
      );
      if (fields.length === 0) continue;
      const directory = findRealPath(each);
      if (directory === undefined || directories.has(directory)) return false;
      directories.add(directory);
      for (const field of fields) paths.add(resolve(join(each, field)));
    }
    for (const each of paths) accepted.add(each);
    return true;
  }

  /** The one name of a place in the repository, also where case does not matter. */
  function findRealPath(path: string): string | undefined {
    const found = follow(path);
    if (typeof found === "string") return undefined;
    try {
      // No link is left in it, so this looks at nothing outside.
      return realpathSync.native(found.absolutePath);
    } catch {
      return undefined;
    }
  }

  /** Whether the resolver may follow `exports` of a package in this `node_modules`. */
  function isSafePackage(modules: string, request: string, isSafeTarget = isSafe): boolean {
    const [, name = "", file] = PACKAGE_SPECIFIER.exec(request) ?? [];
    const directory = join(modules, name);
    const manifest = readManifest(directory);
    if (!manifest) return manifest === undefined;
    const subpath = file === undefined ? "." : `./${file}`;
    return isSafeExport({ directory, manifest }, subpath, isSafeTarget);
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
    const found = follow(file);
    if (found === "outside") return null;
    if (found === "missing" || found.isDirectory) return undefined;
    try {
      const stats = lstatSync(found.absolutePath);
      if (!stats.isFile() || stats.size > MAX_CONFIG_BYTES) return null;
      return readFileSync(found.absolutePath, "utf8").replace(/^\uFEFF/, "");
    } catch {
      return null;
    }
  }

  /** The `package.json` of a directory. Undefined if there is none, null if it cannot be relied on. */
  function readManifest(directory: string): JsonObject | null | undefined {
    let manifest = manifests.get(directory);
    if (manifest === undefined && !manifests.has(directory)) {
      manifest = parseManifest(readInside(join(directory, "package.json")));
      manifests.set(directory, manifest);
    }
    return manifest;
  }

  /** Undefined if there is none up to the root, null if it cannot be relied on. */
  function findOwnPackage(directory: string): OwnPackage | null | undefined {
    const manifest = readManifest(directory);
    if (manifest) return { directory, manifest };
    if (manifest === null) return null;
    return relativeInside(root.path, directory) === ""
      ? undefined
      : findOwnPackage(dirname(directory));
  }

  /** The options of the `tsconfig.json` that applies to a file, with all that it inherits. */
  function findOptions(config: string, file: string): TsconfigCompilerOptions | undefined {
    // With `references`, each file can belong to another project.
    const isShared = readJson(join(root.path, config))?.["references"] === undefined;
    const key = isShared ? config : file;
    if (latest?.key !== key) {
      const factory = factoryFor({ config, condition: "import", usesManifest: true }, true);
      latest = { key, options: factory.findTsconfigSync(file)?.tsconfig.compilerOptions };
    }
    return latest.options;
  }

  /** Whether these options keep the resolver in the repository when it looks for this import. */
  function staysInside(options: TsconfigCompilerOptions, file: string, request: string): boolean {
    const { baseUrl, paths = {}, rootDirs = [], moduleSuffixes = [] } = options;
    // `/../../x` would be added to the name of a file.
    if (!moduleSuffixes.every((suffix) => MODULE_SUFFIX.test(suffix))) return false;
    if (moduleSuffixes.length > MAX_TARGETS) return false;
    // The binding sets a key `__proto__` in a way that hides it from us.
    if (Object.getPrototypeOf(paths) !== Object.prototype) return false;
    if (RELATIVE_REQUEST.test(request)) {
      // What is in one of `rootDirs` is looked for in all of them, but for no other kind of import.
      const target = resolve(dirname(file), request);
      const directories = [...new Set(rootDirs)];
      return (
        directories.length <= MAX_TARGETS &&
        directories
          .map((from) => relativeInside(from, target))
          .filter((path) => path !== undefined)
          .every((path) => directories.every((to) => isSafe(join(to, path))))
      );
    }
    if (baseUrl !== undefined && !isSafe(join(baseUrl, request))) return false;
    const targets = selectAliases(paths, request);
    return (
      targets.length <= MAX_TARGETS &&
      targets.every(
        ({ target, star }) =>
          target.split("*").length <= 2 && isSafe(target.replace("*", () => star)),
      )
    );
  }

  /** What `imports` has for this `#name`. Null if the resolver may not look for it. */
  function findInternal({ directory, manifest }: OwnPackage, name: string): string[] | null {
    const { imports = {} } = manifest;
    const targets = isJsonObject(imports) ? listTargets(imports, name) : null;
    const isEverySafe = targets?.every(
      (target) =>
        isPackageName(target) ||
        (isSafe(resolve(directory, target)) && !leadsToRoot(directory, target)),
    );
    return targets && isEverySafe ? targets : null;
  }

  /** Whether the resolver may follow `exports` to this part of a package. */
  function isSafeExport(
    { directory, manifest }: OwnPackage,
    subpath: string,
    isSafeTarget = isSafe,
  ): boolean {
    const { exports } = manifest;
    if (exports === undefined || exports === null) return true;
    const map = toSubpathMap(exports);
    const targets = map && listTargets(map, subpath);
    // The resolver refuses a URL and the name of a package here. That is only allowed in `imports`.
    return !!targets?.every(
      (target) =>
        isPackageName(target) ||
        (isSafeTarget(resolve(directory, target)) && !leadsToRoot(directory, target)),
    );
  }

  /** The same for an import of a package by one of its own files. Its name can have any form. */
  function isSafeSelf(own: OwnPackage, request: string, isSafeTarget = isSafe): boolean {
    const { name } = own.manifest;
    if (typeof name !== "string" || !request.startsWith(name)) return true;
    const rest = request.slice(name.length);
    return !/^(?:\/|$)/.test(rest) || isSafeExport(own, `.${rest}`, isSafeTarget);
  }

  /** Whether a path means the root. The resolver also looks for `<root>.ts` then, next to the root. */
  function leadsToRoot(directory: string, path: string): boolean {
    return [path, cutAt(path, "?"), cutAt(path, "#")].some(
      (each) => relativeInside(root.path, resolve(directory, each)) === "",
    );
  }

  function ask(factory: ResolverFactory, file: string, request: string): string | undefined {
    const isPath = PATH_SPECIFIER.test(cutAt(request, "#"));
    const isRoot = isPath && leadsToRoot(dirname(file), request);
    // With a slash at the end, it only looks for a directory.
    return factory.resolveFileSync(file, isRoot ? `${cutAt(request, "#")}/` : request).path;
  }

  /** What the resolver finds, and for a directory what `main` names, unless that is outside. */
  function find(file: string, request: string, scope: Scope): string | undefined {
    const found = ask(factoryFor(scope, true), file, request);
    if (found === undefined || !PACKAGE_MANIFEST.test(found)) return found;
    const factory = factoryFor(scope, false);
    const index = ask(factory, file, request);
    // The import names this very file.
    if (index === found) return found;
    const directory = dirname(found);
    const main = readJson(join(directory, "package.json"))?.["main"];
    if (typeof main !== "string" || /[?#]/.test(main)) return index;
    // It is relative even with a slash in front.
    const target = resolve(join(directory, main));
    // From the importing file: with `references`, its options are the ones that have been checked.
    const own = `./${relative(dirname(file), target)}`;
    const options = scope.config === undefined ? undefined : findOptions(scope.config, file);
    if (!isSafe(target) || (options && !staysInside(options, file, own))) return index;
    return ask(factory, file, own) ?? index;
  }

  /**
   * What a package in `node_modules` leads to, for an import that is no alias and means no package that
   * the file is in. The resolver only gets the directory where the package is, and only if that is a link
   * to a directory of this repository.
   */
  function findInstalled(
    file: string,
    request: string,
    scope: Scope,
  ): { isCopy: true } | { isCopy: false; directory: string; path: string | undefined } | undefined {
    const [, name] = PACKAGE_SPECIFIER.exec(request) ?? [];
    if (!name || PARENT_SEGMENT.test(request) || hasDrive(request)) return undefined;
    let directory = file;
    do {
      directory = dirname(directory);
      const modules = join(directory, "node_modules");
      const place = follow(modules);
      if (place === "missing") continue;
      // Nothing can be said about what is installed there.
      if (place === "outside") return undefined;
      const found = follow(join(modules, name));
      // Whatever that is, it is not the package of the workspace either.
      if (found === "outside") return { isCopy: true };
      if (found === "missing" || !found.isDirectory) continue;
      if (isInstalled(found.absolutePath)) return { isCopy: true };
      const isAllowed = [request, cutAt(request, "#")].every(
        (each) => isSafe(join(modules, each)) && isSafePackage(modules, each),
      );
      const local: Scope = { ...scope, usesManifest: true, modules };
      const path = isAllowed ? find(file, request, local) : undefined;
      return { isCopy: false, directory: found.absolutePath, path };
    } while (relativeInside(root.path, directory) !== "");
    return undefined;
  }

  function isInstalled(absolutePath: string): boolean {
    return !!relativeInside(root.path, absolutePath)?.split("/").includes("node_modules");
  }

  /** The repository path of a file, or undefined if it may not be reported. */
  function confine(absolutePath: string): string | undefined {
    if (confined.has(absolutePath)) return confined.get(absolutePath);
    const inside = relativeInside(root.path, absolutePath);
    let path: string | undefined;
    // Only on Windows a backslash is a separator. Elsewhere it belongs to the name, but `resolveInRepo()`
    // would take `a\b.ts` for `a/b.ts`, which is another file. A stored path cannot have one.
    if (inside !== undefined && !inside.includes("\\")) {
      try {
        ({ path } = resolveInRepo(root, inside, links));
      } catch (error) {
        if (!(error instanceof PathError)) throw error;
      }
    }
    confined.set(absolutePath, path);
    return path;
  }

  /** The repository path of a directory that a link leads to. It can be the root, or a `dist`. */
  function toDirectory(absolutePath: string): string {
    return confine(absolutePath) ?? (relativeInside(root.path, absolutePath) || ".");
  }

  /**
   * The source behind an import of a package of this repository, whether or not it is installed. If it is,
   * `installed` is where the link leads, and the package there can have another name.
   */
  function resolveInWorkspace(
    importer: string,
    specifier: string,
    condition: ConditionName,
    installed?: string,
  ): string | undefined {
    const [, name, file] = PACKAGE_SPECIFIER.exec(specifier) ?? [];
    if (name === undefined) return undefined;
    const from = posix.dirname(importer);
    const found =
      installed === undefined
        ? workspace.find(from, name)
        : workspace.findLinked(from, name, toDirectory(installed));
    if (!found) return undefined;
    const { directory, manifest } = found;
    const subpath = file === undefined ? "." : `./${file}`;
    for (const source of listSources(manifest, subpath, condition)) {
      // Decided before touching the disk: whether `dist` has been built must not matter.
      if (isDeniedPath(posix.join(directory, source))) continue;
      if (!isSafe(join(root.path, directory, source))) continue;
      const path = ask(sourceFactory, join(root.path, directory, "package.json"), `./${source}`);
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
    const requests = [...new Set([request, cutAt(request, "#")])];
    const file = join(root.path, importer);
    // `..?x` and `..#x` are paths as well.
    const pathRequests = requests.filter((name) => PATH_SPECIFIER.test(name));
    const isPath = pathRequests.length > 0;
    const isInternal = specifier.startsWith("#");
    // Decided before touching the disk. No name has NUL in it, but the resolver reads `\0#` as `#`. Half of
    // a surrogate pair becomes U+FFFD on the way to it, so it would look for another name than we do.
    const isForeign =
      /^\?|\0/.test(specifier) ||
      !specifier.isWellFormed() ||
      !pathRequests.every((name) => NATIVE_PATH.test(name));
    if (isForeign || hasDrive(request.replace(/^[A-Za-z]:\//, ""))) {
      return unlocated(isPath || isInternal ? "unresolved" : "external");
    }
    if (isPath && !requests.every((name) => isSafe(resolve(dirname(file), name)))) {
      return unlocated("unresolved");
    }

    const condition = kind === "require" ? "require" : "import";
    const directory = posix.dirname(importer);
    const config = configFor(directory);
    const options = config === undefined ? undefined : findOptions(config, file);
    const areOptionsSafe = options && requests.every((name) => staysInside(options, file, name));
    const scope: Scope = {
      config: areOptionsSafe ? config : undefined,
      condition,
      usesManifest: false,
    };
    let found: string | undefined;
    let isLinked = false;
    if (isPath) found = find(file, request, scope);
    else if (isSafe(join(dirname(file), "package.json"))) {
      // The resolver looks into the closest `package.json` for every name.
      const own = findOwnPackage(dirname(file));
      const internal = isInternal && own ? requests.map((name) => findInternal(own, name)) : [];
      const isSafeName = (name: string) =>
        own === undefined || (own !== null && isSafeSelf(own, name));
      scope.usesManifest = isInternal
        ? internal.length > 0 && !internal.includes(null)
        : // `package/../../x` leads out of the package, but `@/../x` can be an alias.
          !!own && !PARENT_SEGMENT.test(request) && requests.every(isSafeName);
      found = find(file, request, scope);
      // `#name` can stand for a package, and then no alias counts.
      const packages = (internal[0] ?? []).filter(isPackageName).map((name) => cutAt(name, "?"));
      const names = isInternal ? packages : [request];
      const outer = isInternal ? { ...scope, config: undefined } : scope;
      for (const name of found === undefined ? names.filter(isSafeName) : []) {
        const installed = findInstalled(file, name, outer);
        // Installed as a copy, not as a link: this is not the package of the workspace.
        if (installed?.isCopy) return unlocated("external");
        if (!installed) continue;
        isLinked = true;
        // First as without an installation, so that this changes nothing. The resolver would take an
        // `index` next to the `package.json` as long as `dist` has not been built.
        const source = resolveInWorkspace(importer, name, condition, installed.directory);
        if (source !== undefined) return { resolution: "resolved", path: source };
        found ??= installed.path;
      }
    }
    if (found !== undefined) {
      if (isInstalled(found)) return unlocated("external");
      const target = confine(found) ?? confine(withoutFragment(found, request));
      if (target !== undefined) return { resolution: "resolved", path: target };
    }
    // `#name` is defined by the package.json of the importing package itself.
    const isOwn = isPath || isInternal || isAlias(options, specifier);
    if (isOwn) return unlocated("unresolved");
    // What is installed counts, also if nothing was found in it.
    const source = isLinked ? undefined : resolveInWorkspace(importer, specifier, condition);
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
): { target: string; star: string }[] {
  let selected: { target: string; star: string }[] = [];
  let longest = 0;
  for (const [pattern, targets] of Object.entries(paths)) {
    const star = matchAlias(pattern, request);
    if (star === undefined) continue;
    const length = pattern === request ? Number.POSITIVE_INFINITY : pattern.indexOf("*");
    if (length > longest) selected = [];
    if (length < longest) continue;
    longest = length;
    for (const target of targets) selected.push({ target, star });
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

function isPackageName(target: string): boolean {
  return !/^[.#]/.test(target);
}

/** `exports` with a key for each part of the package. Undefined for a mix, which Node.js refuses. */
function toSubpathMap(exports: unknown): JsonObject | undefined {
  const keys = isJsonObject(exports) ? Object.keys(exports) : [];
  const subpaths = keys.filter((key) => key.startsWith("."));
  if (subpaths.length === 0) return { ".": exports };
  return isJsonObject(exports) && subpaths.length === keys.length ? exports : undefined;
}

function leavesPackage(target: string): boolean {
  return (
    target === "" || /^[\\/]|\0/.test(target) || PARENT_SEGMENT.test(target) || hasDrive(target)
  );
}

/**
 * Everything that `imports` or `exports` have for a name, under any condition. Null if a target would
 * leave the package by itself, or if there are too many.
 */
function listTargets(map: JsonObject, name: string): string[] | null {
  const targets: string[] = [];
  const entries = Object.entries(map);
  if (entries.length > MAX_KEYS) return null;
  for (const [key, value] of entries) {
    // A key with a slash at the end stands for everything below it.
    const star = matchAlias(/^[^*]*\/$/.test(key) ? `${key}*` : key, name);
    if (star === undefined) continue;
    // For the resolver, `https://…` is the name of a package that is not there.
    const strings = listStrings(value).filter((target) => !URL_SPECIFIER.test(target));
    if (targets.length + strings.length > MAX_TARGETS) return null;
    for (const target of strings) {
      if (!target.includes("*")) targets.push(target);
      targets.push(fillPattern(target.includes("*") ? target : `${target}*`, star));
    }
  }
  return targets.some(leavesPackage) ? null : targets;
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

/** Null if it is not valid, or if the resolver would read something else in it. */
function parseManifest(text: string | null | undefined): JsonObject | null | undefined {
  if (typeof text !== "string") return text;
  try {
    const value: unknown = JSON.parse(text);
    return isJsonObject(value) && !hasTwins(text) ? value : null;
  } catch {
    return null;
  }
}

/**
 * Whether valid JSON has two equal keys in a place that matters. The resolver takes the first of them,
 * and `JSON.parse()` the last. A dependency that is listed twice is harmless.
 */
function hasTwins(manifest: string): boolean {
  /** The keys of each object that is open. */
  const open: Set<string>[] = [];
  let field = "";
  for (const [token, text = "", colon] of manifest.matchAll(JSON_TOKEN)) {
    if (token === "{" || token === "[") open.push(new Set());
    else if (token === "}" || token === "]") open.pop();
    else if (colon !== undefined) {
      const key = String(JSON.parse(text));
      if (open.length === 1) field = key;
      const keys = open.at(-1);
      if (keys?.has(key) && MANIFEST_FIELDS.has(field)) return true;
      keys?.add(key);
    }
  }
  return false;
}

/** The strings in a JSON value. Not recursive: a hostile file must not overflow the stack. */
function listStrings(value: unknown): string[] {
  const strings: string[] = [];
  const pending = [value];
  for (const item of pending) {
    if (typeof item === "string") strings.push(item);
    if (typeof item !== "object" || item === null) continue;
    for (const next of Object.values(item)) pending.push(next);
  }
  return strings;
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
