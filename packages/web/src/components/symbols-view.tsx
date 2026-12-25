import type { CodeSymbol } from "@repo-intel/core/contracts";
import { createMemo, createSignal, For, isPending, Show } from "solid-js";

import { api } from "../api.ts";
import { load } from "../load.ts";
import { Badge, PathLink, Request, toLines, Untrusted } from "./parts.tsx";

const LIMITS = [50, 100, 250, 500];

export function SymbolsView(props: { revision: number; onOpen: (path: string) => void }) {
  const [wanted, setWanted] = createSignal<{ query: string; limit: number }>();
  const symbols = createMemo(() => {
    const request = wanted();
    if (!request) return undefined;
    return load(props.revision, (signal) => api.symbols(request.query, request.limit, signal));
  });

  const submit = (event: SubmitEvent): void => {
    event.preventDefault();
    const form = new FormData(event.currentTarget as HTMLFormElement);
    const query = String(form.get("query") ?? "").trim();
    setWanted({ query, limit: Number(form.get("limit")) });
  };

  return (
    <div class="mx-auto max-w-5xl p-4">
      <form class="flex flex-wrap items-end gap-3" onSubmit={submit}>
        <label class="flex min-w-72 flex-1 flex-col gap-1">
          Name, or how it starts
          <input
            class="input font-mono"
            type="search"
            name="query"
            required
            pattern=".*\S.*"
            title="A name is needed"
            autocomplete="off"
          />
        </label>
        <label class="flex flex-col gap-1">
          At most
          <select class="input" name="limit">
            <For each={LIMITS}>{(limit) => <option value={limit}>{limit}</option>}</For>
          </select>
        </label>
        <button type="submit" class="button button-primary">
          Find symbols
        </button>
      </form>
      <Request waiting="Searching…">
        <div class={["mt-4", { "opacity-60": isPending(() => symbols()) }]}>
          <Show when={symbols()}>
            {(found) => (
              <>
                <p role="status" class="text-muted">
                  {found().length === 0
                    ? "No symbol has this name or starts with it."
                    : `${found().length} ${found().length === 1 ? "symbol" : "symbols"}`}
                </p>
                <ul class="mt-2 divide-y divide-line">
                  <For each={found()} keyed={false}>
                    {(symbol) => <SymbolRow symbol={symbol()} onOpen={props.onOpen} />}
                  </For>
                </ul>
              </>
            )}
          </Show>
        </div>
      </Request>
    </div>
  );
}

function SymbolRow(props: { symbol: CodeSymbol; onOpen: (path: string) => void }) {
  return (
    <li class="flex flex-col gap-1 py-3">
      <div class="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span class="font-mono font-semibold">
          <Show when={props.symbol.parentName}>
            {(parent) => (
              <span class="font-normal text-muted">
                <Untrusted text={parent()} />.
              </span>
            )}
          </Show>
          <Untrusted text={props.symbol.name} />
        </span>
        <Badge>{props.symbol.kind}</Badge>
        <Show when={props.symbol.exported}>
          <Badge title="The file exports it">exported</Badge>
        </Show>
        <PathLink
          path={props.symbol.path}
          lines={toLines(props.symbol.startLine, props.symbol.endLine)}
          onOpen={props.onOpen}
        />
      </div>
      <code class="font-mono text-[13px] break-words">
        <Untrusted text={props.symbol.signature} />
      </code>
      <Show when={props.symbol.doc}>
        {(doc) => (
          <p class="max-w-prose whitespace-pre-line text-muted">
            <Untrusted text={doc()} />
          </p>
        )}
      </Show>
    </li>
  );
}
