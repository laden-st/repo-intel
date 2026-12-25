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

  function start(): ELK {
    const { promise, reject } = Promise.withResolvers<never>();
    // Without a graph in work, nobody waits for it.
    promise.catch(() => {});
    failed = promise;
    return new ElkApi({
      workerFactory: () => {
        const worker = new Worker(workerUrl);
        worker.addEventListener("error", ({ message }) => {
          stop();
          reject(new Error(`The layout worker failed: ${message}`));
        });
        return worker;
      },
    });
  }

  function stop(): void {
    elk?.terminateWorker();
    elk = undefined;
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
