import solid from "@solidjs/vite-plugin";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig, loadEnv, type Plugin } from "vite";

import { PAGE_DIRECTIVES } from "../server/src/ui.ts";
import { createApiProxy } from "./proxy.ts";

const HOST = "127.0.0.1";
const DEFAULT_API = "http://127.0.0.1:4783";

/** Only in the build: the development server of Vite needs inline scripts and a WebSocket. */
function contentSecurityPolicy(): Plugin {
  return {
    name: "repo-intel:content-security-policy",
    apply: "build",
    transformIndexHtml: () => [
      {
        tag: "meta",
        attrs: { "http-equiv": "Content-Security-Policy", content: PAGE_DIRECTIVES.join("; ") },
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
    build: {
      chunkSizeWarningLimit: 900,
      // Part of the notices in the published package, see `packaging/build.ts`.
      license: { fileName: "licenses.json" },
      rolldownOptions: {
        // The server has a list of these names, in `server/src/ui.ts`. Without a hash, a browser must not cache
        // them, which the server says with every answer.
        output: {
          entryFileNames: "assets/[name].js",
          chunkFileNames: "assets/[name].js",
          assetFileNames: "assets/[name][extname]",
          // Cytoscape.js contains code of others, whose notices have to stay.
          comments: { legal: true },
        },
      },
    },
  };
});
