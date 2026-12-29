import { createMemo, For, Show, type ParentProps } from "solid-js";

import { keepFound, pickExamples } from "../lib/examples.ts";
import { load } from "../load.ts";
import { Request, Untrusted } from "./parts.tsx";

/** What the graph knows of the index. */
export interface IndexedFiles {
  /** Goes up with every reindex. */
  revision: number;
  paths: readonly string[];
}

export function isSameIndex(a: IndexedFiles | undefined, b: IndexedFiles | undefined): boolean {
  return a?.revision === b?.revision && a?.paths.join("\n") === b?.paths.join("\n");
}

/**
 * What a view shows before its first search: how to ask, and examples that have a result. They are looked for
 * when the view is shown for the first time, and again only after a reindex.
 */
export function Hint(
  props: ParentProps<{
    isShown: boolean;
    files: IndexedFiles | undefined;
    toQuery?: ((name: string) => string) | undefined;
    hasResult: (query: string, signal: AbortSignal) => Promise<boolean>;
    onChoose: (query: string) => void;
  }>,
) {
  // While the view is hidden, it keeps what it has.
  const wanted = createMemo((last?: IndexedFiles) => (props.isShown ? props.files : last), {
    equals: isSameIndex,
  });
  return (
    <div class="flex flex-col gap-3">
      <p class="max-w-prose text-muted">{props.children}</p>
      {/* A new one for each index: a view that is opened must not wait for the examples. */}
      <Show when={wanted()} keyed>
        {(files) => (
          <Request waiting="Looking for examples…">
            <Examples
              files={files}
              toQuery={props.toQuery}
              hasResult={props.hasResult}
              onChoose={props.onChoose}
            />
          </Request>
        )}
      </Show>
    </div>
  );
}

function Examples(props: {
  files: IndexedFiles;
  toQuery: ((name: string) => string) | undefined;
  hasResult: (query: string, signal: AbortSignal) => Promise<boolean>;
  onChoose: (query: string) => void;
}) {
  const examples = createMemo(() => {
    const { files, toQuery, hasResult } = props;
    const queries = pickExamples(files.paths, toQuery);
    return load(files.revision, (signal) =>
      keepFound(queries, (query) => hasResult(query, signal)),
    );
  });
  return (
    <Show when={examples().length > 0}>
      <div role="group" aria-label="Examples" class="flex flex-wrap items-center gap-2">
        <span class="text-muted">For example:</span>
        <For each={examples()}>
          {(query) => (
            <button
              type="button"
              class="button font-mono text-[13px]"
              onClick={() => props.onChoose(query)}
            >
              <Untrusted text={query} />
            </button>
          )}
        </For>
      </div>
    </Show>
  );
}
