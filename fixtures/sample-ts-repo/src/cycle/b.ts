// Cycle: b.ts -> a.ts -> b.ts
import { isEven } from "./a";

export function isOdd(n: number): boolean {
  return n === 0 ? false : isEven(n - 1);
}
