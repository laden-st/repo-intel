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
    const graph = await get(server, DependencyGraphSchema, "/api/graph");
    const around = (path: string, hops: number) =>
      selectAround(graph, { path, hops }).nodes.map((node) => node.path);
    const all = await waitForDrawing(page);
    const path = "src/utils/math.ts";
    const panel = inspector(page);
    const choose = (label: string) => panel.getByLabel("The graph shows").selectOption({ label });
    const expectAround = async (file: string, hops: number, imports: string) => {
      const expected = around(file, hops);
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
    await page.getByLabel("Type-only imports").uncheck();
    await expectAround(path, 2, "2 imports");
    await page.getByLabel("Type-only imports").check();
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
