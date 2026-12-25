import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, request, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { text } from "node:stream/consumers";
import { test, type TestContext } from "node:test";

import { createServer as createViteServer, preview, type ProxyOptions } from "vite";

import { createApiProxy } from "../proxy.ts";

const HOST = "127.0.0.1";
const COMMON = { configFile: false, root: import.meta.dirname, logLevel: "silent" } as const;

type Proxy = Record<string, ProxyOptions>;

/** Both servers of Vite, as `vite.config.ts` sets them up. They return their port. */
const SERVERS = {
  async dev(t: TestContext, proxy: Proxy): Promise<number> {
    const vite = await createViteServer({
      ...COMMON,
      // Nothing is loaded from here, so there is nothing to look for either.
      optimizeDeps: { noDiscovery: true },
      server: { host: HOST, port: 0, ws: false, watch: null, proxy },
    });
    t.after(() => vite.close());
    await vite.listen();
    assert.ok(vite.httpServer);
    return (vite.httpServer.address() as AddressInfo).port;
  },
  async preview(t: TestContext, proxy: Proxy): Promise<number> {
    // It wants a directory to serve. No file of this one is asked for.
    const build = { outDir: import.meta.dirname };
    const vite = await preview({ ...COMMON, build, preview: { host: HOST, port: 0, proxy } });
    t.after(() => vite.close());
    return (vite.httpServer.address() as AddressInfo).port;
  },
};

for (const [name, start] of Object.entries(SERVERS)) {
  test(`the proxy of vite ${name} hides this page from the API, and nothing else`, async (t) => {
    const seen: IncomingHttpHeaders[] = [];
    const target = createServer(({ headers }, response) => {
      seen.push(headers);
      response.end("{}");
    });
    target.listen(0, HOST);
    await once(target, "listening");
    t.after(() => target.close());
    const api = `${HOST}:${(target.address() as AddressInfo).port}`;
    const port = await start(t, createApiProxy(`http://${api}`));

    /** The status, and the `Host` and `Origin` that got to the API. */
    const post = async (headers: Record<string, string>) => {
      const sent = request({ host: HOST, port, path: "/api/reindex", method: "POST", headers });
      sent.end();
      const [response] = await once(sent, "response");
      await text(response);
      const received = seen.pop();
      return [response.statusCode, received && { host: received.host, origin: received.origin }];
    };

    for (const own of [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]) {
      const passed = [200, { host: api, origin: undefined }];
      // oxlint-disable no-await-in-loop -- One after the other, to tell them apart.
      assert.deepEqual(await post({ host: own, origin: `http://${own}` }), passed);
      assert.deepEqual(await post({ host: own }), passed, "a program sends no origin");
    }

    const own = `127.0.0.1:${port}`;
    const foreignOrigins = [
      "https://evil.com",
      "null",
      `https://${own}`,
      `http://${own}.evil.com`,
      `http://127.0.0.1:${port + 1}`,
      "http://127.0.0.1",
      // Of this machine, but not of the page that was asked.
      `http://localhost:${port}`,
    ];
    for (const origin of foreignOrigins) {
      const answer = await post({ host: own, origin });
      assert.deepEqual(answer, [200, { host: api, origin }], "the API sees it and refuses it");
    }

    // Vite lets these through. The API must see them, because it only answers to its own name.
    const foreignHosts = [
      `10.0.0.5:${port}`,
      `evil.localhost:${port}`,
      `127.0.0.1:${port + 1}`,
      "localhost",
    ];
    for (const host of foreignHosts) {
      const origin = `http://${host}`;
      assert.deepEqual(await post({ host, origin }), [200, { host, origin }]);
      assert.deepEqual(await post({ host }), [200, { host, origin: undefined }]);
    }

    // DNS rebinding: the name is the same in both headers, or there is no origin at all.
    const host = `evil.com:${port}`;
    assert.deepEqual(await post({ host, origin: `http://${host}` }), [403, undefined]);
    assert.deepEqual(await post({ host }), [403, undefined]);
    // oxlint-enable no-await-in-loop
  });
}
