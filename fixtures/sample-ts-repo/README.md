# sample-ts-repo

A small TypeScript project full of traps for the scanner, the parser and the resolver. Tests copy it
to a temporary directory and never modify it in place. The `.env` files hold fake values.

| Trap | Where | Expected behaviour |
| --- | --- | --- |
| Barrel re-exports | `src/index.ts` → `src/utils/index.ts` → `src/utils/math.ts` | `add` resolves through two hops; `sum` is an alias of `add` |
| Type-only re-exports | `src/public-types.ts` | `export type *` and `export { type … }` are marked as type-only |
| `tsconfig` paths | `src/features/user-service.ts` (`@app/*`, `@utils`) | Resolved through `tsconfig.json`, not treated as npm packages |
| Import with a `.js` extension | `src/features/esm-style.ts` | `../utils/math.js` resolves to `src/utils/math.ts` |
| Builtin and package | `src/features/packages.ts` | `node:path` is a builtin, `zod` is external; neither is unresolved |
| Import cycle | `src/cycle/a.ts` ↔ `src/cycle/b.ts` | Reported as a cycle; traversal terminates |
| Dynamic `import()` | `src/features/lazy.ts` | `./heavy` resolves; the template-literal import stays unresolved |
| Type-only import | `src/features/user-service.ts` | `import type` and inline `type` are marked as type-only |
| Line ranges | `src/features/report.ts` | JSDoc, a class with multi-line methods, `export default function` |
| JSX | `src/ui/Button.tsx`, `src/ui/Badge.jsx` | Both components are found as functions |
| Declaration file | `src/ambient.d.ts` | Not indexed |
| `.env` bait | `.env`, `src/config/.env.local` | Never read, indexed or returned |
| Windows paths | `src/windows/*` | Space and mixed case in a file name, path-like strings that are not imports |
| `require()` | `src/windows/posix-loader.cjs`, `src/windows/legacy-loader.cjs` | `./legacy-dep.cjs` resolves everywhere, `.\legacy-dep.cjs` on Windows only |

`pnpm typecheck` at the repository root also type-checks this project. Lint and format skip it.
