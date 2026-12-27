import type {
  Class,
  Comment,
  Decorator,
  Expression,
  Program,
  PropertyKey,
  Span,
  VariableDeclaration,
} from "oxc-parser";

import { WHOLE_MODULE, type CodeSymbol, type SymbolKind } from "../contracts.ts";
import type { CommonJsExport } from "./commonjs.ts";
import type { LineIndex } from "./lines.ts";
import { boundNames, type ParsedExport } from "./modules.ts";

const SIGNATURE_LIMIT = 300;

export interface ParsedSymbol extends Omit<CodeSymbol, "path"> {
  /** Where its JSDoc starts; `startLine` without one. */
  docStartLine: number;
}

type TopLevelNode = Program["body"][number];

interface Declared {
  name: string;
  kind: SymbolKind;
  /** The whole declaration, with `export` and decorators. */
  range: Span;
  /** Where the body starts; the signature stops there. */
  bodyStart?: number | undefined;
  signaturePrefix?: string;
}

/**
 * Top-level declarations, class members and the contents of namespaces, in source order. Also what a
 * CommonJS file exports without declaring it first, as in `exports.a = () => {}`. What is declared inside a
 * function is not listed.
 */
export function extractSymbols(
  program: Program,
  source: string,
  comments: readonly Comment[],
  lines: LineIndex,
  exports: readonly ParsedExport[],
  commonJs: readonly CommonJsExport[],
): ParsedSymbol[] {
  const symbols: ParsedSymbol[] = [];
  const docs = createDocLookup(source, comments);
  // `exports.get = () => {}` does not export a function `get` that the file has as well.
  const named = commonJs.length > 0 ? commonJs.filter(({ declared }) => !declared) : exports;
  const exportedNames = new Set(
    named.filter((entry) => entry.sourceSpecifier === null).map((entry) => entry.localName),
  );

  const add = (parentName: string | null, isExported: boolean, declared: Declared): void => {
    const { name, kind, range, bodyStart = range.end, signaturePrefix = "" } = declared;
    const start = lines(range.start);
    const end = lines(range.end);
    const doc = docs(range.start);
    symbols.push({
      name,
      kind,
      exported: isExported || (parentName === null && exportedNames.has(name)),
      parentName,
      signature: signaturePrefix + toSignature(source, range.start, bodyStart),
      doc: doc?.text ?? null,
      docStartLine: doc ? lines(doc.start).line : start.line,
      startLine: start.line,
      endLine: end.line,
      startCol: start.col,
      endCol: end.col,
    });
  };

  const visitClass = (node: Class, className: string): void => {
    for (const member of node.body.body) {
      if (!("key" in member)) continue;
      const { value } = member;
      const isMethod =
        member.type === "MethodDefinition" || member.type === "TSAbstractMethodDefinition";
      if (!isMethod && !isFunctionValue(value)) continue;
      add(className, false, {
        name: memberName(member.key, member.computed, source),
        kind: "method",
        range: withDecorators(member, member.decorators),
        bodyStart: value && "body" in value ? value.body?.start : undefined,
      });
    }
  };

  const visitVariables = (
    node: VariableDeclaration,
    statement: Span,
    parentName: string | null,
  ) => {
    const isSingle = node.declarations.length === 1;
    for (const declarator of node.declarations) {
      const { id, init } = declarator;
      const isFunction = isFunctionValue(init);
      const isClass = init?.type === "ClassExpression";
      for (const name of boundNames(id)) {
        add(parentName, false, {
          name,
          kind: isFunction
            ? "function"
            : isClass
              ? "class"
              : isConstant(node)
                ? "const"
                : "variable",
          range: isSingle ? statement : declarator,
          bodyStart: isFunction || isClass ? init.body?.start : undefined,
          signaturePrefix: isSingle ? "" : `${node.kind} `,
        });
        if (isClass) visitClass(init, name);
      }
    }
  };

  const visit = (statement: TopLevelNode, parentName: string | null): void => {
    const isDefault = statement.type === "ExportDefaultDeclaration";
    const node =
      isDefault || statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
    if (!node) return;
    const range = withDecorators(statement, "decorators" in node ? node.decorators : undefined);
    const name = "id" in node && node.id && "name" in node.id ? node.id.name : "default";

    switch (node.type) {
      case "FunctionDeclaration":
      case "TSDeclareFunction":
      case "FunctionExpression":
      case "ArrowFunctionExpression":
        if (!isDefault && !node.id) return;
        add(parentName, isDefault, {
          name,
          kind: "function",
          range,
          bodyStart: node.body?.start,
        });
        return;
      case "ClassDeclaration":
      case "ClassExpression":
        if (!isDefault && !node.id) return;
        add(parentName, isDefault, {
          name,
          kind: "class",
          range,
          bodyStart: node.body.start,
        });
        visitClass(node, name);
        return;
      case "TSInterfaceDeclaration":
        add(parentName, isDefault, {
          name,
          kind: "interface",
          range,
          bodyStart: node.body.start,
        });
        return;
      case "TSTypeAliasDeclaration":
        add(parentName, false, { name, kind: "type", range });
        return;
      case "TSEnumDeclaration":
        add(parentName, false, {
          name,
          kind: "enum",
          range,
          bodyStart: node.body.start,
        });
        return;
      case "VariableDeclaration":
        visitVariables(node, range, parentName);
        return;
      case "TSModuleDeclaration": {
        const moduleName = source.slice(node.id.start, node.id.end).replace(/^["']|["']$/g, "");
        for (const inner of node.body?.body ?? []) visit(inner, moduleName);
        return;
      }
      default:
        // `export default foo` names a symbol that is listed already.
        if (isDefault && node.type !== "Identifier") {
          add(parentName, true, { name: "default", kind: "default", range });
        }
    }
  };

  const visitAssigned = (value: Expression, { exportName, localName, range }: CommonJsExport) => {
    const isFunction = isFunctionValue(value);
    const isClass = value.type === "ClassExpression";
    const name = localName ?? "default";
    const other = exportName === WHOLE_MODULE ? "default" : "const";
    add(null, true, {
      name,
      kind: isFunction ? "function" : isClass ? "class" : other,
      range,
      bodyStart: isFunction || isClass ? value.body?.start : undefined,
    });
    if (isClass) visitClass(value, name);
  };

  let next = 0;
  for (const statement of program.body) {
    visit(statement, null);
    // They are in source order, too.
    for (; next < commonJs.length; next++) {
      const entry = commonJs[next];
      if (!entry || entry.range.start >= statement.end) break;
      if (entry.declared) visitAssigned(entry.declared, entry);
    }
  }
  return symbols;
}

function isConstant({ kind }: VariableDeclaration): boolean {
  return kind !== "let" && kind !== "var";
}

export function isFunctionValue(
  node: Expression | null | undefined,
): node is Extract<Expression, { type: "ArrowFunctionExpression" | "FunctionExpression" }> {
  return node?.type === "ArrowFunctionExpression" || node?.type === "FunctionExpression";
}

/** Decorators can come before `export`, outside the range of the declaration. */
function withDecorators({ start, end }: Span, decorators: readonly Decorator[] = []): Span {
  return { start: Math.min(start, decorators[0]?.start ?? start), end };
}

function memberName(key: PropertyKey, isComputed: boolean, source: string): string {
  const text = source.slice(key.start, key.end);
  if (isComputed) return `[${text}]`;
  // An empty name, as in `""() {}`, stays visible as its source text.
  return (key.type === "Literal" && String(key.value)) || text;
}

function toSignature(source: string, start: number, end: number): string {
  // Whitespace is collapsed after cutting, so that a huge initializer is never processed whole.
  const text = source.slice(start, Math.min(end, start + SIGNATURE_LIMIT * 4));
  const line = text.replaceAll(/\s+/g, " ").trim();
  const isCut = line.length > SIGNATURE_LIMIT || end - start > SIGNATURE_LIMIT * 4;
  return isCut ? `${line.slice(0, SIGNATURE_LIMIT)}…` : line;
}

interface DocComment {
  text: string;
  start: number;
}

/** Finds the JSDoc comment right before an offset, with nothing but comments in between. */
function createDocLookup(
  source: string,
  comments: readonly Comment[],
): (offset: number) => DocComment | undefined {
  const docs = new Map<number, DocComment>();
  /** For the start of each comment, the offset of the code that follows it. */
  const codeAfter = new Map<number, number>();

  for (const { type, value, start, end } of comments.toReversed()) {
    let next = end;
    while (next < source.length && /\s/.test(source.charAt(next))) next++;
    next = codeAfter.get(next) ?? next;
    codeAfter.set(start, next);
    // Going backwards, the first one found is the closest to the code.
    if (type === "Block" && value.startsWith("*") && !docs.has(next))
      docs.set(next, { text: cleanDoc(value), start });
  }
  return (offset) => docs.get(offset);
}

function cleanDoc(value: string): string {
  return value
    .slice(1)
    .split("\n")
    .map((line) => line.replace(/^\s*\* ?/, "").trimEnd())
    .join("\n")
    .trim();
}
