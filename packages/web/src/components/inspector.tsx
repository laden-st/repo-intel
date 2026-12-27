import type {
  ExportResolution,
  FileDependency,
  FileDependent,
  ImpactedFile,
} from "@repo-intel/core/contracts";
import {
  createMemo,
  createSignal,
  For,
  isPending,
  Show,
  type Accessor,
  type ParentProps,
} from "solid-js";

import { api } from "../api.ts";
import { count } from "../lib/layout.ts";
import { load } from "../load.ts";
import { Badge, PathLink, PathText, Request, toLines, Untrusted } from "./parts.tsx";

/** Longer lists are cut: the page would get slow, and nobody reads them. */
const MAX_ROWS = 300;

export interface Impact {
  files: readonly ImpactedFile[];
  /** Why there is no answer. */
  problem?: string;
}

/** What a file has to do with the others. */
export function Inspector(props: {
  path: string;
  isIndexed: boolean;
  /** Files of the same cycle, this one included; none if it is in no cycle. */
  cycleSize: number;
  includeTypeOnly: boolean;
  revision: number;
  impact: Impact;
  depth: number | undefined;
  onDepth: (depth: number | undefined) => void;
  /** How many imports around this file the graph shows, if it shows no more than that. */
  hops: number | undefined;
  /** The graph shows what is around another file. */
  isAroundOther: boolean;
  onHops: (hops: number | undefined) => void;
  onOpen: (path: string) => void;
  onClose: () => void;
}) {
  return (
    <div class="flex flex-col gap-5 p-4">
      <div class="flex items-start justify-between gap-3">
        <h2 class="font-mono text-[15px] font-semibold break-all">
          <PathText path={props.path} />
        </h2>
        <button type="button" class="button" onClick={() => props.onClose()}>
          Close
        </button>
      </div>
      <DistanceSelect
        label="The graph shows"
        all="all files"
        describe={(hops) => `within ${count(hops, "import")} of it`}
        value={props.hops}
        other={props.isAroundOther ? "what is around another file" : undefined}
        onChange={props.onHops}
      />
      <Show when={props.cycleSize > 0}>
        <p class="border-l-4 border-double border-cycle pl-2">
          In an import cycle of {props.cycleSize} {props.cycleSize === 1 ? "file" : "files"}
        </p>
      </Show>
      <ImpactSection
        impact={props.impact}
        depth={props.depth}
        onDepth={props.onDepth}
        onOpen={props.onOpen}
      />
      <Section title="Imported by">
        <Dependents
          path={props.path}
          includeTypeOnly={props.includeTypeOnly}
          revision={props.revision}
          onOpen={props.onOpen}
        />
      </Section>
      <Show
        when={props.isIndexed}
        fallback={
          <p class="text-muted">
            This file is not indexed, for example because it is JSON or a declaration file. What it
            imports and exports is not known.
          </p>
        }
      >
        <Section title="Imports">
          <Dependencies
            path={props.path}
            includeTypeOnly={props.includeTypeOnly}
            revision={props.revision}
            onOpen={props.onOpen}
          />
        </Section>
        <Section title="Trace an export">
          {/* A new one for each file: the name that was typed belongs to the last file. */}
          <Show when={props.path} keyed>
            <ExportTracer path={props.path} revision={props.revision} onOpen={props.onOpen} />
          </Show>
        </Section>
      </Show>
    </div>
  );
}

function Section(props: ParentProps<{ title: string }>) {
  return (
    <section>
      <h3 class="heading">{props.title}</h3>
      {props.children}
    </section>
  );
}

const DISTANCES = [1, 2, 3, 4];

function DistanceSelect(props: {
  label: string;
  /** For no limit. */
  all: string;
  describe: (distance: number) => string;
  value: number | undefined;
  /** What is chosen, if it is none of the others. */
  other?: string | undefined;
  onChange: (distance: number | undefined) => void;
}) {
  return (
    <label class="flex items-center gap-1.5">
      {props.label}
      <select
        class="input"
        onChange={(event) => props.onChange(Number(event.currentTarget.value) || undefined)}
      >
        <Show when={props.other}>
          {(other) => (
            <option value="other" selected>
              {other()}
            </option>
          )}
        </Show>
        <option value="" selected={props.value === undefined && props.other === undefined}>
          {props.all}
        </option>
        <For each={DISTANCES}>
          {(distance) => (
            <option value={distance} selected={props.value === distance}>
              {props.describe(distance)}
            </option>
          )}
        </For>
      </select>
    </label>
  );
}

function ImpactSection(props: {
  impact: Impact;
  depth: number | undefined;
  onDepth: (depth: number | undefined) => void;
  onOpen: (path: string) => void;
}) {
  return (
    <section>
      <div class="flex flex-wrap items-center justify-between gap-2">
        <h3 class="heading">
          {props.impact.problem === undefined
            ? describeImpact(props.impact.files.length)
            : "What a change affects is not known"}
        </h3>
        <DistanceSelect
          label="Follow"
          all="all imports"
          describe={(depth) => count(depth, "import")}
          value={props.depth}
          onChange={props.onDepth}
        />
      </div>
      <Show when={props.impact.problem}>
        {(problem) => (
          <p role="alert" class="text-danger">
            <Untrusted text={problem()} />
          </p>
        )}
      </Show>
      <Rows items={props.impact.files}>
        {(file) => (
          <>
            <Distance depth={file().depth} />
            <PathLink path={file().path} onOpen={props.onOpen} />
          </>
        )}
      </Rows>
    </section>
  );
}

function describeImpact(files: number): string {
  if (files === 0) return "A change affects no other file";
  return files === 1 ? "A change can affect 1 file" : `A change can affect ${files} files`;
}

/** The same colors as in the graph, with the number, so that nobody has to tell the colors apart. */
export function Distance(props: { depth: number }) {
  return (
    <span
      class="flex shrink-0 items-center gap-1 font-mono text-xs"
      title={`${props.depth} ${props.depth === 1 ? "import" : "imports"} away`}
    >
      <span
        class={[
          "size-3 rounded-sm",
          {
            "bg-impact-1": props.depth === 1,
            "bg-impact-2": props.depth === 2,
            "bg-impact-3": props.depth === 3,
            "bg-impact-4": props.depth >= 4,
          },
        ]}
      />
      {props.depth}
    </span>
  );
}

function Rows<T>(props: {
  items: readonly T[];
  children: (item: Accessor<T>) => ReturnType<typeof PathLink>;
}) {
  return (
    <>
      <ul class="mt-1.5 flex flex-col gap-1">
        <For each={props.items.slice(0, MAX_ROWS)} keyed={false}>
          {(item) => <li class="flex flex-wrap items-center gap-x-2">{props.children(item)}</li>}
        </For>
      </ul>
      <Show when={props.items.length > MAX_ROWS}>
        <p class="mt-1 text-muted">and {props.items.length - MAX_ROWS} more</p>
      </Show>
    </>
  );
}

interface FileProps {
  path: string;
  includeTypeOnly: boolean;
  revision: number;
  onOpen: (path: string) => void;
}

function Dependents(props: FileProps) {
  const dependents = createMemo(() => {
    const { path, includeTypeOnly } = props;
    return load(props.revision, (signal) => api.dependents(path, includeTypeOnly, signal));
  });
  return (
    <Request waiting="Looking for imports…">
      <Show when={dependents().length > 0} fallback={<p class="text-muted">No file imports it</p>}>
        <Rows items={dependents()}>
          {(entry: Accessor<FileDependent>) => (
            <>
              <PathLink
                path={entry().path}
                lines={toLines(entry().line, entry().endLine)}
                onOpen={props.onOpen}
              />
              <TypeOnly entry={entry()} />
            </>
          )}
        </Rows>
      </Show>
    </Request>
  );
}

function Dependencies(props: FileProps) {
  const dependencies = createMemo(() => {
    const { path, includeTypeOnly } = props;
    return load(props.revision, (signal) => api.dependencies(path, includeTypeOnly, signal));
  });
  return (
    <Request waiting="Looking for imports…">
      <Show
        when={dependencies().length > 0}
        fallback={<p class="text-muted">It imports nothing</p>}
      >
        <Rows items={dependencies()}>
          {(entry: Accessor<FileDependency>) => (
            <>
              <Show
                when={entry().path}
                fallback={
                  <span class="font-mono text-[13px] break-all">
                    <Untrusted text={entry().specifier} />
                  </span>
                }
              >
                {(path) => <PathLink path={path()} onOpen={props.onOpen} />}
              </Show>
              <Show when={entry().resolution !== "resolved"}>
                <Badge>{entry().resolution}</Badge>
              </Show>
              <TypeOnly entry={entry()} />
            </>
          )}
        </Rows>
      </Show>
    </Request>
  );
}

function TypeOnly(props: { entry: { isTypeOnly: boolean } }) {
  return (
    <Show when={props.entry.isTypeOnly}>
      <Badge title="Erased at compile time">type only</Badge>
    </Show>
  );
}

function ExportTracer(props: { path: string; revision: number; onOpen: (path: string) => void }) {
  const [name, setName] = createSignal<string>();
  const traced = createMemo(() => {
    const exportName = name();
    const { path } = props;
    if (exportName === undefined) return undefined;
    return load(props.revision, (signal) => api.resolveExport(path, exportName, signal));
  });
  const submit = (event: SubmitEvent): void => {
    event.preventDefault();
    const form = new FormData(event.currentTarget as HTMLFormElement);
    setName(String(form.get("name") ?? "").trim() || undefined);
  };
  return (
    <>
      <form class="mt-1.5 flex gap-2" onSubmit={submit}>
        <input
          class="input min-w-0 flex-1 font-mono"
          name="name"
          aria-label="Name of the export"
          placeholder="default"
          required
          autocomplete="off"
        />
        <button type="submit" class="button">
          Trace
        </button>
      </form>
      <Request waiting="Following re-exports…">
        <div role="status" class={["mt-2", { "opacity-60": isPending(() => traced()) }]}>
          <Show when={traced()}>
            {(resolution) => <Trace resolution={resolution()} onOpen={props.onOpen} />}
          </Show>
        </div>
      </Request>
    </>
  );
}

function Trace(props: { resolution: ExportResolution; onOpen: (path: string) => void }) {
  const candidates = () =>
    props.resolution.status === "ambiguous" ? props.resolution.candidates : undefined;
  const steps = () => ("steps" in props.resolution ? props.resolution.steps : []);
  const outcome = (): string => {
    const { resolution } = props;
    if (resolution.status === "not-found") return "The file has no export of this name.";
    if (resolution.status === "ambiguous") {
      return "Ambiguous: several “export *” provide this name, so the file exports none of them.";
    }
    if (resolution.status === "external") return `Comes from the package ${resolution.specifier}.`;
    return resolution.isTypeOnly ? "Declared here, as a type:" : "Declared here:";
  };
  const declaration = () => {
    if (props.resolution.status !== "resolved") return undefined;
    const { target, symbol } = props.resolution;
    // There is no symbol for a namespace or a value without a name.
    if (!symbol) return { path: target.path, lines: undefined, text: target.exportName };
    const lines = toLines(symbol.startLine, symbol.endLine);
    return { path: symbol.path, lines, text: symbol.signature };
  };
  return (
    <>
      <ol class="flex flex-col gap-1">
        <For each={steps()} keyed={false}>
          {(step) => (
            <li class="flex flex-wrap items-center gap-x-2">
              <PathLink
                path={step().path}
                lines={toLines(step().line, step().endLine)}
                onOpen={props.onOpen}
              />
              <span class="font-mono text-[13px]">
                <Untrusted text={step().exportName} />
              </span>
            </li>
          )}
        </For>
      </ol>
      <p class="mt-1.5">
        <Untrusted text={outcome()} />
      </p>
      <Show when={candidates()}>
        {(found) => (
          <Rows items={found()}>
            {(candidate) => <PathLink path={candidate().path} onOpen={props.onOpen} />}
          </Rows>
        )}
      </Show>
      <Show when={declaration()}>
        {(found) => (
          <>
            <PathLink path={found().path} lines={found().lines} onOpen={props.onOpen} />
            <code class="block font-mono text-[13px] break-words">
              <Untrusted text={found().text} />
            </code>
          </>
        )}
      </Show>
    </>
  );
}
