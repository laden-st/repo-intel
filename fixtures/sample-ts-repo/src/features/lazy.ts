// Statically resolvable dynamic import.
export async function loadHeavy(): Promise<string> {
  const { heavyWork } = await import("./heavy");
  return heavyWork();
}

// Not statically resolvable: the specifier is computed at runtime.
export async function loadLocale(lang: string): Promise<{ hello: string }> {
  const locale = await import(`./locales/${lang}.ts`);
  return locale.default;
}
