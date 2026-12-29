import { createSignal, For, onFlush } from "solid-js";

import { CitationView } from "./components/citation-view.tsx";
import { isSameIndex, type IndexedFiles } from "./components/examples.tsx";
import { GraphView } from "./components/graph-view.tsx";
import { SearchView } from "./components/search-view.tsx";
import { StatusBar } from "./components/status-bar.tsx";
import { SymbolsView } from "./components/symbols-view.tsx";

const VIEWS = [
  { id: "graph", name: "Graph" },
  { id: "search", name: "Search" },
  { id: "symbols", name: "Symbols" },
  { id: "citation", name: "Citation" },
] as const;

type View = (typeof VIEWS)[number]["id"];

export function App() {
  const [view, setView] = createSignal<View>("graph");
  /** Goes up after a reindex, which makes everything ask the API again. */
  const [revision, setRevision] = createSignal(0);
  const [selected, setSelected] = createSignal<string>();
  /** From the graph, so that the other views need not ask for it. */
  const [files, setFiles] = createSignal<IndexedFiles | undefined>(undefined, {
    equals: isSameIndex,
  });

  const showInGraph = (path: string): void => {
    // At once: together with the selection it would wait until the file has been looked up.
    onFlush(() => setView("graph"));
    setSelected(path);
  };
  // The views stay in place, so that their results are still there on the way back.
  const hiddenUnless = (wanted: View) => (view() === wanted ? undefined : "hidden");

  return (
    <div class="flex h-full flex-col">
      <StatusBar revision={revision()} onReindexed={() => setRevision((current) => current + 1)} />
      <nav aria-label="Views" class="flex gap-1 border-b border-line bg-surface px-3">
        <For each={VIEWS}>
          {({ id, name }) => (
            <button
              type="button"
              class={[
                "-mb-px min-h-9 border-b-2 px-3",
                view() === id
                  ? "border-accent font-semibold"
                  : "border-transparent text-muted hover:text-ink",
              ]}
              aria-current={view() === id ? "page" : undefined}
              onClick={() => setView(id)}
            >
              {name}
            </button>
          )}
        </For>
      </nav>
      <main class="min-h-0 flex-1 overflow-y-auto">
        <div class="h-full" hidden={hiddenUnless("graph")}>
          <GraphView
            revision={revision()}
            selected={selected()}
            onSelect={setSelected}
            onFiles={setFiles}
          />
        </div>
        <div hidden={hiddenUnless("search")}>
          <SearchView
            revision={revision()}
            isShown={view() === "search"}
            files={files()}
            onOpen={showInGraph}
          />
        </div>
        <div hidden={hiddenUnless("symbols")}>
          <SymbolsView
            revision={revision()}
            isShown={view() === "symbols"}
            files={files()}
            onOpen={showInGraph}
          />
        </div>
        <div hidden={hiddenUnless("citation")}>
          <CitationView revision={revision()} onOpen={showInGraph} />
        </div>
      </main>
    </div>
  );
}
