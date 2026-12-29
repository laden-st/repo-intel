import { LanguageSchema, type SearchResult } from "@repo-intel/core/contracts";
import { createMemo, createSignal, For, isPending, Show } from "solid-js";

import { api, type SearchRequest } from "../api.ts";
import { load } from "../load.ts";
import { Hint, type IndexedFiles } from "./examples.tsx";
import { Badge, Code, PathLink, Request, toLines, Untrusted } from "./parts.tsx";

const LIMITS = [10, 25, 50, 100];
const FOUND_BY = {
  fts: "Found by its words",
  vector: "Found by its meaning only, so it can be unrelated",
  both: "Found by its words and by its meaning",
};

/** An example is only looked for by its words, since anything else can load the language model. */
const hasHit = async (query: string, signal: AbortSignal): Promise<boolean> =>
  (await api.search({ query, ftsOnly: true, limit: 1 }, signal)).hits.length > 0;

export function SearchView(props: {
  revision: number;
  isShown: boolean;
  files: IndexedFiles | undefined;
  onOpen: (path: string) => void;
}) {
  let input!: HTMLInputElement;
  const [wanted, setWanted] = createSignal<SearchRequest>();
  const result = createMemo(() => {
    const request = wanted();
    return request && load(props.revision, (signal) => api.search(request, signal));
  });

  const submit = (event: SubmitEvent): void => {
    event.preventDefault();
    const form = new FormData(event.currentTarget as HTMLFormElement);
    const textOf = (name: string): string => String(form.get(name) ?? "").trim();
    setWanted({
      query: textOf("query"),
      pathPrefix: textOf("pathPrefix") || undefined,
      language: LanguageSchema.safeParse(textOf("language")).data,
      limit: Number(textOf("limit")),
      ftsOnly: form.has("ftsOnly"),
    });
  };
  const choose = (query: string): void => {
    input.value = query;
    input.form?.requestSubmit();
  };

  return (
    <div class="mx-auto max-w-5xl p-4">
      <form class="flex flex-wrap items-end gap-3" onSubmit={submit}>
        <label class="flex min-w-72 flex-1 flex-col gap-1">
          Words, identifiers or a question
          <input
            ref={(element) => (input = element)}
            class="input"
            type="search"
            name="query"
            required
            pattern=".*\S.*"
            title="Something to search for is needed"
            autocomplete="off"
          />
        </label>
        <label class="flex flex-col gap-1">
          Path starts with
          <input class="input font-mono" name="pathPrefix" placeholder="src/" autocomplete="off" />
        </label>
        <label class="flex flex-col gap-1">
          Language
          <select class="input" name="language">
            <option value="">Any</option>
            <For each={LanguageSchema.options}>
              {(language) => <option value={language}>{language}</option>}
            </For>
          </select>
        </label>
        <label class="flex flex-col gap-1">
          At most
          <select class="input" name="limit">
            <For each={LIMITS}>{(limit) => <option value={limit}>{limit}</option>}</For>
          </select>
        </label>
        <label class="flex min-h-8 items-center gap-1.5">
          <input type="checkbox" name="ftsOnly" />
          Words only
        </label>
        <button type="submit" class="button button-primary">
          Search
        </button>
      </form>
      <Request waiting="Searching…">
        <div class={["mt-4", { "opacity-60": isPending(() => result()) }]}>
          <Show
            when={result()}
            fallback={
              <Hint
                isShown={props.isShown}
                files={props.files}
                hasResult={hasHit}
                onChoose={choose}
              >
                Code is found by any of the words, in names, paths and text, and by its meaning if
                the index has embeddings. An identifier such as getUserName is also found by its
                parts, and from 3 letters on, the beginning of a word is enough. Upper and lower
                case are the same. Quotes and operators have no meaning.
              </Hint>
            }
          >
            {(found) => <Hits result={found()} onOpen={props.onOpen} />}
          </Show>
        </div>
      </Request>
    </div>
  );
}

function Hits(props: { result: SearchResult; onOpen: (path: string) => void }) {
  return (
    <>
      <p role="status" class="text-muted">
        {props.result.hits.length === 0
          ? "Nothing found. "
          : `${props.result.hits.length} ${props.result.hits.length === 1 ? "place" : "places"}. `}
        <Untrusted
          text={
            props.result.mode === "hybrid"
              ? "Searched by words and meaning (hybrid)."
              : `Searched by words only (fts-only): ${props.result.vectorReason}.`
          }
        />
      </p>
      <ol class="mt-3 flex flex-col gap-5">
        <For each={props.result.hits} keyed={false}>
          {(hit) => (
            <li class="flex flex-col gap-1.5">
              <div class="flex flex-wrap items-center gap-x-3 gap-y-1">
                <PathLink
                  path={hit().path}
                  lines={toLines(hit().startLine, hit().endLine)}
                  onOpen={props.onOpen}
                />
                <Show when={hit().symbolName}>
                  {(name) => (
                    <span class="font-mono text-[13px] font-semibold">
                      <Untrusted text={name()} />
                    </span>
                  )}
                </Show>
                <Badge title={FOUND_BY[hit().matchedBy]}>{hit().matchedBy}</Badge>
                <span
                  class="font-mono text-xs text-muted"
                  title="Score. Only comparable within one search"
                >
                  {hit().score.toFixed(4)}
                </span>
              </div>
              <Code text={hit().snippet} />
            </li>
          )}
        </For>
      </ol>
    </>
  );
}
