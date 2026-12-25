import type { IncomingMessage } from "node:http";

import type { ProxyOptions } from "vite";

const LOOPBACK_NAMES = ["127.0.0.1", "localhost", "[::1]"];
const HTTP_PORT = 80;

/**
 * Passes `/api` on to `repo-intel-server`, so that the page needs no CORS and the server keeps its rules.
 *
 * The server only answers to its own name in `Host`, and refuses an `Origin` that it does not know. A
 * browser sends the origin of the page with every `POST`. So a request from this very page gets the name of
 * the server and loses its origin. Everything else goes through as it is, and the server refuses it.
 *
 * `changeOrigin` would put the name of the server into every request and leave the check of `Host` to Vite,
 * which also lets any IP address, any port and `*.localhost` through.
 */
export function createApiProxy(target: string): Record<string, ProxyOptions> {
  const { host: targetHost } = new URL(target);
  return {
    "/api": {
      target,
      configure(proxy) {
        proxy.on("proxyReq", (proxyRequest, request) => {
          if (!isForThisPage(request)) return;
          proxyRequest.setHeader("host", targetHost);
          const { host, origin } = request.headers;
          if (origin === `http://${host}`) proxyRequest.removeHeader("origin");
        });
      },
    },
  };
}

/** Whether `Host` is a name of this machine, with the port that the request came in on. */
function isForThisPage({ headers: { host }, socket: { localPort } }: IncomingMessage): boolean {
  return LOOPBACK_NAMES.some(
    (name) => host === `${name}:${localPort}` || (localPort === HTTP_PORT && host === name),
  );
}
