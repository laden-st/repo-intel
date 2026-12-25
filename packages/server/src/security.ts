import type { MiddlewareHandler } from "hono";
import { cors } from "hono/cors";
import { secureHeaders } from "hono/secure-headers";

import { HttpError } from "./errors.ts";

const LOOPBACK_NAMES = ["127.0.0.1", "localhost", "[::1]"];
const HTTP_PORT = 80;

/** Whether this is the origin of a page on this machine, written as a browser sends it. */
export function isLoopbackOrigin(origin: string): boolean {
  const url = URL.parse(origin);
  return (
    url !== null &&
    /^https?:$/.test(url.protocol) &&
    LOOPBACK_NAMES.includes(url.hostname) &&
    url.origin === origin
  );
}

/**
 * Refuses requests that a website could have caused. The server only listens on the loopback interface,
 * but a browser on this machine can reach it for any page that it shows.
 *
 * - The `Host` header has to name this server. A page can point its own domain to 127.0.0.1 (DNS
 *   rebinding), which makes the requests same-origin for the browser, but the header keeps the domain.
 * - An `Origin` header has to be that of this server or one of `corsOrigins`. Programs other than
 *   browsers do not send one.
 */
export function refuseForeignRequests(
  getPort: () => number,
  corsOrigins: readonly string[],
): MiddlewareHandler {
  return async (c, next) => {
    const port = getPort();
    const host = c.req.header("host")?.toLowerCase() ?? "";
    const isOwnHost = LOOPBACK_NAMES.some(
      (name) => host === `${name}:${port}` || (port === HTTP_PORT && host === name),
    );
    if (!isOwnHost) {
      throw new HttpError(403, "FORBIDDEN_HOST", "The Host header does not name this server");
    }
    const origin = c.req.header("origin");
    if (origin !== undefined && origin !== `http://${host}` && !corsOrigins.includes(origin)) {
      throw new HttpError(403, "FORBIDDEN_ORIGIN", "Requests from this origin are not allowed");
    }
    await next();
  };
}

/**
 * Lets pages of `corsOrigins` read the answers. Everyone else gets no CORS header at all. `DELETE` ends a
 * session in MCP, and there are none.
 */
export function allowOrigins(corsOrigins: readonly string[]): MiddlewareHandler {
  return cors({ origin: [...corsOrigins], allowMethods: ["GET", "POST"] });
}

export function addSecurityHeaders(): MiddlewareHandler {
  return secureHeaders({
    // Only data comes from here. If a browser shows it as a page, nothing in it may run or load.
    contentSecurityPolicy: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] },
    // For HTTPS only.
    strictTransportSecurity: false,
  });
}
