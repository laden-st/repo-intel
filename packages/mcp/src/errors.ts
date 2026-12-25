import { escapeControls, PathError } from "@repo-intel/core";

export type Log = (message: string) => void;

/** The log of a server. Never stdout, which can belong to the protocol. */
export const logToStderr: Log = (message) => {
  process.stderr.write(`${escapeControls(message)}\n`);
};

/** An error whose message is meant for the client. */
export class PublicError extends Error {
  override readonly name = "PublicError";
}

/**
 * The message for a client. Core throws a `PathError` or a `RangeError` for input that it refuses. Any
 * other error can name files of this machine, so it goes to the log.
 */
export function toPublicMessage(error: unknown, log: Log): string {
  if (error instanceof PathError || error instanceof RangeError || error instanceof PublicError) {
    return error.message;
  }
  logInternalError(error, log);
  return "Internal error. The log of the server says more";
}

export function logInternalError(error: unknown, log: Log): void {
  log(`Internal error: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
}
