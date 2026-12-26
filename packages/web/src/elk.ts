import ElkApi, { type ELK, type ElkNode } from "elkjs/lib/elk-api.js";
// The worker stays a file of its own, exactly as it is published.
import workerUrl from "elkjs/lib/elk-worker.min.js?url";

export interface ElkWorker {
  /** Rejects with the reason of the signal when it aborts, and stops the work. */
  arrange(graph: ElkNode, signal: AbortSignal): Promise<ElkNode>;
  dispose(): void;
}

/**
 * Runs ELK outside of the page, which would stand still for a second with 300 files. The worker starts
 * with the first graph and is used again, unless it had to be stopped in the middle of its work.
 */
export function createElkWorker(): ElkWorker {
  let elk: ELK | undefined;
  /** Settles if the worker itself fails. ELK would wait for ever. */
  let failed: Promise<never> | undefined;
  /** Ends the worker of `elk`. */
  let terminate: (() => void) | undefined;

  function start(): ELK {
    const { promise, reject } = Promise.withResolvers<never>();
    // Without a graph in work, nobody waits for it.
    promise.catch(() => {});
    failed = promise;
    return new ElkApi({
      workerFactory: () => {
        const worker = new Worker(workerUrl);
        const started = Promise.withResolvers<void>();
        // ELK sends something at once, and the worker answers it.
        worker.addEventListener("message", () => started.resolve(), { once: true });
        // Firefox 155 loses the whole tab if a worker has to end while it still reads its script. That happens
        // when the filter is changed while the first graph is being arranged.
        const end = (): void => void started.promise.then(() => worker.terminate());
        terminate = end;
        worker.addEventListener("error", ({ message }) => {
          started.resolve();
          // Unless it was stopped already, and another one has taken its place.
          if (terminate === end) stop();
          reject(new Error(`The layout worker failed: ${message}`));
        });
        return worker;
      },
    });
  }

  function stop(): void {
    elk = undefined;
    terminate?.();
  }

  return {
    async arrange(graph, signal) {
      signal.throwIfAborted();
      elk ??= start();
      const aborted = Promise.withResolvers<never>();
      const onAbort = (): void => {
        stop();
        aborted.reject(signal.reason);
      };
      signal.addEventListener("abort", onAbort, { once: true });
      try {
        const work: Promise<never>[] = failed ? [aborted.promise, failed] : [aborted.promise];
        return await Promise.race([elk.layout(graph), ...work]);
      } finally {
        signal.removeEventListener("abort", onAbort);
      }
    },
    dispose: stop,
  };
}
