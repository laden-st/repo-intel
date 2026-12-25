import { createMemo, createSignal, Show } from "solid-js";

import { api } from "../api.ts";
import { load } from "../load.ts";
import { PathLink, Request, toLines, Untrusted } from "./parts.tsx";

export function CitationView(props: { revision: number; onOpen: (path: string) => void }) {
  const [citation, setCitation] = createSignal<string>();
  const checked = createMemo(async () => {
    const value = citation();
    if (value === undefined) return undefined;
    const result = await load(props.revision, (signal) => api.cite(value, signal));
    return { value, result };
  });

  const submit = (event: SubmitEvent): void => {
    event.preventDefault();
    const form = new FormData(event.currentTarget as HTMLFormElement);
    setCitation(String(form.get("citation") ?? "").trim());
  };

  return (
    <div class="mx-auto max-w-5xl p-4">
      <form class="flex flex-wrap items-end gap-3" onSubmit={submit}>
        <label class="flex min-w-72 flex-1 flex-col gap-1">
          A citation from a review or a language model
          <input
            class="input font-mono"
            name="citation"
            required
            placeholder="src/a.ts:10-20"
            autocomplete="off"
          />
        </label>
        <button type="submit" class="button button-primary">
          Check
        </button>
      </form>
      <Request waiting="Checking…">
        <div role="status" class="mt-4">
          <Show when={checked()}>
            {(answer) => {
              const valid = () => {
                const { result } = answer();
                return result.valid ? result : undefined;
              };
              const invalid = () => {
                const { result } = answer();
                return result.valid ? undefined : result;
              };
              return (
                <>
                  <Show when={valid()}>
                    {(place) => (
                      <p>
                        <strong>Valid.</strong> These lines are in the index:{" "}
                        <PathLink
                          path={place().path}
                          lines={toLines(place().startLine, place().endLine)}
                          onOpen={props.onOpen}
                        />
                        . Whether they say what is claimed is for you to check.
                      </p>
                    )}
                  </Show>
                  <Show when={invalid()}>
                    {(refused) => (
                      <p>
                        <strong class="text-danger">Not valid:</strong>{" "}
                        <Untrusted text={refused().reason} />{" "}
                        <span class="font-mono text-[13px] text-muted">
                          (<Untrusted text={`${refused().code}: ${answer().value}`} />)
                        </span>
                      </p>
                    )}
                  </Show>
                </>
              );
            }}
          </Show>
        </div>
      </Request>
    </div>
  );
}
