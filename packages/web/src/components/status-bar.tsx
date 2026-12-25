import type { IndexResult, IndexStatus } from "@repo-intel/core/contracts";
import { createMemo, createSignal, For, Show } from "solid-js";

import { api } from "../api.ts";
import { toErrorText } from "../lib/errors.ts";
import { load } from "../load.ts";
import { Request, Untrusted } from "./parts.tsx";

export function StatusBar(props: { revision: number; onReindexed: () => void }) {
  const status = createMemo(() => load(props.revision, api.status));
  return (
    <header class="flex flex-wrap items-start gap-x-6 gap-y-2 border-b border-line bg-surface px-4 py-2">
      <h1 class="flex min-h-8 items-center font-mono text-base font-semibold">repo-intel</h1>
      <div class="min-w-64 flex-1">
        <Request waiting="Reading the index…">
          <Facts status={status()} />
        </Request>
      </div>
      <Reindex onReindexed={props.onReindexed} />
    </header>
  );
}

const COUNTS = ["files", "symbols", "imports", "exports", "chunks"] as const;

function Facts(props: { status: IndexStatus }) {
  const problems = () => props.status.parseErrors.length + props.status.brokenConfigs.length;
  return (
    <div class="flex min-h-8 flex-wrap items-center gap-x-5 gap-y-1">
      <dl class="flex flex-wrap gap-x-5 gap-y-1">
        <For each={COUNTS}>
          {(name) => (
            <div class="flex items-baseline gap-1.5">
              <dt class="order-2 text-muted">{name}</dt>
              <dd class="font-mono">{props.status[name]}</dd>
            </div>
          )}
        </For>
        <Show when={props.status.pendingChunks > 0}>
          <div class="flex items-baseline gap-1.5">
            <dt class="order-2 text-muted">chunks not embedded</dt>
            <dd class="font-mono">{props.status.pendingChunks}</dd>
          </div>
        </Show>
      </dl>
      <p class="text-muted">
        <Untrusted text={describeVectors(props.status)} />
      </p>
      <Show
        when={problems() > 0}
        fallback={<p class="text-muted">Every file and configuration could be read</p>}
      >
        <details class="basis-full">
          <summary class="text-danger">
            {problems() === 1 ? "1 problem" : `${problems()} problems`} in the index
          </summary>
          <ul class="max-h-48 overflow-y-auto py-1 pl-4">
            <For each={props.status.parseErrors} keyed={false}>
              {(problem) => (
                <li>
                  <span class="font-mono text-[13px]">
                    <Untrusted text={problem().path} />
                  </span>{" "}
                  was not parsed: <Untrusted text={problem().message} />
                </li>
              )}
            </For>
            <For each={props.status.brokenConfigs}>
              {(path) => (
                <li>
                  <span class="font-mono text-[13px]">
                    <Untrusted text={path} />
                  </span>{" "}
                  could not be loaded, so its path aliases are not applied
                </li>
              )}
            </For>
          </ul>
        </details>
      </Show>
    </div>
  );
}

function describeVectors({ vectors, embeddingSpace }: IndexStatus): string {
  if (vectors.vectorMode === "unavailable") return `Search by words only: ${vectors.reason}`;
  if (!embeddingSpace) return "Search by words only: nothing has been embedded yet";
  return "Search by words and meaning";
}

type ReindexState =
  | { kind: "idle" }
  | { kind: "running" }
  | { kind: "done"; text: string }
  | { kind: "failed"; text: string };

function Reindex(props: { onReindexed: () => void }) {
  const [state, setState] = createSignal<ReindexState>({ kind: "idle" });
  const [noVectors, setNoVectors] = createSignal(false);
  const isRunning = () => state().kind === "running";
  const message = () => {
    const current = state();
    if (current.kind === "running") return "Reading the repository…";
    return current.kind === "idle" ? "" : current.text;
  };

  const reindex = async (): Promise<void> => {
    setState({ kind: "running" });
    try {
      const result = await api.reindex(noVectors());
      setState({ kind: "done", text: describeResult(result) });
      props.onReindexed();
    } catch (error) {
      setState({ kind: "failed", text: toErrorText(error) });
    }
  };

  return (
    <div class="flex w-96 max-w-full flex-wrap items-center justify-end gap-x-3 gap-y-1">
      <label class="flex min-h-8 items-center gap-1.5">
        <input
          type="checkbox"
          checked={noVectors()}
          onChange={(event) => setNoVectors(event.currentTarget.checked)}
        />
        Skip embeddings
      </label>
      <button type="button" class="button" disabled={isRunning()} onClick={() => void reindex()}>
        {isRunning() ? "Reindexing…" : "Reindex"}
      </button>
      <p
        role="status"
        class={["basis-full text-right", { "text-danger": state().kind === "failed" }]}
      >
        <Untrusted text={message()} />
      </p>
    </div>
  );
}

function describeResult({ scan, embed, embedError }: IndexResult): string {
  const isSame = scan.added + scan.changed + scan.removed === 0;
  const files = isSame
    ? "No file has changed"
    : `${scan.added} added, ${scan.changed} changed, ${scan.removed} removed`;
  if (embedError !== null) return `${files}. Not embedded: ${embedError}`;
  return embed?.embedded ? `${files}, ${embed.embedded} chunks embedded` : files;
}
