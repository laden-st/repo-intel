import {
  IndexBusyError,
  InterruptedError,
  PathError,
  type ApiError,
  type PathErrorCode,
} from "@repo-intel/core";
import { logInternalError, type Log } from "@repo-intel/mcp";
import type { ErrorHandler } from "hono";
import type * as z from "zod";

type Status = 400 | 403 | 404 | 409 | 413 | 500 | 503;

/** An error whose message is meant for the client. */
export class HttpError extends Error {
  override readonly name = "HttpError";
  readonly status: Status;
  readonly code: ApiError["error"]["code"];

  constructor(status: Status, code: ApiError["error"]["code"], message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const PATH_STATUS: Record<PathErrorCode, Status> = {
  INVALID: 400,
  OUTSIDE_ROOT: 403,
  DENIED: 403,
  NOT_FOUND: 404,
  NOT_INDEXED: 404,
};

/** Checks input from a client. A `ZodError` from anywhere else is a mistake of ours, not of the client. */
export function parseInput<T>(schema: z.ZodType<T>, input: unknown): T {
  const { success, data, error } = schema.safeParse(input);
  if (success) return data;
  const issues = error.issues.map(({ path, message }) => [...path, message].join(": "));
  throw new HttpError(400, "BAD_REQUEST", issues.join("; "));
}

/** Turns every error into the same JSON. What went wrong inside goes to the log and not to the client. */
export function handleError(log: Log): ErrorHandler {
  return (error, c) => {
    const { status, code, message } = toHttpError(error, log);
    // A body that was refused may not have been read, and the connection is of no more use then.
    if (c.req.method !== "GET" && c.req.method !== "HEAD") c.header("Connection", "close");
    return c.json({ error: { code, message } } satisfies ApiError, status);
  };
}

function toHttpError(error: Error, log: Log): HttpError {
  if (error instanceof HttpError) return error;
  // Its message repeats the path as the client wrote it, never the resolved one.
  if (error instanceof PathError) {
    return new HttpError(PATH_STATUS[error.code], error.code, error.message);
  }

  // Core throws it for a limit or a depth that is out of range.
  if (error instanceof RangeError) return new HttpError(400, "BAD_REQUEST", error.message);
  if (error instanceof IndexBusyError) return new HttpError(409, "REINDEX_RUNNING", error.message);
  if (error instanceof InterruptedError) return new HttpError(503, "STOPPING", error.message);
  logInternalError(error, log);
  return new HttpError(500, "INTERNAL", "Internal error. The log of the server says more");
}
