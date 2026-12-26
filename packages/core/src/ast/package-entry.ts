import { posix } from "node:path";

export type JsonObject = Record<string, unknown>;
export type ConditionName = "import" | "require";

/** `..`, a backslash, a drive or an NTFS stream, the suffix of a URL, a control character. */
const UNSAFE_TARGET = /\.\.|[\\:?#\p{Cc}]/u;
const MAX_TARGET_LENGTH = 4096;
/** Of nested conditions. Real packages stay under 5; a hostile one must not overflow the stack. */
const MAX_CONDITION_DEPTH = 20;

const BUILD_OUTPUT = /^dist(?:\/(.*))?$/is;
const DECLARATION_FILE = /\.d\.([cm]?)ts$/i;

/**
 * Where the source behind an import of a package may be, best first, relative to the directory of the
 * package. `subpath` is `.` or `./x`. Nothing here touches the disk, and the files need not exist.
 *
 * It knows less than Node.js on purpose: whatever it does not understand has no source. See ADR 35.
 */
export function listSources(
  manifest: JsonObject,
  subpath: string,
  condition: ConditionName,
): string[] {
  const { exports } = manifest;
  const targets =
    exports === undefined || exports === null
      ? listFieldTargets(manifest, subpath, condition)
      : listExportTargets(exports, subpath, condition);
  if (!targets.every(isSafeTarget)) return [];
  return [...new Set(targets.map(toSource))];
}

/** For a package without `exports`: every file can be imported, and `main` is only a default. */
function listFieldTargets(
  manifest: JsonObject,
  subpath: string,
  condition: ConditionName,
): string[] {
  if (subpath !== ".") return [subpath];
  const read = (...names: string[]) =>
    names.map((name) => manifest[name]).filter((value) => typeof value === "string");
  const code = condition === "import" ? read("module", "main") : read("main", "module");
  if (code.length === 0) code.push("index.js");
  return [...code, ...read("types", "typings")].map((target) =>
    /^[./]/.test(target) ? target : `./${target}`,
  );
}

function listExportTargets(exports: unknown, subpath: string, condition: ConditionName): string[] {
  const match = matchSubpath(exports, subpath);
  if (!match) return [];
  const conditions = ["node", condition, "default"];
  const code = selectTarget(match.target, new Set(conditions));
  if (code === null) return [];
  // Declarations come second: `types` may name a file written by hand next to the real source.
  const types = selectTarget(match.target, new Set([...conditions, "types"]));
  return [code, types]
    .filter((target) => typeof target === "string")
    .map((target) => fillPattern(target, match.star));
}

interface SubpathMatch {
  target: unknown;
  /** What `*` stands for; undefined if the key has none. */
  star?: string;
}

/** `PACKAGE_IMPORTS_EXPORTS_RESOLVE` of Node.js: an exact key, then the most specific pattern. */
function matchSubpath(exports: unknown, subpath: string): SubpathMatch | undefined {
  const map = isJsonObject(exports) ? exports : {};
  const keys = Object.keys(map);
  const subpathKeys = keys.filter((key) => key.startsWith("."));
  // A string, or conditions at the top level: the package has a single entry.
  if (subpathKeys.length === 0) return subpath === "." ? { target: exports } : undefined;
  // Node.js refuses a mix of both.
  if (subpathKeys.length < keys.length || subpath.endsWith("/")) return undefined;
  if (Object.hasOwn(map, subpath) && !subpath.includes("*")) return { target: map[subpath] };

  let best: { key: string; prefix: string; suffix: string } | undefined;
  for (const key of keys) {
    const [prefix = "", suffix, ...more] = key.split("*");
    if (suffix === undefined || more.length > 0) continue;
    // `*` stands for one character or more.
    if (subpath.length < key.length) continue;
    if (!subpath.startsWith(prefix) || !subpath.endsWith(suffix)) continue;
    const isBetter =
      !best ||
      prefix.length > best.prefix.length ||
      (prefix.length === best.prefix.length && suffix.length > best.suffix.length);
    if (isBetter) best = { key, prefix, suffix };
  }
  if (!best) return undefined;
  const star = subpath.slice(best.prefix.length, subpath.length - best.suffix.length);
  return { target: map[best.key], star };
}

/**
 * The target for these conditions, in the order of the package. Undefined if none applies, so that an
 * outer object can go on; null if the search has to end: at `null`, which blocks a subpath, and at
 * everything that is not understood, such as an array.
 */
function selectTarget(
  target: unknown,
  conditions: ReadonlySet<string>,
  depth = 0,
): string | null | undefined {
  if (typeof target === "string") return target;
  if (!isJsonObject(target) || depth === MAX_CONDITION_DEPTH) return null;
  for (const [name, nested] of Object.entries(target)) {
    if (!conditions.has(name)) continue;
    const found = selectTarget(nested, conditions, depth + 1);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** Puts `star` in the place of every `*`. Empty if that is too long, which is not a safe target. */
export function fillPattern(target: string, star: string | undefined): string {
  if (star === undefined) return target;
  const parts = target.split("*");
  // Checked first: many stars and a long specifier would make a string that does not fit in memory.
  const length = target.length + star.length * (parts.length - 1);
  return length > MAX_TARGET_LENGTH ? "" : parts.join(star);
}

function isSafeTarget(target: string): boolean {
  return (
    target.startsWith("./") && target.length <= MAX_TARGET_LENGTH && !UNSAFE_TARGET.test(target)
  );
}

/**
 * `dist` is never read, not even to see whether a file is there. By convention `dist/x` is made from
 * `src/x`, and so is `dist/src/x`.
 */
function toSource(target: string): string {
  const path = posix.normalize(target);
  const output = BUILD_OUTPUT.exec(path);
  if (!output) return path;
  const file = (output[1] ?? "").replace(DECLARATION_FILE, ".$1js");
  return file.startsWith("src/") ? file : posix.join("src", file);
}

export function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
