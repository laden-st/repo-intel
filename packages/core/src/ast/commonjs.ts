import type { Expression, Program, PropertyKey, Span } from "oxc-parser";

import { WHOLE_MODULE } from "../contracts.ts";
import {
  boundNames,
  importBindings,
  literalText,
  requiredSpecifier,
  withoutType,
} from "./modules.ts";
import { isFunctionValue } from "./symbols.ts";

/** What a file adds to `module.exports`. The fields have the same meaning as in `ParsedExport`. */
export interface CommonJsExport {
  /** `module.exports` for all of it, `*` for everything that another module exports. */
  exportName: string;
  localName: string | null;
  sourceSpecifier: string | null;
  isStar: boolean;
  /** The statement, or the property of an object. */
  range: Span;
  /** The value, if it is written right there and has no other declaration. */
  declared?: Expression | undefined;
}

/** What is known of an export while the file is read. */
interface Entry extends CommonJsExport {
  /** The value, if it is written at the export that this one repeats: `exports.b = exports.a`. */
  repeated?: Expression | undefined;
}

type Origin = Pick<Entry, "localName" | "sourceSpecifier" | "declared" | "repeated">;

/** A place in another module: one of its exports, or all of them. */
interface Source {
  localName: string;
  sourceSpecifier: string;
}

/**
 * An object whose properties are known, by name. What it is as a whole is one of the entries, under
 * `module.exports`.
 */
type KnownObject = Map<string, Entry>;

/** Properties that are taken over from other objects, in one file. Real ones have a few. */
const MAX_COPIES = 100_000;

/**
 * Follows the assignments to `module.exports` and `exports` at the top level of a file, in the order in
 * which they run. What a later one replaces is no export. Nothing is found in a file with an `export`: there
 * the two mean nothing, or a compiler makes them.
 */
export function findCommonJsExports(program: Program): CommonJsExport[] {
  if (program.body.some(({ type }) => /^(?:Export|TSExport|TSNamespaceExport)/.test(type))) {
    return [];
  }
  const sources = requiredBindings(program);
  let whole: KnownObject = new Map();
  /** What the names at the top level hold. In the beginning `exports` is the same as `module.exports`. */
  const objects = new Map([["exports", whole]]);
  let copies = 0;

  for (const statement of program.body) {
    if (statement.type === "ExpressionStatement") {
      const { expression } = statement;
      if (expression.type !== "SequenceExpression") assign(expression, statement);
      else for (const each of expression.expressions) assign(each, each);
    }
    if (statement.type !== "VariableDeclaration") continue;
    for (const declarator of statement.declarations) {
      const { id, init } = declarator;
      if (init) assign(init, declarator, id.type === "Identifier" ? id.name : undefined);
    }
  }
  const found = [...whole.values()].toSorted((a, b) => a.range.start - b.range.start);
  return withoutWrongNames(found, program);

  /** `variable` gets the value as well: `const app = module.exports = {}`. */
  function assign(expression: Expression, range: Span, variable?: string): void {
    const targets: Span[] = [];
    let value = expression;
    while (value.type === "AssignmentExpression" && value.operator === "=") {
      targets.push(value.left);
      value = value.right;
    }
    value = withoutType(value);
    const names = targets.map(nameOf).filter((name) => name !== undefined);
    if (variable !== undefined) names.push(variable);
    const isWhole = targets.some(isModuleExports);
    // `exports.a = module.exports = b` still changes the object from before.
    const members = targets.filter(isMember).map(({ object, property, computed }) => ({
      owner: objectOf(object),
      name: staticName(property, computed),
    }));

    const own = names.find((name) => name !== "exports");
    for (const { owner, name } of members) {
      if (owner && name !== undefined) add(owner, name, range, originOf(value, name, own));
    }
    const known = objectOf(value);
    let object = known;
    if (!object) {
      const literal = passedLiteral(value);
      if (isWhole || (names.length > 0 && isTracked(literal, names))) {
        object = readObject(literal, range, own);
      }
    }
    const source = sourceOf(value);
    for (const name of names) {
      if (object) objects.set(name, object);
      else objects.delete(name);
      if (source) sources.set(name, source);
      else sources.delete(name);
    }
    if (!isWhole || !object) return;
    const all = object.get(WHOLE_MODULE);
    // For an object that was made before, this is the statement that exports it.
    if (!all || (known && known !== whole && !all.declared)) {
      set(object, { ...(all ?? toEntry(WHOLE_MODULE, range, ofFile("*"))), range });
    }
    whole = object;
  }

  /** The object that `module.exports` or a variable holds, if something is known of it. */
  function objectOf(value: Expression): KnownObject | undefined {
    if (isModuleExports(value)) return whole;
    if (value.type === "Identifier") return objects.get(value.name);
    // `Object.assign(exports, …)` returns `exports`.
    const passed = passedArgument(value);
    return passed && objectOf(passed);
  }

  /** A new object. `variable` is a name that the file has for it. */
  function readObject(value: Expression, range: Span, variable: string | undefined): KnownObject {
    const object: KnownObject = new Map();
    if (value.type !== "ObjectExpression") {
      const ownName = "id" in value && value.id && "name" in value.id ? value.id.name : null;
      const origin = originOf(value, ownName, variable);
      set(object, toEntry(WHOLE_MODULE, range, origin));
      if (isWholeSource(origin)) set(object, toStar(origin.sourceSpecifier, range));
      return object;
    }
    set(object, toEntry(WHOLE_MODULE, range, ofFile(variable ?? "*")));
    for (const property of value.properties) {
      if (property.type === "SpreadElement") {
        const source = sourceOf(property.argument);
        if (isWholeSource(source)) set(object, toStar(source.sourceSpecifier, property));
        else copyInto(object, objectOf(withoutType(property.argument)), property);
        continue;
      }
      const name = staticName(property.key, property.computed);
      if (name === undefined || property.kind === "set") continue;
      const origin = originOf(property.value, name);
      // Like in a class, a value that is no function is a part of the whole and not a declaration.
      const isPart = origin.declared && !isDeclaration(origin.declared);
      add(object, name, property, isPart ? ofFile(null) : origin);
    }
    return object;
  }

  /** `{ ...from }`, for another object of this file. */
  function copyInto(object: KnownObject, from: KnownObject | undefined, range: Span): void {
    for (const entry of from?.values() ?? []) {
      if (++copies > MAX_COPIES) return;
      if (entry.exportName === WHOLE_MODULE) continue;
      set(object, { ...toEntry(entry.exportName, range, repeat(entry)), isStar: entry.isStar });
    }
  }

  /** `name` is for a value that is declared nowhere else, not even by `variable`. */
  function originOf(typed: Expression, name: string | null, variable?: string): Origin {
    const value = withoutType(typed);
    const source = sourceOf(value);
    if (source) return source;
    // Compilers announce every name with `exports.a = void 0`, and the value comes later or is out of sight.
    if (isNothing(value)) return ofFile(null);
    const known = isMember(value)
      ? objectOf(value.object)?.get(staticName(value.property, value.computed) ?? "")
      : undefined;
    if (isModuleExports(value)) return repeat(whole.get(WHOLE_MODULE) ?? ofFile("*"));
    if (known && known.localName !== null) return repeat(known);
    if (value.type === "Identifier") return ofFile(value.name);
    if (variable !== undefined) return ofFile(variable);
    return { ...ofFile(name), declared: value };
  }

  /** The other module that a value comes from, if it can be seen right here. */
  function sourceOf(typed: Expression): Source | undefined {
    const value = withoutType(typed);
    if (value.type === "Identifier") return sources.get(value.name);
    return requiredSource(value, sources);
  }
}

/** Methods of `Object` that return their first argument. */
const PASSING_METHODS = new Set([
  "assign",
  "defineProperties",
  "defineProperty",
  "freeze",
  "preventExtensions",
  "seal",
  "setPrototypeOf",
]);

/** What a call gives back that only does something with its first argument, such as `Object.freeze(x)`. */
function passedArgument(value: Expression): Expression | undefined {
  if (value.type !== "CallExpression" || !isMember(value.callee)) return undefined;
  const { object, property, computed } = value.callee;
  const isPassing = PASSING_METHODS.has(staticName(property, computed) ?? "");
  const [first] = value.arguments;
  if (nameOf(object) !== "Object" || !isPassing || !first) return undefined;
  return first.type === "SpreadElement" ? undefined : withoutType(first);
}

/** The object in `Object.freeze({ … })`. Any other value stays as it is. */
function passedLiteral(value: Expression): Expression {
  let inner: Expression | undefined = value;
  while (inner && inner.type !== "ObjectExpression") inner = passedArgument(inner);
  return inner?.type === "ObjectExpression" && inner.properties.length > 0 ? inner : value;
}

/** Whatever `exports` holds can be exported later. Of a variable, only an object is of interest. */
function isTracked(value: Expression, names: readonly string[]): boolean {
  return value.type === "ObjectExpression" || names.includes("exports");
}

function add(object: KnownObject, exportName: string, range: Span, origin: Origin): void {
  // The second is a mark of compilers, for each other. The third sets the prototype, and is no property.
  if (["", "__esModule", "__proto__"].includes(exportName)) return;
  if (!object.has(WHOLE_MODULE)) set(object, toEntry(WHOLE_MODULE, range, ofFile("*")));
  set(object, toEntry(exportName, range, origin));
}

/** The last one counts, also for the order. */
function set(object: KnownObject, entry: Entry): void {
  const key = entry.isStar ? `*\0${entry.sourceSpecifier}` : entry.exportName;
  object.delete(key);
  object.set(key, entry);
}

function toEntry(exportName: string, range: Span, origin: Origin): Entry {
  return { exportName, isStar: false, range, ...origin };
}

function toStar(sourceSpecifier: string, range: Span): Entry {
  return { exportName: "*", localName: null, sourceSpecifier, isStar: true, range };
}

/** The same value once more. It is declared where it was assigned first. */
function repeat({ localName, sourceSpecifier, declared, repeated = declared }: Origin): Origin {
  return { localName, sourceSpecifier, repeated };
}

/**
 * An export that repeats another one has its name, and is followed to a declaration by that alone. So the name is
 * dropped if it means something else in the file as well, or if the first one is not exported any more.
 */
function withoutWrongNames(found: readonly Entry[], program: Program): CommonJsExport[] {
  if (!found.some(({ repeated }) => repeated)) return [...found];
  const values = new Set(found.map(({ declared }) => declared));
  const counts = new Map<string | null, number>();
  const count = (name: string | null): void => void counts.set(name, (counts.get(name) ?? 0) + 1);
  for (const name of declaredNames(program)) count(name);
  for (const { declared, localName } of found) if (declared) count(localName);
  return found.map((entry) => {
    const isClear =
      !entry.repeated || (values.has(entry.repeated) && counts.get(entry.localName) === 1);
    return isClear ? entry : { ...entry, localName: null };
  });
}

/** Of all that is declared at the top level. */
function declaredNames(program: Program): string[] {
  return program.body.flatMap((statement) => {
    if (statement.type === "VariableDeclaration") {
      return statement.declarations.flatMap(({ id }) => boundNames(id));
    }
    const name = "id" in statement && nameOf(statement.id as Span);
    return name ? [name] : [];
  });
}

function ofFile(localName: string | null): Origin {
  return { localName, sourceSpecifier: null };
}

function isWholeSource(origin: Origin | undefined): origin is Source {
  if (!origin || origin.sourceSpecifier === null) return false;
  return origin.localName === WHOLE_MODULE || origin.localName === "*";
}

function isNothing(value: Expression): boolean {
  if (value.type === "Identifier") return value.name === "undefined";
  return value.type === "UnaryExpression" && value.operator === "void";
}

function isDeclaration(value: Expression): boolean {
  return isFunctionValue(value) || value.type === "ClassExpression";
}

/** What the names at the top level stand for that come from another module, by `require()` or `import`. */
function requiredBindings(program: Program): Map<string, Source> {
  const sources = new Map<string, Source>();
  for (const [name, { localName, sourceSpecifier }] of importBindings(program)) {
    if (localName !== null && sourceSpecifier !== null) {
      sources.set(name, { localName, sourceSpecifier });
    }
  }
  for (const statement of program.body) {
    if (statement.type !== "VariableDeclaration") continue;
    for (const { id, init } of statement.declarations) {
      const source = init ? requiredSource(withoutType(init), sources) : undefined;
      if (!source) continue;
      if (id.type === "Identifier") sources.set(id.name, source);
      if (id.type !== "ObjectPattern" || !isWholeSource(source)) continue;
      for (const property of id.properties) {
        if (property.type === "RestElement" || property.value.type !== "Identifier") continue;
        const localName = staticName(property.key, property.computed);
        if (localName !== undefined) sources.set(property.value.name, { ...source, localName });
      }
    }
  }
  return sources;
}

/** For `require("./x")`, and for `require("./x").name` or `x.name`. */
function requiredSource(
  value: Expression,
  sources: ReadonlyMap<string, Source>,
): Source | undefined {
  const specifier = requiredSpecifier(value);
  if (specifier !== undefined) return { localName: WHOLE_MODULE, sourceSpecifier: specifier };
  if (!isMember(value)) return undefined;
  const { object, property, computed } = value;
  const required = requiredSpecifier(object);
  const source =
    required !== undefined
      ? { localName: WHOLE_MODULE, sourceSpecifier: required }
      : object.type === "Identifier"
        ? sources.get(object.name)
        : undefined;
  const localName = staticName(property, computed);
  if (localName === undefined || !isWholeSource(source)) return undefined;
  return { localName, sourceSpecifier: source.sourceSpecifier };
}

type Member = Extract<Expression, { type: "MemberExpression" }>;

function isMember(node: Span): node is Member {
  return (node as Expression).type === "MemberExpression";
}

function isModuleExports(node: Span): boolean {
  if (!isMember(node)) return false;
  const { object, property, computed } = node;
  const isModule = object.type === "Identifier" && object.name === "module";
  return isModule && staticName(property, computed) === "exports";
}

/** Of a variable. */
function nameOf(node: Span): string | undefined {
  const { type, name } = node as { type?: string; name?: string };
  return type === "Identifier" ? name : undefined;
}

/** `x` in `a.x`, `a["x"]`, `{ x: 1 }` and `{ "x": 1 }`. */
function staticName(key: PropertyKey, isComputed: boolean): string | undefined {
  if (!isComputed && key.type === "Identifier") return key.name;
  return key.type === "PrivateIdentifier" ? undefined : literalText(key);
}
