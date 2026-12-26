import { ApiErrorSchema, type ApiError } from "@repo-intel/core/contracts";

export type RequestErrorCode =
  | ApiError["error"]["code"]
  /** There was no answer, or it did not come from the server. */
  | "UNREACHABLE"
  /** The answer does not match the contract: the page and the server are of different versions. */
  | "UNEXPECTED_ANSWER";

export class RequestError extends Error {
  override readonly name = "RequestError";
  readonly code: RequestErrorCode;

  constructor(code: RequestErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.code = code;
  }
}

/** Not only a lost connection: the proxy answers with an empty body if the server is not running. */
export function toUnreachable(cause: unknown): RequestError {
  const message =
    'The API does not answer. Is "repo-intel serve" still running? A page that comes from Vite looks for it on port 4783, unless VITE_API_TARGET names another address.';
  return new RequestError("UNREACHABLE", message, { cause });
}

/** Reads what the API says about a request that it refused. */
export function toRequestError(status: number, body: unknown): RequestError {
  const refused = ApiErrorSchema.safeParse(body);
  if (refused.success) return new RequestError(refused.data.error.code, refused.data.error.message);
  return new RequestError("UNEXPECTED_ANSWER", `The API answered with HTTP ${status}.`);
}

export function toContractError(cause: unknown): RequestError {
  const message =
    "The API answered in a form that this page does not know. Are both from the same version?";
  return new RequestError("UNEXPECTED_ANSWER", message, { cause });
}

export function toErrorText(error: unknown): string {
  if (error instanceof RequestError) return error.message;
  return `Something in this page failed: ${error instanceof Error ? error.message : String(error)}`;
}
