export const INTERRUPTED_MESSAGE =
  "Interrupted. What was finished is kept; run the command again to go on";

const SIGNALS = ["SIGINT", "SIGTERM"] as const;

/**
 * Runs a task that can be stopped with Ctrl+C. The first signal aborts it in an orderly way; after
 * that the signals have their usual effect again, so a second one ends the process at once.
 */
export async function withInterrupt<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const release = (): void => {
    for (const name of SIGNALS) process.off(name, interrupt);
  };
  function interrupt(): void {
    release();
    controller.abort();
  }
  for (const name of SIGNALS) process.on(name, interrupt);
  try {
    return await task(controller.signal);
  } finally {
    release();
  }
}
