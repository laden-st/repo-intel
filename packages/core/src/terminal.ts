/**
 * Makes text safe to show, in a terminal or in a page. File names and code come from the repository:
 * escape sequences in them could rewrite the terminal, and direction marks could make code look like
 * something else. Line ends and tabs stay. In JSON, the escaped character is the same one.
 */
export function escapeControls(text: string): string {
  return text.replaceAll(
    // oxlint-disable-next-line no-control-regex -- Control characters are what it looks for.
    /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/g,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}
