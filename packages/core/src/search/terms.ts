/** Runs of characters that the FTS5 tokenizer of `chunks_fts` keeps together. */
const WORD = /[\p{L}\p{N}\p{M}_$]+/gu;

/** The parts of `getHTTPResponse2`, `snake_case` and `$el`. */
const WORD_PART = /\p{Lu}+(?=\p{Lu}\p{Ll})|\p{Lu}?[\p{Ll}\p{M}]+|\p{Lu}+|\p{N}+|\p{Lo}+/gu;

const MIN_PREFIX_LENGTH = 3;
const MAX_QUERY_TERMS = 32;

/**
 * Text to put in the full-text index: the original, then the parts of its compound identifiers, each
 * once. The tokenizer keeps `getUserName` whole, so that an exact search ranks first; the parts make
 * it findable by `user name`.
 */
export function toIndexedText(text: string): string {
  const parts = new Set<string>();
  for (const word of text.match(WORD) ?? []) {
    for (const part of splitWord(word)) parts.add(part.toLowerCase());
  }
  return parts.size === 0 ? text : `${text}\n${[...parts].join(" ")}`;
}

/** The distinct words of a query and their parts, in lower case, in order. */
export function toQueryTerms(query: string): string[] {
  const terms = new Set<string>();
  for (const word of query.match(WORD) ?? []) {
    for (const term of [word, ...splitWord(word)]) terms.add(term.toLowerCase());
    if (terms.size >= MAX_QUERY_TERMS) break;
  }
  return [...terms].slice(0, MAX_QUERY_TERMS);
}

/**
 * An FTS5 expression that matches any of the terms. A term consists of letters, digits, `_` and `$`,
 * and is quoted, so nothing in it is read as syntax. A longer term also matches as a prefix; an exact
 * match then counts twice.
 */
export function toFtsExpression(terms: readonly string[]): string {
  return terms
    .map((term) => (term.length < MIN_PREFIX_LENGTH ? `"${term}"` : `"${term}" OR "${term}"*`))
    .join(" OR ");
}

/** The parts of a compound word; nothing for a simple one. */
function splitWord(word: string): string[] {
  const parts = word.match(WORD_PART) ?? [];
  return parts.length === 1 && parts[0] === word ? [] : parts;
}
