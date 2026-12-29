import type { DependencyGraph, ImportCycle } from "@repo-intel/core/contracts";
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  isPending,
  latest,
  onSettled,
  Show,
} from "solid-js";

import { api } from "../api.ts";
import { toErrorText } from "../lib/errors.ts";
import {
  createDrawing,
  fitGraph,
  followFile,
  hasFile,
  indexCycles,
  listDirectories,
  partToShow,
  selectPart,
  shortenPaths,
  sizeOf,
  toImpactClasses,
  type Part,
} from "../lib/graph.ts";
import { count, DRAW_LIMIT, planLayout, type LayoutChoice } from "../lib/layout.ts";
import {
  findIsolated,
  FIRST_VIEW,
  listIndexed,
  START_LIMIT,
  startView,
  type ViewState,
} from "../lib/start-screen.ts";
import { load } from "../load.ts";
import type { IndexedFiles } from "./examples.tsx";
import { GraphCanvas, NO_MARKS, type Marks } from "./graph-canvas.tsx";
import { Inspector, type Impact } from "./inspector.tsx";
import { PathText, Request, Untrusted } from "./parts.tsx";
import { describeIsolated, StartView } from "./start-view.tsx";

const FILTER_DELAY_MS = 250;
/** Rows of the list, and suggestions for the filter. */
const MAX_ROWS = 300;

interface GraphData {
  graph: DependencyGraph;
  cycles: ImportCycle[];
}

export function GraphView(props: {
  revision: number;
  selected: string | undefined;
  onSelect: (path: string | undefined) => void;
  /** Says which files are indexed, whenever that has been read again. */
  onFiles: (files: IndexedFiles) => void;
}) {
  const [includeTypeOnly, setIncludeTypeOnly] = createSignal(false);
  const data = createMemo(
    (): Promise<GraphData> => {
      const typeOnly = includeTypeOnly();
      return load(props.revision, async (signal) => {
        const [graph, cycles] = await Promise.all([
          api.graph(typeOnly, signal),
          api.cycles(typeOnly, signal),
        ]);
        return { graph, cycles };
      });
      // A reindex that changes nothing here leaves the graph as it is, also where it was moved to.
    },
    { equals: isEqualJson },
  );
  return (
    <Request waiting="Reading the graph…">
      <Explorer
        data={data()}
        revision={props.revision}
        selected={props.selected}
        onSelect={props.onSelect}
        onFiles={props.onFiles}
        includeTypeOnly={includeTypeOnly()}
        onIncludeTypeOnly={setIncludeTypeOnly}
      />
    </Request>
  );
}

function isEqualJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function Explorer(props: {
  data: GraphData;
  revision: number;
  selected: string | undefined;
  onSelect: (path: string | undefined) => void;
  onFiles: (files: IndexedFiles) => void;
  includeTypeOnly: boolean;
  onIncludeTypeOnly: (value: boolean) => void;
}) {
  const [choice, setChoice] = createSignal<LayoutChoice>("layered");
  const [depth, setDepth] = createSignal<number>();
  const [focused, setFocused] = createSignal<ImportCycle>();
  // The selected file can come from another view, or be gone after a reindex.
  const node = createMemo(() =>
    props.data.graph.nodes.find((candidate) => candidate.path === props.selected),
  );
  // Follows the file that is opened, and can be changed: by typing a filter, and in the inspector.
  const [view, setView] = createSignal<ViewState>((last: ViewState = FIRST_VIEW) => {
    const { graph } = props.data;
    const path = node()?.path;
    const start = startView(graph, path, last);
    if (start) return start;
    const next = followFile(graph, path, last.path, last.part, DRAW_LIMIT);
    return { part: next, path, isOpen: true };
  });
  const part = createMemo(() => view().part);
  const indexed = createMemo(() => listIndexed(props.data.graph));
  const isLarge = () => indexed().length > START_LIMIT;
  createEffect(
    () => ({ revision: props.revision, paths: indexed() }),
    (files) => void props.onFiles(files),
  );

  const shown = createMemo(() => selectPart(props.data.graph, part()));
  const drawn = createMemo(() => fitGraph(shown(), DRAW_LIMIT, part().around?.path));
  const drawing = createMemo(() => createDrawing(drawn().graph, props.data.cycles));
  const plan = createMemo(() => planLayout(sizeOf(drawn().graph), drawn().leftOut, choice()));
  const cycles = createMemo(() => {
    const visible = new Set(shown().nodes.map(({ path }) => path));
    return props.data.cycles.filter(({ files }) => files.some((path) => visible.has(path)));
  });
  const isolated = createMemo(() => findIsolated(props.data.graph));
  const isolatedShown = () => shown().nodes.filter(({ path }) => isolated().has(path)).length;
  const cycleOf = createMemo(() => indexCycles(props.data.cycles));

  /** A failure belongs to the inspector. It must not take the graph away. */
  const impact = createMemo(async (): Promise<Impact> => {
    const { includeTypeOnly } = props;
    const path = node()?.path;
    const maxDepth = depth();
    if (path === undefined) return { files: [] };
    const answer = load(props.revision, (signal) =>
      api.impact(path, maxDepth, includeTypeOnly, signal),
    );
    try {
      return { files: await answer };
    } catch (error) {
      return { files: [], problem: toErrorText(error) };
    }
  });
  const marks = createMemo((): Marks => {
    const selected = node()?.path;
    const cycle = focused();
    // What is around a file was asked for, so all of it stays readable.
    const isRestFaded = part().around === undefined;
    if (selected !== undefined) {
      const classes = toImpactClasses(impact().files);
      return { selected, classes, isRestFaded, center: [selected] };
    }
    if (!cycle) return NO_MARKS;
    const classes = new Map(cycle.files.map((path) => [path, "focus"]));
    return { selected: undefined, classes, isRestFaded, center: cycle.files };
  });

  const select = (path: string | undefined): void => {
    setFocused(undefined);
    props.onSelect(path);
  };
  const focus = (cycle: ImportCycle): void => {
    setFocused(cycle);
    props.onSelect(undefined);
  };
  const show = (next: Part): void => {
    setView((current) => ({ ...current, part: next, isOpen: true }));
    // The inspector is about a file of the graph.
    const { selected } = props;
    if (selected === undefined) return;
    if (!hasFile(selectPart(props.data.graph, next), selected)) props.onSelect(undefined);
  };
  const goToStart = (): void => {
    setFocused(undefined);
    props.onSelect(undefined);
    setView(FIRST_VIEW);
  };
  /** The filter goes, since what is around a file is mostly in other directories. */
  const showAround = (path: string, hops: number | undefined): void =>
    show(
      hops === undefined
        ? partToShow(props.data.graph, path, { filter: "" }, DRAW_LIMIT)
        : { filter: "", around: { path, hops } },
    );
  const hopsAround = (path: string): number | undefined => {
    const { around } = part();
    return around?.path === path ? around.hops : undefined;
  };

  const cycleSize = (path: string): number =>
    props.data.cycles[cycleOf().get(path) ?? -1]?.files.length ?? 0;
  const missing = () => (node() ? undefined : props.selected);

  return (
    <div class="flex h-full min-h-0 flex-col">
      <div class="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-line bg-surface px-4 py-2">
        <Show when={isLarge() && view().isOpen}>
          <button type="button" class="button" onClick={goToStart}>
            Start here
          </button>
        </Show>
        <FilterInput
          value={part().filter}
          directories={listDirectories(props.data.graph).slice(0, MAX_ROWS)}
          onChange={(filter) => {
            // Spaces are no filter, and must not open all of a large graph.
            if (view().isOpen || filter.trim() !== "") show({ ...part(), filter });
          }}
        />
        <Show when={part().around}>
          {(around) => (
            <p class="flex flex-wrap items-center gap-2">
              <span>
                Within {count(around().hops, "import")} of{" "}
                <span class="font-mono text-[13px] break-all">
                  <PathText path={around().path} />
                </span>
              </span>
              <button
                type="button"
                class="button"
                onClick={() => showAround(node()?.path ?? around().path, undefined)}
              >
                Show all files
              </button>
            </p>
          )}
        </Show>
        <label class="flex items-center gap-1.5">
          <input
            type="checkbox"
            checked={props.includeTypeOnly}
            onChange={(event) => props.onIncludeTypeOnly(event.currentTarget.checked)}
          />
          Type-only imports
        </label>
        <Show when={view().isOpen}>
          <fieldset class="flex items-center gap-3">
            <legend class="sr-only">Layout</legend>
            <label class="flex items-center gap-1.5">
              <input
                type="radio"
                name="layout"
                checked={choice() === "layered"}
                onChange={() => setChoice("layered")}
              />
              Layers (ELK)
            </label>
            <label class="flex items-center gap-1.5">
              <input
                type="radio"
                name="layout"
                checked={choice() === "force"}
                onChange={() => setChoice("force")}
              />
              Force (cose)
            </label>
          </fieldset>
        </Show>
        <Show when={view().isOpen && plan().kind !== "none" && plan().notice}>
          {(notice) => <p class="max-w-prose text-muted">{notice()}</p>}
        </Show>
      </div>
      <div class="grid min-h-0 flex-1 grid-cols-1 grid-rows-[minmax(20rem,1fr)_auto] overflow-y-auto lg:grid-cols-[16rem_minmax(0,1fr)_auto] lg:grid-rows-1 lg:overflow-hidden">
        <Show
          when={view().isOpen}
          fallback={
            <div class="lg:col-span-2 lg:min-h-0 lg:overflow-y-auto">
              <StartView
                graph={props.data.graph}
                includeTypeOnly={props.includeTypeOnly}
                isolated={isolated().size}
                plan={plan()}
                onOpenFile={select}
                onOpenFolder={(folder) => show({ filter: folder })}
                onOpenAll={() => show({ filter: "" })}
              />
            </div>
          }
        >
          <nav
            aria-label="Files of the graph"
            class="order-2 flex flex-col gap-4 border-line p-3 lg:order-none lg:min-h-0 lg:overflow-y-auto lg:border-r"
          >
            <CycleList
              cycles={cycles()}
              includeTypeOnly={props.includeTypeOnly}
              focused={focused()}
              onFocus={focus}
            />
            <FileList
              graph={shown()}
              isNothingIndexed={indexed().length === 0}
              isolated={describeIsolated(isolatedShown(), props.includeTypeOnly)}
              selected={props.selected}
              onSelect={select}
            />
          </nav>
          <div class="relative min-h-0 bg-surface">
            <GraphCanvas drawing={drawing()} plan={plan()} marks={marks()} onSelect={select} />
            <Show
              when={plan().kind === "none"}
              fallback={<Legend isImpactShown={node() !== undefined} />}
            >
              <p class="absolute inset-0 m-auto h-fit max-w-md p-4 text-center">{plan().notice}</p>
            </Show>
          </div>
        </Show>
        <Show when={missing()}>
          {(path) => (
            <Missing
              path={path()}
              includeTypeOnly={props.includeTypeOnly}
              onIncludeTypeOnly={() => props.onIncludeTypeOnly(true)}
              onClose={() => select(undefined)}
            />
          )}
        </Show>
        <Show when={node()}>
          {(file) => (
            <aside
              aria-label="Selected file"
              class={[
                "order-1 border-line bg-surface lg:order-none lg:min-h-0 lg:w-96 lg:overflow-y-auto lg:border-l",
                { "opacity-60": isPending(() => impact()) },
              ]}
            >
              <Inspector
                path={file().path}
                isIndexed={file().language !== null}
                cycleSize={cycleSize(file().path)}
                includeTypeOnly={props.includeTypeOnly}
                revision={props.revision}
                impact={impact()}
                depth={depth()}
                onDepth={setDepth}
                hops={hopsAround(file().path)}
                isAroundOther={(part().around?.path ?? file().path) !== file().path}
                onHops={(hops) => showAround(file().path, hops)}
                onOpen={select}
                onClose={() => select(undefined)}
              />
            </aside>
          )}
        </Show>
      </div>
    </div>
  );
}

function Missing(props: {
  path: string;
  includeTypeOnly: boolean;
  onIncludeTypeOnly: () => void;
  onClose: () => void;
}) {
  return (
    <aside
      aria-label="Selected file"
      class="order-1 flex flex-col items-start gap-3 border-line bg-surface p-4 lg:order-none lg:w-96 lg:border-l"
    >
      <p role="status">
        <span class="font-mono text-[13px] break-all">
          <PathText path={props.path} />
        </span>{" "}
        <Show
          when={props.includeTypeOnly}
          fallback="is not in this graph. It may be hidden because “Type-only imports” is off: a file that is not indexed only appears with the imports that lead to it."
        >
          is not in this graph. Either it is gone, or the index has changed since the page read it.
          In that case, load the page again.
        </Show>
      </p>
      <Show when={!props.includeTypeOnly}>
        <button type="button" class="button" onClick={() => props.onIncludeTypeOnly()}>
          Show type-only imports
        </button>
      </Show>
      <button type="button" class="button" onClick={() => props.onClose()}>
        Close
      </button>
    </aside>
  );
}

/** Waits for a pause in typing: every change draws the graph again. */
function FilterInput(props: {
  value: string;
  directories: readonly string[];
  onChange: (value: string) => void;
}) {
  const [draft, setDraft] = createSignal(() => props.value);
  let timer: ReturnType<typeof setTimeout> | undefined;
  onSettled(() => () => clearTimeout(timer));
  const type = (text: string): void => {
    setDraft(text);
    clearTimeout(timer);
    timer = setTimeout(() => {
      // Meanwhile a file opened in another view may have brought its own filter, which replaced the text.
      if (latest(draft) === text) props.onChange(text);
    }, FILTER_DELAY_MS);
  };
  return (
    <label class="flex min-w-64 flex-1 items-center gap-2">
      Path contains
      <input
        class="input min-w-0 flex-1 font-mono"
        type="search"
        list="directories"
        placeholder="src/"
        autocomplete="off"
        value={draft()}
        onInput={(event) => type(event.currentTarget.value)}
      />
      <datalist id="directories">
        <For each={props.directories}>{(directory) => <option value={directory} />}</For>
      </datalist>
    </label>
  );
}

function CycleList(props: {
  cycles: readonly ImportCycle[];
  includeTypeOnly: boolean;
  focused: ImportCycle | undefined;
  onFocus: (cycle: ImportCycle) => void;
}) {
  return (
    <section>
      <h2 class="heading">
        {props.cycles.length === 0 ? "No import cycles" : `Import cycles (${props.cycles.length})`}
      </h2>
      <Show when={!props.includeTypeOnly}>
        <p class="text-muted">Type-only imports are not counted</p>
      </Show>
      <ul class="mt-1 flex flex-col gap-1">
        <For each={props.cycles.slice(0, MAX_ROWS)} keyed={({ files }) => files.join("\n")}>
          {(cycle) => (
            <li>
              <button
                type="button"
                class="w-full border-l-4 border-double border-cycle py-1 pl-2 text-left hover:bg-surface"
                aria-pressed={props.focused === cycle() ? "true" : "false"}
                onClick={() => props.onFocus(cycle())}
              >
                <span class="font-mono text-[13px] break-all">
                  <Untrusted text={describeCycle(cycle())} />
                </span>
              </button>
            </li>
          )}
        </For>
      </ul>
    </section>
  );
}

const MAX_NAMES = 4;

function describeCycle({ files }: ImportCycle): string {
  const names = [...shortenPaths(files).values()].slice(0, MAX_NAMES).join(", ");
  return files.length > MAX_NAMES ? `${names} and ${files.length - MAX_NAMES} more` : names;
}

/** The graph as text: for the keyboard, for screen readers and for a graph that is too large to draw. */
function FileList(props: {
  graph: DependencyGraph;
  /** In the whole repository. */
  isNothingIndexed: boolean;
  /** How many of the files have no imports. */
  isolated: string;
  selected: string | undefined;
  onSelect: (path: string) => void;
}) {
  const hidden = () => props.graph.nodes.length - MAX_ROWS;
  const others = () => props.graph.nodes.filter(({ language }) => language === null).length;
  // Before the answers about the file are here, so that a click is seen to have an effect.
  const isCurrent = (path: string): boolean => latest(() => props.selected) === path;
  return (
    <section>
      <h2 class="heading">Files ({props.graph.nodes.length})</h2>
      <Show when={props.graph.nodes.length === 0}>
        <p class="text-muted">
          {props.isNothingIndexed ? "No files are indexed yet." : "No path contains this text"}
        </p>
      </Show>
      <Show when={others() > 0}>
        <p class="text-muted">{others()} of them not indexed</p>
      </Show>
      <Show when={props.graph.nodes.length > 0}>
        <p class="text-muted">{props.isolated}</p>
      </Show>
      <ul class="mt-1 flex flex-col">
        <For each={props.graph.nodes.slice(0, MAX_ROWS)} keyed={({ path }) => path}>
          {(file) => (
            <li>
              <button
                type="button"
                class={[
                  "w-full rounded-sm px-1 py-0.5 text-left font-mono text-[13px] break-all hover:bg-surface",
                  {
                    "bg-surface font-semibold": isCurrent(file().path),
                    italic: file().language === null,
                  },
                ]}
                aria-current={isCurrent(file().path) ? "true" : undefined}
                title={file().language === null ? "Not indexed" : undefined}
                onClick={() => props.onSelect(file().path)}
              >
                <PathText path={file().path} />
              </button>
            </li>
          )}
        </For>
      </ul>
      <Show when={hidden() > 0}>
        <p class="mt-1 text-muted">and {hidden()} more. Filter to see them.</p>
      </Show>
    </section>
  );
}

const LEVELS = [
  { name: "1 import away", color: "bg-impact-1" },
  { name: "2", color: "bg-impact-2" },
  { name: "3", color: "bg-impact-3" },
  { name: "4 or more", color: "bg-impact-4" },
];

function Legend(props: { isImpactShown: boolean }) {
  return (
    <div class="pointer-events-none absolute bottom-3 left-3 rounded border border-line bg-surface px-3 py-2 text-xs">
      <ul class="flex flex-wrap items-center gap-x-4 gap-y-1">
        <li class="flex items-center gap-1.5">
          <span class="h-3 w-5 rounded-sm border-4 border-double border-cycle" />
          in a cycle
        </li>
        <li class="flex items-center gap-1.5">
          <span class="h-3 w-5 border border-dashed border-control" />
          not indexed
        </li>
        <li class="flex items-center gap-1.5">
          <span class="w-5 border-t border-dashed border-control" />
          type-only import
        </li>
      </ul>
      <Show when={props.isImpactShown}>
        <ul class="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1">
          <li>Affected by a change:</li>
          <For each={LEVELS}>
            {({ name, color }) => (
              <li class="flex items-center gap-1">
                <span class={["size-3 rounded-sm", color]} />
                {name}
              </li>
            )}
          </For>
        </ul>
      </Show>
    </div>
  );
}
