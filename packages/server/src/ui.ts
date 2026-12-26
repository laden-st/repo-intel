import { readFileSync } from "node:fs";
import { join } from "node:path";

import type { Hono } from "hono";

/** Where the build of the page is, seen from here: in the repository and in the published package alike. */
const DIRECTORY = join(import.meta.dirname, "../../web/dist");

const SCRIPT = "text/javascript; charset=utf-8";

/**
 * All that the page consists of. A request never becomes a path: what is not in this list does not exist,
 * whatever else is in the directory. The build fails if it makes anything else (see `packaging/build.ts`).
 */
export const UI_FILES = [
  { route: "/", file: "index.html", type: "text/html; charset=utf-8" },
  { route: "/icon.svg", file: "icon.svg", type: "image/svg+xml" },
  { route: "/assets/index.css", file: "assets/index.css", type: "text/css; charset=utf-8" },
  { route: "/assets/index.js", file: "assets/index.js", type: SCRIPT },
  { route: "/assets/elk-worker.min.js", file: "assets/elk-worker.min.js", type: SCRIPT },
] as const;

/**
 * What the page may do. Names and code from a repository are shown as text; should that ever fail, nothing
 * foreign may run. The build of the page writes this into it as well, for `vite preview`.
 */
export const PAGE_DIRECTIVES = [
  "default-src 'none'",
  "script-src 'self'",
  "worker-src 'self'",
  "connect-src 'self'",
  // Cytoscape.js adds a style element of its own.
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "base-uri 'none'",
  "form-action 'none'",
];
/** Only a header can forbid other pages to frame this one. */
const PAGE_POLICY = [...PAGE_DIRECTIVES, "frame-ancestors 'none'"].join("; ");

/** The content of every file, by its route. */
export type Ui = ReadonlyMap<string, { type: string; content: Uint8Array<ArrayBuffer> }>;

/** Reads the page into memory. Fails if it was not built. */
export function readUi(directory = DIRECTORY): Ui {
  try {
    return new Map(
      UI_FILES.map(({ route, file, type }) => [
        route,
        { type, content: new Uint8Array(readFileSync(join(directory, file))) },
      ]),
    );
  } catch (error) {
    const { message } = error as Error;
    throw new Error(`The web UI is not complete. "pnpm build" makes it: ${message}`, {
      cause: error,
    });
  }
}

/**
 * Has to be added before the headers for all answers, so that it has the last word about the page. The other
 * files of the page are none, and keep the policy that allows nothing, like the answers of the API.
 */
export function allowPage(app: Hono): void {
  app.use("/", async (c, next) => {
    await next();
    // A refusal is not the page.
    if (c.res.ok) c.header("Content-Security-Policy", PAGE_POLICY);
  });
}

export function serveUi(app: Hono, ui: Ui): void {
  for (const [route, { type, content }] of ui) {
    app.get(route, (c) => c.body(content, 200, { "Content-Type": type }));
  }
}
