// Cycle: a.ts -> b.ts -> a.ts
import { isOdd } from "./b";

export function isEven(n: number): boolean {
  return n === 0 ? true : isOdd(n - 1);
}
