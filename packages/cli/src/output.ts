/** Schemas of `@repo-intel/core`. */
interface Schema<T> {
  parse(value: unknown): T;
}

/** Writes the one JSON document of a command, after checking it against its contract. */
export function writeJson<T>(schema: Schema<T>, value: T): void {
  // Escaped like this, a character is the same for whoever parses the JSON.
  process.stdout.write(withoutControls(`${JSON.stringify(schema.parse(value), null, 2)}\n`));
}

/** Writes a result for people. */
export function writeText(text: string): void {
  process.stdout.write(withoutControls(text.endsWith("\n") ? text : `${text}\n`));
}

/** Progress and diagnostics go to stderr, so that stdout holds the result alone. */
export function log(message: string): void {
  process.stderr.write(`${withoutControls(message)}\n`);
}

export function logError(message: string): void {
  log(`error: ${message}`);
}

/**
 * File names and code come from the repository. Escape sequences in them could rewrite the terminal,
 * and direction marks could make code look like something else.
 */
function withoutControls(text: string): string {
  return text.replaceAll(
    // oxlint-disable-next-line no-control-regex -- Control characters are what it looks for.
    /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/g,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}
