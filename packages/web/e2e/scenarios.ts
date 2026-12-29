// What a user does with the page. Every browser goes through all of it, in a file of its own.
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import {
  DependencyGraphSchema,
  ImpactedFileSchema,
  IndexStatusSchema,
} from "@repo-intel/core/contracts";
import type { BrowserType, Page } from "playwright";

import { buildIndex, createRepo, writeRepoFile } from "../../core/test/helpers.ts";
import { get } from "../../server/test/helpers.ts";
import { selectAround } from "../src/lib/graph.ts";
import { FRONTS, openPage, until, waitForDrawing, type Front } from "./page.ts";

const showView = (page: Page, name: string) =>
  page.getByRole("navigation", { name: "Views" }).getByRole("button", { name }).click();
const fileList = (page: Page) => page.getByRole("navigation", { name: "Files of the graph" });
const inspector = (page: Page) => page.getByRole("complementary", { name: "Selected file" });
const filterOf = (page: Page) => page.getByLabel("Path contains");
/** In the view that is shown: the others stay in the page. */
const waitForText = (page: Page, text: string | RegExp) =>
  page.getByText(text).filter({ visible: true }).first().waitFor();

/** The names in the list of files, which holds what the graph shows. */
async function waitForFiles(page: Page, count: number): Promise<string[]> {
  await fileList(page)
    .getByRole("heading", { name: `Files (${count})` })
    .waitFor();
  const section = fileList(page).locator("section").last();
  return section.getByRole("button").allInnerTexts();
}

/** What the page has searched for, by itself or for the user. */
const probesIn = (requests: readonly string[]) =>
  requests.filter((request) => /^\/api\/(?:search|symbols)\?/.test(request));

/** 105 files that are indexed, 60 of them in `packages/core/`. Every second one imports `hub.ts`. */
function createLargeRepo(): Record<string, string> {
  const files: Record<string, string> = {
    "packages/core/hub.ts": "export const hub = 1;\nexport type Hub = number;\n",
    "packages/core/main.ts": 'import "./hub.ts";\n',
    "packages/core/typed.ts": "export type Typed = number;\n",
  };
  // In a ring, so that something imports each of them.
  const add = (directory: string, count: number, hub: string) => {
    for (let index = 0; index < count; index++) {
      const next = `import "./part${(index + 1) % count}.ts";\n`;
      files[`${directory}/part${index}.ts`] = index % 2 === 0 ? `import "${hub}";\n${next}` : next;
    }
  };
  add("packages/core", 57, "./hub.ts");
  add("packages/core-utils", 25, "../core/hub.ts");
  add("packages/web", 20, "../core/hub.ts");
  files["packages/core/part0.ts"] += 'import type { Typed } from "./typed.ts";\n';
  return files;
}

/** What an attacker would try, as if one of the texts had become HTML, and how the browser reports its refusal. */
const ATTEMPTS: [what: string, refusal: RegExp, attempt: (address: string) => void][] = [
  [
    "a script",
    /^script-src(?:-elem)? inline$/,
    () => {
      const script = document.createElement("script");
      script.textContent = "window.pwned = 'inline'";
      document.body.append(script);
    },
  ],
  [
    "a script of another host",
    /^script-src(?:-elem)? http:.*\/script\.js$/,
    (address) => {
      const script = document.createElement("script");
      script.src = `${address}/script.js`;
      document.body.append(script);
    },
  ],
  [
    "an event handler",
    /^script-src(?:-attr)? inline$/,
    () => {
      const image = document.createElement("img");
      image.setAttribute("onerror", "window.pwned = 'handler'");
      image.src = "data:,";
      document.body.append(image);
    },
  ],
  [
    "a link with code",
    /^script-src(?:-elem)? inline$/,
    () => {
      const link = document.createElement("a");
      link.setAttribute("href", "javascript:window.pwned = 'link'");
      document.body.append(link);
      link.click();
    },
  ],
  ["code from text", /^script-src eval$/, () => void setTimeout("window.pwned = 'eval'")],
  [
    "an image of another host",
    /^img-src http:.*\/image\.png$/,
    (address) => {
      const image = document.createElement("img");
      image.src = `${address}/image.png`;
      document.body.append(image);
    },
  ],
  [
    "a request to another host",
    /^connect-src http:.*\/data$/,
    (address) => void fetch(`${address}/data`).catch(() => {}),
  ],
  [
    "another base address",
    /^base-uri http:/,
    (address) => {
      const base = document.createElement("base");
      base.href = `${address}/`;
      document.head.append(base);
    },
  ],
];

/** A browser that hangs would otherwise hold up the run for ever. */
const LIMIT = { timeout: 60_000 };

export function defineScenarios(type: BrowserType): void {
  for (const front of FRONTS) defineScenariosFor(type, front);
}

function defineScenariosFor(type: BrowserType, front: Front): void {
  const name = `${type.name()}, ${front}`;

  test(
    `${name}: the graph is arranged in a worker and drawn, also after a filter`,
    LIMIT,
    async (t) => {
      const { page, server, workers, assertClean } = await openPage(t, type, front);
      const all = await waitForDrawing(page);
      assert.equal(workers.length, 1);
      assert.match(workers[0] ?? "", /\/assets\/elk-worker[\w.-]*\.js$/);
      // Without positions from ELK, all files would lie on top of each other.
      assert.ok(all.width > 400 && all.height > 200, JSON.stringify(all));
      const { files } = await get(server, IndexStatusSchema, "/api/status");
      await page.locator("dl").getByText(String(files), { exact: true }).first().waitFor();
      await fileList(page).getByRole("heading", { name: "Import cycles (1)" }).waitFor();

      await filterOf(page).fill("SRC\\Utils");
      const names = await waitForFiles(page, 3);
      assert.deepEqual(names, ["src/utils/index.ts", "src/utils/math.ts", "src/utils/strings.ts"]);
      const some = await until(
        "the graph gets smaller",
        () => waitForDrawing(page),
        ({ pixels }) => pixels < all.pixels,
      );
      assert.ok(some.width < all.width);

      await filterOf(page).fill("no such path");
      await waitForFiles(page, 0);
      await waitForText(page, "No path contains this text");
      await filterOf(page).fill("");
      await until(
        "all of it is back",
        () => waitForDrawing(page),
        ({ pixels }) => pixels > some.pixels,
      );
      const layers = JSON.stringify(await waitForDrawing(page));
      await page.getByLabel("Force (cose)").check();
      const spread = await until(
        "the other layout is drawn",
        () => waitForDrawing(page),
        (drawn) => JSON.stringify(drawn) !== layers,
      );
      assert.ok(spread.width > 200 && spread.height > 200, JSON.stringify(spread));
      await assertClean();
    },
  );

  test(`${name}: the filter can be changed while the first graph is arranged`, LIMIT, async (t) => {
    const { page, workers, assertClean } = await openPage(t, type, front);
    const rounds = 5;
    for (let round = 0; round < rounds; round++) {
      // oxlint-disable no-await-in-loop -- One after the other.
      if (round > 0) await page.reload();
      await filterOf(page).fill("src/utils");
      await waitForFiles(page, 3);
      await waitForDrawing(page);
      await assertClean();
      // oxlint-enable no-await-in-loop
    }
    // Without any, the first graph was done before the filter changed, and the test says nothing.
    t.diagnostic(`${workers.length - rounds} workers were replaced in ${rounds} rounds`);
  });

  test(`${name}: a file that is clicked in the graph is explained`, LIMIT, async (t) => {
    const { page, server, assertClean } = await openPage(t, type, front);
    const path = "src/utils/math.ts";
    await filterOf(page).fill(path);
    await waitForFiles(page, 1);
    await waitForDrawing(page);
    // The only file is in the middle.
    await page.getByRole("img", { name: /^Import graph/ }).click();
    const panel = inspector(page);
    await panel.getByRole("heading", { name: path }).waitFor();

    const query = `path=${encodeURIComponent(path)}`;
    const impacted = await get(server, ImpactedFileSchema.array(), `/api/impact?${query}`);
    const near = impacted.filter(({ depth }) => depth === 1);
    assert.ok(near.length > 0 && near.length < impacted.length);
    const affects = (count: number) =>
      panel.getByRole("heading", { name: new RegExp(`affect ${count} files?$`) }).waitFor();
    await affects(impacted.length);
    await panel.getByLabel("Follow").selectOption({ label: "1 import" });
    await affects(near.length);
    await panel.getByLabel("Follow").selectOption({ label: "all imports" });
    await affects(impacted.length);
    await panel.getByText("It imports nothing").waitFor();

    // From one file to the next, and along a chain of exports.
    await panel.getByRole("button", { name: "src/index.ts" }).first().click();
    await panel.getByRole("heading", { name: "src/index.ts" }).waitFor();
    await panel.getByLabel("Name of the export").fill("sum");
    await panel.getByRole("button", { name: "Trace" }).click();
    await panel.getByText("Declared here:").waitFor();
    await panel
      .getByRole("button", { name: /^src\/utils\/math\.ts:\d+/ })
      .last()
      .waitFor();

    await panel.getByRole("button", { name: "Close" }).click();
    await panel.waitFor({ state: "detached" });
    await assertClean();
  });

  test(`${name}: the graph can show only what is around a file`, LIMIT, async (t) => {
    const { page, server, assertClean } = await openPage(t, type, front);
    const graphWith = (includeTypeOnly: boolean) =>
      get(server, DependencyGraphSchema, `/api/graph?includeTypeOnly=${includeTypeOnly}`);
    const graph = await graphWith(false);
    const fullGraph = await graphWith(true);
    assert.ok(fullGraph.edges.length > graph.edges.length);
    const around = (path: string, hops: number, from = graph) =>
      selectAround(from, { path, hops }).nodes.map((node) => node.path);
    const all = await waitForDrawing(page);
    const path = "src/utils/math.ts";
    const panel = inspector(page);
    const choose = (label: string) => panel.getByLabel("The graph shows").selectOption({ label });
    const expectAround = async (file: string, hops: number, imports: string, from = graph) => {
      const expected = around(file, hops, from);
      assert.deepEqual(await waitForFiles(page, expected.length), expected);
      await page.getByText(`Within ${imports} of ${file}`).waitFor();
    };

    await filterOf(page).fill(path);
    await waitForFiles(page, 1);
    await fileList(page).getByRole("button", { name: path }).click();
    await panel.getByRole("heading", { name: path }).waitFor();
    await choose("within 1 import of it");
    await expectAround(path, 1, "1 import");
    assert.equal(await filterOf(page).inputValue(), "", "what is around is in other directories");
    assert.ok(around(path, 1).length < around(path, 2).length);
    assert.ok(around(path, 2).length < graph.nodes.length);
    await choose("within 2 imports of it");
    await expectAround(path, 2, "2 imports");
    await until(
      "the graph gets smaller",
      () => waitForDrawing(page),
      ({ pixels }) => pixels < all.pixels,
    );

    // Another file in it changes nothing. One that is not in it is shown with what is around that.
    const near = "src/utils/index.ts";
    await fileList(page).getByRole("button", { name: near }).click();
    await panel.getByRole("heading", { name: near }).waitFor();
    await expectAround(path, 2, "2 imports");
    const chosen = panel.getByLabel("The graph shows").locator("option:checked");
    assert.equal(await chosen.innerText(), "what is around another file");
    await page.getByLabel("Type-only imports").check();
    await expectAround(path, 2, "2 imports", fullGraph);
    await page.getByLabel("Type-only imports").uncheck();
    await expectAround(path, 2, "2 imports");
    const far = graph.nodes
      .map((node) => node.path)
      .find((file) => !around(path, 2).includes(file));
    assert.ok(far);
    await showView(page, "Citation");
    await page.getByLabel("A citation from a review or a language model").fill(`${far}:1`);
    await page.getByRole("button", { name: "Check" }).click();
    await page.getByRole("button", { name: `${far}:1` }).click();
    await panel.getByRole("heading", { name: far }).waitFor();
    await expectAround(far, 2, "2 imports");

    await panel.getByRole("button", { name: "Close" }).click();
    await page.getByRole("button", { name: "Show all files" }).click();
    await waitForFiles(page, graph.nodes.length);
    await page.getByRole("button", { name: "Show all files" }).waitFor({ state: "detached" });
    await waitForDrawing(page);
    await assertClean();
  });

  test(`${name}: type-only imports are left out until they are asked for`, LIMIT, async (t) => {
    const repo = createRepo(t, {
      "src/a.ts": 'import type { B } from "./b.ts";\nexport type A = B | 1;\n',
      "src/b.ts":
        'import type { A } from "./a.ts";\nimport type { Shape } from "./shape";\nexport type B = A | Shape;\n',
      "src/shape.d.ts": "export interface Shape { size: number }\n",
      "src/main.ts": 'import "./used.ts";\n',
      "src/used.ts": "export const used = 1;\n",
    });
    buildIndex(repo);
    const { page, requests, assertClean } = await openPage(t, type, front, { repo });
    const list = fileList(page);
    const typeOnly = page.getByLabel("Type-only imports");
    assert.equal(await typeOnly.isChecked(), false);
    assert.deepEqual(await waitForFiles(page, 4), [
      "src/a.ts",
      "src/b.ts",
      "src/main.ts",
      "src/used.ts",
    ]);
    await list.getByRole("heading", { name: "No import cycles" }).waitFor();
    await list.getByText("Type-only imports are not counted").waitFor();
    await list.getByText("2 without imports (type-only ones not counted)").waitFor();
    assert.ok(requests.includes("/api/graph?includeTypeOnly=false"), requests.join());

    await typeOnly.check();
    await waitForFiles(page, 5);
    await list.getByRole("heading", { name: "Import cycles (1)" }).waitFor();
    await list.getByText("0 without imports", { exact: true }).waitFor();
    await list.getByRole("button", { name: "src/shape.d.ts" }).click();
    const panel = inspector(page);
    await panel.getByRole("button", { name: /^src\/b\.ts:/ }).waitFor();

    await typeOnly.uncheck();
    await panel.getByText("It may be hidden because “Type-only imports” is off").waitFor();
    assert.doesNotMatch(await panel.innerText(), /it is gone|index has changed/);
    await panel.getByRole("button", { name: "Show type-only imports" }).click();
    await panel.getByRole("button", { name: /^src\/b\.ts:/ }).waitFor();
    assert.equal(await typeOnly.isChecked(), true);
    await waitForDrawing(page);
    await assertClean();
  });

  test(`${name}: a repository without files says so`, LIMIT, async (t) => {
    const repo = createRepo(t, { "README.md": "Nothing here\n" });
    buildIndex(repo);
    const { page, requests, assertClean } = await openPage(t, type, front, { repo });
    await waitForFiles(page, 0);
    await waitForText(page, "No files are indexed yet.");
    assert.equal(await page.getByText("No path contains this text").count(), 0);
    await showView(page, "Search");
    await waitForText(page, /^Code is found by any of the words/);
    await showView(page, "Symbols");
    await waitForText(page, /^The name of one symbol/);
    assert.equal(await page.getByRole("group", { name: "Examples" }).count(), 0);
    assert.deepEqual(probesIn(requests), []);
    await assertClean();
  });

  test(`${name}: a large repository starts with places to begin at`, LIMIT, async (t) => {
    const repo = createRepo(t, createLargeRepo());
    buildIndex(repo);
    const { page, workers, assertClean } = await openPage(t, type, front, { repo });
    const start = page.getByRole("region", { name: "Start here" });
    const block = (title: string) =>
      start.locator("section").filter({ has: page.getByRole("heading", { name: title }) });
    const canvas = page.getByRole("img", { name: /^Import graph/ });
    const unimported = block("Files nothing imports (candidates)").getByRole("button");
    await start.getByText("105 indexed files, 155 imports between files").waitFor();
    assert.deepEqual(await unimported.allInnerTexts(), [
      "packages/core/main.ts",
      "packages/core/typed.ts",
    ]);
    const used = block("Most used files").getByRole("button");
    assert.equal(await used.count(), 10);
    assert.equal(await used.first().innerText(), "packages/core/hub.ts");
    assert.deepEqual(await block("Largest folders").getByRole("button").allInnerTexts(), [
      "packages/core/",
      "packages/core-utils/",
      "packages/web/",
    ]);
    // The switch is here too, and changes what is in the lists.
    await page.getByLabel("Type-only imports").check();
    await start.getByText("105 indexed files, 156 imports between files").waitFor();
    assert.deepEqual(await unimported.allInnerTexts(), ["packages/core/main.ts"]);
    await page.getByLabel("Type-only imports").uncheck();
    await start.getByText("105 indexed files, 155 imports between files").waitFor();

    // It stays after a reindex, with new numbers.
    writeRepoFile(repo, "packages/web/new.ts", "export const fresh = 1;\n");
    const reindex = async () => {
      await page.getByLabel("Skip embeddings").check();
      await page.getByRole("button", { name: "Reindex" }).click();
    };
    await reindex();
    await start.getByText("106 indexed files").waitFor();
    assert.equal(await canvas.count(), 0);
    assert.deepEqual(workers, [], "nothing has been arranged");

    await start.getByRole("button", { name: "packages/core/", exact: true }).click();
    assert.equal((await waitForFiles(page, 60)).length, 60);
    assert.equal(await filterOf(page).inputValue(), "packages/core/");
    await waitForDrawing(page);
    assert.equal(workers.length, 1);

    const back = page.getByRole("button", { name: "Start here" });
    await back.click();
    await canvas.waitFor({ state: "detached" });
    assert.equal(await filterOf(page).inputValue(), "");
    await unimported.first().click();
    await inspector(page).getByRole("heading", { name: "packages/core/main.ts" }).waitFor();
    await page.getByText("Within 1 import of packages/core/main.ts").waitFor();
    assert.deepEqual(await waitForFiles(page, 2), [
      "packages/core/hub.ts",
      "packages/core/main.ts",
    ]);
    await waitForDrawing(page);

    // Also with a file selected.
    await back.click();
    await start.getByRole("button", { name: "Show full graph" }).click();
    await waitForFiles(page, 106);
    await waitForDrawing(page);
    assert.equal(await inspector(page).count(), 0);
    writeRepoFile(repo, "packages/web/newer.ts", "export const fresher = 1;\n");
    await reindex();
    await waitForFiles(page, 107);
    assert.equal(await start.count(), 0, "the graph stays open");
    await waitForDrawing(page);
    await assertClean();
  });

  test(`${name}: search and symbols show how to ask, with examples`, LIMIT, async (t) => {
    const { page, requests, assertClean } = await openPage(t, type, front);
    await waitForDrawing(page);
    assert.deepEqual(probesIn(requests), [], "nothing is tried before a view is opened");
    const examples = page.getByRole("group", { name: "Examples" }).filter({ visible: true });

    await showView(page, "Search");
    await waitForText(page, /^Code is found by any of the words/);
    await examples.waitFor();
    const searched = probesIn(requests);
    assert.ok(searched.length > 0 && searched.length <= 3, searched.join());
    for (const probe of searched) {
      assert.match(probe, /^\/api\/search\?q=[^&]+&limit=1&ftsOnly=true$/);
    }
    await showView(page, "Symbols");
    await waitForText(page, /^The name of one symbol/);
    await examples.waitFor();
    const named = probesIn(requests).slice(searched.length);
    assert.ok(named.length > 0 && named.length <= 3, named.join());
    for (const probe of named) assert.match(probe, /^\/api\/symbols\?q=[^&]+&limit=1$/);

    // Going back and forth asks nothing again. A reindex does, but only in the view that is open.
    await showView(page, "Search");
    await examples.waitFor();
    await showView(page, "Symbols");
    await examples.waitFor();
    assert.equal(probesIn(requests).length, searched.length + named.length);
    await page.getByLabel("Skip embeddings").check();
    await page.getByRole("button", { name: "Reindex" }).click();
    await waitForText(page, "No file has changed");
    const all = [...searched, ...named, ...named];
    await until(
      "the examples are looked for again",
      async () => probesIn(requests),
      (probes) => probes.length >= all.length,
    );
    assert.deepEqual(probesIn(requests), all);

    const chooseFirst = async () => {
      const example = examples.getByRole("button").first();
      const text = await example.innerText();
      await example.click();
      return text;
    };
    const symbol = await chooseFirst();
    await waitForText(page, /^[1-9]\d* symbols?$/);
    assert.equal(await page.getByLabel("Name, or how it starts").inputValue(), symbol);
    await showView(page, "Search");
    const word = await chooseFirst();
    await waitForText(page, /^[1-9]\d* places?\. /);
    assert.equal(await page.getByLabel("Words, identifiers or a question").inputValue(), word);
    assert.equal(await examples.count(), 0, "they are only for the first search");
    await assertClean();
  });

  test(`${name}: search, symbols and citations lead to the graph`, LIMIT, async (t) => {
    const { page, assertClean } = await openPage(t, type, front);
    await showView(page, "Search");
    await page.getByLabel("Words, identifiers or a question").fill("capitalize");
    await page.getByLabel("Path starts with").fill("src/utils/");
    await page.getByRole("button", { name: "Search", exact: true }).last().click();
    await waitForText(page, /^\d+ places?\. Searched by words only/);
    await waitForText(page, "export function capitalize(");
    await page
      .getByRole("button", { name: /^src\/utils\/strings\.ts:/ })
      .first()
      .click();
    await inspector(page).getByRole("heading", { name: "src/utils/strings.ts" }).waitFor();
    await waitForDrawing(page);

    await showView(page, "Symbols");
    await page.getByLabel("Name, or how it starts").fill("Report");
    await page.getByRole("button", { name: "Find symbols" }).click();
    await waitForText(page, /^\d+ symbols?$/);
    await page
      .getByRole("button", { name: /^src\/features\/report\.ts:/ })
      .first()
      .click();
    await inspector(page).getByRole("heading", { name: "src/features/report.ts" }).waitFor();

    await showView(page, "Citation");
    const cite = async (value: string) => {
      await page.getByLabel("A citation from a review or a language model").fill(value);
      await page.getByRole("button", { name: "Check" }).click();
    };
    await cite("src/index.ts:9999");
    await waitForText(page, "(OUT_OF_RANGE: src/index.ts:9999)");
    await cite(".env:1");
    await waitForText(page, "(DENIED: .env:1)");
    await cite("src/index.ts:1-2");
    await waitForText(page, "Valid.");
    await page.getByRole("button", { name: "src/index.ts:1-2" }).click();
    await inspector(page).getByRole("heading", { name: "src/index.ts" }).waitFor();

    // The other views are as they were left.
    await showView(page, "Search");
    await waitForText(page, "export function capitalize(");
    await assertClean();
  });

  test(`${name}: a reindex brings a new file into the page`, LIMIT, async (t) => {
    const { page, repo, assertClean } = await openPage(t, type, front);
    await waitForDrawing(page);
    const [, count = ""] =
      /\((\d+)\)/.exec(
        await fileList(page)
          .getByRole("heading", { name: /^Files/ })
          .innerText(),
      ) ?? [];
    writeRepoFile(repo, "src/fresh.ts", 'import "./index.ts";\nexport const fresh = 1;\n');
    await page.getByLabel("Skip embeddings").check();
    await page.getByRole("button", { name: "Reindex" }).click();
    await waitForText(page, "1 added, 0 changed, 0 removed");
    assert.ok((await waitForFiles(page, Number(count) + 1)).includes("src/fresh.ts"));
    await fileList(page).getByRole("button", { name: "src/fresh.ts" }).click();
    await inspector(page).getByText("No file imports it").waitFor();
    await waitForDrawing(page);

    await page.getByRole("button", { name: "Reindex" }).click();
    await waitForText(page, "No file has changed");
    await assertClean();
  });

  test(
    `${name}: names, code and comments of a hostile repository are only text`,
    LIMIT,
    async (t) => {
      const image = "<img src=x onerror=window.pwned=1>";
      const files: Record<string, string> = {
        "src/evil.ts": `import "${image}";
/** ${image}<script>window.pwned = 1</script> */
export function shown(text = "${image}") {
  return text; // needle \u202Edesrever\u2066
}
const value = 1;
export { value as "<svg onload=window.pwned=1>" };
`,
        "src/\u202Egnp.ts": 'import "./evil.ts";\n',
        "src/broken.ts": `const = "${image}";\n`,
      };
      // Windows does not allow such a name.
      const isNameAllowed = process.platform !== "win32";
      if (isNameAllowed) files[`src/${image}.ts`] = 'import "./evil.ts";\n';
      const repo = createRepo(t, files);
      buildIndex(repo);
      const { page, assertClean } = await openPage(t, type, front, { repo });

      const names = await waitForFiles(page, Object.keys(files).length);
      assert.ok(names.includes("src/\\u202egnp.ts"), names.join());
      assert.equal(names.includes(`src/${image}.ts`), isNameAllowed);
      await page.getByText("1 problem in the index").click();
      await fileList(page).getByRole("button", { name: "src/evil.ts" }).click();
      const panel = inspector(page);
      await panel.getByText(image, { exact: true }).waitFor();
      await panel.getByRole("button", { name: "src/\\u202egnp.ts" }).first().waitFor();
      await panel.getByLabel("Name of the export").fill("<svg onload=window.pwned=1>");
      await panel.getByRole("button", { name: "Trace" }).click();
      await panel.getByText("Declared here:").waitFor();
      await panel.getByText("<svg onload=window.pwned=1>").first().waitFor();
      await waitForDrawing(page);

      await showView(page, "Search");
      await page.getByLabel("Words, identifiers or a question").fill("needle");
      await page.getByRole("button", { name: "Search", exact: true }).last().click();
      await waitForText(page, "needle \\u202edesrever\\u2066");
      await showView(page, "Symbols");
      await page.getByLabel("Name, or how it starts").fill("shown");
      await page.getByRole("button", { name: "Find symbols" }).click();
      await waitForText(page, `${image}<script>window.pwned = 1</script>`);
      await showView(page, "Citation");
      await page.getByLabel("A citation from a review or a language model").fill(`${image}:1`);
      await page.getByRole("button", { name: "Check" }).click();
      await page.getByText("Not valid:").waitFor();
      await page.locator("main").getByText(`${image}:1`).waitFor();

      const found = await page.evaluate(() => ({
        elements: document.querySelectorAll("img, svg, iframe, object, body script").length,
        hasMarks: /[\u202A-\u202E\u2066-\u2069]/.test(document.body.textContent),
      }));
      assert.deepEqual(found, { elements: 0, hasMarks: false });
      await assertClean();
    },
  );

  test(`${name}: a script that got into the page would not run`, LIMIT, async (t) => {
    const visits: (string | undefined)[] = [];
    const foreign = createServer(({ url }, response) => {
      visits.push(url);
      response.setHeader("access-control-allow-origin", "*");
      response.setHeader("content-type", "text/javascript");
      response.end("window.pwned = 1;");
    });
    foreign.listen(0, "127.0.0.1");
    await once(foreign, "listening");
    t.after(() => foreign.close());
    const address = `http://127.0.0.1:${(foreign.address() as AddressInfo).port}`;

    const { page, assertClean } = await openPage(t, type, front);
    await waitForDrawing(page);
    await assertClean();
    for (const [what, refusal, attempt] of ATTEMPTS) {
      // oxlint-disable no-await-in-loop -- One after the other, to tell them apart.
      await page.evaluate(() => void (window.refused = []));
      await page.evaluate(attempt, address);
      await until(
        `the policy refuses ${what}`,
        () => page.evaluate(() => window.refused),
        (refused) => refused.some((entry) => refusal.test(entry)),
      );
      // oxlint-enable no-await-in-loop
    }
    // Its refusal is reported to its own document, not to the page.
    await page.evaluate(async () => {
      const frame = document.createElement("iframe");
      frame.srcdoc = "<script>parent.pwned = 'frame'</script>";
      const loaded = new Promise((resolve) => frame.addEventListener("load", resolve));
      document.body.append(frame);
      await loaded;
    });
    // Whatever was let through would have arrived by now.
    await sleep(500);
    assert.equal(await page.evaluate(() => window.pwned), undefined);
    assert.equal(await page.evaluate(() => document.baseURI.startsWith(location.origin)), true);
    assert.deepEqual(visits, []);
  });
}
