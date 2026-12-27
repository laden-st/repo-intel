// The built page in a real browser, in front of a real server.
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import type { BrowserType, Page } from "playwright";
import { preview } from "vite";

import type { RunningServer } from "../../server/src/serve.ts";
import { readUi } from "../../server/src/ui.ts";
import { startTestServer } from "../../server/test/helpers.ts";

const WEB = join(import.meta.dirname, "..");
const DEADLINE_MS = 15_000;

declare global {
  interface Window {
    /** What the policy of the page has refused, as `directive address`. */
    refused: string[];
    /** Set by code that must never run. */
    pwned?: unknown;
  }
}

/** What sends the page: `repo-intel serve --ui`, or `vite preview`, which passes `/api` on to the server. */
export const FRONTS = ["serve --ui", "vite preview"] as const;
export type Front = (typeof FRONTS)[number];

export interface OpenedPage {
  page: Page;
  repo: string;
  server: RunningServer;
  /** Addresses of the workers that the page has started. Firefox names them as the page did. */
  workers: string[];
  /** Fails if anything has gone wrong in the page, or if it has asked another host. */
  assertClean(): Promise<void>;
}

/** Serves a repository (that has an index already) and opens the page for it. */
export async function openPage(
  t: TestContext,
  type: BrowserType,
  front: Front,
  options: { repo?: string } = {},
): Promise<OpenedPage> {
  const isServed = front === "serve --ui";
  const { repo, server, logged } = await startTestServer(t, {
    ...options,
    ...(isServed && { ui: readUi() }),
  });
  const origin = isServed ? server.url : await startPreview(t, server);

  const browser = await type.launch();
  t.after(() => browser.close());
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    reducedMotion: "reduce",
  });
  const page = await context.newPage();
  page.setDefaultTimeout(DEADLINE_MS);

  const problems: string[] = [];
  const workers: string[] = [];
  page.on("pageerror", (error) => problems.push(`exception: ${error.message}`));
  page.on("crash", () => problems.push("the page has crashed"));
  page.on("console", (message) => {
    if (message.type() === "error") problems.push(`console: ${message.text()}`);
  });
  page.on("dialog", (dialog) => {
    problems.push(`dialog: ${dialog.message()}`);
    void dialog.dismiss();
  });
  page.on("request", (request) => {
    if (!request.url().startsWith(`${origin}/`)) problems.push(`request: ${request.url()}`);
  });
  page.on("worker", (worker) => workers.push(worker.url()));
  await page.addInitScript(() => {
    window.refused = [];
    document.addEventListener("securitypolicyviolation", (event) => {
      window.refused.push(`${event.effectiveDirective} ${event.blockedURI}`);
    });
  });
  const response = await page.goto(origin);
  assert.equal(response?.status(), 200);
  return {
    page,
    repo,
    server,
    workers,
    async assertClean() {
      const { refused, pwned } = await page.evaluate(() => ({
        refused: window.refused,
        pwned: window.pwned,
      }));
      assert.deepEqual(
        { refused, pwned, problems, logged },
        {
          refused: [],
          pwned: undefined,
          problems: [],
          logged: [],
        },
      );
    },
  };
}

async function startPreview(t: TestContext, server: RunningServer): Promise<string> {
  // As a user would name another server than the default one.
  process.env["VITE_API_TARGET"] = server.url;
  const vite = await preview({ root: WEB, logLevel: "silent", preview: { port: 0 } });
  t.after(() => vite.close());
  return `http://127.0.0.1:${(vite.httpServer.address() as AddressInfo).port}`;
}

/** Waits until something is true, and says what it was at the end if that takes too long. */
export async function until<T>(
  what: string,
  read: () => Promise<T>,
  isRight: (value: T) => boolean,
): Promise<T> {
  const startedAt = performance.now();
  for (;;) {
    // oxlint-disable no-await-in-loop -- This is what waits.
    const value = await read();
    if (isRight(value)) return value;
    if (performance.now() - startedAt > DEADLINE_MS) {
      assert.fail(`Waited too long: ${what}, last seen: ${JSON.stringify(value)}`);
    }
    await sleep(50);
    // oxlint-enable no-await-in-loop
  }
}

/** The part of the graph that has anything drawn on it, in pixels of the page. */
export interface DrawnArea {
  width: number;
  height: number;
  pixels: number;
}

/** Looks at the canvases of the graph, since there is nothing else in the page to look at. */
export function readDrawing(page: Page): Promise<DrawnArea> {
  return page.evaluate(() => {
    let [left, top, right, bottom, pixels] = [Infinity, Infinity, -Infinity, -Infinity, 0];
    for (const canvas of document.querySelectorAll<HTMLCanvasElement>('[role="img"] canvas')) {
      const { width, height } = canvas;
      if (width === 0 || height === 0) continue;
      const data = canvas.getContext("2d")?.getImageData(0, 0, width, height).data ?? [];
      for (let index = 3; index < data.length; index += 4) {
        if (data[index] === 0) continue;
        const at = (index - 3) / 4;
        left = Math.min(left, at % width);
        right = Math.max(right, at % width);
        top = Math.min(top, Math.floor(at / width));
        bottom = Math.max(bottom, Math.floor(at / width));
        pixels++;
      }
    }
    if (pixels === 0) return { width: 0, height: 0, pixels };
    return { width: right - left + 1, height: bottom - top + 1, pixels };
  });
}

/** Waits until the graph has been arranged and drawn, and stays as it is. */
export async function waitForDrawing(page: Page): Promise<DrawnArea> {
  const status = await until(
    "the graph is arranged",
    () => page.locator('[role="img"] ~ [role="status"]').innerText(),
    (text) => text !== "Arranging the graph…",
  );
  assert.equal(status, "", "the layout has failed");
  let last = "";
  return until(
    "the graph is drawn",
    () => readDrawing(page),
    (drawn) => {
      const [before, now] = [last, JSON.stringify(drawn)];
      last = now;
      return drawn.pixels > 0 && before === now;
    },
  );
}
