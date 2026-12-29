import type { CodeSymbol } from "@repo-intel/core/contracts";
import { createMemo, createSignal, For, isPending, Show } from "solid-js";

import { api } from "../api.ts";
import { toSymbolName } from "../lib/examples.ts";
import { load } from "../load.ts";
import { Hint, type IndexedFiles } from "./examples.tsx";
import { Badge, PathLink, Request, toLines, Untrusted } from "./parts.tsx";

const LIMITS = [50, 100, 250, 500];

const hasSymbol = async (query: string, signal: AbortSignal): Promise<boolean> =>
  (await api.symbols(query, 1, signal)).length > 0;

export function SymbolsView(props: {
  revision: number;
  isShown: boolean;
  files: IndexedFiles | undefined;
  onOpen: (path: string) => void;
}) {
  let input!: HTMLInputElement;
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
  const choose = (query: string): void => {
    input.value = query;
    input.form?.requestSubmit();
  };

  return (
    <div class="mx-auto max-w-5xl p-4">
      <form class="flex flex-wrap items-end gap-3" onSubmit={submit}>
        <label class="flex min-w-72 flex-1 flex-col gap-1">
          Name, or how it starts
          <input
            ref={(element) => (input = element)}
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
          <Show
            when={symbols()}
            fallback={
              <Hint
                isShown={props.isShown}
                files={props.files}
                toQuery={toSymbolName}
                hasResult={hasSymbol}
                onChoose={choose}
              >
                The name of one symbol, such as a function, a class or a type, or how it starts:
                getUser finds getUserName, but UserName does not. Upper and lower case are the same
                for the letters A to Z.
              </Hint>
            }
          >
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
