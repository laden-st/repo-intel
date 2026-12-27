import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

import type { EmbeddingSpace } from "../db/vector.ts";

/** Turns texts into vectors. Tests use a deterministic one that needs no model. */
export interface Embedder extends EmbeddingSpace {
  /** One vector of `dimensions` per text, in order. */
  embed(texts: readonly string[]): Promise<Float32Array[]>;
}

export interface TransformersEmbedder extends Embedder {
  /** Frees the memory of the model, after the texts that are being embedded. */
  dispose(): Promise<void>;
}

export interface TransformersEmbedderOptions {
  /** Where models are kept. Default: `~/.cache/repo-intel/models`. */
  cacheDir?: string | undefined;
  /** Never use the network; fails if the model is not in `cacheDir`. */
  offline?: boolean;
  /** Called before the model is downloaded. */
  onDownload?: () => void;
}

export interface LazyEmbedder extends TransformersEmbedder {
  /** Loads the model now, which tells whether it can be had. */
  load(): Promise<Embedder>;
}

/**
 * The export by `onnx-community` has no `q8` file. The revision is pinned, because vectors of two
 * versions of a model must not be mixed.
 */
const MODEL = "Xenova/all-MiniLM-L6-v2";
const REVISION = "751bff37182d3f1213fa05d7196b954e230abad9";
const DIMENSIONS = 384;
const DTYPE = "q8";
/** What `createTransformersEmbedder()` produces, known without loading the model. */
export const TRANSFORMERS_SPACE = {
  model: `${MODEL}@${REVISION}`,
  dimensions: DIMENSIONS,
  dtype: DTYPE,
} as const satisfies EmbeddingSpace;

const TASK = "feature-extraction";
const MODEL_FILES = [
  "config.json",
  "tokenizer.json",
  "tokenizer_config.json",
  "onnx/model_quantized.onnx",
];

/**
 * Like `createTransformersEmbedder()`, but loads the model when it is used first. If that fails, the next
 * use tries again.
 */
export function createLazyEmbedder(options: TransformersEmbedderOptions = {}): LazyEmbedder {
  let loading: Promise<TransformersEmbedder> | undefined;
  function load(): Promise<TransformersEmbedder> {
    loading ??= createTransformersEmbedder(options).catch((error: unknown) => {
      loading = undefined;
      throw error;
    });
    return loading;
  }
  return {
    ...TRANSFORMERS_SPACE,
    load,
    embed: async (texts) => (await load()).embed(texts),
    async dispose() {
      const loaded = await loading?.catch(() => undefined);
      loading = undefined;
      await loaded?.dispose();
    },
  };
}

/**
 * Loads `all-MiniLM-L6-v2` for the CPU, downloading about 23 MB on first use. The library and its ONNX
 * runtime are imported here and nowhere else, so that nothing pays for them without vectors.
 */
export async function createTransformersEmbedder({
  cacheDir = join(homedir(), ".cache", "repo-intel", "models"),
  offline = false,
  onDownload,
}: TransformersEmbedderOptions = {}): Promise<TransformersEmbedder> {
  // Where the library puts this revision.
  const directory = resolve(cacheDir, MODEL, REVISION);
  const isCached = MODEL_FILES.every((file) => existsSync(join(directory, file)));
  if (offline && !isCached) {
    throw new Error(
      `${MODEL} is not in ${cacheDir}. Run "repo-intel index" once without --offline to download it.`,
    );
  }

  if (!isCached) onDownload?.();
  const { env, pipeline } = await import("@huggingface/transformers");
  // Whatever `cache_dir` says, a download also leaves a copy of config.json here. The default is a
  // directory inside node_modules.
  env.cacheDir = resolve(cacheDir);
  // A model in the cache is opened by its directory. By its name, the library (4.3.2) looks for the
  // tokenizer without regard to `cache_dir`, `revision` and `local_files_only`: it asks the network
  // on every start, or goes on without a tokenizer.
  const extract = isCached
    ? await pipeline(TASK, directory, { dtype: DTYPE, device: "cpu", local_files_only: true })
    : await pipeline(TASK, MODEL, {
        dtype: DTYPE,
        device: "cpu",
        cache_dir: cacheDir,
        revision: REVISION,
      });
  let running: Promise<unknown> = Promise.resolve();
  return {
    ...TRANSFORMERS_SPACE,
    async embed(texts) {
      if (texts.length === 0) return [];
      // By default the pipeline returns one vector per token, not normalized.
      const extraction = extract([...texts], { pooling: "mean", normalize: true });
      running = extraction.catch(() => {});
      const { data } = await extraction;
      if (!(data instanceof Float32Array) || data.length !== texts.length * DIMENSIONS) {
        throw new Error(`${MODEL} returned ${data.length} values for ${texts.length} texts`);
      }
      return texts.map((_, i) => data.slice(i * DIMENSIONS, (i + 1) * DIMENSIONS));
    },
    async dispose() {
      // An aborted caller does not wait for its last batch, but the model must not go away under it.
      await running;
      await extract.dispose();
    },
  };
}
