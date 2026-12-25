import assert from "node:assert/strict";
import { test } from "node:test";

import { detectLanguage, inspectContent, isDeniedName } from "../src/fs/policy.ts";
import { RepoPathSchema } from "../src/index.ts";

const KEY_LINE = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7";
const skipReason = (source: string) => inspectContent(Buffer.from(source)).skipReason;

test("finds private keys in every armor, written as source code", () => {
  const encrypted = ["Proc-Type: 4,ENCRYPTED", "DEK-Info: AES-256-CBC,0123456789ABCDEF", ""];
  const armors: Record<string, string[]> = {
    "PKCS #8": ["-----BEGIN PRIVATE KEY-----", KEY_LINE],
    "encrypted PKCS #8": ["-----BEGIN ENCRYPTED PRIVATE KEY-----", KEY_LINE],
    OpenSSH: ["-----BEGIN OPENSSH PRIVATE KEY-----", KEY_LINE],
    "encrypted PEM": ["-----BEGIN RSA PRIVATE KEY-----", ...encrypted, KEY_LINE],
    PGP: ["-----BEGIN PGP PRIVATE KEY BLOCK-----", "Version: GnuPG v2", "", KEY_LINE],
    "PGP without headers": ["-----BEGIN PGP PRIVATE KEY BLOCK-----", "", KEY_LINE],
  };
  for (const [name, lines] of Object.entries(armors)) {
    assert.equal(skipReason(`const k = \`${lines.join("\n")}\`;`), "private-key", `${name}: raw`);
    assert.equal(
      skipReason(`const k = \`${lines.join("\r\n")}\`;`),
      "private-key",
      `${name}: CRLF`,
    );
    assert.equal(
      skipReason(`const k = "${lines.join("\\n")}";`),
      "private-key",
      `${name}: escaped`,
    );
    const concatenated = lines.map((line) => `"${line}\\n"`).join(" +\n  ");
    assert.equal(skipReason(`const k = ${concatenated};`), "private-key", `${name}: concatenated`);
  }
});

test("does not mistake code about keys for a key", () => {
  for (const source of [
    'export const HEADER = "-----BEGIN RSA PRIVATE KEY-----";\n',
    'const HEADERS = ["-----BEGIN PRIVATE KEY-----", "-----BEGIN PGP PRIVATE KEY BLOCK-----"];\n',
    'const pem = "-----BEGIN RSA PRIVATE KEY-----\\nProc-Type: 4,ENCRYPTED\\n" + body;\n',
    `const cert = "-----BEGIN CERTIFICATE-----\\n${KEY_LINE}";\n`,
    `const pub = "-----BEGIN PGP PUBLIC KEY BLOCK-----\\n\\n${KEY_LINE}";\n`,
  ]) {
    assert.equal(skipReason(source), undefined, source);
  }
});

test("the search for keys stays fast on hostile input", () => {
  const header = "-----BEGIN RSA PRIVATE KEY-----";
  for (const line of [
    `${header}Comment: `,
    `${header}${"Comment: ' ".repeat(20)}`,
    `${header} , `,
  ]) {
    const source = `${line.repeat(Math.ceil(1_000_000 / line.length))}\n`;
    const startedAt = performance.now();
    inspectContent(Buffer.from(source));
    assert.ok(performance.now() - startedAt < 1000, line.slice(0, 60));
  }
});

test("Windows ignores trailing dots and spaces, and so do denied names there", () => {
  for (const name of ["dist.", ".git.", ".npmrc.", "node_modules. .", "server.pem ", ".ENV."]) {
    // `.env*` is a prefix: it is denied on every system.
    const expected = process.platform === "win32" || name === ".ENV.";
    assert.equal(isDeniedName(name), expected, name);
  }
  for (const name of ["distance", "dist.ts", "...", " ", "git", "keys.ts"]) {
    assert.equal(isDeniedName(name), false, name);
  }
  isDeniedName(`${".".repeat(1_000_000)}x`);
});

test("declaration files have no language", () => {
  for (const name of ["a.d.ts", "a.d.mts", "a.d.cts", "A.D.TS"]) {
    assert.equal(detectLanguage(name), undefined, name);
  }
  assert.equal(detectLanguage("d.ts"), "typescript");
  assert.equal(detectLanguage("a.d.tsx"), "tsx");
  assert.equal(detectLanguage("Button.TSX"), "tsx");
});

test("a stored path has no way out of the repository", () => {
  for (const path of ["src/a.ts", "src/Path Utils.ts", "..a/b"]) RepoPathSchema.parse(path);
  for (const path of ["", "/a", "a//b", "../a", "a/..", "a\\b", "C:/a", "a\0.ts"]) {
    assert.equal(RepoPathSchema.safeParse(path).success, false, JSON.stringify(path));
  }
});
