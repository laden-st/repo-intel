import solid from "@solidjs/vite-plugin";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig, loadEnv, type Plugin } from "vite";

import { createApiProxy } from "./proxy.ts";

const HOST = "127.0.0.1";
const DEFAULT_API = "http://127.0.0.1:4783";

/** Names and code from a repository are shown as text. Should that ever fail, nothing foreign may run. */
const CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  "worker-src 'self'",
  "connect-src 'self'",
  // Cytoscape.js adds a style element of its own.
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ");

/** Only in the build: the development server of Vite needs inline scripts and a WebSocket. */
function contentSecurityPolicy(): Plugin {
  return {
    name: "repo-intel:content-security-policy",
    apply: "build",
    transformIndexHtml: () => [
      {
        tag: "meta",
        attrs: { "http-equiv": "Content-Security-Policy", content: CONTENT_SECURITY_POLICY },
        injectTo: "head-prepend",
      },
    ],
  };
}

export default defineConfig(({ mode }) => {
  const { VITE_API_TARGET: target = DEFAULT_API } = loadEnv(mode, import.meta.dirname, "VITE_API_");
  const proxy = createApiProxy(target);
  const headers = { "X-Frame-Options": "DENY", "X-Content-Type-Options": "nosniff" };
  return {
    plugins: [solid(), tailwindcss(), contentSecurityPolicy()],
    server: { host: HOST, port: 5173, strictPort: true, proxy, headers },
    preview: { host: HOST, port: 4173, strictPort: true, proxy, headers },
    // ELK alone has 1.6 MB, in a worker that is loaded when the first graph is drawn.
    build: { chunkSizeWarningLimit: 900 },
  };
});
