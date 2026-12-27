import type { ElkNode, LayoutOptions } from "elkjs/lib/elk-api.js";

import { BOX_HEIGHT, isWithin, type Drawing, type Size } from "./graph.ts";

/**
 * Up to here ELK takes its time for a tidy result: 1 to 2 s on a Ryzen 5 3550H. The imports count more than
 * the files: 300 files with 2400 of them take 16 s.
 */
export const TIDY_LIMIT: Size = { files: 300, imports: 750 };
/**
 * More is not drawn at all. This much takes 4 to 15 s even with the quick settings, depending on where the
 * imports lead, and nobody can read more. With 5000 imports it was up to 25 s.
 */
export const DRAW_LIMIT: Size = { files: 2000, imports: 4000 };
/** `cose` compares every pair of files, in the page itself. Next to that, the imports hardly count. */
export const FORCE_LIMIT = 300;
/** Then `cose` has to stop, however far it has come. It needs about 450 steps to settle. */
export const FORCE_BUDGET_MS = 8000;

/** What the user can choose. */
export type LayoutChoice = "layered" | "force";

export type LayoutPlan =
  | { kind: "layered"; isQuick: boolean; notice?: string }
  | { kind: "force"; notice?: string }
  /** Too much of it. */
  | { kind: "none"; notice: string };

/** `leftOut` files that are not indexed made room for these. */
export function planLayout(size: Size, leftOut: number, choice: LayoutChoice): LayoutPlan {
  const amount = `${count(size.files, "file")} with ${count(size.imports, "import")}`;
  if (!isWithin(size, DRAW_LIMIT)) {
    const others = leftOut > 0 ? `, not counting ${leftOut} that are not indexed,` : "";
    const { files, imports } = DRAW_LIMIT;
    const notice = `${amount}${others} are too many to draw. Up to ${files} files with ${imports} imports can be drawn: filter by a directory, or choose a file and show only what is around it.`;
    return { kind: "none", notice };
  }
  const notices = [];
  if (leftOut > 0) {
    const what = leftOut === 1 ? "1 file that is" : `${leftOut} files that are`;
    notices.push(`${what} not indexed, such as a declaration file or JSON, left out to make room.`);
  }
  const isForced = choice === "force" && size.files <= FORCE_LIMIT;
  const isQuick = !isForced && !isWithin(size, TIDY_LIMIT);
  if (choice === "force" && !isForced) {
    notices.push(
      `The force layout is only for up to ${FORCE_LIMIT} files, so this is the layered one.`,
    );
  } else if (isQuick) {
    notices.push(`${amount}: arranged quickly rather than neatly.`);
  }
  if (isQuick) notices.push("A filter makes it easier to read.");
  const notice = notices.length > 0 ? { notice: notices.join(" ") } : {};
  return isForced ? { kind: "force", ...notice } : { kind: "layered", isQuick, ...notice };
}

export function count(amount: number, what: string): string {
  return `${amount} ${what}${amount === 1 ? "" : "s"}`;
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
