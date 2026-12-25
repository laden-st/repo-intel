import type { ElkNode, LayoutOptions } from "elkjs/lib/elk-api.js";

import { BOX_HEIGHT, type Drawing } from "./graph.ts";

/** Up to here ELK takes its time for a tidy result: about 1 s for 300 files on a Ryzen 5 3550H. */
export const TIDY_LIMIT = 300;
/** More files are not drawn at all: 2000 take 4 s even with the quick settings, and nobody can read them. */
export const DRAW_LIMIT = 2000;
/** `cose` compares every pair of files, in the page itself. It is slower than ELK, not faster. */
export const FORCE_LIMIT = 300;
/** Then `cose` has to stop, however far it has come. It needs about 450 steps to settle. */
export const FORCE_BUDGET_MS = 8000;

/** What the user can choose. */
export type LayoutChoice = "layered" | "force";

export type LayoutPlan =
  | { kind: "layered"; isQuick: boolean; notice?: string }
  | { kind: "force"; notice?: string }
  /** Too many files. */
  | { kind: "none"; notice: string };

export function planLayout(files: number, choice: LayoutChoice): LayoutPlan {
  if (files > DRAW_LIMIT) {
    const notice = `${files} files are too many to draw. Filter by a directory to get below ${DRAW_LIMIT}.`;
    return { kind: "none", notice };
  }
  if (choice === "force" && files <= FORCE_LIMIT) return { kind: "force" };
  if (files <= TIDY_LIMIT) return { kind: "layered", isQuick: false };
  const reason =
    choice === "force"
      ? `The force layout is only for up to ${FORCE_LIMIT} files, so this is the layered one.`
      : `${files} files: arranged quickly rather than neatly.`;
  return { kind: "layered", isQuick: true, notice: `${reason} A filter makes it easier to read.` };
}

const LAYERED: LayoutOptions = {
  "elk.algorithm": "layered",
  // Importing files on the left, imported ones on the right.
  "elk.direction": "RIGHT",
  "elk.spacing.nodeNode": "14",
  "elk.layered.spacing.nodeNodeBetweenLayers": "56",
  // The lines are drawn straight, whatever route ELK finds for them.
  "elk.edgeRouting": "POLYLINE",
};
/** Four times as fast for 1000 files. */
const QUICK: LayoutOptions = {
  "elk.layered.thoroughness": "1",
  "elk.layered.nodePlacement.strategy": "SIMPLE",
};

export function toElkGraph({ boxes, lines }: Drawing, isQuick: boolean): ElkNode {
  return {
    id: "root",
    layoutOptions: isQuick ? { ...LAYERED, ...QUICK } : LAYERED,
    children: boxes.map(({ path, width }) => ({ id: path, width, height: BOX_HEIGHT })),
    edges: lines.map(({ from, to }, index) => ({
      id: String(index),
      sources: [from],
      targets: [to],
    })),
  };
}

/**
 * Steps of `cose` between two frames of the page. A step for 300 files takes about 25 ms in a browser, and
 * the time grows with the square of their number.
 */
export function countForceSteps(files: number): number {
  return Math.min(50, Math.max(1, Math.floor(2 * (300 / Math.max(files, 1)) ** 2)));
}

export interface Position {
  x: number;
  y: number;
}

/** The middle of every box, by path. ELK gives the top left corner. */
export function toPositions(result: ElkNode): Map<string, Position> {
  return new Map(
    (result.children ?? []).map(({ id, x = 0, y = 0, width = 0, height = 0 }) => [
      id,
      { x: x + width / 2, y: y + height / 2 },
    ]),
  );
}
