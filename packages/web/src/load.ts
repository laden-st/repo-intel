import { onCleanup } from "solid-js";

/**
 * Starts a request in a memo. When the memo runs again or goes away, a request that is still on its way is
 * aborted. `revision` is only here to be read by the memo: a new one makes it ask again.
 */
export function load<T>(_revision: number, start: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  onCleanup(() => controller.abort());
  return start(controller.signal);
}
