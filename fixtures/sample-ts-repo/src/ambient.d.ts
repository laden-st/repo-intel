// Declaration file: the scanner must not index it. It types what the fixture uses without
// installing any package.
declare namespace JSX {
  type Element = unknown;
  interface IntrinsicElements {
    [tag: string]: unknown;
  }
}

declare module "node:path" {
  export function join(...parts: string[]): string;
}

declare module "zod" {
  export const z: { string(): { parse(value: unknown): string } };
}
