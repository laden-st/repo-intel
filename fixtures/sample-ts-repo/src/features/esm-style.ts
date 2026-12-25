// ESM specifier with the extension of the compiled file: math.js is math.ts here.
import { double } from "../utils/math.js";

export const quadruple = (value: number): number => double(double(value));
