import assert from "node:assert/strict";
import { connect } from "node:net";
import { networkInterfaces } from "node:os";
import { test } from "node:test";

import { parseServerOptions, UsageError } from "../src/args.ts";
import { errorOf, send, startTestServer } from "./helpers.ts";

const TARGETS = [
  { path: "/api/status", method: "GET" },
  { path: "/api/reindex", method: "POST" },
  { path: "/mcp", method: "POST" },
  { path: "/mcp", method: "GET" },
  { path: "/unknown", method: "GET" },
];

test("a Host header that does not name the server is refused (DNS rebinding)", async (t) => {
  const { server } = await startTestServer(t);
  const { port } = server;
  const wrong = [
    "evil.com",
    `evil.com:${port}`,
    `127.0.0.1.evil.com:${port}`,
    `localhost.evil.com:${port}`,
    "127.0.0.1",
    `127.0.0.1:${port + 1}`,
    `0.0.0.0:${port}`,
    `localhost:${port}@evil.com`,
  ];
  await Promise.all(
    wrong.flatMap((host) =>
      TARGETS.map(async ({ path, method }) => {
        const answer = await send(server, path, { method, headers: { host } });
        // Node.js itself refuses a header that cannot be a host, with 400.
        if (host.includes("@") && answer.status === 400) return;
        assert.deepEqual(
          [answer.status, errorOf(answer).code],
          [403, "FORBIDDEN_HOST"],
          `${method} ${path} for ${host}`,
        );
      }),
    ),
  );
  for (const host of [
    `127.0.0.1:${port}`,
    `localhost:${port}`,
    `LOCALHOST:${port}`,
    `[::1]:${port}`,
  ]) {
    // oxlint-disable-next-line no-await-in-loop -- Quick, and simpler to read.
    assert.equal((await send(server, "/api/health", { headers: { host } })).status, 200, host);
  }
});

test("a request from another website is refused, wherever it goes", async (t) => {
  const allowed = "http://localhost:5173";
  const { server } = await startTestServer(t, { corsOrigins: [allowed] });
  const wrong = [
    "https://evil.com",
    "null",
    `http://127.0.0.1:${server.port + 1}`,
    "http://localhost:5173.evil.com",
    "https://localhost:5173",
    `https://127.0.0.1:${server.port}`,
  ];
  await Promise.all(
    wrong.flatMap((origin) =>
      [...TARGETS, { path: "/api/reindex", method: "OPTIONS" }].map(async ({ path, method }) => {
        const answer = await send(server, path, { method, headers: { origin } });
        assert.deepEqual(
          [answer.status, errorOf(answer).code],
          [403, "FORBIDDEN_ORIGIN"],
          `${method} ${path} from ${origin}`,
        );
        assert.equal(answer.headers["access-control-allow-origin"], undefined);
      }),
    ),
  );

  const own = await send(server, "/api/health", { headers: { origin: server.url } });
  assert.deepEqual([own.status, own.headers["access-control-allow-origin"]], [200, undefined]);

  const fromPage = await send(server, "/api/health", { headers: { origin: allowed } });
  assert.equal(fromPage.status, 200);
  assert.equal(fromPage.headers["access-control-allow-origin"], allowed);
  assert.match(String(fromPage.headers.vary), /Origin/);
  const preflight = await send(server, "/api/reindex", {
    method: "OPTIONS",
    headers: {
      origin: allowed,
      "access-control-request-method": "POST",
      "access-control-request-headers": "content-type",
    },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers["access-control-allow-origin"], allowed);
  assert.equal(preflight.headers["access-control-allow-methods"], "GET,POST");
  assert.equal(preflight.headers["access-control-allow-credentials"], undefined);
});

test("every answer has the security headers, and none allows all origins", async (t) => {
  const { server } = await startTestServer(t);
  const calls = [
    send(server, "/api/status"),
    send(server, "/api/deps?path=.env"),
    send(server, "/unknown"),
    send(server, "/api/health", { headers: { host: "evil.com" } }),
    send(server, "/mcp", { method: "POST", body: "{}" }),
  ];
  for (const { headers } of await Promise.all(calls)) {
    assert.equal(headers["x-content-type-options"], "nosniff");
    assert.equal(headers["cache-control"], "no-store");
    assert.equal(headers["content-security-policy"], "default-src 'none'; frame-ancestors 'none'");
    assert.equal(headers["cross-origin-resource-policy"], "same-origin");
    assert.equal(headers["access-control-allow-origin"], undefined);
    assert.equal(headers["strict-transport-security"], undefined);
  }
});

test("a large body is refused, with and without its length in a header", async (t) => {
  const { server } = await startTestServer(t);
  const limit = 1024 * 1024;
  const calls: [Record<string, string>, string][] = [
    [{ "content-length": String(limit + 1) }, "{"],
    [{ "transfer-encoding": "chunked" }, "x".repeat(limit + 1)],
  ];
  for (const path of ["/api/reindex", "/mcp"]) {
    for (const [headers, body] of calls) {
      // If the whole body was sent, the server could close the connection before the client is done, and
      // the client might not see the answer.
      const call = { method: "POST", headers, body, isUnfinished: true };
      // oxlint-disable-next-line no-await-in-loop -- Quick, and simpler to read.
      const answer = await send(server, path, call);
      assert.deepEqual([answer.status, errorOf(answer).code], [413, "TOO_LARGE"], path);
      // Otherwise the next request on this connection fails.
      assert.equal(answer.headers.connection, "close");
    }
  }
});

test("other machines cannot connect", async (t) => {
  const { server } = await startTestServer(t);
  const own = Object.values(networkInterfaces())
    .flat()
    .find((address) => address?.family === "IPv4" && !address.internal);
  if (!own) return t.skip("This machine has no other address");
  const outcome = await new Promise((resolve) => {
    const socket = connect({ host: own.address, port: server.port, timeout: 2000 });
    socket.once("connect", () => resolve("connected"));
    socket.once("timeout", () => resolve("refused"));
    socket.once("error", () => resolve("refused"));
    socket.once("close", () => socket.destroy());
    t.after(() => socket.destroy());
  });
  assert.equal(outcome, "refused");
});

test("the command line cannot open the server to others", () => {
  const defaults = parseServerOptions([]);
  const { port, corsOrigins, help, withUi } = defaults;
  assert.deepEqual([port, corsOrigins, help, withUi], [4783, [], false, false]);
  assert.deepEqual(defaults.context, {
    repoRoot: ".",
    dbPath: undefined,
    vectors: true,
    offline: false,
    cacheDir: undefined,
  });
  const options = parseServerOptions(
    "--ui --port 0 --host 127.0.0.1 --repo r --db d --no-vectors --offline --cache-dir c --cors-origin http://localhost:5173 --cors-origin http://127.0.0.1:3000".split(
      " ",
    ),
  );
  assert.deepEqual(options, {
    help: false,
    withUi: true,
    port: 0,
    corsOrigins: ["http://localhost:5173", "http://127.0.0.1:3000"],
    context: { repoRoot: "r", dbPath: "d", vectors: false, offline: true, cacheDir: "c" },
  });

  const wrong = [
    ["--host", "0.0.0.0"],
    ["--host", "::"],
    ["--host", "192.168.1.5"],
    ["--host", "127.0.0.1", "--host", "0.0.0.0"],
    ["--cors-origin", "*"],
    ["--cors-origin", "null"],
    ["--cors-origin", "https://evil.com"],
    ["--cors-origin", "http://localhost.evil.com"],
    ["--cors-origin", "http://localhost:5173/"],
    ["--cors-origin", "file://localhost"],
    ["--port", "65536"],
    ["--port", "-1"],
    ["--port", "x"],
    ["--port", "x", "--port", "0"],
    ["--port", ""],
    ["--unknown"],
    ["--ui=yes"],
    ["extra"],
  ];
  for (const args of wrong) {
    assert.throws(() => parseServerOptions(args), UsageError, args.join(" "));
  }
});
