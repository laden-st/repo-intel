import type { DependencyGraph } from "@repo-intel/core/contracts";
import { createMemo, For, Show, type ParentProps } from "solid-js";

import { count, type LayoutPlan } from "../lib/layout.ts";
import { createStartScreen, listIndexed, type Ranking } from "../lib/start-screen.ts";
import { PathText, Untrusted } from "./parts.tsx";

/** Places to begin at in a large repository, before anything is arranged. */
export function StartView(props: {
  graph: DependencyGraph;
  includeTypeOnly: boolean;
  /** Indexed files without imports. */
  isolated: number;
  /** For the full graph. */
  plan: LayoutPlan;
  onOpenFile: (path: string) => void;
  onOpenFolder: (path: string) => void;
  onOpenAll: () => void;
}) {
  const start = createMemo(() => createStartScreen(props.graph));
  const isTooLarge = () => props.plan.kind === "none";
  return (
    <section aria-label="Start here" class="p-4">
      <div class="mx-auto flex max-w-6xl flex-col gap-5">
        <div class="flex flex-wrap items-center gap-x-4 gap-y-2">
          <h2 class="text-base font-semibold">Start here</h2>
          <p class="text-muted">
            {count(listIndexed(props.graph).length, "indexed file")},{" "}
            {count(props.graph.edges.length, "import")} between files,{" "}
            {describeIsolated(props.isolated, props.includeTypeOnly)}
          </p>
          <button
            type="button"
            class="button"
            disabled={isTooLarge()}
            aria-describedby={isTooLarge() ? "too-large" : undefined}
            onClick={() => props.onOpenAll()}
          >
            Show full graph
          </button>
        </div>
        <Show when={isTooLarge()}>
          <p id="too-large" class="max-w-prose">
            {props.plan.notice}
          </p>
        </Show>
        <div class="grid grid-cols-1 gap-x-8 gap-y-6 md:grid-cols-2 xl:grid-cols-3">
          <Block
            title="Files nothing imports (candidates)"
            ranking={start().unimported}
            unit="import"
            empty="Something imports every file."
            onOpen={props.onOpenFile}
          >
            Good places to start reading, but only a guess: scripts and configuration can be among
            them{props.includeTypeOnly ? "" : ", and files that are only imported as types"}.
          </Block>
          <Block
            title="Most used files"
            ranking={start().mostUsed}
            unit="importer"
            empty="No indexed file is imported."
            onOpen={props.onOpenFile}
          >
            Imported by the most other files.
          </Block>
          <Block
            title="Largest folders"
            ranking={start().folders}
            unit="file"
            empty="No file is in a folder."
            onOpen={props.onOpenFolder}
          >
            By the number of indexed files.
          </Block>
        </div>
      </div>
    </section>
  );
}

/** `ranking` has paths from the repository; the children explain them. */
function Block(
  props: ParentProps<{
    title: string;
    ranking: Ranking;
    /** What is counted, for one. */
    unit: string;
    empty: string;
    onOpen: (path: string) => void;
  }>,
) {
  const hidden = () => props.ranking.total - props.ranking.rows.length;
  return (
    <section class="min-w-0">
      <h3 class="heading">{props.title}</h3>
      <p class="text-muted">{props.children}</p>
      <Show when={props.ranking.total > 0} fallback={<p class="mt-2">{props.empty}</p>}>
        <ul class="mt-2 flex flex-col gap-1">
          <For each={props.ranking.rows} keyed={({ path }) => path}>
            {(row) => (
              <li class="flex items-baseline justify-between gap-3">
                <button
                  type="button"
                  class="path-link min-w-0"
                  onClick={() => props.onOpen(row().path)}
                >
                  <Show when={row().path.endsWith("/")} fallback={<PathText path={row().path} />}>
                    <Untrusted text={row().path} />
                  </Show>
                </button>
                <span class="shrink-0 text-xs text-muted">{count(row().count, props.unit)}</span>
              </li>
            )}
          </For>
        </ul>
      </Show>
      <Show when={hidden() > 0}>
        <p class="mt-1 text-muted">
          and {hidden()} more, {props.ranking.total} in all
        </p>
      </Show>
    </section>
  );
}

export function describeIsolated(files: number, includeTypeOnly: boolean): string {
  return `${files} without imports${includeTypeOnly ? "" : " (type-only ones not counted)"}`;
}
