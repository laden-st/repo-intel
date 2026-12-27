import {
  Visitor,
  type Argument,
  type BindingPattern,
  type Declaration,
  type ExportNamedDeclaration,
  type Expression,
  type ImportDeclaration,
  type ImportDeclarationSpecifier,
  type ModuleExportName,
  type Program,
  type Span,
  type TSImportTypeQualifier,
} from "oxc-parser";

import { WHOLE_MODULE, type ImportKind } from "../contracts.ts";
import type { CommonJsExport } from "./commonjs.ts";
import type { LineIndex } from "./lines.ts";

const COMPUTED_SPECIFIER_LIMIT = 200;

export interface ParsedImport {
  /** The source text of the expression when `isComputed`. */
  specifier: string;
  kind: ImportKind;
  isTypeOnly: boolean;
  isComputed: boolean;
  importedNames: string[];
  line: number;
  endLine: number;
}

export interface ParsedExport {
  /** `*` for `export * from`, `module.exports` for all that a CommonJS file exports. */
  exportName: string;
  /**
   * Name in this file, or in the source module when there is one. `*` for its namespace, null for
   * an unnamed value and for `export * from`. `module.exports` for what `require()` returns.
   */
  localName: string | null;
  sourceSpecifier: string | null;
  isTypeOnly: boolean;
  isStar: boolean;
  line: number;
  endLine: number;
}

/** Every import in the file, in source order. */
export function extractImports(program: Program, source: string, lines: LineIndex): ParsedImport[] {
  const imports: ParsedImport[] = [];
  const add = (node: Span, entry: Omit<ParsedImport, "isComputed" | "line" | "endLine">): void => {
    imports.push({ ...entry, isComputed: false, ...lineRange(node, lines) });
  };

  new Visitor({
    ImportDeclaration(node) {
      add(node, {
        specifier: node.source.value,
        kind: "static",
        isTypeOnly: isTypeOnlyImport(node),
        importedNames: node.specifiers.map(importedName),
      });
    },
    ExportNamedDeclaration(node) {
      if (!node.source) return;
      add(node, {
        specifier: node.source.value,
        kind: "reexport",
        isTypeOnly: isTypeOnlyReexport(node),
        importedNames: node.specifiers.map(({ local }) => exportedName(local)),
      });
    },
    ExportAllDeclaration(node) {
      add(node, {
        specifier: node.source.value,
        kind: "reexport",
        isTypeOnly: node.exportKind === "type",
        importedNames: ["*"],
      });
    },
    // `import fs = require("fs")`
    TSImportEqualsDeclaration(node) {
      if (node.moduleReference.type !== "TSExternalModuleReference") return;
      add(node, {
        specifier: node.moduleReference.expression.value,
        kind: "require",
        isTypeOnly: node.importKind === "type",
        importedNames: ["*"],
      });
    },
    // `type User = import("./types").User`
    TSImportType(node) {
      add(node, {
        specifier: node.source.value,
        kind: "static",
        isTypeOnly: true,
        importedNames: [node.qualifier ? firstName(node.qualifier) : "*"],
      });
    },
    ImportExpression(node) {
      const specifier = literalText(node.source);
      imports.push({
        specifier:
          specifier ??
          source.slice(node.source.start, node.source.end).slice(0, COMPUTED_SPECIFIER_LIMIT),
        kind: "dynamic",
        isTypeOnly: false,
        isComputed: specifier === undefined,
        importedNames: [],
        ...lineRange(node, lines),
      });
    },
    CallExpression(node) {
      const specifier = requiredSpecifier(node);
      if (specifier === undefined) return;
      add(node, { specifier, kind: "require", isTypeOnly: false, importedNames: [] });
    },
  }).visit(program);

  return imports;
}

/** What the file exports, in source order. An imported name that is exported counts as a re-export. */
export function extractExports(
  program: Program,
  lines: LineIndex,
  commonJs: readonly CommonJsExport[],
): ParsedExport[] {
  const exports: ParsedExport[] = [];
  const bindings = importBindings(program);
  const localTypes = typeOnlyNames(program);

  const add = (
    node: Span,
    exportName: string,
    { localName = null, sourceSpecifier = null, isTypeOnly = false, isStar = false }: Origin,
  ): void => {
    const entry = { exportName, localName, sourceSpecifier, isTypeOnly, isStar };
    exports.push({ ...entry, ...lineRange(node, lines) });
  };
  /** The overloads of a function are one export, that of the implementation. */
  const dropOverload = (name: string): void => {
    const last = exports.at(-1);
    if (last?.exportName === name && !last.isTypeOnly) exports.pop();
  };
  const originOf = (localName: string, isTypeOnly: boolean): Origin => {
    const binding = bindings.get(localName);
    if (binding) return { ...binding, isTypeOnly: isTypeOnly || binding.isTypeOnly };
    return { localName, isTypeOnly: isTypeOnly || localTypes.has(localName) };
  };

  for (const node of program.body) {
    switch (node.type) {
      case "ExportNamedDeclaration": {
        for (const specifier of node.specifiers) {
          const isTypeOnly = node.exportKind === "type" || specifier.exportKind === "type";
          const localName = exportedName(specifier.local);
          const origin = node.source
            ? { localName, sourceSpecifier: node.source.value, isTypeOnly }
            : originOf(localName, isTypeOnly);
          add(specifier, exportedName(specifier.exported), origin);
        }
        if (node.declaration) {
          for (const name of declaredNames(node.declaration)) {
            if (isFunction(node.declaration)) dropOverload(name);
            add(node, name, originOf(name, isTypeDeclaration(node.declaration)));
          }
        }
        break;
      }
      case "ExportDefaultDeclaration": {
        const { declaration } = node;
        if (isFunction(declaration)) dropOverload("default");
        if (declaration.type === "Identifier")
          add(node, "default", originOf(declaration.name, false));
        else {
          const localName = "id" in declaration && declaration.id ? declaration.id.name : null;
          add(node, "default", { localName, isTypeOnly: isTypeDeclaration(declaration) });
        }
        break;
      }
      case "ExportAllDeclaration": {
        const sourceSpecifier = node.source.value;
        const isTypeOnly = node.exportKind === "type";
        if (node.exported) {
          const origin = { localName: "*", sourceSpecifier, isTypeOnly };
          add(node, exportedName(node.exported), origin);
        } else {
          add(node, "*", { sourceSpecifier, isTypeOnly, isStar: true });
        }
        break;
      }
      // `export = value`, which is compiled to `module.exports = value`.
      case "TSExportAssignment": {
        const expression = withoutType(node.expression);
        add(
          node,
          WHOLE_MODULE,
          expression.type === "Identifier" ? originOf(expression.name, false) : {},
        );
        break;
      }
      case "TSNamespaceExportDeclaration": {
        add(node, node.id.name, { localName: "*" });
        break;
      }
    }
  }
  for (const { range, exportName, ...origin } of commonJs) add(range, exportName, origin);
  return exports;
}

type Origin = Partial<
  Pick<ParsedExport, "localName" | "sourceSpecifier" | "isTypeOnly" | "isStar">
>;

/** Where each imported name comes from, by its local name. */
export function importBindings(program: Program): Map<string, Required<Omit<Origin, "isStar">>> {
  const bindings = new Map<string, Required<Omit<Origin, "isStar">>>();
  for (const node of program.body) {
    if (node.type === "ImportDeclaration") {
      for (const specifier of node.specifiers) {
        bindings.set(specifier.local.name, {
          localName: importedName(specifier),
          sourceSpecifier: node.source.value,
          isTypeOnly: node.importKind === "type" || isTypeSpecifier(specifier),
        });
      }
      continue;
    }
    const declaration = node.type === "ExportNamedDeclaration" ? node.declaration : node;
    if (declaration?.type !== "TSImportEqualsDeclaration") continue;
    if (declaration.moduleReference.type !== "TSExternalModuleReference") continue;
    bindings.set(declaration.id.name, {
      localName: WHOLE_MODULE,
      sourceSpecifier: declaration.moduleReference.expression.value,
      isTypeOnly: declaration.importKind === "type",
    });
  }
  return bindings;
}

/** Top-level names declared only as an interface or a type alias. */
function typeOnlyNames(program: Program): Set<string> {
  const types = new Set<string>();
  const values = new Set<string>();
  for (const node of program.body) {
    const declaration = node.type === "ExportNamedDeclaration" ? node.declaration : node;
    if (!declaration || !isDeclaration(declaration)) continue;
    const names = isTypeDeclaration(declaration) ? types : values;
    for (const name of declaredNames(declaration)) names.add(name);
  }
  return types.difference(values);
}

const DECLARATION_TYPES = new Set<string>([
  "VariableDeclaration",
  "FunctionDeclaration",
  "TSDeclareFunction",
  "ClassDeclaration",
  "TSTypeAliasDeclaration",
  "TSInterfaceDeclaration",
  "TSEnumDeclaration",
  "TSModuleDeclaration",
  "TSImportEqualsDeclaration",
] satisfies Declaration["type"][]);

function isDeclaration(node: { type: string }): node is Declaration {
  return DECLARATION_TYPES.has(node.type);
}

function isTypeDeclaration(node: { type: string }): boolean {
  return node.type === "TSInterfaceDeclaration" || node.type === "TSTypeAliasDeclaration";
}

function isFunction(node: { type: string }): boolean {
  return node.type === "FunctionDeclaration" || node.type === "TSDeclareFunction";
}

/** The names a declaration introduces in its scope. */
function declaredNames(node: Declaration): string[] {
  if (node.type === "VariableDeclaration") {
    return node.declarations.flatMap(({ id }) => boundNames(id));
  }
  // Only a named namespace introduces a name; `declare module "x"` and `declare global` do not.
  if (!("id" in node) || !node.id) return [];
  if (node.id.type === "Identifier") return "global" in node && node.global ? [] : [node.id.name];
  return node.id.type === "TSQualifiedName" ? [firstName(node.id)] : [];
}

/** Every variable in a binding, including nested destructuring. */
export function boundNames(pattern: BindingPattern): string[] {
  switch (pattern.type) {
    case "Identifier":
      return [pattern.name];
    case "AssignmentPattern":
      return boundNames(pattern.left);
    case "ObjectPattern":
      return pattern.properties.flatMap((property) =>
        boundNames(property.type === "RestElement" ? property.argument : property.value),
      );
    case "ArrayPattern":
      return pattern.elements.flatMap((element) => {
        if (!element) return [];
        return boundNames(element.type === "RestElement" ? element.argument : element);
      });
  }
}

/** `value` in `value as Type` and the like. */
export function withoutType(value: Expression): Expression {
  let inner = value;
  while (
    inner.type === "TSAsExpression" ||
    inner.type === "TSSatisfiesExpression" ||
    inner.type === "TSTypeAssertion" ||
    inner.type === "TSNonNullExpression"
  ) {
    inner = inner.expression;
  }
  return inner;
}

/** `x` in `require("x")`. */
export function requiredSpecifier(node: Expression): string | undefined {
  if (node.type !== "CallExpression") return undefined;
  const { callee, arguments: values } = node;
  if (callee.type !== "Identifier" || callee.name !== "require") return undefined;
  return values[0] && literalText(values[0]);
}

/** The text of a string literal, or of a template literal without substitutions. */
export function literalText(node: Expression | Argument): string | undefined {
  if (node.type === "Literal") return typeof node.value === "string" ? node.value : undefined;
  if (node.type !== "TemplateLiteral" || node.expressions.length > 0) return undefined;
  return node.quasis[0]?.value.cooked ?? undefined;
}

/** Export names may be strings: `export { x as "other name" }`. */
function exportedName(name: ModuleExportName): string {
  return name.type === "Literal" ? name.value : name.name;
}

function importedName(specifier: ImportDeclarationSpecifier): string {
  if (specifier.type === "ImportDefaultSpecifier") return "default";
  return specifier.type === "ImportNamespaceSpecifier" ? "*" : exportedName(specifier.imported);
}

function isTypeSpecifier(specifier: ImportDeclarationSpecifier): boolean {
  return specifier.type === "ImportSpecifier" && specifier.importKind === "type";
}

function isTypeOnlyImport({ importKind, specifiers }: ImportDeclaration): boolean {
  return importKind === "type" || (specifiers.length > 0 && specifiers.every(isTypeSpecifier));
}

function isTypeOnlyReexport({ exportKind, specifiers }: ExportNamedDeclaration): boolean {
  if (exportKind === "type") return true;
  return specifiers.length > 0 && specifiers.every((specifier) => specifier.exportKind === "type");
}

function firstName(name: TSImportTypeQualifier | { type: string; left?: unknown }): string {
  let current = name as TSImportTypeQualifier;
  while (current.type === "TSQualifiedName") current = current.left;
  return current.name;
}

function lineRange({ start, end }: Span, lines: LineIndex): { line: number; endLine: number } {
  return { line: lines(start).line, endLine: lines(end).line };
}
