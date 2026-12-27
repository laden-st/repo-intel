import { escapeControls } from "@repo-intel/core";

/** What shells return for a program that Ctrl+C has ended. */
export const EXIT_INTERRUPTED = 130;

/** Schemas of `@repo-intel/core`. */
interface Schema<T> {
  parse(value: unknown): T;
}

/** A reader such as `head` may close the pipe early. That is not an error. */
export function endWithReader(): void {
  process.stdout.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code !== "EPIPE") throw error;
    process.exit();
  });
}

/**
 * Nobody has to read the log. A client may close it after the start, which must not end a server or an
 * update, so what is written from then on is lost.
 */
export function goOnWithoutLog(): void {
  process.stderr.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code !== "EPIPE") throw error;
  });
}

/** Writes the one JSON document of a command, after checking it against its contract. */
export function writeJson<T>(schema: Schema<T>, value: T): void {
  // Escaped like this, a character is the same for whoever parses the JSON.
  process.stdout.write(escapeControls(`${JSON.stringify(schema.parse(value), null, 2)}\n`));
}

/** The same on one line, for a command with several results. */
export function writeJsonLine<T>(schema: Schema<T>, value: T): void {
  process.stdout.write(escapeControls(`${JSON.stringify(schema.parse(value))}\n`));
}

/** Writes a result for people. */
export function writeText(text: string): void {
  process.stdout.write(escapeControls(text.endsWith("\n") ? text : `${text}\n`));
}

/** Progress and diagnostics go to stderr, so that stdout holds the result alone. */
export function log(message: string): void {
  process.stderr.write(`${escapeControls(message)}\n`);
}

export function logDownload(): void {
  log("Downloading the embedding model, about 23 MB, from huggingface.co");
}

export function logError(message: string): void {
  log(`error: ${message}`);
}
