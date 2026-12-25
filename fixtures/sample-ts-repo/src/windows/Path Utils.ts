// File name with a space and mixed case; string literals that look like paths but are not imports.
export const WINDOWS_SAMPLES = [
  "C:\\repo\\src\\utils\\math.ts",
  "..\\..\\outside.ts",
  "\\\\server\\share\\file.ts",
];

export function toPosixPath(input: string): string {
  return input.replaceAll("\\", "/");
}
