import cytoscape, { type Core, type StylesheetJson } from "cytoscape";
import { createEffect, createSignal, onSettled, Show } from "solid-js";

import { createElkWorker } from "../elk.ts";
import { toErrorText } from "../lib/errors.ts";
import { BOX_HEIGHT, toElements, toNodeId, type Drawing } from "../lib/graph.ts";
import {
  countForceSteps,
  FORCE_BUDGET_MS,
  toElkGraph,
  toPositions,
  type LayoutPlan,
} from "../lib/layout.ts";
import { Untrusted } from "./parts.tsx";

/** What stands out in the graph. */
export interface Marks {
  selected: string | undefined;
  /** The class of each file that stands out, by path. */
  classes: ReadonlyMap<string, string>;
  /** Whether everything else steps back, unless nothing stands out. */
  isRestFaded: boolean;
  /** Files to move into view. */
  center: readonly string[];
}

export const NO_MARKS: Marks = {
  selected: undefined,
  classes: new Map(),
  isRestFaded: false,
  center: [],
};

const PADDING = 32;
const MAX_FIT_ZOOM = 1.25;
const ZOOM_STEP = 1.4;
const MOVE_MS = 200;
const IMPACT_LEVELS = [1, 2, 3, 4] as const;
const MARK_CLASSES = ["selected", "faded", "focus", ...IMPACT_LEVELS.map((n) => `impact-${n}`)];

type Work = { kind: "idle" } | { kind: "arranging" } | { kind: "failed"; text: string };

export function GraphCanvas(props: {
  drawing: Drawing;
  plan: LayoutPlan;
  marks: Marks;
  /** Without a path, nothing is selected any more. */
  onSelect: (path: string | undefined) => void;
}) {
  let container!: HTMLDivElement;
  const [graph, setGraph] = createSignal<Core>();
  const [work, setWork] = createSignal<Work>({ kind: "idle" });
  const elk = createElkWorker();
  /** The marks to put on the next drawing. */
  let marks = NO_MARKS;

  onSettled(() => {
    const cy = cytoscape({
      container,
      style: createStyle(getComputedStyle(container)),
      // 2000 files have to fit.
      minZoom: 0.01,
      maxZoom: 3,
      boxSelectionEnabled: false,
      autounselectify: true,
      // Keeps moving a large graph smooth.
      hideEdgesOnViewport: true,
      textureOnViewport: true,
    });
    cy.on("tap", "node", ({ target }) => props.onSelect(String(target.data("path"))));
    cy.on("tap", ({ target }) => {
      if (target === cy) props.onSelect(undefined);
    });
    const colorScheme = matchMedia("(prefers-color-scheme: dark)");
    const recolor = (): void => void cy.style(createStyle(getComputedStyle(container)));
    colorScheme.addEventListener("change", recolor);
    // Also when the view is shown again after another one. The inspector takes space from the graph, and the
    // file it is about must not end up behind it.
    const observer = new ResizeObserver(() => {
      cy.resize();
      show(cy, marks.center);
    });
    observer.observe(container);
    setGraph(cy);
    return () => {
      observer.disconnect();
      colorScheme.removeEventListener("change", recolor);
      elk.dispose();
      cy.destroy();
    };
  });

  // Only what is drawn decides about the layout. Selecting a file does not start another one.
  createEffect(
    () => ({ cy: graph(), drawing: props.drawing, plan: props.plan }),
    ({ cy, drawing, plan }) => {
      if (!cy) return;
      const controller = new AbortController();
      void draw(cy, drawing, plan, controller.signal);
      return () => controller.abort();
    },
  );

  createEffect(
    () => ({ cy: graph(), wanted: props.marks }),
    ({ cy, wanted }) => {
      marks = wanted;
      if (cy) mark(cy, wanted);
    },
  );

  /** Leaves the last drawing in place until the next one has been arranged. */
  async function draw(
    cy: Core,
    drawing: Drawing,
    plan: LayoutPlan,
    signal: AbortSignal,
  ): Promise<void> {
    setWork({ kind: "arranging" });
    try {
      const elements = plan.kind === "none" ? [] : toElements(drawing);
      if (plan.kind === "layered") {
        const positions = toPositions(await elk.arrange(toElkGraph(drawing, plan.isQuick), signal));
        for (const element of elements) {
          const position = positions.get(String(element.data["path"]));
          if (position) element.position = position;
        }
      }
      if (signal.aborted) return;
      cy.elements().remove();
      cy.add(elements);
      if (plan.kind === "force") await arrangeByForce(cy, signal);
      if (signal.aborted) return;
      fit(cy);
      mark(cy, marks);
      setWork({ kind: "idle" });
    } catch (error) {
      if (!signal.aborted) setWork({ kind: "failed", text: toErrorText(error) });
    }
  }

  const zoomBy = (factor: number): void => {
    const cy = graph();
    cy?.zoom({
      level: cy.zoom() * factor,
      renderedPosition: { x: cy.width() / 2, y: cy.height() / 2 },
    });
  };
  const fitAll = (): void => {
    const cy = graph();
    if (cy) fit(cy);
  };
  const failure = () => {
    const current = work();
    return current.kind === "failed" ? current.text : undefined;
  };

  return (
    <div class="relative h-full min-h-0">
      <div
        ref={(element) => (container = element)}
        class="relative h-full"
        role="img"
        aria-label="Import graph. The same files are in the list next to it."
      />
      <div class="absolute top-3 right-3 flex gap-1">
        <button
          type="button"
          class="button"
          aria-label="Zoom out"
          onClick={() => zoomBy(1 / ZOOM_STEP)}
        >
          −
        </button>
        <button type="button" class="button" aria-label="Zoom in" onClick={() => zoomBy(ZOOM_STEP)}>
          +
        </button>
        <button type="button" class="button" onClick={fitAll}>
          Fit
        </button>
      </div>
      <p role="status" class="absolute top-3 left-3">
        <Show when={work().kind === "arranging"}>
          <span class="rounded border border-line bg-surface px-2 py-1">Arranging the graph…</span>
        </Show>
        <Show when={failure()}>
          {(text) => (
            <span class="rounded border border-danger bg-surface px-2 py-1 text-danger">
              <Untrusted text={text()} />
            </span>
          )}
        </Show>
      </p>
    </div>
  );
}

function isMotionReduced(): boolean {
  return matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/** Works in small steps, between which the page can do something else, and stops when the time is up. */
function arrangeByForce(cy: Core, signal: AbortSignal): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  const layout = cy.layout({
    name: "cose",
    animate: true,
    // The files are seen on their way, unless nothing should move.
    animationThreshold: isMotionReduced() ? Number.POSITIVE_INFINITY : 250,
    refresh: countForceSteps(cy.nodes().length),
    randomize: true,
    coolingFactor: 0.985,
    idealEdgeLength: () => 90,
    padding: PADDING,
    stop: () => resolve(),
  });
  const timer = setTimeout(() => layout.stop(), FORCE_BUDGET_MS);
  const onAbort = (): void => void layout.stop();
  signal.addEventListener("abort", onAbort, { once: true });
  layout.run();
  return promise.finally(() => {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
  });
}

function fit(cy: Core): void {
  cy.fit(undefined, PADDING);
  // A handful of files would become huge.
  if (cy.zoom() > MAX_FIT_ZOOM) {
    cy.zoom(MAX_FIT_ZOOM);
    cy.center();
  }
}

function mark(cy: Core, { selected, classes, isRestFaded, center }: Marks): void {
  cy.batch(() => {
    cy.elements().removeClass(MARK_CLASSES);
    if (selected === undefined && classes.size === 0) return;
    const file = cy.getElementById(toNodeId(selected ?? ""));
    // What a file imports is not affected by it, but belongs to the picture.
    let visible = file.union(file.closedNeighborhood());
    for (const [path, name] of classes) {
      const node = cy.getElementById(toNodeId(path));
      node.addClass(name);
      visible = visible.union(node);
    }
    visible = visible.union(visible.nodes().edgesWith(visible.nodes()));
    if (isRestFaded) cy.elements().difference(visible).addClass("faded");
    file.addClass("selected");
  });
  show(cy, center);
}

/** Moves the view only if a file is not in it. */
function show(cy: Core, paths: readonly string[]): void {
  let files = cy.collection();
  for (const path of paths) files = files.union(cy.getElementById(toNodeId(path)));
  if (files.empty() || cy.width() === 0) return;
  const { x1, y1, x2, y2 } = files.renderedBoundingBox();
  if (x1 >= 0 && y1 >= 0 && x2 <= cy.width() && y2 <= cy.height()) return;

  const isLarge = x2 - x1 > cy.width() || y2 - y1 > cy.height();
  const target = isLarge ? { fit: { eles: files, padding: PADDING } } : { center: { eles: files } };
  cy.animate({ ...target, duration: isMotionReduced() ? 0 : MOVE_MS });
}

/** The colors come from `styles.css`. A graph on a canvas cannot use the variables itself. */
function createStyle(css: CSSStyleDeclaration): StylesheetJson {
  const color = (name: string): string => css.getPropertyValue(`--${name}`).trim();
  return [
    {
      selector: "node",
      style: {
        label: "data(label)",
        width: "data(width)",
        height: BOX_HEIGHT,
        shape: "round-rectangle",
        "background-color": color("surface"),
        "border-width": 1,
        "border-color": color("graph-node"),
        color: color("ink"),
        "font-family": "ui-monospace, Consolas, Menlo, monospace",
        "font-size": 11,
        "text-valign": "center",
        "text-halign": "center",
        "min-zoomed-font-size": 6,
      },
    },
    {
      selector: "edge",
      style: {
        width: 1,
        "line-color": color("graph-edge"),
        "target-arrow-color": color("graph-edge"),
        "target-arrow-shape": "triangle",
        "arrow-scale": 0.8,
        "curve-style": "bezier",
      },
    },
    { selector: "edge.type-only", style: { "line-style": "dashed" } },
    {
      selector: "node.external",
      style: { shape: "cut-rectangle", "border-style": "dashed", color: color("muted") },
    },
    {
      selector: "node.cycle",
      style: { "border-width": 4, "border-style": "double", "border-color": color("graph-cycle") },
    },
    {
      selector: "edge.cycle",
      style: {
        width: 2,
        "line-color": color("graph-cycle"),
        "target-arrow-color": color("graph-cycle"),
      },
    },
    ...IMPACT_LEVELS.map((level) => ({
      selector: `node.impact-${level}`,
      style: {
        "background-color": color(`impact-${level}`),
        color: color(`on-impact-${level}`),
      },
    })),
    {
      selector: "node.selected",
      style: {
        "background-color": color("ink"),
        color: color("surface"),
        "outline-width": 3,
        "outline-color": color("accent"),
        "outline-offset": 2,
      },
    },
    { selector: "node.focus", style: { "outline-width": 3, "outline-color": color("accent") } },
    { selector: ".faded", style: { opacity: 0.2 } },
  ];
}
