import { parseSync, rawTransferSupported, type ParseResult, type ParserOptions } from "oxc-parser";

import { findCommonJsExports } from "./commonjs.ts";
import { createLineIndex } from "./lines.ts";
import { extractExports, extractImports, type ParsedExport, type ParsedImport } from "./modules.ts";
import { extractSymbols, type ParsedSymbol } from "./symbols.ts";

export interface ParsedFile {
  symbols: ParsedSymbol[];
  imports: ParsedImport[];
  exports: ParsedExport[];
  /** Set when the file has a syntax error; the lists are then empty or incomplete. */
  parseError?: string;
}

/** Extracts the declarations, imports and exports of one file. Its name decides the language. */
export function parseFile(path: string, source: string): ParsedFile {
  try {
    return extract(path, source);
  } catch (error) {
    // Generated code can chain thousands of operators or `else if`, and the tree is as deep.
    if (!(error instanceof RangeError) || !/call stack/i.test(error.message)) throw error;
    return { symbols: [], imports: [], exports: [], parseError: "Nested too deeply to be parsed" };
  }
}

function extract(path: string, source: string): ParsedFile {
  const { program, comments, errors } = parse(path, source);
  const lines = createLineIndex(source);
  const commonJs = findCommonJsExports(program);
  const exports = extractExports(program, lines, commonJs);
  const [error] = errors;
  return {
    symbols: extractSymbols(program, source, comments, lines, exports, commonJs),
    imports: extractImports(program, source, lines),
    exports,
    ...(error && { parseError: error.message }),
  };
}

function parse(path: string, source: string): ParseResult {
  const options: ParserOptions = {
    preserveParens: false,
    rawTransfer: rawTransferSupported(),
    // JSX in plain .js files is common, and the parser only accepts it when asked to.
    ...(/\.[cm]?js$/i.test(path) && { lang: "jsx" }),
  };
  const result = parseSync(path, source, options);
  if (result.errors.length === 0 || result.module.hasModuleSyntax) return result;

  // CommonJS allows what a module or a script does not, such as a top-level `return`.
  const commonJs = parseSync(path, source, { ...options, sourceType: "commonjs" });
  return commonJs.errors.length === 0 ? commonJs : result;
}
