// The built page in a real browser, in front of a real server.
import assert from "node:assert/strict";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { escapeControls } from "@repo-intel/core/terminal";
import type { BrowserType, ConsoleMessage, Frame, Page, Request, Response } from "playwright";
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
  /** What the page has asked the API for, in order, as `/api/search?q=…`. */
  requests: string[];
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
  const startedAt = performance.now();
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
  const requests: string[] = [];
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
    const { pathname, search } = new URL(request.url());
    if (pathname.startsWith("/api/")) requests.push(`${pathname}${search}`);
  });
  page.on("worker", (worker) => workers.push(worker.url()));
  await page.addInitScript(() => {
    window.refused = [];
    document.addEventListener("securitypolicyviolation", (event) => {
      window.refused.push(`${event.effectiveDirective} ${event.blockedURI}`);
    });
  });
  const loading = recordLoading(page, startedAt);
  try {
    const response = await page.goto(origin);
    assert.equal(response?.status(), 200);
  } catch (error) {
    t.diagnostic(loading.describe(logged));
    throw error;
  } finally {
    loading.stop();
  }
  return {
    page,
    repo,
    server,
    workers,
    requests,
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

/** What can make a browser wait for an answer, or treat it in another way. */
const TOLD_HEADERS = ["content-type", "content-length", "transfer-encoding", "connection"];
/** These only matter for the page itself. */
const TOLD_PAGE_HEADERS = ["content-security-policy", "cross-origin-opener-policy"];
const MAX_LINES = 80;
const MAX_LINE_LENGTH = 400;

const nameOf = (request: Request): string => `${request.method()} ${request.url()}`;

/**
 * Notes how a page is loaded, to be shown only if that fails. The servers run in this process, so it also sees which
 * requests have reached them and which of these were answered.
 */
function recordLoading(
  page: Page,
  startedAt: number,
): { describe(logged: readonly string[]): string; stop(): void } {
  const lines: string[] = [];
  const unfinished = new Map<unknown, string>();
  const note = (text: string): void => {
    lines.push(`${Math.round(performance.now() - startedAt)} ms: ${text}`);
  };
  const end = (request: Request, how: string): void => {
    unfinished.delete(request);
    note(`${how} ${nameOf(request)}`);
  };
  const listeners = {
    request(request: Request) {
      unfinished.set(request, `browser: ${nameOf(request)} (no response)`);
      note(`request ${nameOf(request)} (${request.resourceType()})`);
    },
    response(response: Response) {
      const request = response.request();
      const headers = response.headers();
      const isPage = request.resourceType() === "document";
      const values = [...TOLD_HEADERS, ...(isPage ? TOLD_PAGE_HEADERS : [])]
        .filter((header) => header in headers)
        .map((header) => `${header}: ${headers[header]}`)
        .join(" | ");
      unfinished.set(request, `browser: ${nameOf(request)} (${response.status()}, but no end)`);
      note(`response ${response.status()} ${nameOf(request)} [${values}]`);
    },
    requestfinished: (request: Request) => end(request, "finished"),
    requestfailed: (request: Request) =>
      end(request, `failed (${request.failure()?.errorText ?? "no reason"})`),
    framenavigated: (frame: Frame) => note(`navigated to ${frame.url()}`),
    domcontentloaded: () => note("domcontentloaded"),
    load: () => note("load"),
    console: (message: ConsoleMessage) => note(`console.${message.type()} ${message.text()}`),
    pageerror: (error: Error) => note(`exception ${error.message}`),
    crash: () => note("the page has crashed"),
  };
  // Each event has a type of its own, which gets lost in a list.
  const entries = Object.entries(listeners) as ["request", (request: Request) => void][];
  for (const [event, listener] of entries) page.on(event, listener);

  const received = (message: unknown): void => {
    const { request } = message as { request: IncomingMessage };
    const what = `${request.method} ${request.headers.host}${request.url}`;
    unfinished.set(request, `server: ${what} (not answered)`);
    note(`server got ${what}`);
  };
  const answered = (message: unknown): void => {
    const { request, response } = message as { request: IncomingMessage; response: ServerResponse };
    unfinished.delete(request);
    note(
      `server sent ${response.statusCode} ${request.method} ${request.headers.host}${request.url}`,
    );
  };
  note("page.goto");
  subscribe("http.server.request.start", received);
  subscribe("http.server.response.finish", answered);

  return {
    describe(logged) {
      const left = lines.length - MAX_LINES;
      const all = [
        "How the page was loaded:",
        ...lines.slice(0, MAX_LINES),
        ...(left > 0 ? [`and ${left} more lines`] : []),
        `Never finished: ${unfinished.size}`,
        ...unfinished.values(),
        `The server has logged: ${logged.length} lines`,
        ...logged.slice(-10).map((line) => `log: ${line}`),
      ];
      return all
        .map((line) => escapeControls(line.replaceAll(/\s+/g, " ")).slice(0, MAX_LINE_LENGTH))
        .join("\n    ");
    },
    stop() {
      for (const [event, listener] of entries) page.off(event, listener);
      unsubscribe("http.server.request.start", received);
      unsubscribe("http.server.response.finish", answered);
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
