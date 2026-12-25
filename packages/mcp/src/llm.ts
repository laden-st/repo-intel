import * as z from "zod";

import { PublicError } from "./errors.ts";

const KEY = "REPO_INTEL_LLM_API_KEY";
const BASE_URL = "REPO_INTEL_LLM_BASE_URL";
const MODEL = "REPO_INTEL_LLM_MODEL";

const TIMEOUT_MS = 60_000;
const MAX_RESPONSE_BYTES = 256 * 1024;

export interface LlmConfig {
  apiKey: string;
  /** Without a slash at the end. */
  baseUrl: string;
  model: string;
}

/** The language model, or why there is none. */
export type LlmAccess = { config: LlmConfig } | { reason: string };

export interface ChatMessage {
  role: "system" | "user";
  content: string;
}

/**
 * Reads the settings of an OpenAI-compatible service. There is no default for the service or the model:
 * the code of the repository only goes where the user has said.
 */
export function readLlmAccess(env: Readonly<Record<string, string | undefined>>): LlmAccess {
  const [apiKey = "", baseUrl = "", model = ""] = [KEY, BASE_URL, MODEL].map((name) =>
    env[name]?.trim(),
  );
  if (apiKey === "") {
    return { reason: `LLM API key is not configured (set ${KEY}, ${BASE_URL} and ${MODEL})` };
  }
  if (baseUrl === "") return { reason: `LLM service is not configured (set ${BASE_URL})` };
  if (model === "") return { reason: `LLM model is not configured (set ${MODEL})` };
  const url = URL.parse(baseUrl);
  const isPlain = url && !(url.username || url.password || url.search || url.hash);
  if (!isPlain || !/^https?:$/.test(url.protocol)) {
    return { reason: `${BASE_URL} must be an http(s) URL without user, password or query` };
  }
  return { config: { apiKey, baseUrl: url.href.replace(/\/+$/, ""), model } };
}

const CompletionSchema = z.object({
  choices: z.array(z.object({ message: z.object({ content: z.string() }) })).min(1),
});

export interface CompletionOptions {
  fetch: typeof fetch;
  signal: AbortSignal;
  timeoutMs?: number;
}

/** Sends one chat request and returns the text of the answer. */
export async function completeChat(
  { apiKey, baseUrl, model }: LlmConfig,
  messages: readonly ChatMessage[],
  { fetch, signal, timeoutMs = TIMEOUT_MS }: CompletionOptions,
): Promise<string> {
  const timeout = AbortSignal.timeout(timeoutMs);
  let body: string;
  try {
    const response = await fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ model, messages, stream: false }),
      // A redirect would send the code to another place than the one that was configured.
      redirect: "error",
      signal: AbortSignal.any([signal, timeout]),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new PublicError(`The LLM service answered with HTTP ${response.status}`);
    }
    body = await readLimited(response);
  } catch (error) {
    if (error instanceof PublicError) throw error;
    if (signal.aborted) throw new PublicError("The request was cancelled");
    if (timeout.aborted) {
      throw new PublicError(`The LLM service did not answer within ${timeoutMs / 1000} s`);
    }
    // Not the message: that of a refused header has the API key in it.
    throw new PublicError(`The LLM service could not be reached (${codeOf(error)})`);
  }
  return parseCompletion(body);
}

function parseCompletion(body: string): string {
  try {
    const [choice] = CompletionSchema.parse(JSON.parse(body)).choices;
    if (choice) return choice.message.content;
  } catch {
    // Reported below, like an answer without a text.
  }
  throw new PublicError("The LLM service returned no valid chat completion");
}

async function readLimited(response: Response): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  // Leaving the loop early cancels the rest of the response.
  for await (const chunk of response.body ?? []) {
    size += chunk.length;
    if (size > MAX_RESPONSE_BYTES) {
      throw new PublicError(`The LLM service sent more than ${MAX_RESPONSE_BYTES} bytes`);
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function codeOf(error: unknown): string {
  const { name, cause } = error as Error & { cause?: { code?: unknown } };
  return typeof cause?.code === "string" ? cause.code : String(name);
}
