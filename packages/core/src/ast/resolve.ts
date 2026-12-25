import { isBuiltin } from "node:module";
import { dirname, join, posix, resolve } from "node:path";

import { ResolverFactory, type NapiResolveOptions } from "oxc-resolver";

import type { ImportKind, ImportResolution } from "../contracts.ts";
import { PathError, relativeInside, resolveInRepo, type RepoRoot } from "../fs/paths.ts";

const RESOLVE_OPTIONS: NapiResolveOptions = {
  extensions: [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".json", ".d.ts"],
  // TypeScript sources import each other by the name of the compiled file.
  extensionAlias: {
    ".js": [".ts", ".tsx", ".js", ".d.ts"],
    ".jsx": [".tsx", ".jsx"],
    ".mjs": [".mts", ".mjs", ".d.mts"],
    ".cjs": [".cts", ".cjs", ".d.cts"],
  },
  // The result must depend on the repository alone, not on the environment.
  nodePath: false,
};

/** `./x`, `..`, `/x`, `C:/x`, `C:x` and their backslash forms: never the name of a package. */
const PATH_SPECIFIER = /^(?:\.{0,2}(?:[\\/]|$)|[A-Za-z]:)/;
/** `https://…`, `npm:…`, `virtual:…`. A single letter would be a Windows drive. */
const URL_SPECIFIER = /^[a-z][a-z\d+.-]+:/i;

type ConditionName = "import" | "require";

export type ResolvedImport =
  | { resolution: "resolved"; path: string }
  | { resolution: Exclude<ImportResolution, "resolved">; path: null };

export interface ImportResolver {
  /** `importer` is the repository path of the file with the import. */
  resolve(importer: string, specifier: string, kind: ImportKind): ResolvedImport;
  /** Every `tsconfig.json` met so far that could not be loaded; its aliases are not applied. */
  brokenConfigs(): string[];
}

/**
 * Resolves imports the way TypeScript and bundlers do, but never reports a path that
 * `resolveInRepo()` rejects. It caches the file system: create a new one for every scan.
 */
export function createImportResolver(root: RepoRoot): ImportResolver {
  const factories = new Map<string, ResolverFactory>();
  const configs = new Map<string, string | undefined>();
  const brokenConfigs = new Set<string>();
  const confined = new Map<string, string | undefined>();

  function factoryFor(config: string | undefined, condition: ConditionName): ResolverFactory {
    const key = `${condition}:${config ?? ""}`;
    let factory = factories.get(key);
    if (!factory) {
      factory = new ResolverFactory({
        ...RESOLVE_OPTIONS,
        conditionNames: ["node", condition],
        ...(config !== undefined && {
          tsconfig: { configFile: join(root.path, config), references: "auto" },
        }),
      });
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
    // With a file that cannot be parsed, the resolver fails on every import.
    const { path } = factoryFor(config, "import").resolveFileSync(file, "./tsconfig.json");
    return path === undefined ? "broken" : "usable";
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

  function resolveImport(importer: string, specifier: string, kind: ImportKind): ResolvedImport {
    if (specifier.startsWith("node:") || isBuiltin(specifier)) return unlocated("builtin");
    if (URL_SPECIFIER.test(specifier)) return unlocated("external");

    // On other systems a backslash is an ordinary character of a file name.
    const request = process.platform === "win32" ? specifier.replaceAll("\\", "/") : specifier;
    const file = join(root.path, importer);
    const isPath = PATH_SPECIFIER.test(specifier);
    // Decided before touching the disk: `//server/share/x` would open a network connection.
    if (isPath && relativeInside(root.path, resolve(dirname(file), request)) === undefined) {
      return unlocated("unresolved");
    }

    const condition = kind === "require" ? "require" : "import";
    const config = configFor(posix.dirname(importer));
    const factory = factoryFor(config, condition);
    const found = factory.resolveFileSync(file, request).path;
    if (found !== undefined) {
      if (relativeInside(root.path, found)?.split("/").includes("node_modules")) {
        return unlocated("external");
      }
      const path = confine(found) ?? confine(withoutSuffix(found, request));
      if (path !== undefined) return { resolution: "resolved", path };
    }
    // `#name` is defined by the package.json of the importing package itself.
    const isOwn =
      isPath ||
      specifier.startsWith("#") ||
      (config !== undefined && isAlias(factory, file, specifier));
    return unlocated(isOwn ? "unresolved" : "external");
  }

  return {
    resolve: resolveImport,
    brokenConfigs: () => [...brokenConfigs].toSorted(),
  };
}

/** Whether `paths` in the `tsconfig.json` that applies to the file declare this specifier. */
function isAlias(factory: ResolverFactory, file: string, specifier: string): boolean {
  const paths = factory.findTsconfigSync(file)?.tsconfig.compilerOptions.paths ?? {};
  return Object.keys(paths).some((pattern) => {
    // A lone `*` is a fallback for packages without types, not an alias.
    if (pattern === "*") return false;
    const star = pattern.indexOf("*");
    if (star === -1) return specifier === pattern;
    return (
      specifier.length >= pattern.length - 1 &&
      specifier.startsWith(pattern.slice(0, star)) &&
      specifier.endsWith(pattern.slice(star + 1))
    );
  });
}

function unlocated(resolution: Exclude<ImportResolution, "resolved">): ResolvedImport {
  return { resolution, path: null };
}

/** Bundlers accept `./logo.svg?url`, and the resolver keeps the suffix in the path. */
function withoutSuffix(path: string, request: string): string {
  const suffix = /[?#].*$/s.exec(request)?.[0];
  return suffix !== undefined && path.endsWith(suffix) ? path.slice(0, -suffix.length) : path;
}
