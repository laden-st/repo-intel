import { escapeControls } from "@repo-intel/core/terminal";
import { Errored, Loading, type ParentProps } from "solid-js";

import { toErrorText } from "../lib/errors.ts";
import { splitPath } from "../lib/graph.ts";

/**
 * Text from the repository. It is always a text node, never HTML. Direction marks are made visible, as they
 * could make code look like something else.
 */
export function Untrusted(props: { text: string }) {
  return <>{escapeControls(props.text)}</>;
}

/** A path with the name of the file standing out. */
export function PathText(props: { path: string; lines?: string | undefined }) {
  return (
    <>
      <span class="text-muted">
        <Untrusted text={splitPath(props.path).directory} />
      </span>
      <Untrusted text={splitPath(props.path).name} />
      <span class="text-muted">{props.lines ? `:${props.lines}` : ""}</span>
    </>
  );
}

/** A path that shows its file in the graph. */
export function PathLink(props: {
  path: string;
  lines?: string | undefined;
  onOpen: (path: string) => void;
}) {
  return (
    <button
      type="button"
      class="path-link"
      title="Show in the graph"
      onClick={() => props.onOpen(props.path)}
    >
      <PathText path={props.path} lines={props.lines} />
    </button>
  );
}

export function Badge(props: ParentProps<{ title?: string }>) {
  return (
    <span
      class="rounded border border-line px-1.5 font-mono text-xs whitespace-nowrap text-muted"
      title={props.title}
    >
      {props.children}
    </span>
  );
}

export function Code(props: { text: string }) {
  return (
    <pre class="overflow-x-auto rounded border border-line bg-plane px-3 py-2 font-mono text-[13px] leading-5">
      <Untrusted text={props.text} />
    </pre>
  );
}

function Failure(props: { error: unknown; onRetry: () => void }) {
  return (
    <div role="alert" class="flex flex-wrap items-center gap-3 p-3 text-danger">
      <p class="max-w-prose">
        <Untrusted text={toErrorText(props.error)} />
      </p>
      <button type="button" class="button" onClick={() => props.onRetry()}>
        Try again
      </button>
    </div>
  );
}

/** What waits for a request: says so the first time, and what went wrong if it fails. */
export function Request(props: ParentProps<{ waiting: string }>) {
  return (
    <Errored fallback={(error, reset) => <Failure error={error()} onRetry={reset} />}>
      <Loading fallback={<p class="p-3 text-muted">{props.waiting}</p>}>{props.children}</Loading>
    </Errored>
  );
}

export function toLines(start: number, end: number): string {
  return start === end ? String(start) : `${start}-${end}`;
}
